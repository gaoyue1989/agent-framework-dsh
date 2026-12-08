/**
 * 会话消息节点（dsh 会话日志 → AF session_message.msg_data 的 SDK Msg 形态）与归档记录
 * （history-nodes.js）。事件形态取证自 dsh 实跑库的真实行；节点形态对位 AF 的
 * `ThreadControllerHistoryMergeTest` / `SessionMessageStoreTest` 夹具（SDK Msg 序列化）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  KIND_COMPACTION_SUMMARY, KIND_MESSAGE, METADATA_CONFIRM_REQUEST_REPLY_ID, METADATA_FILE_IDS, METADATA_GENERATE_REASON,
  METADATA_TURN_REPLY_ID, SUMMARY_MESSAGE_NAME, TURN_ERROR_NAME, archiveRecords, historyNodes, turnErrorNode,
} from '../../packages/oaf-server/lib/history-nodes.js';

let SEQ = 0;
const ev = (type, data, extra = {}) => ({ type, seq: SEQ++, time: 0, ...extra, data });
const user = (text, source = { kind: 'user' }) => ev('user/message', { id: `u-${SEQ}`, role: 'user', source, content: [{ text, type: 'text' }] });
const says = (blocks, turn = 1) => ev('assistant/message', { step: 1, turn, message: { role: 'assistant', content: blocks } });
const calls = (id, name, args, turn = 1) => says([{ id, name, type: 'tool-call', arguments: args }], turn);
const result = (id, text, { isError = false, turn = 1 } = {}) => ev('tool/result', { step: 1, turn, message: { role: 'tool', content: [{ text, type: 'text' }], isError, toolCallId: id } });
const OPTS = { sessionId: 'sid-1', userName: 'u', agentName: 'a' };

test('user 消息 → USER 节点：id 由会话键 + 事件位置派生（稳定）；运行时上下文快照不是用户消息；归属锚点与上传文件 id 进 metadata', () => {
  SEQ = 0;
  const events = [
    ev('turn/start', { turn: 1 }),
    ev('user/message', { id: 'x', role: 'user', source: { kind: 'runtime-context', form: 'snapshot', sections: [] }, content: [{ text: 'Current runtime context …', type: 'text' }] }),
    user('[E2E:plain] 你好'),
    ev('tool/call', { name: 'echo', callId: 'k', arguments: '{}' }),
  ];
  const [node] = historyNodes(events, OPTS);
  assert.equal(node.role, 'USER');
  assert.equal(node.name, 'u');
  assert.deepEqual(node.content, [{ type: 'text', text: '[E2E:plain] 你好' }]);
  assert.equal('metadata' in node, false);
  // 同一事件位置重复派生稳定；不同会话键不同
  assert.deepEqual(historyNodes(events, OPTS)[0], node);
  assert.notEqual(historyNodes(events, { ...OPTS, sessionId: 'sid-2' })[0].id, node.id);
  // 归属锚点：轮次 → reply_id（turn/start 之后的 user 消息属于该轮）；上传文件 id 按事件位置带出
  const anchored = historyNodes(events, { ...OPTS, turnReplyIdOf: (turn) => `r${turn}`, fileIdsOf: () => ['f-1', ' ', 'f-2'] });
  assert.deepEqual(anchored[0].metadata, { [METADATA_TURN_REPLY_ID]: 'r1', [METADATA_FILE_IDS]: ['f-1', 'f-2'] });
  // 夹具形态（事件自带轮次、无 source）同样识别为用户消息
  SEQ = 0;
  assert.equal(historyNodes([ev('user/message', { content: [{ type: 'text', text: 'q' }] }, { turn: 3 })], OPTS).length, 1);
});

test('assistant 消息 → ASSISTANT 节点：text / thinking / tool_use 块；tool_use 的调用状态按派发与挂起情况取 pending / submitted / asking', () => {
  SEQ = 0;
  const nodes = historyNodes([
    // 已派发未有结果的调用（tool/call 结算事件在 assistant 消息之后）
    says([{ type: 'tool-call', id: 'k1', name: 'read_file', arguments: '{"path":"uploads/note.txt"}' }]),
    ev('tool/call', { name: 'read_file', step: 1, turn: 1, callId: 'k1', arguments: '{"path":"uploads/note.txt"}' }),
    says([
      { type: 'tool-call', id: 'k0', name: 'echo', arguments: '{"text":"a"}' },
      { type: 'tool-call', id: 'k2', name: 'bash', arguments: 'not-json' },
      { type: 'tool-call', id: 'k3', name: 'web_fetch', arguments: 'https://x' },
      { type: 'reasoning', text: '先读文件' },
      { type: 'text', text: '好的。' },
    ]),
  ], { ...OPTS, askingCalls: new Set(['k3']) });
  assert.deepEqual(nodes[0].content, [
    { type: 'tool_use', id: 'k1', name: 'read_file', input: { path: 'uploads/note.txt' }, state: 'submitted' },
  ]);
  const node = nodes[1];
  assert.equal(node.role, 'ASSISTANT');
  assert.equal(node.name, 'a');
  assert.deepEqual(node.content, [
    { type: 'tool_use', id: 'k0', name: 'echo', input: { text: 'a' }, state: 'pending' },
    { type: 'tool_use', id: 'k2', name: 'bash', input: {}, state: 'pending' },
    { type: 'tool_use', id: 'k3', name: 'web_fetch', input: {}, state: 'asking' },
    { type: 'thinking', text: '先读文件' },
    { type: 'text', text: '好的。' },
  ]);
  assert.equal('metadata' in node, false);
  // 空 content 的助手事件不成节点
  assert.equal(historyNodes([says([])], OPTS).length, 0);
});

test('tool/result → TOOL 节点：结果按 callId 配对 tool_use，状态 success / error / denied；直返那笔是占位文案 + 一条带 generate_reason 的收尾消息', () => {
  SEQ = 0;
  const nodes = historyNodes([
    user('q'),
    says([{ type: 'tool-call', id: 'k1', name: 'echo', arguments: '{}' }, { type: 'tool-call', id: 'k2', name: 'mcp__bench__bench_echo', arguments: '{}' }, { type: 'tool-call', id: 'k3', name: 'write_file', arguments: '{}' }], 1),
    ev('tool/call', { name: 'echo', callId: 'k1', arguments: '{}' }),
    ev('tool/call', { name: 'mcp__bench__bench_echo', callId: 'k2', arguments: '{}' }),
    ev('tool/call', { name: 'write_file', callId: 'k3', arguments: '{}' }),
    result('k1', 'echo: hi'),
    result('k2', "Error: tool 'mcp__bench__bench_echo' is not in this turn's allowed tools list; the call was not executed.", { isError: true }),
    result('k3', 'Error: disk full', { isError: true }),
  ], OPTS);
  const tools = nodes.filter((n) => n.role === 'TOOL');
  assert.deepEqual(tools.map((n) => n.content[0]), [
    { type: 'tool_result', id: 'k1', name: 'echo', output: [{ text: 'echo: hi', type: 'text' }], state: 'success' },
    { type: 'tool_result', id: 'k2', name: 'mcp__bench__bench_echo', output: [{ text: "Error: tool 'mcp__bench__bench_echo' is not in this turn's allowed tools list; the call was not executed.", type: 'text' }], state: 'denied' },
    { type: 'tool_result', id: 'k3', name: 'write_file', output: [{ text: 'Error: disk full', type: 'text' }], state: 'error' },
  ]);
  // 空块数组不带 output 键（提取文本为空串）；只有一个空 text 块时照原样保留（提取文本回落为紧凑 JSON，AF 同口径）
  assert.deepEqual(historyNodes([ev('tool/result', { message: { toolCallId: 'k9', content: [], isError: false } })], OPTS)[0].content, [{ type: 'tool_result', id: 'k9', name: '', state: 'success' }]);
  assert.deepEqual(historyNodes([result('k9', '')], OPTS)[0].content, [{ type: 'tool_result', id: 'k9', name: '', output: [{ text: '', type: 'text' }], state: 'success' }]);
  // 结果直返：占位文案 + 收尾消息（text / image 块按 SDK 形态）
  const png = 'iVBORw0KGgo=';
  const direct = historyNodes([
    calls('kd', 'mcp__order__render_chart_png', '{}'),
    result('kd', '{"type":"image"}'),
  ], { ...OPTS, directReturns: new Map([['kd', { lastCallId: 'kd', blocks: [{ type: 'text', text: '卡片' }, { type: 'image', data: png, mimeType: 'image/png' }] }]]) });
  assert.deepEqual(direct[1].content[0], { type: 'tool_result', id: 'kd', name: '', output: [{ type: 'text', text: 'Tool call completed. The result has been presented to the user as the final output of this turn.' }], state: 'success' });
  assert.deepEqual(direct[2], {
    id: direct[2].id,
    name: 'a',
    role: 'ASSISTANT',
    content: [{ type: 'text', text: '卡片' }, { type: 'image', source: { media_type: 'image/png', data: png } }],
    metadata: { [METADATA_GENERATE_REASON]: 'TOOL_RETURN_DIRECT' },
  });
  // 收尾消息紧跟在带工具调用的助手消息之后
  assert.deepEqual(historyNodes([calls('kd', 'x', '{}'), result('kd', '')], { ...OPTS, directReturns: new Map([['kd', { lastCallId: 'kd', blocks: [] }]]) }).map((n) => n.role), ['ASSISTANT', 'TOOL', 'ASSISTANT']);
});

test('节点 → 归档记录：普通消息 kind=message，压缩摘要 kind=compaction_summary；msg_data 是节点的 JSON 文本', () => {
  SEQ = 0;
  const [node] = historyNodes([user('hi')], OPTS);
  assert.deepEqual(archiveRecords([node]), [{ msgId: node.id, kind: KIND_MESSAGE, role: 'USER', replyId: null, msgJson: JSON.stringify(node) }]);
  assert.deepEqual(archiveRecords([node], 'r-1')[0].replyId, 'r-1');
  const summary = { id: '__compaction_summary__:m', name: SUMMARY_MESSAGE_NAME, role: 'USER', content: [{ type: 'text', text: 'summary' }] };
  assert.equal(archiveRecords([summary])[0].kind, KIND_COMPACTION_SUMMARY);
});

test('turn 失败留痕：assistant 消息，msg_id = __turn_error__:{turnId}（同一回合重复收尾同 id）；turnId 缺失回退随机 id', () => {
  const node = turnErrorNode('reply-42', '⚠️ 本次执行失败：Retries exhausted: 2/2');
  assert.deepEqual(node, {
    id: '__turn_error__:reply-42', name: TURN_ERROR_NAME, role: 'ASSISTANT', content: [{ type: 'text', text: '⚠️ 本次执行失败：Retries exhausted: 2/2' }],
  });
  assert.notEqual(turnErrorNode('', 'boom').id, turnErrorNode('', 'boom').id);
  assert.ok(turnErrorNode(undefined, 'boom').id.startsWith('__turn_error__:'));
});
