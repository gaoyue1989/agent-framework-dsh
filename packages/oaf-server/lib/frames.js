/**
 * AF SSE 帧序列化器——dsh 事件/活流帧 → agent-framework 前端契约帧
 * （钉版 a98771a3 的 `AgentEventSseSerializer` + `ChatStreamController` 合成帧词表）。
 *
 * 纯函数 + 每 turn 状态机，无 IO；单测钉帧序与字段（金标准：e2e/af/golden/af/chat-*.json）。
 *
 * 帧面通则（AF 序列化器的键序与字段逐条对位）：
 * - SDK 事件帧：`type, id, session_id, <类型字段>, replyId[, blockId][, turnId]`
 *   - `id` = 事件 id（32 位 hex）；`session_id` 每帧恒带（客户端拿任何一帧都能归属会话）
 *   - `replyId` 是 SDK 事件自带的 id（agent 级 / 模型调用级 / 块级，同一 turn 内可能各不相同）；
 *     没有 SDK id 的事件（TEXT_BLOCK_*、AGENT_RESULT）由写路径补成 turnId
 *   - `turnId` 是 turn 信封 id（每轮一个 UUID，= /status 的 reply_id、落库的 r 字段）；
 *     **delta 帧不带**（token 热路径零重写），改带 `blockId`
 * - 合成帧（tool_call_summary / stage_progress / …）：无 `id`，`replyId` = turnId，末尾补 session_id / turnId
 *
 * 映射决策（dsh 事件 → AF 帧）：
 * - TEXT / THINKING / TOOL_CALL 的 delta 来自 `agent/assistant-stream` 活流帧
 * - AGENT_START、MODEL_CALL_*、TOOL_RESULT_*、AGENT_RESULT、AGENT_END 来自 `session/event` 结算事件；
 *   TOOL_CALL_END 来自活流块收口（结算 tool/call 来得更晚，摘要要紧跟 END）
 * - tool/call 结算事件在活流未发过该 callId 时补发 START+END（参数完整、无 DELTA）；
 *   冷恢复/纯回放路径即由此覆盖
 *
 * @module @oaf/oaf-server/frames
 */
import { randomUUID } from 'node:crypto';

/** AF 事件 id：UUID 去连字符（32 位 hex） */
const newEventId = () => randomUUID().replaceAll('-', '');

/** 文本/思维块的 blockId（SDK 的块标识即块类型名） */
const BLOCK_ID = { text: 'text', reasoning: 'thinking' };

/** 创建一个 turn 的序列化状态机（每 turn 一个；turn 事件间共享由调用方保证）。
 *  summaryToolName：摘要文案里的工具名归一（AF 摘要用裸名，如 `执行 submit_application`；帧面 toolName 恒为全名）。 */
export function createTurnSerializer({ sessionId, turnId = randomUUID(), createdAtMs = Date.now(), summaryToolName }) {
  return {
    sessionId,
    turnId,
    /** AGENT_START 的 replyId（AF 为 SDK agent 级 id，与 turnId 不同） */
    startReplyId: newEventId(),
    /** 当前模型调用的 replyId（step/start 换新；本轮 delta / TOOL_CALL_* / MODEL_CALL_* 共用） */
    stepReplyId: newEventId(),
    createdAtMs,
    /** turn 起始墙钟（AGENT_END.elapsed_ms 的基准） */
    startedAt: Date.now(),
    /** turn 级用量汇总（MODEL_CALL_END 逐次累加，AGENT_END 携带） */
    usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0, totalTokens: 0, modelCalls: 0 },
    /** 帧面工具名：恒为注册全名（AF 帧表、模型可见名、history 全部是 mcp__{server}__{tool}） */
    displayName: (n) => n,
    summaryName: summaryToolName ?? (n => n),
    /** 活流块索引 → { kind, callId? }（block-start 开、block-end 关）。 */
    openBlocks: new Map(),
    /** 已从活流发过 START 的 toolCallId（结算 tool/call 据此去重）。 */
    liveToolCalls: new Set(),
    /** 已发过 TOOL_CALL_END 的 toolCallId（块收口与结算兜底只发一次）。 */
    endedToolCalls: new Set(),
    /** toolCallId → TOOL_RESULT_* 帧的 replyId（AF 为工具结果自带的 id） */
    resultReplyIds: new Map(),
    /** 已发过 tool_call_summary 的 callId（每调用一次）。 */
    summarizedCalls: new Set(),
    /** callId → 原始参数 JSON 串（活流分片累积 + tool/call 结算登记，摘要生成用）。 */
    toolArgs: new Map(),
    /** HITL 恢复段需补发「执行 X」兜底摘要的 callId 集合（服务器注入）。 */
    resumeSummaries: new Set(),
    /** 被人工拒绝的 callId → TOOL_RESULT_END 用 DENIED 态。 */
    deniedCalls: new Set(),
    /** callId → 工具名（tool/call 结算或活流 delta 首帧登记；tool/result 取名用）。 */
    toolNames: new Map(),
  };
}

/** SDK 事件帧（键序：type, id, session_id, 类型字段, replyId[, blockId][, turnId]）。 */
function sdkFrame(s, type, fields, { replyId = s.turnId, blockId, delta = false } = {}) {
  const payload = { type, id: newEventId(), session_id: s.sessionId, ...fields };
  payload.replyId = replyId;
  if (blockId !== undefined) payload.blockId = blockId;
  if (!delta) payload.turnId = s.turnId;
  return payload;
}

/** 合成帧（无 id；replyId = turnId）。sessionFirst：session_id 排在 replyId 之前（AF 进度帧的构造序）。 */
function syntheticFrame(s, type, fields, { sessionFirst = false } = {}) {
  const tail = sessionFirst
    ? { session_id: s.sessionId, replyId: s.turnId, turnId: s.turnId }
    : { replyId: s.turnId, session_id: s.sessionId, turnId: s.turnId };
  return { type, ...fields, ...tail };
}

/** 思维/文本块类型 → AF 帧前缀。 */
function blockPrefix(blockType) {
  if (blockType === 'reasoning') return 'THINKING_BLOCK';
  if (blockType === 'text') return 'TEXT_BLOCK';
  return null; // 其余块类型（toolCall 等）不走 *_BLOCK_* 帧
}

/**
 * dsh usage → AF 帧面 usage（全量口径，对齐 OpenAI `prompt_tokens` / AF `ModelCallEndEvent`）。
 *
 * dsh 侧的 `inputTokens` 是**缓存未命中增量**：pi-ai 归一化 `input = promptTokens − cacheRead − cacheWrite`
 * （`@earendil-works/pi-ai` openai-completions 适配层），命中部分落在 `cacheReadTokens`/`cacheWriteTokens`。
 * 直接上报会让多轮对话的 input 趋近 0（缓存命中率逐轮升高时），下游按 MODEL_CALL_END 做的
 * token 统计、成本核算与跨运行时对比全部严重低估——故帧面按全量口径还原。
 *
 * 注意 `totalTokens` 无需相加：pi-ai 的 `totalTokens = input + output + cacheRead + cacheWrite` 本就是全量，
 * 直接透传即与「全量 input + output」自洽（修复前二者互相矛盾）。
 *
 * @param {{inputTokens?: number, outputTokens?: number, totalTokens?: number,
 *          cacheReadTokens?: number, cacheWriteTokens?: number}} u dsh `assistant/message` 的 usage
 * @returns {{inputTokens: number, outputTokens: number, cachedTokens: number, totalTokens: number}}
 *          AF 帧面 usage 四字段（cachedTokens = 命中缓存的部分，AF 取 usage.cachedTokens）
 */
export function frameUsage(u) {
  const cacheRead = Number(u.cacheReadTokens ?? 0);
  const cacheWrite = Number(u.cacheWriteTokens ?? 0);
  const input = Number(u.inputTokens ?? 0) + cacheRead + cacheWrite;
  const output = Number(u.outputTokens ?? 0);
  return {
    inputTokens: input,
    outputTokens: output,
    cachedTokens: cacheRead,
    totalTokens: Number.isFinite(Number(u.totalTokens)) ? Number(u.totalTokens) : input + output,
  };
}

/**
 * 活流帧 → AF 帧（0..n 帧）。frame 为 dsh `agent/assistant-stream` 的 frame。
 */
export function liveStreamFrames(s, frame) {
  if (frame.type !== 'chunk') return [];
  const c = frame.chunk;
  switch (c.type) {
    case 'block-start': {
      const prefix = blockPrefix(c.blockType);
      if (!prefix) return [];
      s.openBlocks.set(c.index, { kind: c.blockType });
      return [sdkFrame(s, `${prefix}_START`, {})];
    }
    case 'text-delta': {
      // 无 block-start 的裸 delta（部分网关形态）：懒开块
      const frames = [];
      if (!findOpenByKind(s, 'text')) {
        s.openBlocks.set(`text-${s.openBlocks.size}`, { kind: 'text', orphan: true });
        frames.push(sdkFrame(s, 'TEXT_BLOCK_START', {}));
      }
      frames.push(sdkFrame(s, 'TEXT_BLOCK_DELTA', { delta: c.text },
        { replyId: s.stepReplyId, blockId: BLOCK_ID.text, delta: true }));
      return frames;
    }
    case 'reasoning-delta': {
      const frames = [];
      if (!findOpenByKind(s, 'reasoning')) {
        s.openBlocks.set(`reasoning-${s.openBlocks.size}`, { kind: 'reasoning', orphan: true });
        frames.push(sdkFrame(s, 'THINKING_BLOCK_START', {}));
      }
      frames.push(sdkFrame(s, 'THINKING_BLOCK_DELTA', { delta: c.text },
        { replyId: s.stepReplyId, blockId: BLOCK_ID.reasoning, delta: true }));
      return frames;
    }
    case 'tool-call-delta': {
      const frames = [];
      const name = c.name ?? s.toolNames.get(c.id);
      // 参数分片逐片累积：摘要帧在 TOOL_CALL_END 时就要用到完整参数（结算 tool/call 来得更晚）
      s.toolArgs.set(c.id, (s.toolArgs.get(c.id) ?? '') + (c.argumentsDelta ?? ''));
      if (!s.liveToolCalls.has(c.id)) {
        s.liveToolCalls.add(c.id);
        if (name) s.toolNames.set(c.id, name);
        frames.push(sdkFrame(s, 'TOOL_CALL_START', {
          toolName: s.displayName(name ?? 'tool'),
          toolCallId: c.id,
        }, { replyId: s.stepReplyId }));
      }
      // chunk.index 即块索引：登记 toolCall 块，block-end 据此发对应 callId 的 END
      if (!s.openBlocks.has(c.index)) s.openBlocks.set(c.index, { kind: 'toolCall', callId: c.id });
      // delta 帧的工具名恒为占位符 __fragment__（真实工具名只在 TOOL_CALL_START 上）；
      // 携带工具名的首片参数为空串——只登记名字，不出空 delta 帧（AF 帧表无空分片）
      if (c.argumentsDelta) {
        frames.push(sdkFrame(s, 'TOOL_CALL_DELTA', { delta: c.argumentsDelta, toolCallId: c.id, toolCallName: '__fragment__' },
          { replyId: s.stepReplyId, delta: true }));
      }
      return frames;
    }
    case 'block-end': {
      const open = s.openBlocks.get(c.index);
      if (!open) return [];
      s.openBlocks.delete(c.index);
      const prefix = blockPrefix(open.kind);
      if (prefix) return [sdkFrame(s, `${prefix}_END`, {})];
      // toolCall 块收口 → TOOL_CALL_END（同 callId 只发一次）
      const callId = open.callId;
      if (callId && !s.endedToolCalls.has(callId)) {
        s.endedToolCalls.add(callId);
        // 摘要帧紧跟 TOOL_CALL_END（AF 序：END → tool_call_summary → MODEL_CALL_END），参数取活流累积值
        return [sdkFrame(s, 'TOOL_CALL_END', {
          toolCallId: callId,
          toolCallName: s.displayName(s.toolNames.get(callId) ?? 'tool'),
        }, { replyId: s.stepReplyId }), ...summaryFrames(s, callId, s.displayName(s.toolNames.get(callId) ?? 'tool'))];
      }
      return [];
    }
    default:
      return []; // usage / finish / start 帧不映射（MODEL_CALL_END 由结算 assistant/message 发）
  }
}

function findOpenByKind(s, kind) {
  for (const open of s.openBlocks.values()) if (open.kind === kind) return open;
  return undefined;
}

/** 结算事件 → AF 帧（0..n 帧）。event 为 dsh `session/event` 的 event（{type, seq, time, data}）。
 *  返回的帧不带 seq——由调用方（事件存储）统一编 seq 后广播与落库。 */
export function settledEventFrames(s, event) {
  const d = event.data ?? {};
  switch (event.type) {
    case 'turn/start':
      s.startedAt = Date.now();
      return [sdkFrame(s, 'AGENT_START', { created_at: s.createdAtMs }, { replyId: s.startReplyId })];
    case 'step/start':
      // 一次模型调用 = 一个 reply：本轮 delta / TOOL_CALL_* / MODEL_CALL_END 共用新的 replyId
      s.stepReplyId = newEventId();
      return [sdkFrame(s, 'MODEL_CALL_START', {}, { replyId: s.stepReplyId })];
    case 'assistant/message': {
      // usage 随 assistant/message 一起留存（无独立 usage 事件）
      const u = frameUsage(d.usage ?? {});
      s.usage.inputTokens += u.inputTokens;
      s.usage.cachedTokens += u.cachedTokens;
      s.usage.outputTokens += u.outputTokens;
      s.usage.totalTokens += u.totalTokens;
      s.usage.modelCalls += 1;
      return [sdkFrame(s, 'MODEL_CALL_END', u, { replyId: s.stepReplyId })];
    }
    case 'tool/call': {
      s.toolNames.set(d.callId, d.name);
      s.toolArgs.set(d.callId, String(d.arguments ?? ''));
      const shownName = s.displayName(d.name);
      const callSummaryFrames = summaryFrames(s, d.callId, shownName);
      if (s.liveToolCalls.has(d.callId)) {
        // 活流已发 START；若块收口未发 END（无 block-end 的网关形态）在此兜底一次
        if (!s.endedToolCalls.has(d.callId)) {
          s.endedToolCalls.add(d.callId);
          return [sdkFrame(s, 'TOOL_CALL_END', {
            toolCallId: d.callId,
            toolCallName: shownName,
          }, { replyId: s.stepReplyId }), ...callSummaryFrames];
        }
        return callSummaryFrames;
      }
      // 结算兜底路径（冷恢复/无活流）：START+END 成对、参数完整
      s.endedToolCalls.add(d.callId);
      return [
        sdkFrame(s, 'TOOL_CALL_START', { toolName: shownName, toolCallId: d.callId }, { replyId: s.stepReplyId }),
        sdkFrame(s, 'TOOL_CALL_END', { toolCallId: d.callId, toolCallName: shownName }, { replyId: s.stepReplyId }),
        ...callSummaryFrames,
      ];
    }
    case 'tool/result': {
      const callId = d.message?.toolCallId;
      const toolName = s.displayName(s.toolNames.get(callId)) ?? 'tool';
      const text = textOfBlocks(d.message?.content);
      // HITL 恢复段兜底：本 turn 没有 TOOL_CALL_* 重放，RESULT_END 是首个可识别该调用的终结事件——
      // 其后补发一帧「执行 X」摘要（前端工具行才有标题），再发结果预览（AF TurnToolSummaryTracker.onToolResultEnd）
      const fallback = s.resumeSummaries.has(callId) && !s.summarizedCalls.has(`resume:${callId}`)
        ? [syntheticFrame(s, 'tool_call_summary', { toolCallId: callId, toolName, summary: `执行 ${s.summaryName(toolName)}` })]
        : [];
      if (fallback.length) s.summarizedCalls.add(`resume:${callId}`);
      const denied = s.deniedCalls.has(callId);
      let replyId = s.resultReplyIds.get(callId);
      if (!replyId) {
        replyId = newEventId();
        s.resultReplyIds.set(callId, replyId);
      }
      return [
        sdkFrame(s, 'TOOL_RESULT_START', { toolCallId: callId, toolCallName: toolName }, { replyId }),
        ...(text ? [sdkFrame(s, 'TOOL_RESULT_TEXT_DELTA', {
          delta: text, toolCallId: callId, toolCallName: toolName,
        }, { replyId, delta: true })] : []),
        sdkFrame(s, 'TOOL_RESULT_END', {
          state: denied ? 'DENIED' : (d.message?.isError ? 'ERROR' : 'SUCCESS'),
          toolCallId: callId,
          toolCallName: toolName,
        }, { replyId }),
        ...fallback,
        // 结果预览（人可读，紧随 RESULT_END 与兜底摘要）
        syntheticFrame(s, 'tool_result_preview', { toolCallId: callId, toolName, preview: previewText(text) }),
      ];
    }
    case 'turn/end':
      return turnEndFrames(s);
    default:
      return []; // user/message / request/header / system/message 等不出 AF 帧
  }
}

/**
 * turn 收尾帧：AGENT_RESULT + AGENT_END（携带 turn 级用量汇总与耗时，AF agentEndPayload 同款）。
 * 正常结束与 HITL 挂起段（ask 段同样以 SDK 的 AGENT_END 收尾）共用。
 */
export function turnEndFrames(s) {
  return [
    sdkFrame(s, 'AGENT_RESULT', {}),
    sdkFrame(s, 'AGENT_END', {
      usage: {
        input_tokens: s.usage.inputTokens,
        cached_tokens: s.usage.cachedTokens,
        output_tokens: s.usage.outputTokens,
        total_tokens: s.usage.totalTokens,
        model_calls: s.usage.modelCalls,
      },
      elapsed_ms: Math.max(0, Date.now() - s.startedAt),
    }),
  ];
}

/** 解析 tool/call 原始参数 JSON（容错）。 */
function parseArgs(raw) {
  try { const v = JSON.parse(raw); return typeof v === 'object' && v !== null ? v : {}; } catch { return {}; }
}

/** 人可读结果预览：首行截断（AF ToolResultPreview 对位）。 */
export function previewText(text) {
  const firstLine = String(text ?? '').split('\n').find((l) => l.trim()) ?? '';
  return firstLine.slice(0, 120);
}

/** tool_call_summary 合成（每调用一次；echo 有专属文案契约，其余 `执行 X`）。 */
function summaryFrames(s, callId, toolName) {
  if (s.summarizedCalls.has(callId)) return [];
  s.summarizedCalls.add(callId);
  const args = parseArgs(s.toolArgs.get(callId) ?? '');
  return [syntheticFrame(s, 'tool_call_summary', { toolCallId: callId, toolName, summary: summarizeCall(s.summaryName(toolName), args) })];
}

/** 工具摘要文案（AF ToolSummaryGenerator 对位；S4 契约钉 echo 文案）。 */
export function summarizeCall(toolName, args) {
  switch (toolName) {
    case 'echo':
      return `echo ${String(args?.text ?? '').slice(0, 60)}`;
    case 'present_file':
      return `交付 ${String(args?.file_path ?? '')}`;
    case 'present_url':
      return `登记外部交付 ${String(args?.file_name ?? '')}`;
    case 'read_file':
      return `读取 ${String(args?.path ?? args?.file_path ?? '')}`;
    case 'write_file':
      return `写入 ${String(args?.path ?? '')}`;
    case 'get_current_time':
      return `查询当前时间${args?.timezone ? `（${args.timezone}）` : ''}`;
    default:
      return `执行 ${toolName}`;
  }
}

/** content 块数组 → 文本（text 块拼接；其余块忽略）。 */
export function textOfBlocks(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('');
}
