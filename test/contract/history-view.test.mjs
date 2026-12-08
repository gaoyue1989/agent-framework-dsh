/**
 * GET /threads/{sid}/history 的消息视图——AF StateDataParser.toRoleContentList / extractOrderedBlocks /
 * ThreadController#threadHistory 的对位。规范出处：钉版 AF 的金标准（e2e/af/golden/af/thread-history-*.json）
 * 与 StateDataParser 源码；msg_id / reply_id / session_id 每次运行不同（金标准比对前剔除），这里另钉
 * msg_id 的稳定性与唯一性。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  DIRECT_RETURN_PLACEHOLDER, TOOL_OUTPUT_MAX_CHARS, buildHistoryView, maskSensitiveText, pendingConfirmView,
} from '../../packages/oaf-server/lib/history-view.js';

const goldenBody = (name) => JSON.parse(readFileSync(new URL(`../../e2e/af/golden/af/${name}.json`, import.meta.url), 'utf8')).body;
const VOLATILE = new Set(['session_id', 'msg_id', 'reply_id']);
const scrub = (value) => (Array.isArray(value) ? value.map(scrub)
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).filter(([k]) => !VOLATILE.has(k)).map(([k, v]) => [k, scrub(v)]))
  : value);

const USER = '${run}-user'; // 金标准里的用户名（每次采集的占位串）
const AGENT = 'E2E Test Agent';
let SEQ = 0; // 会话日志里事件位置递增（msg_id 由它派生）
const ev = (type, data, turn = 1) => ({ type, seq: SEQ++, time: 0, turn, data });
const user = (text, turn = 1) => ev('user/message', { content: [{ type: 'text', text }] }, turn);
const says = (text, turn = 1) => ev('assistant/message', { message: { content: [{ type: 'text', text }] } }, turn);
const calls = (id, name, args, turn = 1) => ev('assistant/message', { message: { content: [{ type: 'tool-call', id, name, arguments: args }] } }, turn);
const result = (id, text, { isError = false, turn = 1 } = {}) => ev('tool/result', { message: { toolCallId: id, content: [{ type: 'text', text }], isError } }, turn);
const view = (events, extra = {}) => buildHistoryView(events, { sessionId: 'oaf-golden', userName: USER, agentName: AGENT, ...extra });

test('普通对话与预置轮：user / assistant 消息形状与 AF 金标准一致（role、name、origin、blocks、msg_id、reply_id）', () => {
  const chat = view([user('[E2E:plain] oaf-golden'), says('端到端链路畅通，测试正常。')]);
  assert.deepEqual(scrub(chat), scrub(goldenBody('thread-history-after-chat').messages));
  const preset = view([user('[E2E:plain] oaf-golden 预置问题'), says('今天共有三条要闻：oaf-golden 预置答案')]);
  assert.deepEqual(scrub(preset), scrub(goldenBody('thread-history-after-preset').messages));
  // msg_id 稳定（同一会话重复读取不变）且不重复；同一轮的助手消息归到同一个 reply_id，跨轮不同
  const events = [user('q1'), calls('k1', 'echo', '{}'), result('k1', 'ok'), says('a1'), user('q2', 2), says('a2', 2)];
  const twoTurns = view(events);
  assert.deepEqual(twoTurns.map((m) => m.msg_id), view(events).map((m) => m.msg_id));
  assert.equal(new Set(twoTurns.map((m) => m.msg_id)).size, twoTurns.length);
  assert.equal(twoTurns[1].reply_id, twoTurns[2].reply_id, '同一轮的助手消息归到同一个 reply_id');
  assert.notEqual(twoTurns[1].reply_id, twoTurns[4].reply_id, '跨轮 reply_id 不同');
  // dsh 合成的运行时上下文快照不是用户消息
  assert.equal(view([user('Current runtime context (snapshot)'), user('hi')]).length, 1);
});

test('工具轮：tool_calls 并入助手消息（input / summary / state / output），stages 按工具种类兜底；拒绝态 state=denied', () => {
  const callId = 'call_4f96dfb181ad41858aebad96';
  const tool = view([
    user('[E2E:tool:echo](oaf-golden-echo)'),
    calls(callId, 'echo', '{"text":"端到端回显内容"}'),
    result(callId, '"echo: 端到端回显内容"'),
    says('echo 工具已成功回显内容："端到端回显内容"。'),
  ]);
  assert.deepEqual(scrub(tool), scrub(goldenBody('thread-history-after-tool').messages));

  const denyId = 'call_da45c0ceb7c94c2e945faef3';
  const denied = view([
    user('[E2E:tool:mcp_echo](oaf-golden-deny)'),
    calls(denyId, 'mcp__bench__bench_echo', '{"text":"mcp连通性检查"}'),
    result(denyId, "Error: tool 'mcp__bench__bench_echo' is not in this turn's allowed tools list; the call was not executed.", { isError: true }),
    says('MCP 连通性检查完成，工具返回 `BENCH-MCP-OK:mcp连通性检查`，说明 bench_echo 工具调用成功，MCP 通道正常连通。'),
  ]);
  assert.deepEqual(scrub(denied), scrub(goldenBody('thread-history-after-deny').messages));

  // 无结果的调用回落到 tool_use 自身的调用状态（官方 ToolCallState）：挂起确认中 → asking（不带 output）；
  // 已派发未有结果 → submitted；尚未派发 → pending
  const pending = view([
    user('q'), calls('k1', 'echo', '{"text":"x"}'), user('q2', 2), calls('k2', 'echo', '{}', 2), user('q3', 3),
    calls('k3', 'echo', '{}', 3), ev('tool/call', { callId: 'k3', name: 'echo', arguments: '{}' }, 3),
  ], { askingCalls: new Set(['k1']) });
  const askMsg = pending[1];
  assert.deepEqual(askMsg.tool_calls, [{ id: 'k1', name: 'echo', input: { text: 'x' }, summary: 'echo x', state: 'asking' }]);
  assert.equal(pending[3].tool_calls[0].state, 'pending');
  assert.equal(pending[5].tool_calls[0].state, 'submitted');
});

test('结果直返：工具结果在 history 里是占位文案；直返原文作为一条带 generate_reason 的收尾消息（text 块无分隔拼接 / 纯图片走 blocks）', () => {
  const renderId = 'call_adb23936c10d4cc38383812c';
  // 卡片原文取金标准里的收尾消息正文（逐字节即 MCP 返回）
  const card = goldenBody('thread-history-after-direct').messages[2].content;
  const direct = view([
    user('[E2E:direct:render]'),
    calls(renderId, 'mcp__order__render_confirm_card', '{"order_id": "o-1"}'),
    result(renderId, card),
  ], { directReturns: new Map([[renderId, { blocks: [{ type: 'text', text: card }], lastCallId: renderId }]]) });
  assert.deepEqual(scrub(direct), scrub(goldenBody('thread-history-after-direct').messages));
  assert.equal(direct[1].tool_calls[0].output, DIRECT_RETURN_PLACEHOLDER);
  assert.equal(direct[1].tool_calls[0].state, 'success');
  assert.equal(direct[2].generate_reason, 'TOOL_RETURN_DIRECT');
  assert.equal(direct[2].reply_id, direct[1].reply_id);

  // 纯图片：content 为空串，图片经 blocks[].image 下发（media_type + base64 data）
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  const imageId = 'call_dr9_chart_png';
  const image = view([
    user('[E2E:direct:image]'),
    calls(imageId, 'mcp__order__render_chart_png', '{"order_id":"o-1"}'),
    result(imageId, ''),
  ], { directReturns: new Map([[imageId, { blocks: [{ type: 'image', data: png, mimeType: 'image/png' }], lastCallId: imageId }]]) });
  assert.deepEqual(scrub(image), scrub(goldenBody('thread-history-after-direct-image').messages));

  // 多 text 块：SSE 侧逐块下发、history 无分隔拼接（issue #586），与直返文本逐字符一致
  const twoId = 'call_adb23936c10d4cc38383812c';
  const two = view([
    user('[E2E:direct:two-part]'),
    calls(twoId, 'mcp__order__render_two_part_card', '{"order_id": "o-1"}'),
    result(twoId, ''),
  ], { directReturns: new Map([[twoId, {
    lastCallId: twoId,
    blocks: [
      { type: 'text', text: '订单确认卡上半部分：机械键盘 x1、USB-C 数据线 x2' },
      { type: 'text', text: '订单确认卡下半部分：合计 409.0 元，确认后即可发货' },
    ],
  }]]) });
  assert.deepEqual(scrub(two), scrub(goldenBody('thread-history-after-direct-two-part').messages));
});

test('挂起确认：工具调用 state=asking；pendingConfirm 视图带原始参数 content 与 reply_id（AF 同形）', () => {
  const submitId = 'call_51c66400e9074b7493f365ba';
  const asking = view([user('[E2E:direct:submit]'), calls(submitId, 'mcp__order__submit_order', '{"order_id": "o-1"}')], { askingCalls: new Set([submitId]) });
  assert.deepEqual(scrub(asking), scrub(goldenBody('thread-history-after-direct-submit').messages));
  const confirm = pendingConfirmView({
    reply_id: 'bcbd38b53eea421d8a257448a1eed74e', created_at: new Date(0),
    tool_calls_json: JSON.stringify([{ tool_call_id: submitId, name: 'mcp__order__submit_order', input: { order_id: 'o-1' }, content: '{"order_id": "o-1"}' }]),
  });
  assert.deepEqual(confirm, {
    reply_id: 'bcbd38b53eea421d8a257448a1eed74e',
    source: 'agent_state',
    tools: [{ tool_call_id: submitId, name: 'mcp__order__submit_order', input: { order_id: 'o-1' }, content: '{"order_id": "o-1"}', reply_id: 'bcbd38b53eea421d8a257448a1eed74e' }],
  });
  assert.deepEqual(scrub(confirm), scrub(goldenBody('thread-history-after-direct-submit').pendingConfirm));
});

test('工具结果文本：敏感值遮掩 + 8000 字截断（带 output_truncated / output_full_length）；空消息不产出行', () => {
  assert.equal(maskSensitiveText('password=abcdefghijklmnop'), 'password=••••••（已遮掩）');
  assert.equal(maskSensitiveText('token: 12345678'), 'token: 12345678', '纯数字不遮（用量统计）');
  assert.equal(maskSensitiveText('Bearer abcdefghijklmnop.qrstuv'), 'Bearer ••••••（已遮掩）');
  const long = 'x'.repeat(TOOL_OUTPUT_MAX_CHARS + 5);
  const [toolMsg] = view([user('q'), calls('k1', 'echo', '{}'), result('k1', long)]).slice(1, 2);
  assert.equal(toolMsg.tool_calls[0].output, 'x'.repeat(TOOL_OUTPUT_MAX_CHARS));
  assert.equal(toolMsg.tool_calls[0].output_truncated, true);
  assert.equal(toolMsg.tool_calls[0].output_full_length, TOOL_OUTPUT_MAX_CHARS + 5);
  // 用户消息里的上传路径提示块不上屏（文件卡片另走 files 字段）
  assert.deepEqual(view([user('[E2E:tool:read](uploads/note.txt)\n\n---\n## Uploaded Files\n用户上传了文件（工作区相对路径）：\n- uploads/note.txt')])[0].content, '[E2E:tool:read](uploads/note.txt)');
});
