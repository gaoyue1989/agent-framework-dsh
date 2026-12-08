/**
 * 会话消息轨 session_message——AF `service/SessionMessageStore` 的对位（session-archive.js）。
 * 用例逐条移植自 AF 的 `SessionMessageStoreTest`（合并规则 mergeMsgJson 与 SQL 形态锁定），
 * 以及迁移脚本里的表约束（幂等唯一键 + 翻页索引）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SessionMessageStore, escapeLike, mergeMsgJson } from '../../packages/oaf-server/lib/session-archive.js';

/** 假连接池：记录每条 (sql, params)，按调用序返回预设行；failWith 模拟存储故障。 */
const fakePool = (rows = [], { failWith = null, affectedRows = 0 } = {}) => ({
  calls: [],
  async query(sql, params = []) {
    this.calls.push({ sql, params });
    if (failWith) throw failWith;
    const selected = rows.shift();
    return [selected ?? [], []];
  },
});
const poolReturning = (results) => ({ calls: [], async query(sql, params = []) { this.calls.push({ sql, params }); return results.shift(); } });

const msgJson = (id, text) => JSON.stringify({ id, role: 'ASSISTANT', content: [{ type: 'text', text }] });

// ===== mergeMsgJson：文本取长、状态取新 =====

test('合并：流式扩展（新版更长）→ 整体取新', () => {
  const merged = mergeMsgJson(msgJson('m1', 'hi'), msgJson('m1', 'hi there'));
  assert.ok(merged.includes('hi there'));
  assert.equal(merged.includes('"text":"hi"}'), false);
  // 载荷不变时原样返回新版字符串（不重新序列化）
  assert.equal(mergeMsgJson(msgJson('m1', 'hi'), msgJson('m1', 'hi')), msgJson('m1', 'hi'));
});

test('合并：仅状态迁移（tool_use ASKING→FINISHED，载荷不变）→ 整体取新，终态可见', () => {
  const oldJson = JSON.stringify({ id: 'm1', role: 'ASSISTANT', content: [{ type: 'tool_use', id: 'call-1', name: 'echo', input: { a: 1 }, state: 'ASKING' }] });
  const newJson = JSON.stringify({ id: 'm1', role: 'ASSISTANT', content: [{ type: 'tool_use', id: 'call-1', name: 'echo', input: { a: 1 }, state: 'FINISHED' }] });
  assert.ok(mergeMsgJson(oldJson, newJson).includes('"state":"FINISHED"'));
});

test('合并：裁剪收缩（新版 output 是预览）→ 旧全文保底 + 新状态覆盖', () => {
  const fullText = 'x'.repeat(100);
  const oldJson = JSON.stringify({ id: 'm1', role: 'TOOL', content: [{ type: 'tool_result', id: 'call-1', name: 'echo', output: [{ type: 'text', text: fullText }], state: 'SUCCESS' }], metadata: { gen: '1' } });
  const newJson = JSON.stringify({ id: 'm1', role: 'TOOL', content: [{ type: 'tool_result', id: 'call-1', name: 'echo', output: [{ type: 'text', text: 'xx…(truncated)' }], state: 'ERROR' }], metadata: { gen: '2' } });
  const merged = mergeMsgJson(oldJson, newJson);
  assert.ok(merged.includes(fullText), '收缩版不得覆盖旧全文');
  assert.ok(merged.includes('"state":"ERROR"'), '块状态须取新');
  assert.ok(merged.includes('"gen":"2"'), '顶层 metadata 须取新');
});

test('合并：收缩场景下「新版有而旧版无此块 id」的新增块必须并入，不得静默丢弃；重放零重复', () => {
  const oldJson = JSON.stringify({ id: 'm1', role: 'ASSISTANT', content: [{ type: 'tool_use', id: 'call-1', name: 'echo', input: { cmd: 'y'.repeat(60) }, state: 'FINISHED' }] });
  const newJson = JSON.stringify({ id: 'm1', role: 'ASSISTANT', content: [
    { type: 'tool_use', id: 'call-1', name: 'echo', input: { cmd: 'yy' }, state: 'FINISHED' },
    { type: 'tool_use', id: 'call-2-new', name: 'plan', input: { city: 'hangzhou' }, state: 'ASKING' },
  ] });
  const merged = mergeMsgJson(oldJson, newJson);
  assert.ok(merged.includes('call-2-new'), `收缩场景新增块必须并入: ${merged}`);
  assert.ok(merged.includes('hangzhou'), '新增块载荷完整保留');
  assert.ok(merged.includes('yyyy'), '既有块文本保底不回退');
  // 幂等：合并结果上重放同一新版，不得重复追加
  const again = mergeMsgJson(merged, newJson);
  assert.equal(again.indexOf('call-2-new'), again.lastIndexOf('call-2-new'), '重放零重复');
});

test('合并：收缩版的 tool_use.content（input 镜像回填）随新，input 文本保持旧', () => {
  const oldJson = JSON.stringify({ id: 'm1', role: 'ASSISTANT', content: [{ type: 'tool_use', id: 'call-1', name: 'echo', input: { cmd: 'y'.repeat(60) }, content: '{old-full}', state: 'ASKING' }] });
  const newJson = JSON.stringify({ id: 'm1', role: 'ASSISTANT', content: [{ type: 'tool_use', id: 'call-1', name: 'echo', input: { cmd: 'yy' }, content: '{new}', state: 'FINISHED' }] });
  const merged = mergeMsgJson(oldJson, newJson);
  assert.ok(merged.includes('{new}'), 'tool_use.content 镜像随新');
  assert.ok(merged.includes('"state":"FINISHED"'));
  assert.ok(merged.includes('yyyy'), 'input 文本保底');
});

test('合并：空值与损坏 JSON——旧版损坏宁新勿丢；新旧皆空为 null', () => {
  assert.equal(mergeMsgJson(null, 'new'), 'new');
  assert.equal(mergeMsgJson('old', null), 'old');
  assert.equal(mergeMsgJson('not-json{', '{"id":"m1"}'), '{"id":"m1"}');
  assert.equal(mergeMsgJson('{"id":"m1"}', 'not-json{'), 'not-json{');
  assert.equal(mergeMsgJson(null, null), null);
  assert.equal(mergeMsgJson('  ', 'new'), 'new');
});

test('合并：ToolResultBlock.output 是嵌套块数组，计数须穿透数组（否则收缩检测失效）', () => {
  const oldJson = JSON.stringify({ id: 'm1', role: 'TOOL', content: [{ type: 'tool_result', id: 'call-1', name: 'echo', output: [{ type: 'text', text: 'z'.repeat(80) }], state: 'SUCCESS' }] });
  const newJson = JSON.stringify({ id: 'm1', role: 'TOOL', content: [{ type: 'tool_result', id: 'call-1', name: 'echo', output: [{ type: 'text', text: 'zz' }], state: 'SUCCESS' }] });
  const merged = mergeMsgJson(oldJson, newJson);
  assert.ok(merged.includes('zzzz'), '嵌套 output 数组的收缩须被识别并保底');
});

// ===== SQL 形态锁定 =====

test('迁移脚本：幂等唯一键 (session_id, msg_id) 与翻页索引 (session_id, id)', () => {
  const source = readFileSync(new URL('../../packages/oaf-server/lib/index.js', import.meta.url), 'utf8');
  const start = source.indexOf('CREATE TABLE IF NOT EXISTS session_message');
  assert.ok(start >= 0, 'session_message 表由 oaf-server 的迁移建表');
  const ddl = source.slice(start, source.indexOf('ENGINE=InnoDB', start));
  assert.ok(ddl.includes('UNIQUE KEY uk_session_msg (session_id, msg_id)'), '幂等唯一键');
  assert.ok(ddl.includes('KEY idx_session_id (session_id, id)'));
  assert.ok(ddl.includes('trace_id VARCHAR(32)'));
});

test('findPage：5 形会话谓词 + id 游标 + LIMIT，DESC 取数后翻转为时间序', async () => {
  const pool = poolReturning([[[
    { id: 9, msg_id: 'm9', kind: 'message', role: 'USER', reply_id: null, trace_id: null, msg_data: '{"id":"m9"}', created_at: new Date(0) },
    { id: 4, msg_id: 'm4', kind: 'message', role: 'ASSISTANT', reply_id: 'r1', trace_id: 't', msg_data: '{"id":"m4"}', created_at: new Date(0) },
  ]]]);
  const rows = await new SessionMessageStore(pool).findPage('sid-1', 99, 10);
  const { sql, params } = pool.calls[0];
  assert.ok(sql.startsWith('SELECT id, msg_id, kind, role, reply_id, trace_id, msg_data, created_at FROM session_message '));
  assert.ok(sql.includes("session_id = ?"));
  assert.ok(sql.includes("LIKE CONCAT(?, ':%')"));
  assert.ok(sql.includes("LIKE CONCAT(?, '!_!_%') ESCAPE '!'"));
  assert.ok(sql.includes("LIKE CONCAT('%:', ?)"));
  assert.ok(sql.includes("LIKE CONCAT('%!_!_', ?) ESCAPE '!'"));
  assert.ok(sql.includes('AND id < ?'));
  assert.ok(sql.endsWith('ORDER BY id DESC LIMIT ?'));
  assert.deepEqual(params, ['sid-1', 'sid-1', 'sid-1', 'sid-1', 'sid-1', 99, 10]);
  // 升序返回；行字段映射
  assert.deepEqual(rows.map((r) => [r.id, r.msgId]), [[4, 'm4'], [9, 'm9']]);
  assert.deepEqual(rows[0], { id: 4, msgId: 'm4', kind: 'message', role: 'ASSISTANT', replyId: 'r1', traceId: 't', msgJson: '{"id":"m4"}', createdAt: new Date(0) });
  // 最新页（beforeId=null）不带 id 条件；limit<=0 不限
  await new SessionMessageStore(pool).findPage('sid-1');
  assert.equal(pool.calls[1].sql.includes('AND id < ?'), false);
  assert.ok(pool.calls[1].sql.endsWith('ORDER BY id DESC'));
  // 空会话键直接返回
  assert.deepEqual(await new SessionMessageStore(pool).findPage(''), []);
});

test('hasArchive：精确键走索引的存在性判断（存量会话补档的判据）；读失败按「已有」处理', async () => {
  const pool = poolReturning([[[{ 1: 1 }]], [[]]]);
  const store = new SessionMessageStore(pool);
  assert.equal(await store.hasArchive('sid-1'), true);
  assert.equal(await store.hasArchive('sid-1'), false);
  assert.deepEqual(pool.calls[0], { sql: 'SELECT 1 FROM session_message WHERE session_id = ? LIMIT 1', params: ['sid-1'] });
  assert.equal(await store.hasArchive(''), false);
  assert.equal(await new SessionMessageStore(fakePool([], { failWith: new Error('db down') })).hasArchive('sid-1'), true);
});

test('findAllMsgIds：SELECT DISTINCT + 5 形谓词 → 集合', async () => {
  const pool = fakePool([[{ msg_id: 'm1' }, { msg_id: 'm2' }, { msg_id: 'm1' }]]);
  const ids = await new SessionMessageStore(pool).findAllMsgIds('sid-1');
  assert.ok(pool.calls[0].sql.startsWith('SELECT DISTINCT msg_id FROM session_message'));
  assert.ok(pool.calls[0].sql.includes("LIKE CONCAT('%:', ?)"));
  assert.deepEqual([...ids], ['m1', 'm2']);
});

test('archiveBatch：读旧值（SELECT）+ 批量 upsert（INSERT … ON DUPLICATE KEY UPDATE）；reply_id / trace_id 保持首个非空盖戳；无链路 trace 落 NULL', async () => {
  const pool = fakePool();
  await new SessionMessageStore(pool).archiveBatch('u:s1', [
    { msgId: 'm1', kind: 'message', role: 'USER', replyId: 'reply-1', msgJson: '{"id":"m1","role":"USER","content":[{"type":"text","text":"hi"}]}' },
  ]);
  assert.equal(pool.calls.length, 2);
  assert.ok(pool.calls[0].sql.startsWith('SELECT msg_id, msg_data FROM session_message WHERE session_id = ? AND msg_id IN (?)'));
  assert.deepEqual(pool.calls[0].params, ['u:s1', 'm1']);
  const upsert = pool.calls[1];
  assert.ok(upsert.sql.includes('INSERT INTO session_message'));
  assert.ok(upsert.sql.includes('ON DUPLICATE KEY UPDATE'));
  assert.ok(upsert.sql.includes("reply_id = IF(reply_id IS NULL OR reply_id = '', VALUES(reply_id), reply_id)"), 'reply_id 保持首个非空盖戳');
  assert.ok(upsert.sql.includes("trace_id = IF(trace_id IS NULL OR trace_id = '', VALUES(trace_id), trace_id)"), 'trace_id 同样首个非空盖戳');
  assert.deepEqual(upsert.params, ['u:s1', 'm1', 'message', 'USER', 'reply-1', null, '{"id":"m1","role":"USER","content":[{"type":"text","text":"hi"}]}']);
  // 多条记录一条多值 INSERT；已有行的 msg_data 先合并
  const existing = fakePool([[{ msg_id: 'm2', msg_data: msgJson('m2', 'hi') }]]);
  await new SessionMessageStore(existing).archiveBatch('u:s1', [
    { msgId: 'm1', kind: 'message', role: 'USER', msgJson: '{"id":"m1"}' },
    { msgId: 'm2', kind: 'message', role: 'ASSISTANT', msgJson: msgJson('m2', 'hi there') },
    // 无 msg_id 的记录跳过
    { msgId: '', msgJson: '{}' },
  ]);
  assert.ok(existing.calls[1].sql.includes('(?, ?, ?, ?, ?, ?, ?, NOW(3), NOW(3)), (?, ?, ?, ?, ?, ?, ?, NOW(3), NOW(3))'));
  assert.equal(existing.calls[1].params.length, 14);
  assert.equal(existing.calls[1].params[6], '{"id":"m1"}');
  assert.equal(existing.calls[1].params.at(-1), msgJson('m2', 'hi there'), '已有行的 msg_data 先合并');
  // kind 缺省 message；显式 trace_id 盖戳
  const stamped = fakePool();
  await new SessionMessageStore(stamped).archiveBatch('u:s1', [{ msgId: 'm1', role: 'USER', msgJson: '{}' }], { traceId: '4bf92f3577b34da6a3ce929d0e0e4736' });
  assert.deepEqual(stamped.calls[1].params, ['u:s1', 'm1', 'message', 'USER', null, '4bf92f3577b34da6a3ce929d0e0e4736', '{}']);
});

test('写序：同键并发批次按调用序串行执行——事件循环不等待前一链时，先到的事件仍先落库（PA1 预置轮乱序的根因）', async () => {
  // 用户消息的 SELECT 在池里排队很慢，助手消息整链（SELECT+INSERT）先跑完：并发下 INSERT 仍须按调用序
  const queries = [];
  let releaseFirstSelect;
  const firstSelectGate = new Promise((resolve) => { releaseFirstSelect = resolve; });
  const pool = {
    async query(sql, params) {
      const norm = sql.replace(/\s+/g, ' ');
      queries.push({ sql: norm, params });
      if (norm.startsWith('SELECT msg_id, msg_data') && queries.filter((q) => q.sql.startsWith('SELECT msg_id, msg_data')).length === 1) {
        await firstSelectGate;
      }
      return [[], []];
    },
  };
  const store = new SessionMessageStore(pool);
  const user = store.archiveBatch('s1', [{ msgId: 'u1', role: 'USER', msgJson: '{"role":"USER"}' }]);
  const assistant = store.archiveBatch('s1', [{ msgId: 'a1', role: 'ASSISTANT', msgJson: '{"role":"ASSISTANT"}' }]);
  await new Promise((resolve) => setTimeout(resolve, 10));
  releaseFirstSelect();
  await Promise.all([user, assistant]);
  const inserts = queries.filter((q) => q.sql.startsWith('INSERT INTO session_message'));
  assert.deepEqual(inserts.map((q) => q.params[1]), ['u1', 'a1'], 'INSERT 按 archiveBatch 的调用序执行');
  // 错误只影响本键：链上后续批次照跑
  queries.length = 0;
  const broken = new SessionMessageStore({ async query(sql) { const norm = sql.replace(/\s+/g, ' '); queries.push(norm); if (norm.startsWith('SELECT msg_id')) throw new Error('db down'); return [[], []]; } });
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    await Promise.all([broken.archiveBatch('s2', [{ msgId: 'u', role: 'USER', msgJson: '{}' }]), broken.archiveBatch('s2', [{ msgId: 'a', role: 'ASSISTANT', msgJson: '{}' }])]);
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(queries.filter((q) => q.startsWith('SELECT msg_id')).length, 2);
});

test('archiveBatch：存储故障 fail-soft（不抛出，绝不影响对话主链路）；空入参不发查询', async () => {
  const broken = fakePool([], { failWith: new Error('db down') });
  await new SessionMessageStore(broken).archiveBatch('u:s1', [{ msgId: 'm1', role: 'USER', msgJson: '{"id":"m1"}' }]);
  const idle = fakePool();
  const store = new SessionMessageStore(idle);
  await store.archiveBatch('u:s1', []);
  await store.archiveBatch('', [{ msgId: 'm1', msgJson: '{}' }]);
  await store.archiveBatch('u:s1', [{ msgId: 'm1', msgJson: null }]);
  assert.equal(idle.calls.length, 0);
});

test('deleteBefore 按 updated_at 截止；deleteBySession 用 5 形谓词并返回删除行数', async () => {
  const pool = poolReturning([[{ affectedRows: 7 }], [{ affectedRows: 3 }]]);
  const store = new SessionMessageStore(pool);
  const cutoff = new Date('2026-11-01T00:00:00Z');
  assert.equal(await store.deleteBefore(cutoff), 7);
  assert.deepEqual(pool.calls[0], { sql: 'DELETE FROM session_message WHERE updated_at < ?', params: [cutoff] });
  assert.equal(await store.deleteBySession('sid-1'), 3);
  assert.ok(pool.calls[1].sql.startsWith('DELETE FROM session_message'));
  assert.ok(pool.calls[1].sql.includes("LIKE CONCAT('%:', ?)"));
});

test('回合失败留痕：assistant 消息、msg_id = __turn_error__:{turnId}（同一回合重复收尾同 id）；空入参跳过', async () => {
  const pool = fakePool();
  const store = new SessionMessageStore(pool);
  await store.archiveTurnError('webui-sid', 'reply-42', '⚠️ 本次执行失败：Retries exhausted: 2/2');
  const upsert = pool.calls[1];
  assert.deepEqual(upsert.params.slice(0, 5), ['webui-sid', '__turn_error__:reply-42', 'message', 'ASSISTANT', null]);
  assert.equal(upsert.params[6], '{"id":"__turn_error__:reply-42","name":"__turn_error__","role":"ASSISTANT","content":[{"type":"text","text":"⚠️ 本次执行失败：Retries exhausted: 2/2"}]}');
  const idle = fakePool();
  const quiet = new SessionMessageStore(idle);
  await quiet.archiveTurnError('', 'r1', 'boom');
  await quiet.archiveTurnError('sid', 'r1', '  ');
  await quiet.archiveTurnError(null, 'r1', 'boom');
  assert.equal(idle.calls.length, 0);
});

test('会话查询转义 LIKE 通配：sid 里的 % _ ! 是数据不是模式', async () => {
  const pool = fakePool();
  const store = new SessionMessageStore(pool);
  await store.findPage('%_!', null, 10);
  await store.findAllMsgIds('%_!');
  await store.deleteBySession('%_!');
  assert.equal(pool.calls.length, 3);
  for (const { sql, params } of pool.calls) {
    assert.ok(sql.includes("ESCAPE '!'"), `SQL 必须声明 ESCAPE '!': ${sql}`);
    assert.ok(sql.includes("'!_!_%'"), 'SQL 必须转义字面量 __ 分隔符');
    assert.deepEqual(params.slice(0, 5), ['%_!', '!%!_!!', '!%!_!!', '!%!_!!', '!%!_!!']);
  }
  assert.equal(escapeLike('a!b%c_d'), 'a!!b!%c!_d');
});
