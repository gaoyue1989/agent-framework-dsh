/**
 * 帧序列化器单测——以 AF 钉版基线的金标准（e2e/af/golden/af/chat-*.json，对 Java 版 AF 实录）为规范：
 * 把 dsh 的真实事件序列喂给序列化器，输出的帧类型序列、键序与稳定字段必须与 AF 逐帧一致
 * （易变值不比：事件 id、replyId/turnId、created_at、elapsed_ms、用量数字）。
 *
 * 运行：node --test test/
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createTurnSerializer,
  settledEventFrames,
  liveStreamFrames,
  textOfBlocks,
  frameUsage,
} from '@oaf/oaf-server/frames';
import { controlFrames, SseWriter } from '@oaf/oaf-server/sse';
// 金标准读取 / 帧骨架 / 驱动器 / 直返场景还原：与结果直返的服务器侧单测共用同一批夹具
import { STABLE_FIELDS, directScenario, drive, goldenFrames, live, settled, skeleton } from './helpers/af-frames.mjs';

function serializer() {
  return createTurnSerializer({ sessionId: 's1' });
}

/** 尚未接入的 AF 合成帧：比对时从金标准里剔除，接入后从集合里移除（阶段进度已接入，现为空集） */
const PENDING_FRAME_TYPES = new Set([]);

test('普通对话：帧序列、键序与稳定字段与 AF 金标准逐帧一致', () => {
  const golden = goldenFrames('chat-plain-stream');
  const s = serializer();
  const frames = drive(s, [
    ['event', settled('turn/start', { turn: 1 })],
    ['event', settled('step/start', { turn: 1, step: 1 })],
    ['live', live({ type: 'block-start', index: 0, blockType: 'text' })],
    ...['端', '到端链', '路畅通，', '测试正常。'].map((text) => ['live', live({ type: 'text-delta', index: 0, text })]),
    ['live', live({ type: 'block-end', index: 0 })],
    ['event', settled('assistant/message', { message: { content: [] }, usage: { inputTokens: 8612, outputTokens: 11, cacheReadTokens: 512, totalTokens: 9135 } })],
    ['event', settled('turn/end', { turn: 1 })],
  ]);
  assert.deepEqual(skeleton(frames), skeleton(golden));
});

test('普通对话：replyId / turnId 的归属关系（agent 级、模型调用级、turn 级）与 AF 一致', () => {
  const s = serializer();
  const frames = drive(s, [
    ['event', settled('turn/start')],
    ['event', settled('step/start')],
    ['live', live({ type: 'block-start', index: 0, blockType: 'text' })],
    ['live', live({ type: 'text-delta', index: 0, text: 'a' })],
    ['live', live({ type: 'block-end', index: 0 })],
    ['event', settled('assistant/message', { usage: {} })],
    ['event', settled('turn/end')],
  ]);
  const by = (type) => frames.find((f) => f.type === type);
  assert.equal(by('AGENT_START').replyId, s.startReplyId);
  assert.equal(by('AGENT_START').turnId, s.turnId);
  assert.equal(by('MODEL_CALL_START').replyId, s.stepReplyId, '模型调用级 replyId');
  assert.equal(by('TEXT_BLOCK_DELTA').replyId, s.stepReplyId, 'delta 帧挂模型调用级 replyId');
  assert.equal(by('TEXT_BLOCK_DELTA').blockId, 'text');
  assert.equal('turnId' in by('TEXT_BLOCK_DELTA'), false, 'delta 帧不带 turnId');
  for (const type of ['TEXT_BLOCK_START', 'TEXT_BLOCK_END', 'AGENT_RESULT', 'AGENT_END']) {
    assert.equal(by(type).replyId, s.turnId, `${type} 没有 SDK 级 replyId → 补成 turnId`);
    assert.equal(by(type).turnId, s.turnId);
  }
  // 每帧恒带 session_id 与 32 位 hex 事件 id
  for (const f of frames) {
    assert.equal(f.session_id, 's1');
    assert.match(f.id, /^[0-9a-f]{32}$/);
  }
  assert.match(s.turnId, /^[0-9a-f-]{36}$/, 'turnId 为带连字符 UUID');
});

test('工具调用：帧序列与 AF 金标准逐帧一致（摘要紧跟 TOOL_CALL_END，先于 MODEL_CALL_END）', () => {
  // 事件顺序取自 dsh 实录（OAF_TRACE_EVENTS=1）：活流分片 → assistant/message → 结算 tool/call → tool/result
  const golden = goldenFrames('chat-tool-echo').filter((f) => !PENDING_FRAME_TYPES.has(f.type));
  const callId = golden.find((f) => f.type === 'TOOL_CALL_START').toolCallId;
  const args = ['{"text": ', '"', '端到', '端回显', '内容', '"', '}'];
  const s = serializer();
  const frames = drive(s, [
    ['event', settled('turn/start', { turn: 1 })],
    ['event', settled('step/start', { turn: 1, step: 1 })],
    ['live', live({ type: 'block-start', index: 0, blockType: 'toolCall' })],
    ['live', live({ type: 'tool-call-delta', index: 0, id: callId, name: 'echo', argumentsDelta: '' })],
    ...args.map((piece) => ['live', live({ type: 'tool-call-delta', index: 0, id: callId, argumentsDelta: piece })]),
    ['live', live({ type: 'block-end', index: 0 })],
    ['event', settled('assistant/message', { message: { content: [] }, usage: { inputTokens: 9125, outputTokens: 25, totalTokens: 9150 } })],
    ['event', settled('tool/call', { callId, name: 'echo', arguments: args.join('') })],
    ['event', settled('tool/result', { message: { toolCallId: callId, content: [{ type: 'text', text: '"echo: 端到端回显内容"' }] } })],
    ['event', settled('step/end', { turn: 1, step: 1 })],
    ['event', settled('step/start', { turn: 1, step: 2 })],
    ['live', live({ type: 'block-start', index: 0, blockType: 'text' })],
    ...['echo', ' 工具', '已成功回', '显内容', '："', '端到端', '回显内容', '"。'].map((text) => ['live', live({ type: 'text-delta', index: 0, text })]),
    ['live', live({ type: 'block-end', index: 0 })],
    ['event', settled('assistant/message', { message: { content: [] }, usage: { inputTokens: 87, outputTokens: 19, cacheReadTokens: 9088, totalTokens: 9194 } })],
    ['event', settled('turn/end', { turn: 1 })],
  ]);
  assert.deepEqual(skeleton(frames), skeleton(golden));
});

test('工具调用：replyId 归属（同一步的两个调用同 replyId、结果帧自带 id）与 turn 级用量汇总', () => {
  const s = serializer();
  const frames = drive(s, [
    ['event', settled('turn/start')],
    ['event', settled('step/start')],
    ['live', live({ type: 'block-start', index: 0, blockType: 'toolCall' })],
    ['live', live({ type: 'tool-call-delta', index: 0, id: 'a', name: 'echo', argumentsDelta: '{"text":"x"}' })],
    ['live', live({ type: 'block-end', index: 0 })],
    ['live', live({ type: 'block-start', index: 1, blockType: 'toolCall' })],
    ['live', live({ type: 'tool-call-delta', index: 1, id: 'b', name: 'echo', argumentsDelta: '{"text":"y"}' })],
    ['live', live({ type: 'block-end', index: 1 })],
    ['event', settled('assistant/message', { usage: { inputTokens: 0, outputTokens: 1, cacheReadTokens: 10, totalTokens: 11 } })],
    ['event', settled('tool/result', { message: { toolCallId: 'a', content: [{ type: 'text', text: 'ok' }] } })],
    ['event', settled('tool/call', { callId: 'a', name: 'echo', arguments: '{"text":"x"}' })],
    ['event', settled('tool/call', { callId: 'b', name: 'echo', arguments: '{"text":"y"}' })],
    ['event', settled('tool/result', { message: { toolCallId: 'b', content: [{ type: 'text', text: 'ok' }] } })],
    ['event', settled('turn/end')],
  ]);
  const starts = frames.filter((f) => f.type === 'TOOL_CALL_START');
  assert.equal(starts.length, 2);
  assert.equal(new Set(starts.map((f) => f.replyId)).size, 1, '同一步的两个调用共享模型调用级 replyId');
  // 每个调用的结果帧自成一组：同组共享一个结果级 replyId；START/END 带 turnId，TEXT_DELTA 不带（AF 契约）
  const byCall = new Map();
  for (const f of frames.filter((f) => f.type.startsWith('TOOL_RESULT_'))) {
    if (!byCall.has(f.toolCallId)) byCall.set(f.toolCallId, []);
    byCall.get(f.toolCallId).push(f);
  }
  assert.deepEqual([...byCall.keys()], ['a', 'b']);
  for (const [callId, group] of byCall) {
    assert.deepEqual(group.map((f) => f.type), ['TOOL_RESULT_START', 'TOOL_RESULT_TEXT_DELTA', 'TOOL_RESULT_END'], callId);
    assert.equal(new Set(group.map((f) => f.replyId)).size, 1, `${callId} 的结果帧共享结果级 replyId`);
    assert.equal(group[0].turnId, s.turnId);
    assert.equal(group[2].turnId, s.turnId);
    assert.equal('turnId' in group[1], false, 'TOOL_RESULT_TEXT_DELTA 不带 turnId');
  }
  const replyA = byCall.get('a')[0].replyId;
  const replyB = byCall.get('b')[0].replyId;
  assert.notEqual(replyA, replyB, '不同调用的结果级 replyId 互不相同');
  for (const replyId of [replyA, replyB]) {
    assert.notEqual(replyId, s.stepReplyId, '结果帧的 replyId 是结果自带的 id');
    assert.notEqual(replyId, s.turnId);
    assert.match(replyId, /^[0-9a-f]{32}$/);
  }
  const end = frames.find((f) => f.type === 'AGENT_END');
  assert.equal(end.usage.model_calls, 1);
  assert.equal(end.usage.cached_tokens, 10);
  assert.equal(end.usage.input_tokens, 10, '全量口径 = 未命中增量 + 缓存命中');
  assert.equal(end.usage.total_tokens, 11);
  assert.equal(Number.isInteger(end.elapsed_ms) && end.elapsed_ms >= 0, true);
});

test('工具名：帧面恒为注册全名，摘要文案用末段名 + 首个短参数（AF ToolSummaryGenerator 的未识别工具兜底）', () => {
  const s = createTurnSerializer({ sessionId: 's1' });
  const frames = drive(s, [
    ['live', live({ type: 'tool-call-delta', index: 0, id: 'q1', name: 'mcp__approval__submit_application', argumentsDelta: '{"application_id":"APP-1"}' })],
    ['live', live({ type: 'block-end', index: 0 })],
    ['event', settled('tool/call', { callId: 'q1', name: 'mcp__approval__submit_application', arguments: '{"application_id":"APP-1"}' })],
    ['event', settled('tool/result', { message: { toolCallId: 'q1', content: [{ type: 'text', text: 'ok' }] } })],
  ]);
  const summary = frames.find((f) => f.type === 'tool_call_summary');
  assert.equal(summary.toolName, 'mcp__approval__submit_application');
  assert.equal(summary.summary, 'submit_application APP-1');
  assert.equal(frames.find((f) => f.type === 'TOOL_CALL_START').toolName, 'mcp__approval__submit_application');
  assert.equal(frames.find((f) => f.type === 'TOOL_RESULT_END').toolCallName, 'mcp__approval__submit_application');
  // 合成帧无事件 id；replyId = turnId
  assert.equal('id' in summary, false);
  assert.equal(summary.replyId, s.turnId);
  // TOOL_CALL_DELTA 的工具名恒为占位符
  assert.equal(frames.find((f) => f.type === 'TOOL_CALL_DELTA').toolCallName, '__fragment__');
});

test('结算兜底（冷恢复/无活流）：tool/call 补发 START+END+摘要', () => {
  const s = serializer();
  const frames = settledEventFrames(s, settled('tool/call', { callId: 'c2', name: 'write_file', arguments: '{"path":"a.md"}' }));
  assert.deepEqual(frames.map((f) => f.type), ['TOOL_CALL_START', 'TOOL_CALL_END', 'tool_call_summary']);
  assert.equal(frames[0].toolName, 'write_file');
  assert.equal(frames[2].summary, '创建 a.md', 'write_file → 「创建 路径 [N行]」');
});

test('tool/result → TOOL_RESULT_START/TEXT_DELTA/END + 预览；isError → ERROR、人工拒绝 → DENIED', () => {
  const s = serializer();
  settledEventFrames(s, settled('tool/call', { callId: 'c1', name: 'echo', arguments: '{}' }));
  const ok = settledEventFrames(s, settled('tool/result', { message: { toolCallId: 'c1', content: [{ type: 'text', text: 'done' }] } }));
  assert.deepEqual(ok.map((f) => f.type), ['TOOL_RESULT_START', 'TOOL_RESULT_TEXT_DELTA', 'TOOL_RESULT_END', 'tool_result_preview']);
  assert.equal(ok[2].state, 'SUCCESS');
  assert.equal(ok[1].delta, 'done');
  assert.equal(ok[3].preview, 'done');

  const bad = settledEventFrames(s, settled('tool/result', {
    message: { toolCallId: 'c1', isError: true, content: [{ type: 'text', text: 'boom' }] },
  }));
  assert.equal(bad.find((f) => f.type === 'TOOL_RESULT_END').state, 'ERROR');
  assert.equal(bad.find((f) => f.type === 'tool_result_preview').preview, '❌ 执行失败', '非 SUCCESS 优先展示终态');

  s.deniedCalls.add('c1');
  const denied = settledEventFrames(s, settled('tool/result', { message: { toolCallId: 'c1', content: [] } }));
  assert.equal(denied.find((f) => f.type === 'TOOL_RESULT_END').state, 'DENIED');
  assert.equal(denied.find((f) => f.type === 'tool_result_preview').preview, '❌ 已被拒绝');

  // SUCCESS 且无有效内容：不发预览帧（AF resultPreview 返回 null）
  const blank = settledEventFrames(s, settled('tool/result', { message: { toolCallId: 'c0', content: [{ type: 'text', text: '  ' }] } }));
  assert.equal(blank.some((f) => f.type === 'tool_result_preview'), false);
  // 预览取首个非空行、压缩空白、120 字截断
  const multi = settledEventFrames(s, settled('tool/result', { message: { toolCallId: 'c0', content: [{ type: 'text', text: '\n\n{\n  "type": "card"\n' }] } }));
  assert.equal(multi.find((f) => f.type === 'tool_result_preview').preview, '{');
});

test('HITL 恢复段：RESULT_END 后补「执行 X」兜底摘要，再发结果预览（只补一次；上游 e2e H2 同款次序）', () => {
  // 恢复流没有 TOOL_CALL_* 重放：RESULT_END 是本 turn 首个可识别该调用的终结事件
  const s = serializer();
  s.resumeSummaries.add('call-9');
  const frames = settledEventFrames(s, settled('tool/result', {
    message: { toolCallId: 'call-9', content: [{ type: 'text', text: 'ok' }] },
  }));
  assert.deepEqual(frames.map((f) => f.type), ['TOOL_RESULT_START', 'TOOL_RESULT_TEXT_DELTA', 'TOOL_RESULT_END', 'tool_call_summary', 'tool_result_preview']);
  assert.equal(frames[3].summary, '执行 tool');
  assert.equal(frames[3].toolCallId, 'call-9');
  assert.equal('id' in frames[3], false, '合成帧无事件 id');
  assert.equal(settledEventFrames(s, settled('tool/result', { message: { toolCallId: 'call-9', content: [] } }))
    .some((f) => f.type === 'tool_call_summary'), false);
});

test('思维块 → THINKING_BLOCK_*（可折叠语义同文本，blockId = thinking）', () => {
  const s = serializer();
  const frames = drive(s, [
    ['live', live({ type: 'block-start', index: 0, blockType: 'reasoning' })],
    ['live', live({ type: 'reasoning-delta', index: 0, text: '想' })],
    ['live', live({ type: 'block-end', index: 0 })],
  ]);
  assert.deepEqual(frames.map((f) => f.type), ['THINKING_BLOCK_START', 'THINKING_BLOCK_DELTA', 'THINKING_BLOCK_END']);
  assert.equal(frames[1].delta, '想');
  assert.equal(frames[1].blockId, 'thinking');
});

test('usage 口径：MODEL_CALL_END.inputTokens 为全量（缓存命中计入），cachedTokens 单列', () => {
  const s = serializer();
  // pi-ai 口径：inputTokens = 未命中增量，cacheReadTokens 承载命中部分（真实 prompt 6732 = 76 + 6656）
  const [frame] = settledEventFrames(s, settled('assistant/message', {
    message: { content: [] },
    usage: { inputTokens: 76, outputTokens: 40, cacheReadTokens: 6656, totalTokens: 6772 },
  }));
  assert.equal(frame.type, 'MODEL_CALL_END');
  assert.deepEqual([frame.inputTokens, frame.outputTokens, frame.cachedTokens, frame.totalTokens], [6732, 40, 6656, 6772]);
  assert.equal(frame.inputTokens + frame.outputTokens, frame.totalTokens, '帧内自洽：全量 input + output === totalTokens');

  assert.deepEqual(
    frameUsage({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 900, cacheWriteTokens: 50, totalTokens: 1070 }),
    { inputTokens: 1050, outputTokens: 20, cachedTokens: 900, totalTokens: 1070 },
  );
  assert.deepEqual(
    frameUsage({ inputTokens: 5, outputTokens: 3, cacheReadTokens: 7 }),
    { inputTokens: 12, outputTokens: 3, cachedTokens: 7, totalTokens: 15 },
    '缺 totalTokens 时按全量兜底',
  );
});

test('非映射事件（user/message 等）零帧', () => {
  const s = serializer();
  assert.deepEqual(settledEventFrames(s, settled('user/message')), []);
  assert.deepEqual(settledEventFrames(s, settled('request/header')), []);
  assert.deepEqual(liveStreamFrames(s, { type: 'end' }), []);
});

test('控制帧词表（AF SSE 工厂方法；无 id、不落库）', () => {
  assert.deepEqual(controlFrames.sessionCreated('sid-1'), { type: 'session_created', session_id: 'sid-1' });
  assert.deepEqual(controlFrames.waiting('sid-1'), { type: 'waiting', session_id: 'sid-1' });
  assert.deepEqual(controlFrames.done(), { type: 'done' });
  assert.deepEqual(controlFrames.error('boom', 'sid-1'), { type: 'error', error: 'boom', session_id: 'sid-1' });
  assert.deepEqual(controlFrames.interrupted(), { type: 'interrupted', reason: 'turn_interrupted' });
  assert.deepEqual(controlFrames.cancelled('sid-1', 'user_stopped'), { type: 'cancelled', reason: 'user_stopped', session_id: 'sid-1' });
});

test('SSE 线上格式：事件帧 id:<seq> + data:<json>（冒号后无空格）；控制帧/注释帧无 id 行', () => {
  const written = [];
  const res = { write: (text) => written.push(text), end: () => written.push('<end>') };
  const writer = new SseWriter(res, 0);
  writer.control(controlFrames.waiting('s1'));
  writer.event(2, { type: 'TEXT_BLOCK_DELTA', delta: '你' });
  writer.event(1, { type: 'AGENT_START' });
  writer.comment('connected');
  writer.end();
  assert.deepEqual(written, [
    'data:{"type":"waiting","session_id":"s1"}\n\n',
    'id:2\ndata:{"type":"TEXT_BLOCK_DELTA","delta":"你"}\n\n',
    ':connected\n\n',
    '<end>',
  ]);
});

test('textOfBlocks 只拼 text 块', () => {
  assert.equal(textOfBlocks([{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }]), 'ab');
  assert.equal(textOfBlocks(undefined), '');
});

// ── 结果直返（AF config.yaml direct_return + SDK returnDirect；DR 组金标准）────────────────────

/** AF 金标准的 MODEL_CALL_END 用量 → dsh usage（inputTokens 只算缓存未命中部分）。 */
test('结果直返（单 text 块）：TOOL_CALL_START 带 directReturn；结果后以 TOOL_RETURN_DIRECT 文本块收尾，不再调模型', () => {
  const { golden, steps, directTools } = directScenario('chat-direct-render');
  const s = serializer();
  s.directTools = directTools;
  const frames = drive(s, steps);
  assert.deepEqual(skeleton(frames), skeleton(golden));
  const delta = frames.find((f) => f.type === 'TEXT_BLOCK_DELTA' && f.generateReason === 'TOOL_RETURN_DIRECT');
  assert.equal(delta.delta, golden.find((f) => f.type === 'TEXT_BLOCK_DELTA' && f.generateReason).delta, '直返文本 = 工具结果原文');
  assert.equal(delta.turnId, undefined, 'delta 帧不带 turnId');
  assert.equal('id' in frames.find((f) => f.type === 'turn_progress_summary'), false);
});

test('结果直返（多 text 块）：结果逐块 TOOL_RESULT_TEXT_DELTA，直返逐块 TEXT_BLOCK_*（块间无分隔）', () => {
  const { golden, steps, directTools } = directScenario('chat-direct-two-part');
  const s = serializer();
  s.directTools = directTools;
  const frames = drive(s, steps);
  assert.deepEqual(skeleton(frames), skeleton(golden));
  const previews = frames.filter((f) => f.type === 'tool_result_preview');
  assert.equal(previews[0].preview, '订单确认卡上半部分：机械键盘 x1、USB-C 数据线 x2订单确认卡下半部分：合计 409.0 元，确认后即可发货', '预览取多块无分隔拼接');
});

test('结果直返（纯图片）：TOOL_RESULT_DATA_DELTA 随帧下发图片；AGENT_END 前补发空的直返完成信号帧', () => {
  const { golden, steps, directTools } = directScenario('chat-direct-image');
  const s = serializer();
  s.directTools = directTools;
  const frames = drive(s, steps);
  assert.deepEqual(skeleton(frames), skeleton(golden));
  const signal = frames.filter((f) => f.type === 'TEXT_BLOCK_DELTA' && f.generateReason === 'TOOL_RETURN_DIRECT');
  assert.equal(signal.length, 1);
  assert.equal(signal[0].delta, '');
  assert.equal('id' in signal[0], false, '合成信号帧无事件 id');
  assert.deepEqual(Object.keys(signal[0]), ['type', 'delta', 'generateReason', 'session_id', 'replyId', 'turnId']);
});

test('直返工具失败 / 空内容：不短路，结果回喂模型（空内容已在服务器侧归一为 ERROR）；混批不短路', () => {
  for (const name of ['chat-direct-fail', 'chat-direct-empty']) {
    const { golden, steps, directTools } = directScenario(name);
    const s = serializer();
    s.directTools = directTools;
    const frames = drive(s, steps);
    assert.deepEqual(skeleton(frames), skeleton(golden), name);
    assert.equal(frames.some((f) => f.generateReason === 'TOOL_RETURN_DIRECT'), false, `${name}：失败 / 空内容不直返`);
    assert.equal(s.directReturn, null, '未登记短路');
  }
  const { golden, steps, directTools } = directScenario('chat-direct-mixed');
  const s = serializer();
  s.directTools = directTools;
  const frames = drive(s, steps);
  // 并行批次的 TOOL_RESULT_* 先后（AF：两个 START 在前）不属本项契约：帧集合一致即可，其余帧逐帧比对
  const isResult = (f) => f.type.startsWith('TOOL_RESULT_');
  assert.deepEqual(skeleton(frames.filter((f) => !isResult(f))), skeleton(golden.filter((f) => !isResult(f))));
  const byShape = (list) => list.map((x) => JSON.stringify(x)).sort();
  assert.deepEqual(byShape(skeleton(frames.filter(isResult))), byShape(skeleton(golden.filter(isResult))));
  assert.deepEqual(frames.filter((f) => f.type === 'TOOL_CALL_START').map((f) => f.directReturn), [undefined, true]);
  assert.equal(frames.some((f) => f.generateReason === 'TOOL_RETURN_DIRECT'), false, '混批不直返');
});

test('活流块切换：思维 / 正文 / 上一个工具调用块在下一类块开始时收口（dsh 到流末才发 block-end，迟到的收口不重发）', () => {
  // OpenAI 式流没有块边界：dsh 的装配器到流末才按块序统一发 block-end；AF 的块在下一类块开始时结束
  const s = serializer();
  const frames = drive(s, [
    ['event', settled('step/start')],
    ['live', live({ type: 'block-start', index: 0, blockType: 'reasoning' })],
    ['live', live({ type: 'reasoning-delta', index: 0, text: '想一想' })],
    ['live', live({ type: 'block-start', index: 1, blockType: 'toolCall' })],
    ['live', live({ type: 'tool-call-delta', index: 1, id: 'a', name: 'echo', argumentsDelta: '' })],
    ['live', live({ type: 'tool-call-delta', index: 1, id: 'a', argumentsDelta: '{"text":"x"}' })],
    ['live', live({ type: 'block-start', index: 2, blockType: 'toolCall' })],
    ['live', live({ type: 'tool-call-delta', index: 2, id: 'b', name: 'echo', argumentsDelta: '{"text":"y"}' })],
    ['live', live({ type: 'block-end', index: 0 })],
    ['live', live({ type: 'block-end', index: 1 })],
    ['live', live({ type: 'block-end', index: 2 })],
    ['event', settled('assistant/message', { message: { content: [] }, usage: {} })],
  ]);
  const structural = frames.filter((f) => !f.type.endsWith('_DELTA')).map((f) => f.type);
  assert.deepEqual(structural, [
    'MODEL_CALL_START', 'THINKING_BLOCK_START', 'THINKING_BLOCK_END',
    'TOOL_CALL_START', 'TOOL_CALL_END', 'tool_call_summary', 'TOOL_CALL_START', 'TOOL_CALL_END', 'tool_call_summary',
    'stage_progress', 'MODEL_CALL_END',
  ]);
  assert.deepEqual(frames.filter((f) => f.type === 'THINKING_BLOCK_END').length, 1);

  // 思维 → 正文：思维块在正文块开始时收口
  const text = drive(serializer(), [
    ['event', settled('step/start')],
    ['live', live({ type: 'block-start', index: 0, blockType: 'reasoning' })],
    ['live', live({ type: 'reasoning-delta', index: 0, text: '想一想' })],
    ['live', live({ type: 'block-start', index: 1, blockType: 'text' })],
    ['live', live({ type: 'text-delta', index: 1, text: '答' })],
    ['live', live({ type: 'block-end', index: 0 })],
    ['live', live({ type: 'block-end', index: 1 })],
  ]);
  assert.deepEqual(text.filter((f) => !f.type.endsWith('_DELTA')).map((f) => f.type), [
    'MODEL_CALL_START', 'THINKING_BLOCK_START', 'THINKING_BLOCK_END', 'TEXT_BLOCK_START', 'TEXT_BLOCK_END',
  ]);
});
