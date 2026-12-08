/**
 * 帧单测的公共夹具——以 AF 钉版基线的金标准（e2e/af/golden/af/chat-*.json，对 Java 版 AF 实录）为规范：
 * 金标准读取、帧骨架比对、一轮 turn 的驱动器，以及「把 AF 直返场景的金标准还原成 dsh 事件序列」。
 *
 * 帧序列化器单测（test/frames.test.mjs）直接驱动序列化状态；结果直返的服务器侧判定单测
 * （test/contract/direct-return.test.mjs）用同一批事件序列走真实的服务方法，两者比对同一份金标准。
 */
import { readFileSync } from 'node:fs';
import { liveStreamFrames, settledEventFrames } from '@oaf/oaf-server/frames';

export const goldenFrames = (name) => JSON.parse(
  readFileSync(new URL(`../../e2e/af/golden/af/${name}.json`, import.meta.url), 'utf8'),
).frames.map((f) => f.data);

/** 参与逐帧比对的稳定字段（词表字段） */
export const STABLE_FIELDS = [
  'delta', 'toolName', 'toolCallName', 'toolCallId', 'blockId', 'state', 'summary', 'preview', 'stageIndex', 'text',
  'directReturn', 'generateReason', 'tool_call_id', 'tool_call_name', 'media_type', 'data',
];

/** 帧骨架：类型 + 键序 + 稳定字段（直返文本块的 id 是 SDK 每块现生成的随机值，只比有无）。 */
export const skeleton = (frames) => frames.map((f) => ({
  type: f.type,
  keys: Object.keys(f),
  ...Object.fromEntries(STABLE_FIELDS.filter((k) => k in f).map((k) => [k, f.generateReason && k === 'blockId' ? '<block>' : f[k]])),
}));

export const settled = (type, data = {}) => ({ type, seq: 0, time: 0, data });
export const live = (chunk) => ({ type: 'chunk', chunk });

/** AF 帧面 usage → dsh usage（输入计数不含缓存命中）。 */
export const dshUsage = (f) => ({
  inputTokens: f.inputTokens - f.cachedTokens, outputTokens: f.outputTokens, cacheReadTokens: f.cachedTokens, totalTokens: f.totalTokens,
});

/** 直返场景里「工具结果出口」的上下文：本步调用、该结果的原始块与状态。 */
function legacyResult(s, { call, raw, state, last, all, shortCircuit }) {
  // 整批结果收口后判定短路：直返收尾内容 = 最后一个结果的原始块
  const direct = shortCircuit && last ? { callIds: all.map((c) => c.callId), blocks: raw } : null;
  if (raw.length) s.rawResults.set(call.callId, raw);
  if (direct) s.directReturn = direct;
  return settled('tool/result', {
    message: { toolCallId: call.callId, isError: state === 'ERROR', content: raw.filter((b) => b.type === 'text').map((b) => ({ type: 'text', text: b.text })) },
  });
}

/**
 * 驱动一轮 turn：事件按给定顺序喂入，返回全部输出帧。
 * - `set` 步：在喂下一条事件前调整状态；
 * - `tool-result` 步：工具结果出口——onResult 返回随后的 tool/result 结算事件，或 `{ event, pre }`
 *   （pre 是执行起点已先发出的帧，如 TOOL_RESULT_START；缺省按服务器侧契约手工注入）；
 * - before：每步处理前的钩子（服务器侧单测用它挂真实的状态登记）。
 */
export function drive(s, steps, { onResult = legacyResult, before = null } = {}) {
  const out = [];
  for (const [kind, payload] of steps) {
    before?.(s, kind, payload);
    if (kind === 'set') payload(s);
    else if (kind === 'tool-result') {
      const handled = onResult(s, payload);
      const { event, pre = [] } = handled?.event ? handled : { event: handled };
      out.push(...pre, ...settledEventFrames(s, event));
    } else out.push(...(kind === 'live' ? liveStreamFrames(s, payload) : settledEventFrames(s, payload)));
  }
  return out;
}

/**
 * 把 AF 直返场景的金标准还原成 dsh 事件序列：思维 / 工具调用 / 模型正文走活流，结果走结算事件
 * （dsh 序：assistant/message → tool/call → tool/result）。
 *
 * 活流按 dsh 实况还原：OpenAI 式流没有块边界，装配器到流末才按块序统一发 block-end——AF 帧表里的
 * THINKING/TEXT/TOOL_CALL END 不对应活流事件，块切换处的收口由序列化器自己做。工具结果的原始 MCP 块
 * （多 text 块、图片）与短路判定交给 `tool-result` 步；直返文本与完成信号帧由序列化器合成，不喂。
 */
export function directScenario(name) {
  const golden = goldenFrames(name);
  const directTools = new Set(golden.filter((f) => f.type === 'TOOL_CALL_START' && f.directReturn === true).map((f) => f.toolName));
  // 直返文本组（START / 带标记的 DELTA / END）与完成信号帧由序列化器合成：这一组金标准帧不喂
  const skip = new Set();
  golden.forEach((f, i) => {
    if (f.generateReason !== 'TOOL_RETURN_DIRECT') return;
    skip.add(i);
    if (golden[i - 1]?.type === 'TEXT_BLOCK_START') skip.add(i - 1);
    if (golden[i + 1]?.type === 'TEXT_BLOCK_END') skip.add(i + 1);
  });
  const shortCircuit = skip.size > 0;
  const steps = [];
  let step = 0;
  let blockSeq = 0;
  let blocks = []; // 本模型步已开启的活流块（按首次出现序 = dsh 的块序）
  let open = null; // 当前活流中的工具调用块
  let calls = []; // 本模型步的工具调用
  let texts = []; // 当前工具结果的原始块
  let resultsDone = 0; // 本步已收口的结果数
  golden.forEach((f, index) => {
    if (skip.has(index)) return;
    switch (f.type) {
      case 'MODEL_CALL_START':
        step += 1;
        calls = [];
        resultsDone = 0;
        if (step > 1) steps.push(['event', settled('step/start', { turn: 1, step })]);
        break;
      case 'THINKING_BLOCK_START':
        blocks.push({ index: ++blockSeq, blockType: 'reasoning' });
        break;
      case 'THINKING_BLOCK_DELTA': steps.push(['live', live({ type: 'reasoning-delta', index: blocks.at(-1).index, text: f.delta })]); break;
      case 'TOOL_CALL_START':
        open = { index: ++blockSeq, callId: f.toolCallId, name: f.toolName, args: '' };
        blocks.push({ ...open, blockType: 'toolCall' });
        calls.push(open);
        break;
      case 'TOOL_CALL_DELTA':
        open.args += f.delta;
        steps.push(['live', live({ type: 'tool-call-delta', index: open.index, id: f.toolCallId, argumentsDelta: f.delta })]);
        break;
      case 'TEXT_BLOCK_START': blocks.push({ index: ++blockSeq, blockType: 'text' }); break;
      case 'TEXT_BLOCK_DELTA': steps.push(['live', live({ type: 'text-delta', index: blocks.at(-1).index, text: f.delta })]); break;
      case 'MODEL_CALL_END': {
        // 活流收口：本步的块按首次出现序逐个 block-end，随后结算 assistant/message
        for (const b of blocks) {
          if (b.blockType === 'reasoning') steps.push(['live', live({ type: 'block-start', index: b.index, blockType: 'reasoning' })]);
          else if (b.blockType === 'text') steps.push(['live', live({ type: 'block-start', index: b.index, blockType: 'text' })]);
          else steps.push(['live', live({ type: 'block-start', index: b.index, blockType: 'toolCall' })],
            ['live', live({ type: 'tool-call-delta', index: b.index, id: b.callId, name: b.name, argumentsDelta: '' })]);
        }
        steps.splice(0, 0);
        for (const b of blocks) {
          steps.push(['live', live({
            type: 'block-end', index: b.index,
            block: b.blockType === 'reasoning' ? { type: 'reasoning', text: '' }
              : (b.blockType === 'text' ? { type: 'text', text: '' } : { type: 'tool-call', id: b.callId, name: b.name, arguments: b.args }),
          })]);
        }
        steps.push(['event', settled('assistant/message', {
          turn: 1,
          message: { content: calls.map((c) => ({ type: 'tool-call', id: c.callId, name: c.name, arguments: c.args })) },
          usage: dshUsage(f),
        })]);
        for (const c of calls) steps.push(['event', settled('tool/call', { callId: c.callId, name: c.name, arguments: c.args })]);
        blocks = [];
        break;
      }
      case 'TOOL_RESULT_START': texts = []; break;
      case 'TOOL_RESULT_TEXT_DELTA': texts.push({ type: 'text', text: f.delta }); break;
      case 'TOOL_RESULT_DATA_DELTA': texts.push({ type: 'image', data: f.data, mimeType: f.media_type }); break;
      case 'TOOL_RESULT_END': {
        resultsDone += 1;
        const call = calls.find((c) => c.callId === f.toolCallId);
        const raw = texts;
        steps.push(['tool-result', { call, raw, state: f.state, last: resultsDone === calls.length, all: calls, shortCircuit }]);
        // 并行批次里 AF 的两个 START 并列在前：结果块按 END 归属，收口后清空
        texts = [];
        break;
      }
      default: break;
    }
  });
  // 步内的活流事件须先于块声明：把每个 block-start 挪到它的首个增量之前（上面按块序追加在了末尾）
  reorderBlockStarts(steps);
  steps.unshift(['event', settled('turn/start', { turn: 1 })], ['event', settled('step/start', { turn: 1, step })]);
  steps.push(['event', settled('turn/end', { turn: 1 })]);
  return { golden, steps, directTools, shortCircuit };
}

/** 把每个 block-start（及其首片）挪到同索引的首个增量之前，保持其余事件的相对顺序。 */
function reorderBlockStarts(steps) {
  for (let i = 0; i < steps.length; i += 1) {
    const [kind, payload] = steps[i];
    if (kind !== 'live' || payload.chunk.type !== 'block-start') continue;
    const index = payload.chunk.index;
    steps.splice(i, 1);
    let at = -1;
    for (let j = 0; j < i; j += 1) {
      const [k, p] = steps[j];
      if (k === 'live' && p.chunk.index === index && p.chunk.type !== 'block-start') { at = j; break; }
    }
    // 工具调用块的首片（带名字的空参数增量）跟着 block-start 一起挪
    const first = steps[i]?.[0] === 'live' && steps[i][1].chunk.type === 'tool-call-delta' && steps[i][1].chunk.argumentsDelta === '' && steps[i][1].chunk.index === index
      ? steps.splice(i, 1)[0] : null;
    const insert = first ? [['live', payload], first] : [['live', payload]];
    steps.splice(at, 0, ...insert);
    i -= 1;
  }
}
