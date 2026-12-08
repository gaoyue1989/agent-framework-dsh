/**
 * 结果直返的服务器侧判定（OafServerService.applyDirectReturn / armDirectReturn / beginDirectStep）——
 * AF DirectReturnMcpTool + SDK ReActAgent 短路条件的对位。规范出处：钉版 AF 的金标准
 * （e2e/af/golden/af/chat-direct-*.json，帧面）与 DirectReturnMcpToolTest（空内容 / 失败 / 纯图片语义）。
 *
 * 这里不起运行时：用真实的服务方法驱动序列化状态机，再拿帧与 AF 金标准逐帧比。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import OafServerService from '../../packages/oaf-server/lib/index.js';
import { createTurnSerializer, settledEventFrames } from '../../packages/oaf-server/lib/frames.js';
import { directScenario, drive, settled, skeleton } from '../helpers/af-frames.mjs';

const DIRECT = 'mcp__order__render_confirm_card';

/** 服务实例的最小替身：只带这几个方法用到的状态（MCP 元数据、运行时表、落库池）。 */
/** 元数据里 direct_return.tools 按远端裸名声明；缺省只把 render_confirm_card 标成直返。 */
function service({ mcpMeta = new Map([['order', { directReturn: new Set(['render_confirm_card']) }]]) } = {}) {
  const svc = Object.create(OafServerService.prototype);
  const queries = [];
  // 审批规则缺省为空集（真实服务由 AGENTS.md frontmatter 解析而来）；order server 的审批工具按裸名声明
  svc.ctx = { oafLoader: { mcpMeta, mcpServers: ['order'], permission: { allow: new Set(), ask: new Set() } } };
  svc.runtimes = new Map();
  svc.pool = { query: async (sql, params) => (queries.push({ sql: sql.replace(/\s+/g, ' '), params }), [{ affectedRows: 1 }]) };
  svc.queries = queries;
  // 帧出口：执行起点发出的 TOOL_RESULT_START 落这里（真实服务走事件存储 + 广播）
  const outbox = [];
  svc.outbox = outbox;
  svc.emitFrames = async (_rt, frames) => { outbox.push(...frames); };
  svc.drainFrames = () => outbox.splice(0);
  return svc;
}

const rtOf = (svc, sessionId = 's1') => {
  const rt = { sessionId, turnId: 'turn-1', directReturns: new Map() };
  svc.runtimes.set(sessionId, rt);
  return rt;
};

/** dsh-mcp-client 的成功结果形态：value.content = 原始 MCP 块，content = 文本块换行合并的渲染块。 */
const mcpSuccess = (raw) => ({
  isError: false,
  value: { content: raw },
  content: raw.filter((b) => b.type === 'text').map((b) => ({ type: 'text', text: b.text })),
});
/** dsh-mcp-client 的失败形态：isError 结果抛 Error(text) → 工具运行时的错误结果。 */
const mcpFailure = (message) => ({
  content: [{ type: 'text', text: `Error: ${message}` }],
  isError: true,
  error: { message },
});

const execOf = (call) => {
  const exec = { name: call.name, callId: call.callId, concluded: 0 };
  exec.concludeTurn = function conclude() { this.concluded += 1; };
  return exec;
};

test('装配：直返工具集取自 MCP 元数据（config.yaml direct_return.tools → 注册全名）；每步重置整批判定', () => {
  const svc = service();
  const s = createTurnSerializer({ sessionId: 's1' });
  svc.armDirectReturn(s);
  assert.deepEqual([...s.directTools], [DIRECT]);
  // 非直返工具不进集合；元数据缺失的 server 不贡献
  assert.deepEqual([...service({ mcpMeta: new Map() }).directReturnTools()], []);
  // 助手消息带工具调用 → 登记本步调用集、重置判定
  s.batch.ok.add('stale');
  svc.beginDirectStep(s, { data: { message: { content: [{ type: 'text', text: '先查一下' }, { type: 'tool-call', id: 'c1', name: DIRECT, arguments: '{}' }] } } });
  assert.deepEqual(s.stepCallIds, ['c1']);
  assert.deepEqual([...s.batch.ok], []);
  // 恢复段沿用挂起前的调用集与判定
  const next = createTurnSerializer({ sessionId: 's1', turnId: 't2' });
  s.batch.nonDirect = true;
  svc.armDirectReturn(next, s);
  assert.deepEqual(next.stepCallIds, ['c1']);
  assert.equal(next.batch, s.batch, '同一张判定表：挂起前同批其余调用的结论保留');
  assert.deepEqual([...next.directTools], [DIRECT]);
});

test('直返留痕：登记进内存映射（批内每个调用都指向整批原文与收尾 callId）并落 direct_return 表', async () => {
  const svc = service();
  const rt = rtOf(svc);
  svc.recordDirectReturn(rt, ['c1', 'c2'], [{ type: 'text', text: 'a' }]);
  assert.equal(rt.directReturns.get('c1'), rt.directReturns.get('c2'));
  assert.deepEqual(rt.directReturns.get('c1'), { blocks: [{ type: 'text', text: 'a' }], lastCallId: 'c2' });
  assert.equal(svc.queries.length, 2);
  assert.deepEqual(svc.queries[1].params, ['s1', 'c2', 'turn-1', 'c2', '[{"type":"text","text":"a"}]']);
  assert.match(svc.queries[1].sql, /^INSERT INTO direct_return \(session_id, call_id, reply_id, last_call_id, blocks_json\)/);
  // 读回：损坏行按无直返处理
  svc.pool.query = async () => [[
    { call_id: 'c1', last_call_id: 'c2', blocks_json: '[{"type":"text","text":"a"}]' },
    { call_id: 'bad', last_call_id: '', blocks_json: '{not json' },
  ]];
  assert.deepEqual(await svc.loadDirectReturns('s1'), [['c1', { blocks: [{ type: 'text', text: 'a' }], lastCallId: 'c2' }]]);
  // 首次用到时从表里读出；此后内存里的新直返不被表里的旧行覆盖
  rt.directReturns.set('c9', { blocks: [], lastCallId: 'c9' });
  const loaded = await svc.directReturnsOf(rt);
  assert.equal(loaded, rt.directReturns);
  assert.equal(loaded.get('c1').lastCallId, 'c2');
  assert.ok(loaded.has('c9'));
});

test('短路条件：本步调用全是直返工具且全部成功才结论本轮；返回非规范结果对象；空内容归一成 ERROR', () => {
  const svc = service();
  const rt = rtOf(svc);
  const s = createTurnSerializer({ sessionId: 's1' });
  svc.armDirectReturn(s);
  const step = (...calls) => svc.beginDirectStep(s, { data: { message: { content: calls.map(({ id, name }) => ({ type: 'tool-call', id, name, arguments: '{}' })) } } });
  const card = [{ type: 'text', text: 'card' }];

  // ① 单调用直返成功：结论本轮，结果对象是浅拷贝（dsh 只在重新规范化时读 concludeTurn 标记）
  step({ id: 'c1', name: DIRECT });
  const exec = execOf({ name: DIRECT, callId: 'c1' });
  const result = mcpSuccess(card);
  const out = svc.applyDirectReturn(rt, s, exec, result);
  assert.equal(exec.concluded, 1);
  assert.notEqual(out, result);
  assert.deepEqual(out, { ...result });
  assert.deepEqual(s.rawResults.get('c1'), card);
  assert.deepEqual(s.directReturn, { callIds: ['c1'], blocks: card, signaled: false });
  assert.equal(rt.directReturns.get('c1').lastCallId, 'c1');

  // ② 失败：原样放行，不结论
  const s2 = createTurnSerializer({ sessionId: 's1' });
  svc.armDirectReturn(s2);
  svc.beginDirectStep(s2, { data: { message: { content: [{ type: 'tool-call', id: 'c2', name: DIRECT, arguments: '{}' }] } } });
  const failing = mcpFailure('渲染服务暂不可用，请稍后重试');
  const exec2 = execOf({ name: DIRECT, callId: 'c2' });
  assert.equal(svc.applyDirectReturn(rt, s2, exec2, failing), failing);
  assert.equal(exec2.concluded, 0);
  assert.equal(s2.directReturn, null);

  // ③ 空内容（无非空文本、无非文本块）：归一成 AF 同款 ERROR 回模型，不结论
  for (const raw of [[], [{ type: 'text', text: '' }], [{ type: 'text', text: ' \n\t' }]]) {
    const s3 = createTurnSerializer({ sessionId: 's1' });
    svc.armDirectReturn(s3);
    svc.beginDirectStep(s3, { data: { message: { content: [{ type: 'tool-call', id: 'c3', name: DIRECT, arguments: '{}' }] } } });
    const exec3 = execOf({ name: DIRECT, callId: 'c3' });
    const normalized = svc.applyDirectReturn(rt, s3, exec3, mcpSuccess(raw));
    assert.equal(exec3.concluded, 0);
    assert.equal(normalized.isError, true);
    assert.equal(normalized.error.message, "MCP tool 'mcp__order__render_confirm_card' is configured as direct_return but returned empty content; nothing was presented to the user");
    assert.equal(normalized.content[0].text, `Error: ${normalized.error.message}`);
    assert.equal(s3.rawResults.has('c3'), false, '空结果不登记原始块：错误文案走结算事件');
    assert.equal(s3.directReturn, null);
  }
  // 纯图片可呈现
  const s4 = createTurnSerializer({ sessionId: 's1' });
  svc.armDirectReturn(s4);
  svc.beginDirectStep(s4, { data: { message: { content: [{ type: 'tool-call', id: 'c4', name: DIRECT, arguments: '{}' }] } } });
  const exec4 = execOf({ name: DIRECT, callId: 'c4' });
  svc.applyDirectReturn(rt, s4, exec4, mcpSuccess([{ type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }]));
  assert.equal(exec4.concluded, 1);

  // ④ 混批：批内有非直返工具 → 不结论（完成先后无关）
  const s5 = createTurnSerializer({ sessionId: 's1' });
  svc.armDirectReturn(s5);
  svc.beginDirectStep(s5, { data: { message: { content: [
    { type: 'tool-call', id: 'n1', name: 'mcp__order__notify_warehouse', arguments: '{}' },
    { type: 'tool-call', id: 'd1', name: DIRECT, arguments: '{}' },
  ] } } });
  const execD = execOf({ name: DIRECT, callId: 'd1' });
  const execN = execOf({ name: 'mcp__order__notify_warehouse', callId: 'n1' });
  svc.applyDirectReturn(rt, s5, execD, mcpSuccess(card));
  assert.equal(execD.concluded, 0, '批内另一个调用还没出结果');
  svc.applyDirectReturn(rt, s5, execN, mcpSuccess([{ type: 'text', text: 'ok' }]));
  assert.equal(execD.concluded + execN.concluded, 0);
  assert.equal(s5.directReturn, null);

  // ⑤ 批内一个失败 / 一个被白名单拦截（不出结果）→ 不结论
  const s6 = createTurnSerializer({ sessionId: 's1' });
  svc.armDirectReturn(s6);
  svc.beginDirectStep(s6, { data: { message: { content: [
    { type: 'tool-call', id: 'a', name: DIRECT, arguments: '{}' },
    { type: 'tool-call', id: 'b', name: DIRECT, arguments: '{}' },
  ] } } });
  const execA = execOf({ name: DIRECT, callId: 'a' });
  svc.applyDirectReturn(rt, s6, execA, mcpSuccess([{ type: 'text', text: 'A' }]));
  assert.equal(execA.concluded, 0, '同批的 b 还没出结果');
  svc.applyDirectReturn(rt, s6, execOf({ name: DIRECT, callId: 'b' }), mcpFailure('boom'));
  assert.equal(execA.concluded, 0);

  // ⑥ 多个直返全部成功：最后一个结果出口处结论一次；收尾内容 = 整批原文按模型序拼接
  const s7 = createTurnSerializer({ sessionId: 's1' });
  svc.armDirectReturn(s7);
  svc.beginDirectStep(s7, { data: { message: { content: [
    { type: 'tool-call', id: 'x', name: DIRECT, arguments: '{}' },
    { type: 'tool-call', id: 'y', name: DIRECT, arguments: '{}' },
  ] } } });
  const execY = execOf({ name: DIRECT, callId: 'y' });
  const execX = execOf({ name: DIRECT, callId: 'x' });
  svc.applyDirectReturn(rt, s7, execY, mcpSuccess([{ type: 'text', text: 'Y' }]));
  assert.equal(execY.concluded, 0);
  svc.applyDirectReturn(rt, s7, execX, mcpSuccess([{ type: 'text', text: 'X' }]));
  assert.equal(execX.concluded, 1, '后完成的那个调用出口处结论');
  assert.deepEqual(s7.directReturn, {
    callIds: ['x', 'y'],
    blocks: [{ type: 'text', text: 'X' }, { type: 'text', text: 'Y' }],
    signaled: false,
  });
  assert.equal(rt.directReturns.get('x'), rt.directReturns.get('y'));
  assert.equal(rt.directReturns.get('x').lastCallId, 'y');
});

test('确认恢复段：挂起前的同批结论保留——其余调用已成功则放行后结论，其余调用是普通工具则不结论', () => {
  const svc = service();
  const rt = rtOf(svc);
  // 挂起段：直返工具 a 挂起确认，同批 b 已成功
  const suspended = createTurnSerializer({ sessionId: 's1', turnId: 't1' });
  svc.armDirectReturn(suspended);
  svc.beginDirectStep(suspended, { data: { message: { content: [
    { type: 'tool-call', id: 'a', name: DIRECT, arguments: '{}' },
    { type: 'tool-call', id: 'b', name: DIRECT, arguments: '{}' },
  ] } } });
  svc.applyDirectReturn(rt, suspended, execOf({ name: DIRECT, callId: 'b' }), mcpSuccess([{ type: 'text', text: 'B' }]));
  const resumed = createTurnSerializer({ sessionId: 's1', turnId: 't2' });
  svc.armDirectReturn(resumed, suspended);
  const execA = execOf({ name: DIRECT, callId: 'a' });
  svc.applyDirectReturn(rt, resumed, execA, mcpSuccess([{ type: 'text', text: 'A' }]));
  assert.equal(execA.concluded, 1, '批内两个直返调用都成功 → 恢复段结论本轮');
  assert.deepEqual(resumed.directReturn.blocks, [{ type: 'text', text: 'A' }], '恢复段的收尾内容只有本次结果的原文（b 的结果在挂起段已下发）');

  // 同批其余调用是非直返工具：不结论
  const mixed = createTurnSerializer({ sessionId: 's1', turnId: 't3' });
  svc.armDirectReturn(mixed);
  svc.beginDirectStep(mixed, { data: { message: { content: [
    { type: 'tool-call', id: 'a', name: DIRECT, arguments: '{}' },
    { type: 'tool-call', id: 'n', name: 'mcp__order__notify_warehouse', arguments: '{}' },
  ] } } });
  svc.applyDirectReturn(rt, mixed, execOf({ name: 'mcp__order__notify_warehouse', callId: 'n' }), mcpSuccess([{ type: 'text', text: 'N' }]));
  const resumed2 = createTurnSerializer({ sessionId: 's1', turnId: 't4' });
  svc.armDirectReturn(resumed2, mixed);
  const execA2 = execOf({ name: DIRECT, callId: 'a' });
  svc.applyDirectReturn(rt, resumed2, execA2, mcpSuccess([{ type: 'text', text: 'A' }]));
  assert.equal(execA2.concluded, 0);
});

test('端到端（单元级）：真实的服务方法驱动序列化状态机，帧与 AF 金标准逐帧一致', () => {
  // 元数据 = 金标准里带 directReturn 标记的工具（按远端裸名声明）
  const metaOf = (directTools) => new Map([['order', { directReturn: new Set([...directTools].map((n) => n.slice('mcp__order__'.length))) }]]);
  /** 跑一个 AF 直返场景：活流 / 结算事件喂序列化器，工具结果出口走真实判定。 */
  const run = (name, { emptyRaw = false } = {}) => {
    const { golden, steps, directTools, shortCircuit } = directScenario(name);
    const svc = service({ mcpMeta: metaOf(directTools) });
    const rt = rtOf(svc);
    const s = createTurnSerializer({ sessionId: 's1' });
    svc.armDirectReturn(s);
    const execs = new Map();
    const frames = drive(s, steps, {
      // 助手消息落日志时的状态登记（服务器在 session/event 上做的）
      before: (state, kind, payload) => {
        if (kind === 'event' && payload.type === 'assistant/message') svc.beginDirectStep(state, payload);
      },
      // 工具结果出口：先走执行起点（TOOL_RESULT_START），再按 dsh-mcp-client 的结果形态交给真实判定
      onResult: (state, { call, raw, state: resultState }) => {
        const exec = execOf(call);
        execs.set(call.callId, exec);
        svc.emitResultStarts(rt, state, exec);
        const pre = svc.drainFrames();
        // 空内容场景：MCP 实际返回空数组（金标准里的错误文案是服务器归一之后的）
        const result = emptyRaw
          ? mcpSuccess([])
          : (resultState === 'ERROR' ? mcpFailure(raw.map((b) => b.text).join('\n').replace(/^Error: /, '')) : mcpSuccess(raw));
        const out = svc.applyDirectReturn(rt, state, exec, result);
        return {
          pre,
          event: settled('tool/result', {
            message: { toolCallId: call.callId, isError: out.isError === true, content: out.isError ? out.content : mcpSuccess(raw).content },
          }),
        };
      },
    });
    return { golden, frames, execs, rt, shortCircuit };
  };

  // 短路的场景（render / two-part / image）：结论本轮 + 留痕；不短路的（fail / empty / mixed）：既不结论也不留痕
  for (const [name, emptyRaw] of [['chat-direct-render'], ['chat-direct-two-part'], ['chat-direct-image'], ['chat-direct-fail'], ['chat-direct-mixed'], ['chat-direct-empty', true]]) {
    const { golden, frames, execs, rt, shortCircuit } = run(name, { emptyRaw });
    assert.deepEqual(skeleton(frames), skeleton(golden), name);
    const concluded = [...execs.values()].reduce((sum, e) => sum + e.concluded, 0);
    assert.equal(concluded, shortCircuit ? 1 : 0, `${name}：${shortCircuit ? '整批直返成功 → 结论本轮' : '失败 / 空内容 / 混批 → 不结论'}`);
    assert.equal(rt.directReturns.size, shortCircuit ? execs.size : 0, `${name}：直返留痕`);
  }
  // 混批（普通工具 + 直返工具）：AF 在执行起点一起发出两个 TOOL_RESULT_START，其后才是各自的结果
  const mixed = run('chat-direct-mixed');
  assert.deepEqual(mixed.frames.filter((f) => f.type === 'TOOL_RESULT_START').map((f) => f.toolCallName),
    ['mcp__order__notify_warehouse', 'mcp__order__render_confirm_card']);
});

test('TOOL_RESULT_START 的发出时机：一批调用在执行起点一起发（同调用只发一次）；审批挂起中的调用等放行后再发', () => {
  const svc = service({ mcpMeta: new Map([['order', { directReturn: new Set() }]]) });
  svc.ctx.oafLoader.permission.ask.add('submit_order');
  const rt = rtOf(svc);
  const s = createTurnSerializer({ sessionId: 's1' });
  svc.armDirectReturn(s);
  const NAMES = { n: 'mcp__order__notify_warehouse', x: 'mcp__order__submit_order' };
  svc.beginDirectStep(s, { data: { message: { content: [
    { type: 'tool-call', id: 'n', name: NAMES.n, arguments: '{}' },
    { type: 'tool-call', id: 'x', name: NAMES.x, arguments: '{}' },
  ] } } });
  for (const [id, name] of Object.entries(NAMES)) s.toolNames.set(id, name);
  // 普通工具先开始执行：本步里非审批挂起的调用一起发 START；审批工具不发
  svc.emitResultStarts(rt, s, { callId: 'n', name: NAMES.n });
  const [startN] = svc.drainFrames();
  assert.deepEqual([[startN.type, startN.toolCallId, startN.toolCallName, Object.keys(startN)]],
    [['TOOL_RESULT_START', 'n', NAMES.n, ['type', 'id', 'session_id', 'toolCallId', 'toolCallName', 'replyId', 'turnId']]]);
  // 审批通过、真正开始执行：此刻才发
  svc.emitResultStarts(rt, s, { callId: 'x', name: NAMES.x });
  assert.deepEqual(svc.drainFrames().map((f) => [f.type, f.toolCallId]), [['TOOL_RESULT_START', 'x']]);
  // 结算事件沿用执行起点的 replyId，且不重发 START
  const frames = settledEventFrames(s, settled('tool/result', { message: { toolCallId: 'n', content: [{ type: 'text', text: 'ok' }] } }));
  assert.deepEqual(frames.map((f) => f.type), ['TOOL_RESULT_TEXT_DELTA', 'TOOL_RESULT_END', 'tool_result_preview']);
  assert.deepEqual(frames.slice(0, 2).map((f) => f.replyId), [startN.replyId, startN.replyId], '增量 / END 沿用执行起点定下的结果级 replyId');
  // 没经过执行入口的调用（白名单拦截）：结算事件兜底发 START
  const denied = settledEventFrames(s, settled('tool/result', { message: { toolCallId: 'd', isError: true, content: [{ type: 'text', text: 'Error: denied' }] } }));
  assert.equal(denied[0].type, 'TOOL_RESULT_START');
});
