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
 * - TEXT / THINKING / TOOL_CALL 的 delta 来自 `agent/assistant-stream` 活流帧；块切换处（思维 → 正文 →
 *   工具调用）前一块在此收口：AF 的块在下一类块开始时结束，dsh 的流到末尾才统一发 block-end
 * - AGENT_START、MODEL_CALL_*、TOOL_RESULT_*、AGENT_RESULT、AGENT_END 来自 `session/event` 结算事件；
 *   TOOL_RESULT_START 例外：一批调用的执行起点一起发（服务器在 tools/execute 入口调 resultStartFrame），
 *   结算事件只对没发过的调用兜底
 *   TOOL_CALL_END 来自活流块收口（结算 tool/call 来得更晚，摘要要紧跟 END）
 * - tool/call 结算事件在活流未发过该 callId 时补发 START+END（参数完整、无 DELTA）；
 *   冷恢复/纯回放路径即由此覆盖
 * - 结果直返（AF config.yaml `direct_return.tools` + SDK returnDirect）：TOOL_CALL_START 带 `directReturn`；
 *   整批调用都是直返工具且全部 SUCCESS 时本轮到此为止——结果里的每个 text 块各发一组
 *   TEXT_BLOCK_START/DELTA(`generateReason: TOOL_RETURN_DIRECT`)/END；没有 text 块（纯图片）时
 *   AF DirectReturnSignalTracker 在 AGENT_END 前补一帧空 delta 的完成信号
 * - 工具结果的原始 MCP 块（服务器侧注入 s.rawResults）逐块下发：text 块 → TOOL_RESULT_TEXT_DELTA，
 *   image 块 → TOOL_RESULT_DATA_DELTA（snake_case 键，既有图片帧先例）
 *
 * @module @oaf/oaf-server/frames
 */
import { randomUUID } from 'node:crypto';
import { StageTracker, fallbackStageForTools, parseStageContent } from '@oaf/oaf-contract/stage-progress';
import { callSummary, resultPreview, resumedCallSummary } from '@oaf/oaf-contract/tool-summary';

/** AF 事件 id：UUID 去连字符（32 位 hex） */
const newEventId = () => randomUUID().replaceAll('-', '');

/** 文本/思维块的 blockId（SDK 的块标识即块类型名） */
const BLOCK_ID = { text: 'text', reasoning: 'thinking' };

/**
 * 创建一个 turn 的序列化状态机（每 turn 一个；turn 事件间共享由调用方保证）。
 * 摘要 / 预览文案走 AF ToolSummaryGenerator 的对位实现（@oaf/oaf-contract/tool-summary）：
 * MCP 工具在文案里用末段名，帧面 toolName 恒为注册全名。
 */
export function createTurnSerializer({ sessionId, turnId = randomUUID(), createdAtMs = Date.now(), uiByTool = null }) {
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
    /** 活流块索引 → { kind, callId? }（block-start 开、block-end 关）。 */
    openBlocks: new Map(),
    /** 已从活流发过 START 的 toolCallId（结算 tool/call 据此去重）。 */
    liveToolCalls: new Set(),
    /** 已发过 TOOL_CALL_END 的 toolCallId（块收口与结算兜底只发一次）。 */
    endedToolCalls: new Set(),
    /** toolCallId → TOOL_RESULT_* 帧的 replyId（AF 为工具结果自带的 id） */
    resultReplyIds: new Map(),
    /** 已发过 TOOL_RESULT_START 的 toolCallId（执行起点由服务器发出，或结算事件兜底；只发一次）。 */
    resultStarted: new Set(),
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
    /** 阶段进度：正文里的 <stage>/<summary> 剥成 stage_progress / turn_progress_summary 帧（AF StageProgressTracker）。 */
    stage: new StageTracker(),
    /** HITL 挂起中（permission_ask 之后）：turn 收尾不发兜底小结。 */
    awaitingConfirm: false,
    /** 被用户停止：turn 收尾不发兜底小结。 */
    stopped: false,
    /** 进度帧开关（AF agent.stage-progress.enabled；提示词分段与本开关同源）。 */
    stageEnabled: true,
    /** 直返工具（帧面全名；AF config.yaml direct_return.tools）：TOOL_CALL_START 带 directReturn。 */
    directTools: new Set(),
    /** 工具全名 → ui 元数据 {resourceUri, server}（MCP Apps；服务器侧从 config ui 映射构造）。 */
    uiByTool: uiByTool ?? new Map(),
    /** callId → 工具结果的原始 MCP 块（服务器侧在 tool/result 之前登记；没有则用结算事件的渲染块）。 */
    rawResults: new Map(),
    /**
     * 本步的直返短路（服务器侧在最后一个结果之前登记）：`{ callIds, blocks, signaled }`——
     * blocks 为整批结果的原始块（直返收尾内容），signaled 记录是否已发过带标记的文本帧。
     */
    directReturn: null,
  };
}

/** 取走阶段进度事件 → 合成帧（无 id；replyId = turnId；session_id 在前——AF 进度帧的构造序）。 */
function stageFrames(s) {
  return s.stage.takeEvents().map((e) => (e.kind === 'stage'
    ? syntheticFrame(s, 'stage_progress', { stageIndex: e.stageIndex, text: e.text }, { sessionFirst: true })
    : syntheticFrame(s, 'turn_progress_summary', { summary: e.text, stageCount: e.stageCount }, { sessionFirst: true })));
}

/** 文本块收尾前把半截标签 / 未判定前缀按正文吐出（AF flushPendingAsText：补一帧 TEXT_BLOCK_DELTA）。 */
function flushTextFrame(s) {
  const flushed = s.stageEnabled ? s.stage.flushPending() : '';
  return flushed ? [textDeltaFrame(s, flushed)] : [];
}

function textDeltaFrame(s, delta) {
  return sdkFrame(s, 'TEXT_BLOCK_DELTA', { delta }, { replyId: s.stepReplyId, blockId: BLOCK_ID.text, delta: true });
}

/** TOOL_CALL_START 的类型字段（直返工具多一个 directReturn: true，键序在 toolCallId 之后）。 */
function toolCallStartFields(s, name, callId) {
  const shown = s.displayName(name ?? 'tool');
  // MCP Apps（AF TOOL_CALL_START.ui）：卡片工具带 ui 元数据（resourceUri + server），前端据此挂 McpAppHost
  const ui = s.uiByTool?.get(shown);
  return { toolName: shown, toolCallId: callId, ...(s.directTools.has(shown) ? { directReturn: true } : {}),
    ...(ui ? { ui } : {}) };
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
 * dsh 的 `TokenUsage` 约定三个输入计数**互斥**：`inputTokens` 只算缓存未命中部分，命中 / 写入落在
 * `cacheReadTokens`/`cacheWriteTokens`（适配器把 provider 的 `prompt_tokens` 减掉命中部分后上报）。
 * 直接上报会让多轮对话的 input 趋近 0（缓存命中率逐轮升高时），下游按 MODEL_CALL_END 做的
 * token 统计、成本核算与跨运行时对比全部严重低估——故帧面按全量口径还原。
 *
 * 注意 `totalTokens` 无需相加：provider 的 `total_tokens` 本就是全量（= 全量 input + output），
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
      // 块切换：思维块在正文块开始前收口（AF 的 ThinkingBlock 先于 TextBlock 结束）
      const frames = c.blockType === 'text' ? closeBlocksOf(s, ['reasoning']) : [];
      s.openBlocks.set(c.index, { kind: c.blockType });
      frames.push(sdkFrame(s, `${prefix}_START`, {}));
      return frames;
    }
    case 'text-delta': {
      // 块切换：思维块在正文开始前收口（AF 的 ThinkingBlock 先于 TextBlock 结束）
      const frames = closeBlocksOf(s, ['reasoning']);
      // 阶段进度：剥 <stage>/<summary>（进度帧排在正文增量之前）；整片都是标签 / 半截前缀时不出帧
      const progress = s.stageEnabled ? s.stage.consumeText(c.text) : c.text;
      frames.push(...(s.stageEnabled ? stageFrames(s) : []));
      if (progress === '') return frames;
      // 无 block-start 的裸 delta（部分网关形态）：懒开块
      if (!findOpenByKind(s, 'text')) {
        s.openBlocks.set(`text-${s.openBlocks.size}`, { kind: 'text', orphan: true });
        frames.push(sdkFrame(s, 'TEXT_BLOCK_START', {}));
      }
      frames.push(textDeltaFrame(s, progress));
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
      const name = c.name ?? s.toolNames.get(c.id);
      // 参数分片逐片累积：摘要帧在 TOOL_CALL_END 时就要用到完整参数（结算 tool/call 来得更晚）
      s.toolArgs.set(c.id, (s.toolArgs.get(c.id) ?? '') + (c.argumentsDelta ?? ''));
      const isNew = !s.liveToolCalls.has(c.id);
      // 块切换（新调用开始时）：思维 / 正文块、上一个工具调用块都在此收口——AF 的块逐个起落
      // （START → DELTA → END → 摘要，下一个调用才开始）；OpenAI 式流没有块边界，dsh 的装配器到流末才
      // 统一发 block-end，迟到的收口在 block-end 分支里查不到未闭合块，不会重发
      const frames = isNew ? closeBlocksOf(s, ['reasoning', 'text', 'toolCall'], c.id) : [];
      if (isNew) {
        s.liveToolCalls.add(c.id);
        if (name) s.toolNames.set(c.id, name);
        s.stage.addTool(s.displayName(name ?? 'tool'));
        frames.push(sdkFrame(s, 'TOOL_CALL_START', toolCallStartFields(s, name, c.id), { replyId: s.stepReplyId }));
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
      if (prefix) return [...(open.kind === 'text' ? flushTextFrame(s) : []), sdkFrame(s, `${prefix}_END`, {})];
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

/**
 * 块切换收口：给定类型的未闭合块（含懒开的）在此发出 *_END——AF 的块在下一类块开始时结束，
 * 而 OpenAI 式流没有块边界（dsh 的装配器到流末才统一收口）。正文块收口前先把半截标签按正文吐出；
 * 工具调用块收口 = TOOL_CALL_END + 摘要（同 callId 只发一次；尚无 callId 的块关不了，留待 block-end）。
 * @param {string} [keepCallId] 不收口的工具调用（新调用自己的块）
 */
function closeBlocksOf(s, kinds, keepCallId = undefined) {
  const frames = [];
  for (const [index, open] of [...s.openBlocks]) {
    if (!kinds.includes(open.kind)) continue;
    if (open.kind === 'toolCall' && open.callId === keepCallId) continue;
    if (open.kind === 'toolCall' && !open.callId) continue;
    s.openBlocks.delete(index);
    if (open.kind === 'text') frames.push(...flushTextFrame(s));
    if (open.kind === 'toolCall') {
      if (!s.endedToolCalls.has(open.callId)) {
        s.endedToolCalls.add(open.callId);
        const shown = s.displayName(s.toolNames.get(open.callId) ?? 'tool');
        frames.push(sdkFrame(s, 'TOOL_CALL_END', { toolCallId: open.callId, toolCallName: shown }, { replyId: s.stepReplyId }),
          ...summaryFrames(s, open.callId, shown));
      }
      continue;
    }
    frames.push(sdkFrame(s, `${blockPrefix(open.kind)}_END`, {}));
  }
  return frames;
}

/** 结算事件 → AF 帧（0..n 帧）。event 为 dsh `session/event` 的 event（{type, seq, time, data}）。
 *  返回的帧不带 seq——由调用方（事件存储）统一编 seq 后广播与落库。 */
export function settledEventFrames(s, event) {
  const d = event.data ?? {};
  switch (event.type) {
    case 'turn/start':
      s.startedAt = Date.now();
      return [sdkFrame(s, 'AGENT_START', { created_at: s.createdAtMs }, { replyId: s.startReplyId })];
    case 'step/start': {
      // 一次模型调用 = 一个 reply：本轮 delta / TOOL_CALL_* / MODEL_CALL_END 共用新的 replyId
      const flushed = flushTextFrame(s);
      s.stepReplyId = newEventId();
      if (s.stageEnabled) s.stage.beginIteration();
      return [...flushed, sdkFrame(s, 'MODEL_CALL_START', {}, { replyId: s.stepReplyId })];
    }
    case 'assistant/message': {
      // usage 随 assistant/message 一起留存（无独立 usage 事件）
      const u = frameUsage(d.usage ?? {});
      s.usage.inputTokens += u.inputTokens;
      s.usage.cachedTokens += u.cachedTokens;
      s.usage.outputTokens += u.outputTokens;
      s.usage.totalTokens += u.totalTokens;
      s.usage.modelCalls += 1;
      // 本迭代有工具调用却没有阶段标签 → 兜底阶段帧（AF 序：flush 的增量 → stage_progress → MODEL_CALL_END）
      if (s.stageEnabled) s.stage.endIteration();
      return [...flushTextFrame(s), ...(s.stageEnabled ? stageFrames(s) : []), sdkFrame(s, 'MODEL_CALL_END', u, { replyId: s.stepReplyId })];
    }
    case 'tool/call': {
      s.toolNames.set(d.callId, d.name);
      s.stage.addTool(s.displayName(d.name));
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
        sdkFrame(s, 'TOOL_CALL_START', toolCallStartFields(s, d.name, d.callId), { replyId: s.stepReplyId }),
        sdkFrame(s, 'TOOL_CALL_END', { toolCallId: d.callId, toolCallName: shownName }, { replyId: s.stepReplyId }),
        ...callSummaryFrames,
      ];
    }
    case 'tool/result': {
      const callId = d.message?.toolCallId;
      const toolName = s.displayName(s.toolNames.get(callId)) ?? 'tool';
      const rawBlocks = s.rawResults.get(callId);
      // 预览文案取原始 MCP 块的 text（AF 多块无分隔拼接）；没有登记则取结算事件的渲染块
      const text = rawBlocks
        ? rawBlocks.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('')
        : textOfBlocks(d.message?.content);
      // HITL 恢复段兜底：本 turn 没有 TOOL_CALL_* 重放，RESULT_END 是首个可识别该调用的终结事件——
      // 其后补发一帧「执行 X」摘要（前端工具行才有标题），再发结果预览（AF TurnToolSummaryTracker.onToolResultEnd）
      const fallback = s.resumeSummaries.has(callId) && !s.summarizedCalls.has(`resume:${callId}`)
        ? [syntheticFrame(s, 'tool_call_summary', { toolCallId: callId, toolName, summary: resumedCallSummary(toolName) })]
        : [];
      if (fallback.length) s.summarizedCalls.add(`resume:${callId}`);
      const state = s.deniedCalls.has(callId) ? 'DENIED' : (d.message?.isError ? 'ERROR' : 'SUCCESS');
      const start = resultStartFrame(s, callId); // 执行起点已发过则为空，replyId 沿用
      const replyId = start[0]?.replyId ?? s.resultReplyIds.get(callId);
      // 原始 MCP 块优先（多 text 块逐块下发、图片带 base64）；没有登记则按结算事件的渲染块
      const blocks = s.rawResults.get(callId) ?? (Array.isArray(d.message?.content) ? d.message.content : []);
      const deltas = [];
      for (const b of blocks) {
        if (b?.type === 'text' && typeof b.text === 'string' && b.text !== '') {
          deltas.push(sdkFrame(s, 'TOOL_RESULT_TEXT_DELTA', { delta: b.text, toolCallId: callId, toolCallName: toolName },
            { replyId, delta: true }));
        } else if (b?.type === 'image' && typeof b.data === 'string') {
          deltas.push(sdkFrame(s, 'TOOL_RESULT_DATA_DELTA', {
            tool_call_id: callId, tool_call_name: toolName, media_type: b.mimeType ?? '', data: b.data,
          }, { replyId, delta: true }));
        }
      }
      return [
        ...start,
        ...deltas,
        sdkFrame(s, 'TOOL_RESULT_END', {
          state,
          toolCallId: callId,
          toolCallName: toolName,
        }, { replyId }),
        ...fallback,
        // 结果预览（人可读，紧随 RESULT_END 与兜底摘要；无有效内容时 AF 不发这一帧）
        ...previewFrame(s, callId, toolName, text, state),
        // 整批结果的最后一个之后直返收尾（SDK publishReturnDirectTextEvents）
        ...(s.directReturn && s.directReturn.callIds.at(-1) === callId ? directTextFrames(s, replyId) : []),
      ];
    }
    case 'turn/end':
      return turnEndFrames(s);
    default:
      return []; // user/message / request/header / system/message 等不出 AF 帧
  }
}

/**
 * TOOL_RESULT_START（同调用只发一次）。AF 在一批调用的执行起点一起发出各调用的 START，所以服务器在
 * tools/execute 入口先调它；没经过执行入口的调用（白名单拦截等）由 tool/result 结算事件兜底。
 * 结果级 replyId 在这里定下，后续的增量 / END 沿用。
 */
export function resultStartFrame(s, callId) {
  if (!callId || s.resultStarted.has(callId)) return [];
  s.resultStarted.add(callId);
  let replyId = s.resultReplyIds.get(callId);
  if (!replyId) {
    replyId = newEventId();
    s.resultReplyIds.set(callId, replyId);
  }
  return [sdkFrame(s, 'TOOL_RESULT_START', { toolCallId: callId, toolCallName: s.displayName(s.toolNames.get(callId)) ?? 'tool' }, { replyId })];
}

/**
 * turn 收尾帧：AGENT_RESULT + AGENT_END（携带 turn 级用量汇总与耗时，AF agentEndPayload 同款）。
 * 正常结束与 HITL 挂起段（ask 段同样以 SDK 的 AGENT_END 收尾）共用。
 */
export function turnEndFrames(s) {
  const flushed = flushTextFrame(s);
  let summary = [];
  if (s.stageEnabled && !s.awaitingConfirm && !s.stopped) {
    s.stage.endTurn();
    summary = stageFrames(s);
  }
  return [
    ...flushed,
    sdkFrame(s, 'AGENT_RESULT', {}),
    ...summary,
    // 纯图片直返：SDK 不发文本信号，AGENT_END 前补一帧空 delta 的完成信号（AF DirectReturnSignalTracker）
    ...(s.directReturn && !s.directReturn.signaled
      ? [syntheticFrame(s, 'TEXT_BLOCK_DELTA', { delta: '', generateReason: 'TOOL_RETURN_DIRECT' }, { sessionFirst: true })]
      : []),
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

/** 直返收尾（SDK publishReturnDirectTextEvents）：结果里每个 text 块各一组 TEXT_BLOCK_START/DELTA/END。 */
function directTextFrames(s, replyId) {
  const frames = [];
  for (const b of s.directReturn.blocks) {
    if (b?.type !== 'text') continue;
    frames.push(
      sdkFrame(s, 'TEXT_BLOCK_START', {}),
      sdkFrame(s, 'TEXT_BLOCK_DELTA', { delta: b.text, generateReason: 'TOOL_RETURN_DIRECT' }, { replyId, blockId: newEventId(), delta: true }),
      sdkFrame(s, 'TEXT_BLOCK_END', {}),
    );
  }
  if (frames.length) s.directReturn.signaled = true;
  return frames;
}

/** tool_call_summary 合成（每调用一次；文案按 AF ToolSummaryGenerator.callSummary，参数取累积的原始 JSON）。 */
function summaryFrames(s, callId, toolName) {
  if (s.summarizedCalls.has(callId)) return [];
  s.summarizedCalls.add(callId);
  return [syntheticFrame(s, 'tool_call_summary', { toolCallId: callId, toolName, summary: callSummary(toolName, s.toolArgs.get(callId) ?? '') })];
}

/** tool_result_preview 合成（AF ToolSummaryGenerator.resultPreview；无有效内容返回空数组）。 */
function previewFrame(s, callId, toolName, text, state) {
  const preview = resultPreview(toolName, text, state);
  return preview == null ? [] : [syntheticFrame(s, 'tool_result_preview', { toolCallId: callId, toolName, preview })];
}

/**
 * 从助手最终文本中解析 JSON（自动剥离可选的 ```json ... ``` 或 ``` ... ``` 代码围栏）。
 * 解析失败返回 `{ ok: false, data: null }`。
 */
export function parseStructuredOutputJson(text) {
  if (typeof text !== 'string') return { ok: false, data: null };
  let trimmed = text.trim();
  if (trimmed === '') return { ok: false, data: null };
  const fence = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(trimmed);
  if (fence) trimmed = fence[1].trim();
  try {
    return { ok: true, data: JSON.parse(trimmed) };
  } catch {
    return { ok: false, data: null };
  }
}

/**
 * 合成 `structured_output` SSE 帧（AF StructuredEventBridge / db975c5e）：
 * 仅当本轮配置了 outputSchema 且助手最终文本可解析为合法 JSON 时产出，插在 AGENT_END 之前。
 */
export function structuredOutputFrame(s, data) {
  return syntheticFrame(s, 'structured_output', { data }, { sessionFirst: true });
}

/**
 * history 读取用的阶段解析（AF StateDataParser）：助手文本剥标签后的干净正文 + 阶段 / 小结；
 * 没有阶段标签却带工具调用时按工具种类兜底。
 * @param {string} text 已存的助手文本
 * @param {string[]} [toolNames] 该消息的工具调用名（帧面全名）
 * @returns {{ content: string, stages: string[], turnSummary: string|null }}
 */
export function historyStages(text, toolNames = []) {
  const parsed = parseStageContent(text ?? '');
  let stages = parsed.stages;
  if (stages.length === 0 && toolNames.length > 0) {
    const fallback = fallbackStageForTools(toolNames);
    if (fallback !== '') stages = [fallback];
  }
  return { content: parsed.cleanText, stages, turnSummary: parsed.turnSummary };
}

/** content 块数组 → 文本（text 块拼接；其余块忽略）。 */
export function textOfBlocks(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('');
}
