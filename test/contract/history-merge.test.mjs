/**
 * GET /threads/{sid}/history 的归档合并视图——AF `ThreadController#loadMessagesMerged` / `postProcessMerged` /
 * `fillReplyIds` 的对位（纯函数 history-view.js）。
 *
 * 用例逐条移植自 AF 的 `ThreadControllerHistoryMergeTest`（同一批夹具：归档行 m1 / 压缩摘要 m2 / m3，
 * state 里 m3 已归档应跳过、m4 是未归档尾部）；另按上游 e2e HA1 / HA2 / HA3 的断言钉 dsh 节点的
 * 分页遍历（HA3 的直插库部分由 session_message 同构表承接，语义在此保住）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_HISTORY_LIMIT, buildHistoryView, mergeHistory, stateOnlyView,
} from '../../packages/oaf-server/lib/history-view.js';
import { historyNodes } from '../../packages/oaf-server/lib/history-nodes.js';

/** 2026-09-27 10:00:00（UTC）→ 显示时区 +08:00 的 18:00 */
const TS = '2026-09-27 10:00:00.000';
const MSG_M1 = JSON.stringify({ id: 'm1', role: 'USER', content: [{ type: 'text', text: 'hello' }] });
const MSG_M2_SUMMARY = JSON.stringify({ id: 'm2', name: '__compaction_summary__', role: 'USER', content: [{ type: 'text', text: 'summary text' }] });
const MSG_M3 = JSON.stringify({ id: 'm3', role: 'ASSISTANT', content: [{ type: 'text', text: 'hi' }] });
/** state：m3 已归档（应被跳过）+ m4 未归档尾部（应合入基底末尾） */
const STATE_NODES = [
  { id: 'm3', role: 'ASSISTANT', content: [{ type: 'text', text: 'hi' }] },
  { id: 'm4', role: 'USER', content: [{ type: 'text', text: 'tail' }] },
];
const row = (id, msgId, kind, role, replyId, msgJson, extra = {}) => (
  { id, msg_id: msgId, kind, role, reply_id: replyId, trace_id: null, msg_data: msgJson, created_at: TS, ...extra }
);
const ARCHIVE = () => [
  row(1, 'm1', 'message', 'USER', null, MSG_M1),
  row(2, 'm2', 'compaction_summary', 'USER', null, MSG_M2_SUMMARY),
  row(3, 'm3', 'message', 'ASSISTANT', null, MSG_M3),
];
const nodesOf = (list) => list.map((n) => JSON.parse(n));
const history = ({ rows = ARCHIVE(), allArchivedIds = rows.map((r) => r.msg_id), stateNodes = STATE_NODES, replyIds = ['r-turn-1'], beforeId = null, limit = DEFAULT_HISTORY_LIMIT } = {}) => (
  mergeHistory({ rows, allArchivedIds: new Set(allArchivedIds), stateNodes, replyIds, beforeId, limit })
);
const contents = (messages) => messages.map((m) => m.content);

test('合并视图：归档行按 id 升序为时间线基底 + 压缩分隔条 + state 尾部合入基底末尾', () => {
  const { messages, hasMore, nextBeforeId } = history();
  assert.equal(messages.length, 4);
  // 归档行按 id 升序为基底
  assert.deepEqual(messages.map((m) => m.role), ['user', 'compaction', 'assistant', 'user']);
  assert.equal(messages[0].content, 'hello');
  assert.equal(messages[0].origin, 'archive');
  assert.equal('reply_id' in messages[0], false); // 仅 assistant 携带
  // 摘要消息 → 压缩分隔条合成项（不是普通消息，不标 origin）
  assert.deepEqual(messages[1], {
    role: 'compaction', type: 'compaction_summary', content: 'summary text', msg_id: 'm2', created_at: '2026-09-27T18:00:00+08:00',
  });
  // m3 归档行权威（state 中同 id 节点被全会话归档集跳过）
  assert.equal(messages[2].content, 'hi');
  assert.equal(messages[2].origin, 'archive');
  assert.equal(messages[2].reply_id, 'r-turn-1');
  // m4 未归档尾部合入基底末尾
  assert.equal(messages[3].content, 'tail');
  assert.equal(messages[3].origin, 'state');
  assert.equal('reply_id' in messages[3], false);
  assert.equal(hasMore, false);
  assert.equal(nextBeforeId, null);
});

test('压缩前的 tool_use / tool_result 由归档轨补齐时，合并视图渲染出配对完整的 tool_calls', () => {
  const { messages } = history({
    rows: [
      row(1, 'm1', 'message', 'USER', null, JSON.stringify({ id: 'm1', role: 'USER', content: [{ type: 'text', text: '生成PPT' }] })),
      row(2, 'm2', 'message', 'ASSISTANT', null, JSON.stringify({
        id: 'm2', role: 'ASSISTANT', content: [
          { type: 'tool_use', id: 'call-1', name: 'execute', input: { command: 'ls' }, state: 'finished' },
        ],
      })),
      row(3, 'm3', 'message', 'TOOL', null, JSON.stringify({
        id: 'm3', role: 'TOOL', name: 'execute', content: [
          { type: 'tool_result', id: 'call-1', name: 'execute', output: [{ type: 'text', text: 'file1\nfile2' }], state: 'success' },
        ],
      })),
    ],
    // state：压缩后窗口（摘要 + 尾部），m1/m2/m3 只存在于归档轨
    stateNodes: nodesOf([
      JSON.stringify({ id: 'm9', name: '__compaction_summary__', role: 'USER', content: [{ type: 'text', text: 'summary' }] }),
      JSON.stringify({ id: 'm4', role: 'ASSISTANT', content: [{ type: 'text', text: 'tail' }] }),
    ]),
    allArchivedIds: ['m1', 'm2', 'm3', 'm9'],
    replyIds: [],
  });
  const withCalls = messages.filter((m) => m.role === 'assistant' && m.tool_calls);
  assert.equal(withCalls.length, 1);
  assert.deepEqual(withCalls[0].tool_calls, [
    { id: 'call-1', name: 'execute', input: { command: 'ls' }, summary: '执行 ls', state: 'success', output: 'file1\nfile2' },
  ]);
});

test('trace_id 仅归档行携带：state-only 尾部消息不写键', () => {
  const { messages } = history({
    rows: [
      row(1, 'm1', 'message', 'USER', null, MSG_M1, { trace_id: 'trace-user-turn' }),
      row(2, 'm3', 'message', 'ASSISTANT', null, MSG_M3, { trace_id: 'trace-assistant-turn' }),
    ],
    allArchivedIds: ['m1', 'm3'],
  });
  // 归档行携带 trace_id（issue #205：消息 ↔ Jaeger 入口）
  assert.equal(messages[0].trace_id, 'trace-user-turn');
  assert.equal(messages[1].trace_id, 'trace-assistant-turn');
  assert.equal('trace_id' in messages[2], false);
});

test('分页：limit + 1 条里最旧的一条属于下一页；首页合入 state 独有尾部，hasMore / nextBeforeId 指向本页最旧归档行', () => {
  // limit=2 → findPage 取 limit+1=3 条
  const { messages, hasMore, nextBeforeId } = history({ limit: 2 });
  assert.deepEqual(contents(messages), ['summary text', 'hi', 'tail']);
  assert.equal(hasMore, true);
  assert.equal(nextBeforeId, 2);
  // 恰好一页：不多出 hasMore
  const exact = history({ limit: 3 });
  assert.equal(exact.hasMore, false);
  assert.equal(exact.nextBeforeId, null);
  // limit<=0 不分页
  const all = history({ limit: 0 });
  assert.equal(all.messages.length, 4);
  assert.equal(all.hasMore, false);
});

test('深翻页只走归档行：不再合入 state 独有消息（避免跨页重复），也不需要全会话归档集', () => {
  // 全会话归档集由调用方只在首页查询（beforeId 非 null 不查）：这里不传，取缺省空集
  const { messages, hasMore, nextBeforeId } = mergeHistory({
    rows: [row(1, 'm1', 'message', 'USER', 'r1', MSG_M1)], stateNodes: STATE_NODES, replyIds: null, beforeId: 2, limit: DEFAULT_HISTORY_LIMIT,
  });
  assert.deepEqual(contents(messages), ['hello']);
  assert.equal(hasMore, false);
  assert.equal(nextBeforeId, null);
});

test('includeArchived=false：退回仅 state 的现状行为，不分页、不带 origin；压缩摘要同样渲染为分隔条', () => {
  const view = stateOnlyView(STATE_NODES, { replyIds: ['r-turn-1'] });
  assert.deepEqual(contents(view.messages), ['hi', 'tail']);
  for (const m of view.messages) assert.equal('origin' in m, false);
  assert.equal(view.hasMore, false);
  assert.equal(view.nextBeforeId, null);

  const divider = stateOnlyView(nodesOf([
    JSON.stringify({ id: 'm1', name: '__compaction_summary__', role: 'USER', content: [{ type: 'text', text: 'summary text' }] }),
    JSON.stringify({ id: 'm2', role: 'ASSISTANT', content: [{ type: 'text', text: 'hi' }] }),
  ]));
  assert.deepEqual(divider.messages[0], { role: 'compaction', type: 'compaction_summary', content: 'summary text', msg_id: 'm1' });
  assert.equal(divider.messages[1].role, 'assistant');
});

test('存量会话（无归档行）：消息来自 state、origin=state、reply_id 走既有顺序猜测兜底', () => {
  const stateNodes = nodesOf([
    JSON.stringify({ id: 'm1', role: 'USER', content: [{ type: 'text', text: 'hello' }] }),
    JSON.stringify({ id: 'm2', role: 'ASSISTANT', content: [{ type: 'text', text: 'hi' }] }),
  ]);
  const { messages, hasMore } = history({ rows: [], allArchivedIds: [], stateNodes, replyIds: ['r1', 'r2'] });
  assert.equal(messages.length, 2);
  assert.deepEqual(messages.map((m) => m.origin), ['state', 'state']);
  assert.equal(messages[1].reply_id, 'r1');
  assert.equal(hasMore, false);
});

test('reply_id 按轮归属：一轮的多条 assistant 共享 r1，下一轮才是 r2', () => {
  const stateNodes = nodesOf([
    JSON.stringify({ id: 'u1', role: 'USER', content: [{ type: 'text', text: 'q1' }] }),
    JSON.stringify({ id: 'a1', role: 'ASSISTANT', content: [{ type: 'text', text: 'step1' }] }),
    JSON.stringify({ id: 'a2', role: 'ASSISTANT', content: [{ type: 'text', text: 'step2' }] }),
    JSON.stringify({ id: 'u2', role: 'USER', content: [{ type: 'text', text: 'q2' }] }),
    JSON.stringify({ id: 'a3', role: 'ASSISTANT', content: [{ type: 'text', text: 'answer2' }] }),
  ]);
  const { messages } = history({ rows: [], allArchivedIds: [], stateNodes, replyIds: ['r1', 'r2'] });
  assert.equal(messages[1].reply_id, 'r1');
  assert.equal(messages[2].reply_id, 'r1');
  assert.equal(messages[4].reply_id, 'r2');
});

test('Redis 事件索引过期（replyIds 为空）时，写入侧 user 消息 metadata 的锚点仍能把同轮 assistant 收敛到正确 reply_id；锚点不外泄', () => {
  const stateNodes = nodesOf([
    JSON.stringify({ id: 'u1', role: 'USER', metadata: { agent_turn_reply_id: 'r-anchor' }, content: [{ type: 'text', text: 'q1' }] }),
    JSON.stringify({ id: 'a1', role: 'ASSISTANT', content: [{ type: 'text', text: 'ok' }] }),
  ]);
  const { messages } = history({ rows: [], allArchivedIds: [], stateNodes, replyIds: [] });
  assert.equal(messages[1].reply_id, 'r-anchor');
  assert.equal('turn_reply_id' in messages[0], false);
  // 读不到索引（null）同样只靠锚点
  const blind = history({ rows: [], allArchivedIds: [], stateNodes, replyIds: null });
  assert.equal(blind.messages[1].reply_id, 'r-anchor');
});

test('仅 compaction 分隔条的段不是一轮：不占用 reply id，后续 real turn 的 id 不前移', () => {
  const stateNodes = nodesOf([
    JSON.stringify({ id: 'm1', name: '__compaction_summary__', role: 'USER', content: [{ type: 'text', text: 'summary' }] }),
    JSON.stringify({ id: 'u1', role: 'USER', content: [{ type: 'text', text: 'q1' }] }),
    JSON.stringify({ id: 'a1', role: 'ASSISTANT', content: [{ type: 'text', text: 'a1' }] }),
  ]);
  const { messages } = history({ rows: [], allArchivedIds: [], stateNodes, replyIds: ['r1'] });
  assert.equal(messages[0].role, 'compaction');
  assert.equal(messages[2].reply_id, 'r1');
});

test('HITL 恢复段：ASKING assistant 之后切段，恢复段正文归到下一个 reply_id', () => {
  const stateNodes = nodesOf([
    JSON.stringify({ id: 'u1', role: 'USER', content: [{ type: 'text', text: 'q1' }] }),
    JSON.stringify({ id: 'a1', role: 'ASSISTANT', metadata: { agentscope_confirm_request_reply_id: 'r-ask' }, content: [{ type: 'text', text: '请确认' }] }),
    JSON.stringify({ id: 'a2', role: 'ASSISTANT', content: [{ type: 'text', text: '已执行' }] }),
  ]);
  const { messages } = history({ rows: [], allArchivedIds: [], stateNodes, replyIds: ['r-ask', 'r-resume'] });
  assert.equal(messages[1].reply_id, 'r-ask');
  assert.equal(messages[2].reply_id, 'r-resume');
  assert.equal('turn_reply_id' in messages[1], false);
});

// ── dsh 节点：上游 e2e HA1 / HA2 / HA3 的断言 ──

let SEQ = 0;
const ev = (type, data, turn = 1) => ({ type, seq: SEQ++, time: 0, turn, data });
const user = (text, turn = 1) => ev('user/message', { content: [{ type: 'text', text }] }, turn);
const says = (text, turn = 1) => ev('assistant/message', { message: { content: [{ type: 'text', text }] } }, turn);
const calls = (id, name, args, turn = 1) => ev('assistant/message', { message: { content: [{ type: 'tool-call', id, name, arguments: args }] } }, turn);
const result = (id, text, turn = 1) => ev('tool/result', { message: { toolCallId: id, content: [{ type: 'text', text }] } }, turn);
/** 两轮问答 + 第三轮在途：6 个节点，前 4 个已归档（自增 id 与事件序同向） */
const EVENTS = () => [
  user('第一问'), calls('k1', 'echo', '{"text":"hi"}'), result('k1', 'echo: hi'), says('第一答'),
  user('第二问', 2), says('第二答', 2),
  user('第三问', 3), calls('k2', 'echo', '{}', 3), ev('tool/call', { callId: 'k2', name: 'echo', arguments: '{}' }, 3),
];
const OPTS = { sessionId: 'gw-0123456789ab', userName: 'u', agentName: 'a' };
const archivedOf = (nodes, count = nodes.length) => nodes.slice(0, count).map((node, i) => (
  { id: i + 1, msg_id: node.id, reply_id: null, trace_id: null, msg_data: node }
));

test('HA1：未压缩会话全部 origin=archive、msg_id 不重复；state-only 视图同序同文且不带 origin', () => {
  SEQ = 0;
  const nodes = historyNodes(EVENTS(), OPTS);
  const rows = archivedOf(nodes);
  const merged = mergeHistory({ rows, allArchivedIds: new Set(rows.map((r) => r.msg_id)), stateNodes: nodes, replyIds: ['r1', 'r2', 'r3'] });
  assert.equal(merged.hasMore, false);
  assert.equal(merged.nextBeforeId, null);
  const ids = merged.messages.map((m) => m.msg_id);
  assert.equal(new Set(ids).size, ids.length, '合并视图 msg_id 不得重复');
  for (const m of merged.messages) assert.equal(m.origin, 'archive');
  const userTexts = (ms) => ms.filter((m) => m.role === 'user').map((m) => m.content);
  assert.deepEqual(userTexts(merged.messages), ['第一问', '第二问', '第三问']);
  // 同轮的多条 assistant（工具调用消息 + 收尾消息）共享一个 reply_id；TOOL 消息不成行
  assert.deepEqual(merged.messages.map((m) => [m.role, m.content.slice(0, 3), m.reply_id]), [
    ['user', '第一问', undefined],
    ['assistant', '', 'r1'],
    ['assistant', '第一答', 'r1'],
    ['user', '第二问', undefined],
    ['assistant', '第二答', 'r2'],
    ['user', '第三问', undefined],
    ['assistant', '', 'r3'],
  ]);
  // includeArchived=false：恒 hasMore=false，仅 state 的消息不带 origin
  const stateOnly = stateOnlyView(nodes, { replyIds: ['r1', 'r2', 'r3'] });
  assert.equal(stateOnly.hasMore, false);
  assert.deepEqual(userTexts(stateOnly.messages), userTexts(merged.messages));
  for (const m of stateOnly.messages) assert.equal('origin' in m, false);
  // 与便捷入口（全部视为已归档）逐字段一致
  SEQ = 0;
  const plain = buildHistoryView(EVENTS(), { ...OPTS, replyIds: ['r1', 'r2', 'r3'] });
  const { origin, trace_id, ...first } = merged.messages[0];
  const { origin: o2, ...firstPlain } = plain[0];
  assert.deepEqual(first, firstPlain);
});

const PLAIN_EVENTS = () => [user('第一问'), says('第一答'), user('第二问', 2), says('第二答', 2), user('第三问', 3), says('第三答', 3)];
/** 库侧取数：id < beforeId 中最新的 limit + 1 条归档行（升序） */
const pageOf = (rows, { beforeId = null, limit = DEFAULT_HISTORY_LIMIT, stateNodes = [], allArchivedIds = new Set(), replyIds = null } = {}) => mergeHistory({
  rows: rows.filter((r) => beforeId == null || r.id < beforeId).slice(-(limit + 1)).map((r) => ({ ...r })),
  allArchivedIds, stateNodes, replyIds, beforeId, limit,
});

test('HA2：beforeId 游标全量遍历——不丢页、不重复、末页收敛，游标严格递减', () => {
  SEQ = 0;
  const nodes = historyNodes(PLAIN_EVENTS(), OPTS);
  const rows = archivedOf(nodes);
  const all = new Set(rows.map((r) => r.msg_id));
  const page = (beforeId = null) => pageOf(rows, { beforeId, limit: 1, allArchivedIds: all, stateNodes: nodes });
  const full = pageOf(rows, { allArchivedIds: all, stateNodes: nodes });
  assert.equal(full.hasMore, false); // 小会话在默认 200 条内，首页即全量
  const fullIds = full.messages.map((m) => m.msg_id);
  assert.equal(fullIds.length, nodes.length);
  // limit=1 逐页向回翻（游标 = 本页最旧归档行 id），直到末页
  const pageIds = [];
  let cursor = null;
  for (let i = 0; i < 50; i += 1) {
    const cur = page(cursor);
    assert.ok(cur.messages.length >= 1, `第 ${i + 1} 页不得为空`);
    for (const m of cur.messages) pageIds.push(m.msg_id);
    if (!cur.hasMore) {
      assert.equal(cur.nextBeforeId ?? null, null, '末页不得再给游标');
      break;
    }
    assert.equal(typeof cur.nextBeforeId, 'number');
    const next = Number(cur.nextBeforeId);
    if (cursor !== null) assert.ok(next < cursor, '游标必须严格递减');
    cursor = next;
  }
  assert.equal(pageIds.length, fullIds.length);
  assert.deepEqual(new Set(pageIds), new Set(fullIds));
  // state-only 视图忽略 limit：恒 hasMore=false
  assert.equal(stateOnlyView(nodes).hasMore, false);
});

test('工具轮的归档里有 TOOL 消息行：翻页落在该行时是空页（不产出展示消息），游标照常前移——与 AF 同口径', () => {
  SEQ = 0;
  const nodes = historyNodes(EVENTS(), OPTS);
  const rows = archivedOf(nodes);
  assert.equal(rows[2].msg_data.role, 'TOOL');
  const page = pageOf(rows, { beforeId: rows[2].id + 1, limit: 1 });
  assert.deepEqual(page.messages, []);
  assert.equal(page.hasMore, true);
  assert.equal(page.nextBeforeId, rows[2].id);
  // 首页（beforeId=null）：未归档的在途节点以 state 尾部合入，归档行逐条在基底上
  const first = pageOf(rows.slice(0, 4), { allArchivedIds: new Set(rows.slice(0, 4).map((r) => r.msg_id)), stateNodes: nodes });
  assert.deepEqual(first.messages.map((m) => [m.content.slice(0, 3), m.origin]), [
    ['第一问', 'archive'], ['', 'archive'], ['第一答', 'archive'], ['第二问', 'state'], ['第二答', 'state'], ['第三问', 'state'], ['', 'state'],
  ]);
  assert.equal(first.hasMore, false);
});

test('HA3 同款：归档基底 + 摘要分隔条 + 未归档尾部；翻页首页 = 最新 2 条归档 + state 尾部，深翻页只走归档行', () => {
  SEQ = 0;
  const nodes = historyNodes(EVENTS(), OPTS);
  // 归档只有 3 行：压缩前用户消息 + 压缩摘要（SDK 落库形态：role=USER + name=__compaction_summary__）+ 压缩前助手回复；
  // 其余节点是未归档尾部
  const summaryId = '__compaction_summary__:mark';
  const rows = [
    { ...archivedOf(nodes)[0], created_at: TS },
    {
      id: 2, kind: 'compaction_summary', msg_id: summaryId, reply_id: null, trace_id: null, created_at: TS,
      msg_data: JSON.stringify({ id: summaryId, name: '__compaction_summary__', role: 'USER', content: [{ type: 'text', text: '压缩摘要-mark' }] }),
    },
    { ...archivedOf(nodes)[3], id: 3, created_at: TS },
  ];
  const all = new Set(rows.map((r) => r.msg_id));
  const page = (beforeId = null, limit = DEFAULT_HISTORY_LIMIT) => pageOf(rows, { beforeId, limit, allArchivedIds: all, stateNodes: nodes });

  // 首页合并视图：归档基底升序 + 摘要分隔条 + state 尾部合入基底末尾
  const full = page();
  const msgs = full.messages;
  const m1i = msgs.findIndex((m) => m.content === '第一问');
  const sum = msgs.find((m) => m.msg_id === summaryId);
  const m3i = msgs.findIndex((m) => m.content === '第一答');
  assert.ok(m1i >= 0 && m3i >= 0 && sum);
  assert.ok(m1i < msgs.indexOf(sum) && msgs.indexOf(sum) < m3i, '归档行按 id 升序为时间线基底');
  assert.equal(sum.role, 'compaction');
  assert.equal(sum.type, 'compaction_summary');
  assert.equal(sum.content, '压缩摘要-mark');
  assert.equal(sum.created_at, '2026-09-27T18:00:00+08:00');
  assert.equal('origin' in sum, false, '分隔条合成项不标 origin');
  assert.equal(msgs[m1i].origin, 'archive');
  assert.equal(msgs[m3i].origin, 'archive');
  // 未归档尾部必须以 origin=state 合入基底末尾
  const tail = msgs.find((m) => m.origin === 'state' && m.content === '第二问');
  assert.ok(tail);
  assert.ok(msgs.indexOf(tail) > m3i);
  assert.equal(new Set(msgs.map((m) => m.msg_id)).size, msgs.length, '全视图 msg_id 不得重复');
  assert.equal(full.hasMore, false);
  assert.equal(full.nextBeforeId, null);

  // 翻页（limit=2）：首页 = 最新 2 条归档 + state 尾部；游标指向本页最旧归档行
  const page1 = page(null, 2);
  const p1 = page1.messages;
  assert.equal(page1.hasMore, true);
  assert.equal(typeof page1.nextBeforeId, 'number');
  assert.equal(page1.nextBeforeId, 2);
  assert.ok(p1.some((m) => m.msg_id === summaryId), '分隔条在中间页同样渲染');
  assert.ok(p1.some((m) => m.origin === 'state' && m.content === '第二问'), '首页(beforeId=null)才合入 state 尾部');
  assert.equal(p1.some((m) => m.content === '第一问'), false, 'limit=2 首页不得包含更早归档行');

  // 深翻页只走归档行：尾部不得再现，游标恰落在 [m1]
  const page2 = page(Number(page1.nextBeforeId), 2);
  const p2 = page2.messages;
  assert.deepEqual(p2.map((m) => m.msg_id), [rows[0].msg_id]);
  assert.equal(p2[0].origin, 'archive');
  assert.equal(p2.some((m) => 'origin' in m && m.origin === 'state'), false, '深翻页不得合入 state 消息');
  assert.equal(p2.some((m) => m.content === '第二问'), false, '深翻页不得再现尾部');
  assert.equal(page2.hasMore, false);
  assert.equal(page2.nextBeforeId, null);
});

test('HA4 同款：SDK 合成提醒（元数据判据 / name=system 陈旧判据）不上屏，真实 user 与 assistant 照常可见', () => {
  const stateNodes = nodesOf([
    JSON.stringify({ id: 'real', role: 'USER', name: 'u', content: [{ type: 'text', text: '真实提问' }] }),
    JSON.stringify({ id: 'r1', role: 'USER', name: 'system', metadata: { agentscope_synthetic: true }, content: [{ type: 'text', text: '<system-reminder>合成提醒</system-reminder>' }] }),
    JSON.stringify({ id: 'r2', role: 'USER', name: 'system', content: [{ type: 'text', text: '<system-reminder>陈旧形态</system-reminder>' }] }),
    JSON.stringify({ id: 'a', role: 'ASSISTANT', name: 'a', content: [{ type: 'text', text: '回复' }] }),
    JSON.stringify({ id: 'c', role: 'USER', name: 'user', metadata: { agentscope_confirm_results: [] }, content: [{ type: 'text', text: '人工已批准上述工具调用' }] }),
  ]);
  const rows = stateNodes.map((node, i) => ({ id: i + 1, msg_id: node.id, reply_id: null, trace_id: null, msg_data: JSON.stringify(node) }));
  const merged = mergeHistory({ rows, allArchivedIds: new Set(rows.map((r) => r.msg_id)), stateNodes: [], replyIds: ['r1'] });
  assert.deepEqual(merged.messages.map((m) => [m.role, m.content]), [['user', '真实提问'], ['assistant', '回复']]);
  for (const m of merged.messages.filter((x) => x.role === 'user')) assert.equal(m.content.includes('<system-reminder>'), false);
  // state-only 路径同样过滤
  assert.deepEqual(stateOnlyView(stateNodes).messages.map((m) => m.content), ['真实提问', '回复']);
});
