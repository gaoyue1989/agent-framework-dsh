/**
 * 工具调用审计（tool-audit.js）——AF `service/ToolAuditStore` 的对位：有界队列、定时合并落库、
 * 保留期清理。规范出处：AF `ToolAuditStoreTest#recordShouldBoundQueueSizeAtMaxCapacity` 与源码。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import OafServerService from '../../packages/oaf-server/lib/index.js';
import { ToolAuditStore } from '../../packages/oaf-server/lib/tool-audit.js';

const quiet = () => ({ infos: [], warns: [], info(m) { this.infos.push(m); }, warn(m) { this.warns.push(m); } });
const make = (env = {}, extra = {}) => {
  const calls = [];
  const pool = { async query(sql, params = []) { calls.push({ sql: sql.replace(/\s+/g, ' '), params }); return [{ affectedRows: 1 }, []]; } };
  const log = quiet();
  const store = new ToolAuditStore(pool, { env, flushIntervalMs: 0, log, ...extra });
  return { store, calls, log, pool };
};

test('队列入队；超过上限时丢弃最旧的条目并限频告警', () => {
  const { store, log } = make({}, { maxQueueSize: 3 });
  store.record('s', 'echo', 'c1', 'TOOL_CALL_START');
  store.record('s', 'echo', 'c2', 'TOOL_CALL_START');
  store.record('s', 'echo', 'c3', 'TOOL_CALL_START');
  assert.equal(store.queueSize(), 3);
  store.record('s', 'echo', 'c4', 'TOOL_CALL_START');
  assert.equal(store.queueSize(), 3, '队列封顶');
  assert.deepEqual(store.queue.map((e) => e.toolCallId), ['c2', 'c3', 'c4'], '丢最旧');
  assert.deepEqual(log.warns, ['ToolAuditStore: queue reached cap 3, dropping oldest entries']);
  store.record('s', 'echo', 'c5', 'TOOL_CALL_START');
  assert.equal(log.warns.length, 1, '溢出告警限频（60 秒内不重复）');
  // END 行带 result_state 与载荷；START 行不带
  store.record('s', 'echo', 'c9', 'TOOL_RESULT_END', 'success', '{"type":"TOOL_RESULT_END"}');
  const last = store.queue.at(-1);
  assert.deepEqual([last.state, last.resultState, last.payloadJson], ['TOOL_RESULT_END', 'success', '{"type":"TOOL_RESULT_END"}']);
  assert.ok(last.createdAt instanceof Date);
});

test('批量落库：每批至多 50 条、一条多值 INSERT、字段序固定；flush 清空队列', async () => {
  const { store, calls } = make();
  for (let i = 0; i < 120; i += 1) store.record('s', 'echo', `c${i}`, 'TOOL_CALL_START');
  await store.flushQueue();
  assert.equal(calls.length, 1);
  assert.equal(store.queueSize(), 70);
  const [{ sql, params }] = calls;
  assert.ok(sql.startsWith('INSERT INTO tool_audit_log (session_id, tool_name, tool_call_id, state, result_state, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'));
  assert.equal(sql.match(/\?/g).length, 350);
  assert.deepEqual(params.slice(0, 6), ['s', 'echo', 'c0', 'TOOL_CALL_START', null, null]);
  assert.ok(params[6] instanceof Date);
  await store.flush();
  assert.equal(store.queueSize(), 0);
  assert.equal(calls.length, 3, '120 条 = 50 + 50 + 20');
  await store.flushQueue();
  assert.equal(calls.length, 3, '空队列不发查询');
});

test('落库失败静默降级：本批丢弃并告警，不影响主链路；同一时刻只有一个刷出在跑', async () => {
  const log = quiet();
  let fail = true;
  let inFlight = 0;
  const pool = { async query() { inFlight += 1; await new Promise((r) => setTimeout(r, 5)); if (fail) throw new Error('db down'); inFlight -= 1; return [{ affectedRows: 1 }, []]; } };
  const store = new ToolAuditStore(pool, { flushIntervalMs: 0, log });
  store.record('s', 'echo', 'c1', 'TOOL_CALL_START');
  await Promise.all([store.flushQueue(), store.flushQueue()]);
  assert.deepEqual(log.warns, ['ToolAuditStore: flush batch failed (discarded 1): db down']);
  assert.equal(store.queueSize(), 0, '失败的本批丢弃（不重排）');
  assert.ok(inFlight <= 1, '重入的刷出直接返回');
  // 恢复后正常落库
  fail = false;
  store.record('s', 'echo', 'c2', 'TOOL_RESULT_END', 'error', '{}');
  await store.flushQueue();
  assert.equal(store.queueSize(), 0);
});

test('保留期清理：按 created_at 删除；日志行与 AF 同词；失败告警返回 0', async () => {
  const { store, calls, log } = make({ AGENT_CLEANUP_AUDIT_RETENTION_DAYS: '7' });
  assert.equal(store.retentionDays(), 7);
  assert.equal(make().store.retentionDays(), 30, '缺省 30 天');
  const cutoff = new Date('2026-12-01T03:00:00Z');
  assert.equal(await store.deleteBefore(cutoff), 1);
  assert.deepEqual(calls[0], { sql: 'DELETE FROM tool_audit_log WHERE created_at < ?', params: [cutoff] });
  assert.deepEqual(log.infos, ['ToolAuditStore: cleaned 1 audit record(s) before 2026-12-01T03:00:00Z']);
  const broken = new ToolAuditStore({ query: async () => { throw new Error('db down'); } }, { flushIntervalMs: 0, log });
  assert.equal(await broken.deleteBefore(cutoff), 0);
  assert.equal(broken.log.warns.at(-1), 'ToolAuditStore: deleteBefore failed: db down');
});

test('定时器：按间隔合并落库且不阻止进程退出；close 后停止', async () => {
  const { store, calls, pool, log } = make({}, { flushIntervalMs: 5 });
  try {
    assert.ok(store.flusher, '注册了定时器');
    assert.equal(store.flusher.hasRef(), false, 'unref');
    store.record('s', 'echo', 'c1', 'TOOL_CALL_START');
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(calls.length, 1, '定时刷出');
  } finally {
    store.close();
  }
  assert.equal(store.flusher, null);
});

test('迁移脚本：tool_audit_log 的列与索引（V1 基线 + V17 result_state）', () => {
  const source = readFileSync(new URL('../../packages/oaf-server/lib/index.js', import.meta.url), 'utf8');
  const start = source.indexOf('CREATE TABLE IF NOT EXISTS tool_audit_log');
  assert.ok(start >= 0);
  const ddl = source.slice(start, source.indexOf('ENGINE=InnoDB', start));
  for (const fragment of ['session_id VARCHAR(255) NOT NULL', 'tool_name VARCHAR(255) NOT NULL', 'tool_call_id VARCHAR(64)', 'state VARCHAR(32)',
    'result_state VARCHAR(32)', 'payload_json MEDIUMTEXT', 'created_at DATETIME(3) NOT NULL', 'KEY idx_session (session_id, id)',
    'KEY idx_created_at (created_at)', 'KEY idx_tool_created (tool_name, created_at)', 'KEY idx_tool_call_id (tool_call_id)']) {
    assert.ok(ddl.includes(fragment), fragment);
  }
});

test('服务器侧写点（AF ToolCallObservabilityMiddleware）：助手消息里的每个工具调用在派发前落 START 行；结果落地落 END 行', () => {
  const svc = Object.create(OafServerService.prototype);
  const queued = [];
  svc.audit = { record: (...args) => queued.push(args) };
  const rt = { sessionId: 's1', turnState: { toolNames: new Map([['k2', 'mcp__bench__bench_echo']]) } };
  svc.auditEvent(rt, { type: 'assistant/message', data: { message: { content: [
    { type: 'text', text: '先查一下' },
    { type: 'tool-call', id: 'k1', name: 'echo', arguments: '{}' },
    { type: 'tool-call', id: 'k2', name: 'mcp__bench__bench_echo', arguments: '{}' },
  ] } } });
  assert.deepEqual(queued.map((a) => a.slice(0, 4)), [
    ['s1', 'echo', 'k1', 'TOOL_CALL_START'],
    ['s1', 'mcp__bench__bench_echo', 'k2', 'TOOL_CALL_START'],
  ]);
  // END 行：result_state success / error，payload 是结果帧的序列化载荷
  svc.auditEvent(rt, { type: 'tool/result', data: { message: { toolCallId: 'k1', isError: false, content: [{ type: 'text', text: 'ok' }] } } },
    [{ type: 'TOOL_RESULT_START', toolCallId: 'k1' }, { type: 'TOOL_RESULT_END', toolCallId: 'k1', toolCallName: 'echo', state: 'success' }]);
  assert.deepEqual(queued[2], ['s1', 'echo', 'k1', 'TOOL_RESULT_END', 'success', '{"type":"TOOL_RESULT_END","toolCallId":"k1","toolCallName":"echo","state":"success"}']);
  // 帧未产出（源流已终态）：落最小载荷，工具名取本轮登记
  svc.auditEvent(rt, { type: 'tool/result', data: { message: { toolCallId: 'k2', isError: true, content: [{ type: 'text', text: "Error: the user rejected tool use" }] } } });
  assert.deepEqual(queued[3], ['s1', 'mcp__bench__bench_echo', 'k2', 'TOOL_RESULT_END', 'error', '{"type":"TOOL_RESULT_END","toolCallId":"k2","toolCallName":"mcp__bench__bench_echo","state":"error"}']);
  // 其它事件不写审计
  svc.auditEvent(rt, { type: 'user/message', data: {} });
  svc.auditEvent({ sessionId: 's1' }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '纯文本' }] } } });
  assert.equal(queued.length, 4);
});
