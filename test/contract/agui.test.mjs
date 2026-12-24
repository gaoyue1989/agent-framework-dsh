/**
 * AG-UI 协议编解码、续传渲染与 resume 翻译契约单测（TDD）。
 * 规范出处：AF `controller/AguiEventCodec.java`、`AguiTailRenderer.java`、`AguiRunController.java`
 * 与 `e2e/tests/api-agui.spec.ts`（AG1-AG6）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createAguiCodec,
  createAguiTailRenderer,
  extractLatestUserText,
  isAguiEnabled,
  runErrorFrame,
  splitAguiArray,
  translateResumes,
} from '@oaf/oaf-server/agui';
import { tailStream } from '@oaf/oaf-server/tailer';
import { SseWriter } from '@oaf/oaf-server/sse';

test('isAguiEnabled：AF 7737a6b7 起缺省开启，显式 false/0/no/off 关闭', () => {
  assert.equal(isAguiEnabled({}), true);
  assert.equal(isAguiEnabled({ AGENT_AGUI_ENABLED: '' }), true);
  assert.equal(isAguiEnabled({ AGENT_AGUI_ENABLED: 'false' }), false);
  assert.equal(isAguiEnabled({ AGENT_AGUI_ENABLED: '0' }), false);
  assert.equal(isAguiEnabled({ AGENT_AGUI_ENABLED: 'off' }), false);
  assert.equal(isAguiEnabled({ AGENT_AGUI_ENABLED: 'true' }), true);
  assert.equal(isAguiEnabled({ AGENT_AGUI_ENABLED: 'TRUE' }), true);
  assert.equal(isAguiEnabled({ AGENT_AGUI_ENABLED: '1' }), true);
});

test('AguiCodec：基础文本流 AGENT_START → TEXT_BLOCK_* → AGENT_END', () => {
  const codec = createAguiCodec('sess-1', 'run-1');

  const start = codec.encode({ type: 'AGENT_START', session_id: 'sess-1', replyId: 'r0' });
  assert.equal(start.length, 1);
  assert.equal(start[0].type, 'RUN_STARTED');
  assert.equal(start[0].threadId, 'sess-1');
  assert.equal(start[0].runId, 'run-1');

  // 空 TEXT_BLOCK_START 延迟发帧（首个 DELTA 才产出 START+CONTENT 成对）
  assert.equal(codec.encode({ type: 'TEXT_BLOCK_START' }), null);

  const d1 = codec.encode({ type: 'TEXT_BLOCK_DELTA', delta: '你好' });
  assert.equal(d1.length, 2);
  assert.equal(d1[0].type, 'TEXT_MESSAGE_START');
  assert.equal(d1[0].threadId, 'sess-1');
  assert.equal(d1[0].runId, 'run-1');
  assert.equal(d1[0].role, 'assistant');
  assert.ok(d1[0].messageId);
  assert.equal(d1[1].type, 'TEXT_MESSAGE_CONTENT');
  assert.equal(d1[1].messageId, d1[0].messageId);
  assert.equal(d1[1].delta, '你好');

  const d2 = codec.encode({ type: 'TEXT_BLOCK_DELTA', delta: '世界' });
  assert.equal(d2.length, 1);
  assert.equal(d2[0].type, 'TEXT_MESSAGE_CONTENT');
  assert.equal(d2[0].messageId, d1[0].messageId);
  assert.equal(d2[0].delta, '世界');

  const endBlock = codec.encode({ type: 'TEXT_BLOCK_END' });
  assert.equal(endBlock.length, 1);
  assert.equal(endBlock[0].type, 'TEXT_MESSAGE_END');
  assert.equal(endBlock[0].messageId, d1[0].messageId);

  const finished = codec.encode({ type: 'AGENT_END', usage: {} });
  assert.equal(finished.length, 1);
  assert.equal(finished[0].type, 'RUN_FINISHED');
  assert.equal(finished[0].threadId, 'sess-1');
  assert.equal(finished[0].runId, 'run-1');
  assert.equal(finished[0].outcome, undefined);
});

test('AguiCodec：工具调用与工具结果 TOOL_CALL_* → TOOL_CALL_RESULT', () => {
  const codec = createAguiCodec('sess-2', 'run-2');

  const tcStart = codec.encode({ type: 'TOOL_CALL_START', toolCallId: 'call-1', toolName: 'bench_echo' });
  assert.deepEqual(tcStart.map(e => e.type), ['TOOL_CALL_START']);
  assert.equal(tcStart[0].toolCallId, 'call-1');
  assert.equal(tcStart[0].toolCallName, 'bench_echo');

  const tcArgs = codec.encode({ type: 'TOOL_CALL_DELTA', toolCallId: 'call-1', delta: '{"text":"hi"}' });
  assert.deepEqual(tcArgs.map(e => e.type), ['TOOL_CALL_ARGS']);
  assert.equal(tcArgs[0].delta, '{"text":"hi"}');

  const tcEnd = codec.encode({ type: 'TOOL_CALL_END', toolCallId: 'call-1', toolCallName: 'bench_echo' });
  assert.deepEqual(tcEnd.map(e => e.type), ['TOOL_CALL_END']);

  assert.equal(codec.encode({ type: 'TOOL_RESULT_START', toolCallId: 'call-1', toolCallName: 'bench_echo' }), null);
  assert.equal(codec.encode({ type: 'TOOL_RESULT_TEXT_DELTA', toolCallId: 'call-1', delta: 'echo: ' }), null);
  assert.equal(codec.encode({ type: 'TOOL_RESULT_TEXT_DELTA', toolCallId: 'call-1', delta: 'hi' }), null);

  const resEnd = codec.encode({ type: 'TOOL_RESULT_END', toolCallId: 'call-1', toolCallName: 'bench_echo', state: 'SUCCESS' });
  assert.equal(resEnd.length, 1);
  assert.equal(resEnd[0].type, 'TOOL_CALL_RESULT');
  assert.equal(resEnd[0].toolCallId, 'call-1');
  assert.equal(resEnd[0].content, 'echo: hi');
  assert.equal(resEnd[0].role, 'tool');
  assert.ok(resEnd[0].messageId);
});

test('AguiCodec：HITL permission_ask 登记 interrupt，由 AGENT_END 的 RUN_FINISHED 统一携带（AG3）', () => {
  const codec = createAguiCodec('sess-3', 'run-3');
  const askPa = codec.encode({
    type: 'permission_ask',
    reply_id: 'run-3',
    tool_calls: [{ tool_call_id: 'call-9', name: 'mcp__approval__submit', input: { app: 'a1' } }],
  });
  assert.equal(askPa, null, 'permission_ask 自身不产 AG-UI 帧');

  const endFrames = codec.encode({ type: 'AGENT_END' });
  const finished = endFrames.find(f => f.type === 'RUN_FINISHED');
  assert.ok(finished, 'AGENT_END 产出 RUN_FINISHED');
  assert.equal(finished.outcome?.type, 'interrupt');
  assert.equal(finished.outcome?.interrupts?.length, 1);
  const it = finished.outcome.interrupts[0];
  assert.equal(it.id, 'run-3:call-9');
  assert.equal(it.reason, 'tool_call');
  assert.equal(it.toolCallId, 'call-9');
  assert.equal(it.metadata['agentscope.interruptKind'], 'permission_confirm');
  assert.equal(it.metadata.toolName, 'mcp__approval__submit');
  assert.deepEqual(it.metadata.toolInput, { app: 'a1' });
  assert.deepEqual(it.responseSchema.required, ['approved']);
});

test('AguiCodec：error → RUN_ERROR；cancelled / 合成帧 → CUSTOM', () => {
  const codec = createAguiCodec('sess-4', 'run-4');
  const err = codec.encode({ type: 'error', error: 'boom' });
  assert.equal(err[0].type, 'RUN_ERROR');
  assert.equal(err[0].message, 'boom');
  assert.equal(err[0].code, 'PLATFORM_ERROR');

  const cancel = codec.encode({ type: 'cancelled', reason: 'user_stopped' });
  assert.equal(cancel[0].type, 'CUSTOM');
  assert.equal(cancel[0].name, 'platform.control');
  assert.deepEqual(cancel[0].value, { kind: 'cancelled', reason: 'user_stopped' });

  const fileReady = codec.encode({ type: 'file_ready', file_id: 'f-1', file_name: 'a.txt' });
  assert.equal(fileReady[0].type, 'CUSTOM');
  assert.equal(fileReady[0].name, 'file_ready');
  assert.equal(fileReady[0].value.file_id, 'f-1');
});

test('extractLatestUserText：支持纯文本与多块数组，跳过非 user 消息', () => {
  assert.equal(extractLatestUserText(null), null);
  assert.equal(extractLatestUserText([{ role: 'assistant', content: 'hi' }]), null);
  assert.equal(extractLatestUserText([
    { role: 'user', content: '第一问' },
    { role: 'assistant', content: '答' },
    { role: 'user', content: [{ type: 'text', text: '第' }, { type: 'text', text: '二问' }] },
  ]), '第二问');
});

test('translateResumes：严格布尔 approved 判定与非法 interruptId 拒绝（AG4/AG6）', () => {
  const results = translateResumes([
    { interruptId: 'run-1:call-a', status: 'resolved', payload: { approved: true } },
    { interruptId: 'run-1:call-b', status: 'resolved', payload: { approved: false } },
    { interruptId: 'run-1:call-c', status: 'cancelled', payload: {} },
    { interruptId: 'run-1:call-d', status: 'resolved', payload: { approved: true, acceptRule: true } },
    { interruptId: 'run-1:call-e', status: 'resolved', payload: { approved: 'true' } },
  ]);
  assert.deepEqual(results, [
    { tool_call_id: 'call-a', confirmed: true, accept_rule: false },
    { tool_call_id: 'call-b', confirmed: false, accept_rule: false },
    { tool_call_id: 'call-c', confirmed: false, accept_rule: false },
    { tool_call_id: 'call-d', confirmed: true, accept_rule: true },
    { tool_call_id: 'call-e', confirmed: false, accept_rule: false },
  ]);

  assert.throws(() => translateResumes([{ interruptId: 'no-colon', status: 'resolved', payload: { approved: true } }]));
  assert.throws(() => translateResumes([{ interruptId: '', status: 'resolved', payload: {} }]));
  assert.throws(() => translateResumes([{ interruptId: ':trailing', status: 'resolved', payload: {} }]));
  assert.throws(() => translateResumes([{ interruptId: 'leading:', status: 'resolved', payload: {} }]));
});

test('AguiTailRenderer + tailStream：同 seq 多帧拆分、native 降级、无双终态与游标续传（AG5）', async () => {
  const renderer = createAguiTailRenderer('sess-5', 'run-5');
  assert.deepEqual(renderer.doneFrames(), []);
  assert.equal(renderer.interruptedFrames()[0].type, 'CUSTOM');
  assert.equal(renderer.interruptedFrames()[0].value.kind, 'interrupted');
  assert.equal(renderer.errorFrames('boom')[0].type, 'RUN_ERROR');
  assert.equal(renderer.errorFrames('boom')[0].message, 'boom');
  assert.deepEqual(splitAguiArray('not-json'), []);

  const events = [
    {
      seq: 1, type: 'AGENT_START', replyId: 'run-5',
      payload: JSON.stringify({ type: 'AGENT_START' }),
      aguiPayload: JSON.stringify([{ type: 'RUN_STARTED', threadId: 'sess-5', runId: 'run-5' }]),
    },
    {
      seq: 2, type: 'TEXT_BLOCK_DELTA', replyId: 'run-5',
      payload: JSON.stringify({ type: 'TEXT_BLOCK_DELTA', delta: 'hi' }),
      aguiPayload: JSON.stringify([
        { type: 'TEXT_MESSAGE_START', threadId: 'sess-5', runId: 'run-5', messageId: 'm1', role: 'assistant' },
        { type: 'TEXT_MESSAGE_CONTENT', threadId: 'sess-5', runId: 'run-5', messageId: 'm1', delta: 'hi' },
      ]),
    },
    {
      seq: 3, type: 'MODEL_CALL_END', replyId: 'run-5',
      payload: JSON.stringify({ type: 'MODEL_CALL_END' }),
      aguiPayload: null,
    },
    {
      seq: 4, type: 'AGENT_END', replyId: 'run-5',
      payload: JSON.stringify({ type: 'AGENT_END' }),
      aguiPayload: JSON.stringify([{ type: 'RUN_FINISHED', threadId: 'sess-5', runId: 'run-5' }]),
    },
  ];
  const store = {
    async *queryAfter(_sid, _rid, afterSeq) {
      for (const e of events) if (e.seq > afterSeq) yield e;
    },
  };

  // 从游标 1 续传：跳过 seq=1，拆出 seq=2 的两帧、seq=3 的 native 降级帧、seq=4 的 RUN_FINISHED，不补 done
  const out = [];
  const writer = new SseWriter({ write: t => out.push(t), end: () => out.push('<end>') }, 0);
  const reason = await tailStream({
    store,
    leaseHeld: async () => false,
    probe: async () => ({ running: false, finished: true, interrupted: false }),
    findIntent: async () => null,
    openWriter: () => writer,
    signal: new AbortController().signal,
    sessionId: 'sess-5',
    replyId: 'run-5',
    afterSeq: 1,
    pollMs: 1,
    heartbeatMs: 0,
    renderer,
  });
  assert.equal(reason, 'done');
  assert.deepEqual(out, [
    'id:2\ndata:{"type":"TEXT_MESSAGE_START","threadId":"sess-5","runId":"run-5","messageId":"m1","role":"assistant"}\n\n',
    'id:2\ndata:{"type":"TEXT_MESSAGE_CONTENT","threadId":"sess-5","runId":"run-5","messageId":"m1","delta":"hi"}\n\n',
    'id:3\ndata:{"type":"CUSTOM","threadId":"sess-5","runId":"run-5","name":"platform.native_event","value":{"type":"MODEL_CALL_END"}}\n\n',
    'id:4\ndata:{"type":"RUN_FINISHED","threadId":"sess-5","runId":"run-5"}\n\n',
    ':connected\n\n',
    '<end>',
  ]);

  const errFrame = runErrorFrame('sess-5', 'run-5', 'invalid_resume: bad');
  assert.equal(errFrame.type, 'RUN_ERROR');
  assert.equal(errFrame.threadId, 'sess-5');
  assert.equal(errFrame.runId, 'run-5');
  assert.equal(errFrame.message, 'invalid_resume: bad');
});
