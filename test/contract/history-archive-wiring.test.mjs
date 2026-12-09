/**
 * 会话消息轨在服务器侧的接线（OafServerService.archiveEvent / flushArchive / markAskingNode / buildHistory）——
 * AF `SessionMessageArchiveStateStore`（write-through）、`TurnInputArchiveMiddleware`（回合起始归档）、
 * `ChatStreamController.recordTurnError`（失败留痕）与 `ThreadController.threadHistory`（分页参数）的对位。
 * 规范出处：上游 e2e HA1 / HA2 / HA5 / HA6 的断言。
 *
 * 不起运行时：真实的服务方法 + SessionMessageStore（假连接池按 SQL 语义在内存里维护归档行）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import OafServerService from '../../packages/oaf-server/lib/index.js';
import { SessionMessageStore } from '../../packages/oaf-server/lib/session-archive.js';
import { toHttpError } from '../../packages/oaf-contract/lib/errors.js';
import { METADATA_CONFIRM_REQUEST_REPLY_ID } from '../../packages/oaf-server/lib/history-nodes.js';

/** 假连接池：按 SQL 前缀在内存里维护 session_message 的行（幂等唯一键 + 首个非空盖戳）。 */
function memoryPool() {
  const rows = [];
  let nextId = 1;
  // 会话匹配：5 形谓词（等值 / `{sid}:%` / `{sid}__%` / `%:{sid}` / `%__{sid}`）
  const matches = (key, sid) => key === sid || key.startsWith(`${sid}:`) || key.startsWith(`${sid}__`) || key.endsWith(`:${sid}`) || key.endsWith(`__${sid}`);
  const of = (sid) => rows.filter((r) => matches(r.session_id, sid));
  return {
    rows,
    calls: [],
    async query(sql, params = []) {
      this.calls.push({ sql: sql.replace(/\s+/g, ' '), params });
      // hasArchive 是精确键（不走 5 形）
      if (sql.startsWith('SELECT 1 FROM session_message')) return [rows.filter((r) => r.session_id === params[0]).slice(0, 1).map(() => ({ 1: 1 })), []];
      if (sql.startsWith('SELECT msg_id, msg_data')) {
        return [of(params[0]).filter((r) => params.slice(1).includes(r.msg_id)).map((r) => ({ msg_id: r.msg_id, msg_data: r.msg_data })), []];
      }
      if (sql.startsWith('INSERT INTO session_message')) {
        for (let i = 0; i < params.length; i += 7) {
          const [sid, msgId, kind, role, replyId, traceId, msgData] = params.slice(i, i + 7);
          const hit = rows.find((r) => r.session_id === sid && r.msg_id === msgId);
          if (hit) {
            Object.assign(hit, { kind, role, msg_data: msgData });
            if (!hit.reply_id) hit.reply_id = replyId;
            if (!hit.trace_id) hit.trace_id = traceId;
          } else {
            rows.push({ id: nextId++, session_id: sid, msg_id: msgId, kind, role, reply_id: replyId, trace_id: traceId, msg_data: msgData, created_at: '2026-12-08 02:00:00.000' });
          }
        }
        return [{ affectedRows: params.length / 7 }, []];
      }
      if (sql.startsWith('SELECT DISTINCT msg_id')) return [of(params[0]).map((r) => ({ msg_id: r.msg_id })), []];
      if (sql.startsWith('SELECT id, msg_id, kind')) {
        // 参数：5 形会话键 [, beforeId] [, limit]——有无游标 / 上限看 SQL 文本
        const beforeId = sql.includes('AND id < ?') ? params[5] : null;
        let hit = of(params[0]).filter((r) => beforeId == null || r.id < beforeId).sort((a, b) => b.id - a.id);
        if (sql.includes('LIMIT ?')) hit = hit.slice(0, params.at(-1));
        return [hit, []];
      }
      if (sql.startsWith('DELETE FROM session_message')) {
        const keep = rows.filter((r) => r.session_id !== params[0]);
        const removed = rows.length - keep.length;
        rows.splice(0, rows.length, ...keep);
        return [{ affectedRows: removed }, []];
      }
      throw new Error(`unexpected sql: ${sql}`);
    },
  };
}

let SEQ = 0;
const ev = (type, data, extra = {}) => ({ type, seq: SEQ++, time: 0, ...extra, data });
const userEvent = (text) => ev('user/message', { id: `u${SEQ}`, role: 'user', source: { kind: 'user' }, content: [{ text, type: 'text' }] });
const assistantEvent = (blocks, turn = 1) => ev('assistant/message', { step: 1, turn, message: { role: 'assistant', content: blocks } });
const resultEvent = (callId, text, { isError = false, turn = 1 } = {}) => ev('tool/result', { step: 1, turn, message: { role: 'tool', content: [{ text, type: 'text' }], isError, toolCallId: callId } });

/** 服务替身：真实方法 + 内存归档池；eventsBy 会话 → readSessionEvents 的返回。 */
function service({ events = {}, historyArchiveEnabled = true, archiveFails = false, replyIds = ['turn-1', 'turn-2'] } = {}) {
  const svc = Object.create(OafServerService.prototype);
  svc.ctx = { oafLoader: { agentName: 'E2E Test Agent' } };
  svc.config = { historyArchiveEnabled, historyToolOutputMaxChars: 8000, agentName: 'oaf-dsh-agent' };
  svc.runtimes = new Map();
  svc.pool = memoryPool();
  svc.archive = new SessionMessageStore(archiveFails ? { query: async () => { throw new Error('db down'); } } : svc.pool);
  svc.store = { getSessionUser: async (sid) => ({ session_id: sid, user_id: 'u1', title: 't', model: '', updated_at: new Date(0) }), latestStateTime: async () => null };
  svc.pendingConfirmOf = async () => null;
  svc.loadDirectReturns = async () => [];
  svc.directReturnsOf = async () => {};
  svc.readSessionEvents = async (sid) => events[sid] ?? [];
  svc.eventStore = { findReplyIds: async () => replyIds, finishTurn: async () => {} };
  svc.stops = { consume() {} };
  svc.intent = { clear: async () => {} };
  svc.ctx.sessionPersistence = { settle: async () => {} };
  const order = [];
  svc.lease = { release: () => order.push('release') };
  svc.order = order;
  svc.scheduleMemoryFlush = () => {};
  return svc;
}

const runtime = (svc, sessionId = 's1') => {
  const rt = {
    sessionId, userId: 'u1', threadId: 'gw-0123456789ab', turnId: 'turn-1', turnOpen: true, directReturns: new Map(),
    archiveQueue: [], archiveFlushScheduled: false, callNodes: new Map(), pendingFileIds: [],
    writers: new Set([{ end: () => svc.order.push('end') }]), writeChain: undefined, terminalEmitted: false,
  };
  svc.runtimes.set(sessionId, rt);
  return rt;
};
/** 让排队的归档刷出跑完（合并写入是异步的两条查询）。 */
const tick = async () => { for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const nodeOf = (pool, msgIdPrefix) => JSON.parse(pool.rows.find((r) => r.msg_id.startsWith(msgIdPrefix)).msg_data);

test('回合起始归档：用户消息立即落库（带本轮 reply_id 锚点与上传文件 id）——turn 执行中 history 即可见提问', async () => {
  const svc = service();
  const rt = runtime(svc);
  rt.pendingFileIds = ['f-1'];
  const event = userEvent('[E2E:slow](ha5)');
  await svc.archiveEvent(rt, event);
  assert.equal(svc.pool.rows.length, 1);
  const row = svc.pool.rows[0];
  assert.equal(row.session_id, 's1:gw-0123456789ab', '归档行按对话链路的槽位键 {会话 id}:{会话内部 id} 存（AF Channel 形态）');
  assert.equal(row.role, 'USER');
  assert.equal(row.reply_id, null);
  assert.deepEqual(JSON.parse(row.msg_data), {
    id: row.msg_id, name: 'u1', role: 'USER', content: [{ type: 'text', text: '[E2E:slow](ha5)' }],
    metadata: { agent_turn_reply_id: 'turn-1', file_ids: ['f-1'] },
  });
  assert.deepEqual(rt.pendingFileIds, []);
  // 运行时上下文快照等合成 user 消息不归档；其余事件类型不碰归档
  await svc.archiveEvent(rt, ev('user/message', { role: 'user', source: { kind: 'runtime-context' }, content: [{ text: 'Current runtime context', type: 'text' }] }));
  await svc.archiveEvent(rt, ev('step/start', { step: 1, turn: 1 }));
  assert.equal(svc.pool.rows.length, 1);
  // 已收尾的 turn（不在执行中）：用户消息没有可挂的 reply_id，不带锚点
  rt.turnOpen = false;
  await svc.archiveEvent(rt, userEvent('q'));
  assert.equal('metadata' in JSON.parse(svc.pool.rows[1].msg_data), false);
});

test('助手 / 工具消息进队列异步合并写入；结果落地后回写调用状态；直返收尾消息跟在它的结果节点之后', async () => {
  const svc = service();
  const rt = runtime(svc);
  await svc.archiveEvent(rt, assistantEvent([{ type: 'tool-call', id: 'k1', name: 'echo', arguments: '{"text":"hi"}' }]));
  await svc.archiveEvent(rt, assistantEvent([{ type: 'tool-call', id: 'k2', name: 'mcp__order__render_card', arguments: '{}' }]));
  // 只入队，尚未落库
  assert.equal(svc.pool.rows.length, 0);
  assert.equal(rt.archiveQueue.length, 2);
  assert.deepEqual([...rt.callNodes.keys()], ['k1', 'k2']);
  await svc.archiveEvent(rt, resultEvent('k1', 'echo: hi'));
  assert.equal(rt.archiveQueue.length, 4, '结果节点 + 回写后的调用节点');
  await tick();
  // 同一批里同一节点出现两次（原态 + 回写态）：幂等唯一键合成一行，后者覆盖前者
  assert.equal(svc.pool.rows.length, 3);
  assert.equal(rt.archiveQueue.length, 0);
  // 调用节点：k1 已执行完成 → finished；k2 尚无结果 → pending
  const callNodes = svc.pool.rows.filter((r) => r.role === 'ASSISTANT').map((r) => JSON.parse(r.msg_data));
  assert.deepEqual(callNodes.map((n) => n.content[0].state).sort(), ['finished', 'pending']);
  // 直返：那笔结果是占位文案，原文另成一条收尾消息（带 generate_reason）
  rt.directReturns.set('k2', { lastCallId: 'k2', blocks: [{ type: 'text', text: '卡片原文' }] });
  await svc.archiveEvent(rt, resultEvent('k2', '{"type":"card"}'));
  await svc.flushArchive(rt);
  const tail = svc.pool.rows.slice(-2).map((r) => JSON.parse(r.msg_data));
  assert.equal(tail[0].role, 'TOOL');
  assert.equal(tail[0].content[0].output[0].text, 'Tool call completed. The result has been presented to the user as the final output of this turn.');
  assert.deepEqual(tail[1].content, [{ type: 'text', text: '卡片原文' }]);
  assert.equal(tail[1].metadata.agentscope_generate_reason, 'TOOL_RETURN_DIRECT');
});

test('挂起确认：调用节点回写 ASKING 态与 confirm replyId 锚点；批准执行后 finished，人工拒绝保持 asking', async () => {
  const svc = service();
  const rt = runtime(svc);
  await svc.archiveEvent(rt, assistantEvent([{ type: 'text', text: '需要确认' }, { type: 'tool-call', id: 'k1', name: 'mcp__approval__ask_me', arguments: '{"order_id":"o-1"}' }]));
  svc.markAskingNode(rt, 'k1', 'turn-1');
  await svc.flushArchive(rt);
  let node = nodeOf(svc.pool, '');
  assert.equal(node.content[1].state, 'asking');
  assert.equal(node.metadata[METADATA_CONFIRM_REQUEST_REPLY_ID], 'turn-1');
  // 不存在的调用：无副作用
  svc.markAskingNode(rt, 'nope', 'turn-1');
  assert.equal(rt.archiveQueue.length, 0);
  // 人工拒绝：结果 denied，调用节点保持 asking
  await svc.archiveEvent(rt, resultEvent('k1', 'Error: the user rejected tool use', { isError: true }));
  await svc.flushArchive(rt);
  node = nodeOf(svc.pool, '');
  assert.equal(node.content[1].state, 'asking');
  // 批准后执行：结果 success → finished（锚点保留，history 的恢复段据此开新轮）
  await svc.archiveEvent(rt, resultEvent('k1', 'done'));
  await svc.flushArchive(rt);
  node = nodeOf(svc.pool, '');
  assert.equal(node.content[1].state, 'finished');
  assert.equal(node.metadata[METADATA_CONFIRM_REQUEST_REPLY_ID], 'turn-1');
});

/** 一轮工具对话的事件：提问 → 调用 → 结果 → 收尾。 */
const turnEvents = (turn, question) => [
  userEvent(question),
  assistantEvent([{ type: 'tool-call', id: `k${turn}`, name: 'echo', arguments: '{}' }], turn),
  resultEvent(`k${turn}`, `echo: ${question}`, { turn }),
  assistantEvent([{ type: 'text', text: `回答 ${question}` }], turn),
];

test('history 合并视图：归档后全部 origin=archive，reply_id = 本轮真实的 turn id；按 beforeId 游标翻页', async () => {
  const events = [...turnEvents(1, '第一问'), ...turnEvents(2, '第二问')];
  const svc = service({ events: { s1: events }, replyIds: [] });
  const rt = runtime(svc);
  rt.turnId = 'real-turn-1';
  rt.pendingFileIds = [];
  await svc.archiveEvent(rt, events[0]);
  for (const e of events.slice(1, 4)) await svc.archiveEvent(rt, e);
  rt.turnId = 'real-turn-2';
  await svc.archiveEvent(rt, events[4]);
  for (const e of events.slice(5, 8)) await svc.archiveEvent(rt, e);
  await svc.flushArchive(rt);
  assert.equal(svc.pool.rows.length, 8); // 2 × (user + assistant + TOOL + assistant)

  const full = await svc.buildHistory('s1');
  assert.equal(full.hasMore, false);
  assert.equal(full.nextBeforeId, null);
  assert.deepEqual(full.messages.map((m) => [m.role, m.origin, m.reply_id]), [
    ['user', 'archive', undefined], ['assistant', 'archive', 'real-turn-1'], ['assistant', 'archive', 'real-turn-1'],
    ['user', 'archive', undefined], ['assistant', 'archive', 'real-turn-2'], ['assistant', 'archive', 'real-turn-2'],
  ]);
  assert.equal(full.messages[0].created_at, undefined, '普通消息不带 created_at（仅分隔条合成项带）');
  // 翻页：归档行里也有 TOOL 消息（不产出行，但占页位）——limit=3 的首页 = 最新 3 条归档行
  // （助手调用消息 + TOOL 结果 + 收尾消息），游标 = 本页最旧归档行 id
  assert.deepEqual(svc.pool.rows.map((r) => r.role), ['USER', 'ASSISTANT', 'TOOL', 'ASSISTANT', 'USER', 'ASSISTANT', 'TOOL', 'ASSISTANT']);
  const page1 = await svc.buildHistory('s1', { limit: 3 });
  assert.deepEqual(page1.messages.map((m) => [m.content, m.tool_calls?.[0]?.state ?? null]), [['', 'success'], ['回答 第二问', null]]);
  assert.equal(page1.hasMore, true);
  assert.equal(page1.nextBeforeId, svc.pool.rows[5].id);
  // 恰好落在 TOOL 行的页是空页，游标照常前移（与 AF 同口径）
  const toolOnly = await svc.buildHistory('s1', { limit: 1, beforeId: svc.pool.rows[6].id + 1 });
  assert.deepEqual(toolOnly.messages, []);
  assert.equal(toolOnly.hasMore, true);
  assert.equal(toolOnly.nextBeforeId, svc.pool.rows[6].id);
  const page2 = await svc.buildHistory('s1', { limit: 3, beforeId: page1.nextBeforeId });
  assert.deepEqual(page2.messages.map((m) => [m.content, m.tool_calls?.[0]?.state ?? null]), [['回答 第一问', null], ['第二问', null]]);
  assert.equal(page2.hasMore, true);
  assert.equal(page2.nextBeforeId, svc.pool.rows[2].id);
  const page3 = await svc.buildHistory('s1', { limit: 3, beforeId: page2.nextBeforeId });
  // 工具结果的配对是页内的：页边界落在助手消息与它的 TOOL 行之间时，该调用只剩 tool_use 自身的调用状态
  // （finished，无 output）——与 AF 同口径
  assert.deepEqual(page3.messages.map((m) => [m.content, m.tool_calls?.[0]?.state ?? null]), [['第一问', null], ['', 'finished']]);
  assert.equal('output' in page3.messages[1].tool_calls[0], false);
  assert.equal(page3.hasMore, false);
  assert.equal(page3.nextBeforeId, null);
  // 未归档的在途节点以 state 尾部合入首页
  const fresh = service({ events: { s1: events } });
  runtime(fresh);
  const live = await fresh.buildHistory('s1', { limit: 2 });
  assert.equal(live.messages.length, 6, '没有归档行：全部节点以 state 尾部合入首页');
  assert.ok(live.messages.every((m) => m.origin === 'state'));
  assert.equal(live.hasMore, false, '没有归档行：hasMore=false（小会话在默认 200 条内）');

  // includeArchived=false：仅当前节点，不带 origin、不分页；reply_id 走 Redis 顺序兜底
  const stateOnly = await svc.buildHistory('s1', { includeArchived: false });
  assert.equal(stateOnly.messages.length, 6);
  for (const m of stateOnly.messages) assert.equal('origin' in m, false);
  assert.equal(stateOnly.hasMore, false);
  assert.equal(stateOnly.nextBeforeId, null);
  // 开关关闭（AGENT_HISTORY_ARCHIVE_ENABLED=false）：同上，且不读归档
  const off = service({ events: { s1: events }, historyArchiveEnabled: false });
  runtime(off);
  assert.equal((await off.buildHistory('s1')).messages.length, 6);
  assert.equal(off.pool.calls.length, 0);
  // 归档存储故障（连接池抛错）：存储层 fail-soft 返回空行 → 合并视图退化为全部 state 尾部（AF 生产路径同款）
  const broken = service({ events: { s1: events }, archiveFails: true });
  runtime(broken);
  const degraded = await broken.buildHistory('s1');
  assert.equal(degraded.messages.length, 6);
  assert.ok(degraded.messages.every((m) => m.origin === 'state'));
  assert.equal(degraded.hasMore, false);
  // 归档查询整体抛出异常：fail-soft 降级为仅当前节点（不带 origin）
  const thrown = service({ events: { s1: events } });
  runtime(thrown);
  thrown.archive.findPage = async () => { throw new Error('db down'); };
  const fallback = await thrown.buildHistory('s1');
  assert.equal(fallback.messages.length, 6);
  for (const m of fallback.messages) assert.equal('origin' in m, false);
  assert.equal(fallback.hasMore, false);
  assert.equal(fallback.nextBeforeId, null);
});

test('turn 收尾：先刷完会话消息轨再放锁、再关流', async () => {
  const svc = service();
  const rt = runtime(svc);
  rt.turnOpen = true;
  rt.callNodes.set('k', {});
  await svc.archiveEvent(rt, assistantEvent([{ type: 'text', text: '收尾' }]));
  await svc.endTurn(rt);
  assert.equal(svc.pool.rows.length, 1);
  assert.equal(rt.callNodes.size, 0);
  assert.deepEqual(svc.order, ['release', 'end']);
});

test('回合失败留痕：⚠️ 本次执行失败：<遮掩后的原因，至多 500 字>，msg_id = __turn_error__:{turnId}；重复收尾幂等', async () => {
  const original = console.warn;
  console.warn = () => {};
  try {
    const svc = service({ events: { s1: [userEvent('q')], s2: [userEvent('q')] } });
    const rt = runtime(svc);
    await svc.onAgentError('s1', new Error(`Retries exhausted: 2/2 password=abcdefghijklmnop ${'x'.repeat(600)}`));
    const row = svc.pool.rows[0];
    assert.equal(row.session_id, 's1', '失败留痕用调用方的会话键（等值谓词直接命中）');
    assert.equal(row.msg_id, '__turn_error__:turn-1');
    assert.equal(row.role, 'ASSISTANT');
    const node = JSON.parse(row.msg_data);
    assert.equal(node.name, '__turn_error__');
    // 截断的是遮掩后的原因（至多 500 字），前缀另算
    assert.equal(node.content[0].text, `⚠️ 本次执行失败：${`Retries exhausted: 2/2 password=••••••（已遮掩） ${'x'.repeat(600)}`.slice(0, 500)}`);
    assert.equal(node.content[0].text.length, '⚠️ 本次执行失败：'.length + 500);
    // 刷新后 history 可见失败原因（非孤儿提问），恰一条
    const view = await svc.buildHistory('s1');
    const marked = view.messages.filter((m) => m.role === 'assistant' && m.content.includes('本次执行失败'));
    assert.equal(marked.length, 1);
    assert.equal(marked[0].name, '__turn_error__');
    // 流已以 error 终态收尾：同一 turn 再报错不重复留痕
    await svc.onAgentError('s1', new Error('again'));
    assert.equal(svc.pool.rows.length, 1);
    // 非字符串错误：取 String(error)
    runtime(svc, 's2');
    await svc.onAgentError('s2', 'boom');
    assert.equal(JSON.parse(svc.pool.rows[1].msg_data).content[0].text, '⚠️ 本次执行失败：boom');
  } finally {
    console.warn = original;
  }
});

test('存量会话补档：归档轨为空而事件日志已有对话时补写全部节点；已有归档行则不动', async () => {
  const events = turnEvents(1, '旧问');
  const fresh = service({ events: { s1: events } });
  const rt = runtime(fresh);
  await fresh.backfillArchive(rt);
  assert.equal(fresh.pool.rows.length, 4);
  assert.ok(fresh.pool.rows.every((r) => r.session_id === 's1:gw-0123456789ab'));
  // 补档的节点没有归属锚点：reply_id 走 Redis 顺序兜底
  const view = await fresh.buildHistory('s1');
  assert.equal(view.messages[1].reply_id, 'turn-1');
  assert.ok(view.messages.every((m) => m.origin === 'archive'));
  const kept = service({ events: { s1: events } });
  const rt2 = runtime(kept);
  await kept.pool.query('INSERT INTO session_message (a) VALUES (?)', []);
  kept.pool.rows.push({ id: 1, session_id: 's1:gw-0123456789ab', msg_id: 'm', kind: 'message', role: 'USER', reply_id: null, trace_id: null, msg_data: '{}' });
  await kept.backfillArchive(rt2);
  assert.equal(kept.pool.rows.length, 1);
  // 没有事件日志：不写
  const empty = service();
  await empty.backfillArchive(runtime(empty));
  assert.equal(empty.pool.rows.length, 0);
});

/** 最小响应对象：接住 sendJson 的 writeHead / end。 */
const response = () => {
  const r = { status: 0, body: null, writeHead(status, headers) { this.status = status; this.headers = headers; }, end(chunk) { this.body = JSON.parse(chunk); } };
  return r;
};

test('GET /threads/{sid}/history：includeArchived / limit / beforeId 参数与响应键序；类型不合法落 500 internal_error（Spring 无专门处理）', async () => {
  const events = [...turnEvents(1, '第一问'), ...turnEvents(2, '第二问')];
  const svc = service({ events: { s1: events } });
  const rt = runtime(svc);
  for (const e of events) await svc.archiveEvent(rt, e);
  await svc.flushArchive(rt);
  svc.ownedBy = async () => true;
  svc.contextViewOf = async () => [];
  svc.filesOf = async () => [];
  const get = async (url, method = 'handleHistory') => {
    const r = response();
    await svc[method]({ url }, r, 's1');
    return r;
  };

  const full = await get('/threads/s1/history');
  assert.equal(full.status, 200);
  assert.equal(full.headers['Content-Type'], 'application/json');
  assert.deepEqual(Object.keys(full.body), ['session_id', 'pendingConfirm', 'files', 'hasMore', 'nextBeforeId', 'context', 'messages']);
  assert.equal(full.body.messages.length, 6);
  assert.equal(full.body.hasMore, false);
  // state-only 视图忽略 limit、恒 hasMore=false；布尔参数认 Spring 词表（off）
  const off = await get('/threads/s1/history?includeArchived=OFF&limit=1');
  assert.equal(off.body.messages.length, 6);
  assert.equal(off.body.hasMore, false);
  assert.equal(off.body.nextBeforeId, null);
  for (const m of off.body.messages) assert.equal('origin' in m, false);
  // limit<=0 不分页
  assert.equal((await get('/threads/s1/history?limit=0')).body.hasMore, false);
  // 游标翻页：首页 = 最新 3 条归档行；深翻页只走归档行
  const page1 = await get('/threads/s1/history?limit=3');
  assert.equal(page1.body.hasMore, true);
  assert.equal(typeof page1.body.nextBeforeId, 'number');
  const page2 = await get(`/threads/s1/history?limit=3&beforeId=${page1.body.nextBeforeId}`);
  assert.equal(page2.body.hasMore, true);
  assert.ok(page2.body.nextBeforeId < page1.body.nextBeforeId, '游标严格递减');
  // 参数类型不合法：Spring 的类型不匹配没有专门的 @ExceptionHandler → 兜底 500 internal_error。
  // AF 实测：基本类型（boolean includeArchived / int limit）仅空白也是类型不匹配；包装类型 Long 仅空白为 null；数字认 0x 十六进制
  for (const url of ['/threads/s1/history?limit=abc', '/threads/s1/history?limit=1.5', '/threads/s1/history?limit=2147483648', '/threads/s1/history?limit=+',
    '/threads/s1/history?beforeId=x', '/threads/s1/history?beforeId=9223372036854775808', '/threads/s1/history?includeArchived=maybe', '/threads/s1/history?includeArchived=+']) {
    await assert.rejects(get(url), TypeError, url);
  }
  // 空串取默认值；Long 仅空白为 null（等价不分页）；限 2 条
  for (const url of ['/threads/s1/history?limit=&includeArchived=&beforeId=', '/threads/s1/history?beforeId=+', '/threads/s1/history?beforeId=%20%09']) {
    assert.deepEqual((await get(url)).body.messages.length, 6, url);
  }
  // 页面按归档行计（TOOL 行占槽位但不出独立 DTO，结果折叠进助手的 tool_calls）：limit 3 / 4 各出 2 / 3 条
  assert.equal((await get('/threads/s1/history?limit=+%203')).body.messages.length, 2);
  assert.equal((await get('/threads/s1/history?limit=0x4&includeArchived=%20YES%20')).body.messages.length, 3);
  assert.deepEqual(toHttpError(new TypeError('type mismatch')).body(), { error: 'internal_error', message: '服务器内部错误，请稍后重试' });
  // 详情：会话元信息 + 固定首页合并视图（翻页走 /history 的 beforeId）
  const detail = await get('/threads/s1', 'handleThreadDetail');
  assert.equal(detail.status, 200);
  assert.deepEqual(Object.keys(detail.body), ['session_id', 'user_id', 'model', 'updated_at', 'pendingConfirm', 'files', 'hasMore', 'nextBeforeId', 'context', 'messages']);
  assert.equal(detail.body.user_id, 'u1');
  assert.equal(detail.body.messages.length, 6);
  assert.equal(detail.body.hasMore, false);
  // 非归属：404 thread_not_found（不泄露存在性）
  svc.ownedBy = async () => false;
  await assert.rejects(get('/threads/s1/history'), (err) => err.status === 404 && err.error === 'thread_not_found');
});
