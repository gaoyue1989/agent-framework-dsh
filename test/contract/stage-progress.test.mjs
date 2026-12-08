/**
 * 阶段进度（AF StageProgressParser / StageProgressTracker 的对位实现）+ 帧序列化器集成。
 * 依据：AF service/StageProgressParser.java、StageProgressTracker.java；金标准 e2e/af/golden/af/chat-tool-echo.json。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  StageTracker, fallbackStageForTools, fallbackTurnSummary, normalizeLine, parseStageContent,
} from '../../packages/oaf-contract/lib/stage-progress.js';
import { createTurnSerializer, liveStreamFrames, settledEventFrames } from '../../packages/oaf-server/lib/frames.js';

test('normalizeLine：空白压缩、截 60 加 …；全角空格不算空白（Java \\s 口径）', () => {
  assert.equal(normalizeLine('  正在\n\t查阅   资料  '), '正在 查阅 资料');
  assert.equal(normalizeLine('x'.repeat(61)), `${'x'.repeat(60)}…`);
  assert.equal(normalizeLine('a\u3000b'), 'a\u3000b');
  assert.equal(normalizeLine(null), '');
});

test('parseStageContent：剥 <stage>/<summary>、连续同名阶段去重、标签后的换行一并吃掉', () => {
  assert.deepEqual(parseStageContent('<stage>查资料</stage>\n<stage>查资料</stage>好的<summary>已完成</summary>\n收尾'), {
    cleanText: '好的收尾', stages: ['查资料'], turnSummary: '已完成',
  });
  assert.deepEqual(parseStageContent(''), { cleanText: '', stages: [], turnSummary: null });
  assert.deepEqual(parseStageContent('没有标签的正文'), { cleanText: '没有标签的正文', stages: [], turnSummary: null });
  // 代码围栏内的标签不处理；<details> 里的 summary 不识别（stage 仍识别）；超长标签内容原样保留
  const fenced = '```\n<stage>代码里的</stage>\n```\n正文';
  assert.deepEqual(parseStageContent(fenced), { cleanText: fenced, stages: [], turnSummary: null });
  assert.deepEqual(parseStageContent('<details><summary>折叠</summary><stage>阶段</stage></details>'), { cleanText: '<details><summary>折叠</summary></details>', stages: ['阶段'], turnSummary: null });
  const tooLong = `<stage>${'长'.repeat(161)}</stage>`;
  assert.deepEqual(parseStageContent(tooLong), { cleanText: tooLong, stages: [], turnSummary: null });
});

test('fallbackStageForTools：MCP 按 server、其余按工具种类；fallbackTurnSummary：完成态改写', () => {
  assert.equal(fallbackStageForTools([]), '');
  assert.equal(fallbackStageForTools(['mcp__bench__bench_echo', 'mcp__bench__x', 'mcp__order__lookup_order']), '正在调用 bench、order 处理请求');
  assert.equal(fallbackStageForTools(['echo', 'get_current_time']), '正在执行相关工具操作');
  assert.equal(fallbackStageForTools(['read_file']), '正在查阅并分析相关文件');
  assert.equal(fallbackStageForTools(['read_file', 'web_search']), '正在检索资料并核对本地文件');
  assert.equal(fallbackStageForTools(['write_file', 'execute']), '正在修改文件并运行验证命令');
  assert.equal(fallbackStageForTools(['edit_file']), '正在更新工作区文件内容');
  assert.equal(fallbackStageForTools(['memory_search']), '正在检索历史上下文与记忆');
  assert.equal(fallbackStageForTools(['agent_spawn']), '正在协同子智能体处理任务');
  assert.equal(fallbackTurnSummary([]), '');
  assert.equal(fallbackTurnSummary(['正在执行相关工具操作']), '已执行相关工具操作');
  assert.equal(fallbackTurnSummary(['正在为你查资料', '正在写文件']), '已完成 2 个阶段：已写文件');
  assert.equal(fallbackTurnSummary(['已完成部署']), '已完成部署');
});

test('StageTracker：跨分片的半截标签不出正文；标签闭合即排队进度事件；代码围栏内原样放行', () => {
  const t = new StageTracker();
  t.beginIteration();
  assert.equal(t.consumeText('先看'), '先看');
  assert.equal(t.consumeText('一下<sta'), '一下');
  assert.equal(t.consumeText('ge>查阅文档</st'), '');
  assert.equal(t.consumeText('age>\n结果如下'), '结果如下', '标签后的换行被吃掉');
  assert.deepEqual(t.takeEvents(), [{ kind: 'stage', text: '查阅文档', stageIndex: 1 }]);
  assert.deepEqual(t.stages, ['查阅文档']);
  // 小结
  assert.equal(t.consumeText('<summary>全部完成</summary>'), '');
  assert.deepEqual(t.takeEvents(), [{ kind: 'summary', text: '全部完成', stageCount: 1 }]);
  assert.equal(t.summaryEmitted, true);
  // 围栏：``` 行开头的 <stage> 不当标签
  const f = new StageTracker();
  assert.equal(f.consumeText('```\n<stage>代码\n```'), '```\n<stage>代码\n```', '围栏内原样放行');
  assert.deepEqual(f.takeEvents(), [], '围栏内不产生阶段');
  // 围栏闭合要等到收尾 ``` 之后的换行才判定；这个换行本身是可见字符
  assert.equal(f.consumeText('\n'), '\n');
  assert.equal(f.consumeText('<stage>真正</stage>'), '');
  assert.deepEqual(f.takeEvents(), [{ kind: 'stage', text: '真正', stageIndex: 1 }], '围栏闭合后恢复识别');
  const g = new StageTracker();
  assert.equal(g.consumeText('你好<stage>没闭合'), '你好');
  assert.equal(g.flushPending(), '<stage>没闭合', '半截标签在收尾时按正文吐出');
});

test('StageTracker：迭代结束 / turn 结束的兜底；与上一阶段相同不重复', () => {
  const t = new StageTracker();
  t.beginIteration();
  t.addTool('echo');
  assert.equal(t.endIteration(), true);
  assert.deepEqual(t.takeEvents(), [{ kind: 'stage', text: '正在执行相关工具操作', stageIndex: 1 }]);
  t.beginIteration();
  t.addTool('echo');
  assert.equal(t.endIteration(), false, '兜底文案与上一阶段相同：不重复登记、不出帧');
  t.beginIteration();
  assert.equal(t.endIteration(), false, '无工具的迭代没有兜底');
  t.endTurn();
  assert.deepEqual(t.takeEvents(), [{ kind: 'summary', text: '已执行相关工具操作', stageCount: 1 }]);
  t.endTurn();
  assert.deepEqual(t.takeEvents(), [], '小结只发一次');
});

// ── 帧序列化器集成（金标准：chat-tool-echo.json 的帧序）──────────────────────────────────────────

const step = (type, extra = {}) => ({ type, seq: 0, time: Date.now(), data: extra });
const chunk = (c) => ({ type: 'chunk', chunk: c });

test('帧序：tool_call_summary → stage_progress → MODEL_CALL_END；AGENT_RESULT → turn_progress_summary → AGENT_END', () => {
  const s = createTurnSerializer({ sessionId: 's1', turnId: 't1' });
  const out = [];
  const push = (frames) => { for (const f of frames) out.push(f); };
  push(settledEventFrames(s, step('turn/start')));
  push(settledEventFrames(s, step('step/start')));
  push(liveStreamFrames(s, chunk({ type: 'tool-call-delta', index: 0, id: 'call_1', name: 'echo', argumentsDelta: '' })));
  push(liveStreamFrames(s, chunk({ type: 'tool-call-delta', index: 0, id: 'call_1', argumentsDelta: '{"text":"x"}' })));
  push(liveStreamFrames(s, chunk({ type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_1', name: 'echo', arguments: '{"text":"x"}' } })));
  push(settledEventFrames(s, step('assistant/message', { usage: { inputTokens: 100, outputTokens: 5, totalTokens: 105 } })));
  push(settledEventFrames(s, step('tool/result', { message: { toolCallId: 'call_1', content: [{ type: 'text', text: '"echo: x"' }] } })));
  push(settledEventFrames(s, step('step/start')));
  push(liveStreamFrames(s, chunk({ type: 'block-start', index: 0, blockType: 'text' })));
  push(liveStreamFrames(s, chunk({ type: 'text-delta', index: 0, text: '好的' })));
  push(liveStreamFrames(s, chunk({ type: 'block-end', index: 0, block: { type: 'text', text: '好的' } })));
  push(settledEventFrames(s, step('assistant/message', { usage: { inputTokens: 120, outputTokens: 2, totalTokens: 122 } })));
  push(settledEventFrames(s, step('turn/end')));
  const types = out.map((f) => f.type);
  assert.deepEqual(types, [
    'AGENT_START', 'MODEL_CALL_START', 'TOOL_CALL_START', 'TOOL_CALL_DELTA', 'TOOL_CALL_END', 'tool_call_summary', 'stage_progress', 'MODEL_CALL_END',
    'TOOL_RESULT_START', 'TOOL_RESULT_TEXT_DELTA', 'TOOL_RESULT_END', 'tool_result_preview',
    'MODEL_CALL_START', 'TEXT_BLOCK_START', 'TEXT_BLOCK_DELTA', 'TEXT_BLOCK_END', 'MODEL_CALL_END',
    'AGENT_RESULT', 'turn_progress_summary', 'AGENT_END',
  ]);
  const stage = out.find((f) => f.type === 'stage_progress');
  assert.deepEqual(stage, { type: 'stage_progress', stageIndex: 1, text: '正在执行相关工具操作', session_id: 's1', replyId: 't1', turnId: 't1' });
  assert.deepEqual(out.find((f) => f.type === 'turn_progress_summary'),
    { type: 'turn_progress_summary', summary: '已执行相关工具操作', stageCount: 1, session_id: 's1', replyId: 't1', turnId: 't1' });
});

test('帧序：模型输出 <stage>/<summary> 时进度帧夹在正文之前，正文只剩干净文本；挂起 / 停止的 turn 不发小结', () => {
  const s = createTurnSerializer({ sessionId: 's1', turnId: 't1' });
  const out = [];
  const push = (frames) => { for (const f of frames) out.push(f); };
  push(settledEventFrames(s, step('turn/start')));
  push(settledEventFrames(s, step('step/start')));
  push(liveStreamFrames(s, chunk({ type: 'text-delta', index: 0, text: '<stage>查阅资料</stage>' })));
  push(liveStreamFrames(s, chunk({ type: 'text-delta', index: 0, text: '找到 3 篇。<summ' })));
  push(liveStreamFrames(s, chunk({ type: 'text-delta', index: 0, text: 'ary>资料已齐</summary>' })));
  assert.deepEqual(out.slice(1).map((f) => f.type), ['MODEL_CALL_START', 'stage_progress', 'TEXT_BLOCK_START', 'TEXT_BLOCK_DELTA', 'turn_progress_summary']);
  assert.equal(out.find((f) => f.type === 'stage_progress').text, '查阅资料');
  assert.equal(out.find((f) => f.type === 'TEXT_BLOCK_DELTA').delta, '找到 3 篇。');
  assert.equal(out.find((f) => f.type === 'turn_progress_summary').summary, '资料已齐');
  // 半截标签 + 未判定前缀在模型调用结束时按正文吐出
  const s2 = createTurnSerializer({ sessionId: 's1', turnId: 't2' });
  settledEventFrames(s2, step('turn/start'));
  settledEventFrames(s2, step('step/start'));
  const tail = [
    ...liveStreamFrames(s2, chunk({ type: 'text-delta', index: 0, text: '你好<stage>没闭合' })),
    ...settledEventFrames(s2, step('assistant/message', { usage: {} })),
  ];
  // 已判定为正文的部分（「你好」）照常流出；半截标签在收尾 flush 时才补一帧
  assert.deepEqual(tail.map((f) => f.type), ['TEXT_BLOCK_START', 'TEXT_BLOCK_DELTA', 'TEXT_BLOCK_DELTA', 'MODEL_CALL_END']);
  assert.deepEqual(tail.filter((f) => f.type === 'TEXT_BLOCK_DELTA').map((f) => f.delta), ['你好', '<stage>没闭合']);
  // 挂起确认（HITL）或被用户停止的 turn：不发兜底小结
  const s3 = createTurnSerializer({ sessionId: 's1', turnId: 't3' });
  s3.awaitingConfirm = true;
  settledEventFrames(s3, step('turn/start'));
  settledEventFrames(s3, step('step/start'));
  liveStreamFrames(s3, chunk({ type: 'tool-call-delta', index: 0, id: 'c', name: 'echo', argumentsDelta: '{}' }));
  liveStreamFrames(s3, chunk({ type: 'block-end', index: 0, block: { type: 'tool-call', id: 'c', name: 'echo', arguments: '{}' } }));
  settledEventFrames(s3, step('assistant/message', { usage: {} }));
  const end3 = settledEventFrames(s3, step('turn/end'));
  assert.deepEqual(end3.map((f) => f.type), ['AGENT_RESULT', 'AGENT_END']);
});
