/**
 * GET /threads/{sid}/history 的消息视图——AF `service/StateDataParser`（toRoleContentList /
 * extractOrderedBlocks / maskSensitiveText）与 `ThreadController`（loadMessagesMerged /
 * postProcessMerged / fillReplyIds）的对位，纯函数。
 *
 * 输入是会话消息节点（SDK Msg 的序列化形态，见 history-nodes.js），输出是前端词表里的 history 消息：
 * - 归档行（session_message）按 id 升序为时间线基底；state（dsh 会话日志的当前节点）里未归档的
 *   独有消息只在首页（beforeId = null）末尾合入，以 `origin` 区分 archive / state；
 * - 压缩摘要消息（name = __compaction_summary__）渲染为压缩分隔条合成项，不以 user 身份上屏；
 * - 工具调用并入产出它的 assistant 消息（`{id, name, input, summary, state, output…}`），结果按
 *   tool_use id 与后续 TOOL 消息配对；
 * - reply_id 按轮归属：一轮的多条 assistant 消息收敛到同一个 reply_id（锚点优先，Redis 顺序兜底）。
 *
 * @module history-view
 */
import { isJavaBlank } from '@oaf/oaf-contract/identity';
import { stripInjectedSkills } from './user-skills.js';
import { fallbackStageForTools, parseStageContent } from '@oaf/oaf-contract/stage-progress';
import { formatUtcDateTime } from '@oaf/oaf-contract/time';
import { callSummary } from '@oaf/oaf-contract/tool-summary';
import {
  KIND_MESSAGE, METADATA_CONFIRM_REQUEST_REPLY_ID, METADATA_CONFIRM_RESULTS, METADATA_FILE_IDS, METADATA_GENERATE_REASON,
  METADATA_STAGE_PROGRESS, METADATA_SYNTHETIC, METADATA_TURN_REPLY_ID, SUMMARY_MESSAGE_NAME, historyNodes, uuidOf,
} from './history-nodes.js';
import { DIRECT_RETURN_PLACEHOLDER } from './model-wire.js';

export { DIRECT_RETURN_PLACEHOLDER, KIND_MESSAGE, SUMMARY_MESSAGE_NAME };

/** 单个工具结果保留的最大字符数（StateDataParser.DEFAULT_TOOL_OUTPUT_MAX_CHARS）。 */
export const TOOL_OUTPUT_MAX_CHARS = 8000;

/** history 默认返回条数（归档合并视图分页；<= 0 不分页）。 */
export const DEFAULT_HISTORY_LIMIT = 200;

/** SDK 合成提醒消息的固定 name（TaskReminder / Subagents 中间件均用 "system"）。 */
const SYNTHETIC_REMINDER_NAME = 'system';

/** Jackson `JsonNode.asText("")`：缺失 / null 取缺省；文本原样；数值 / 布尔取字面量；容器为空串。 */
const textOf = (value, def = '') => {
  if (value == null) return def;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
};

// ── StateDataParser ──

/** 提取消息 role（小写）；缺失时返回 "user"。 */
export const extractRole = (node) => textOf(node?.role, 'user').toLowerCase();

/**
 * 从消息节点提取文本内容：content 为字符串直接用；为 ContentBlock 数组时拼接 text 块
 * （thinking / tool 块跳过）。结果直返的收尾消息逐块无分隔拼接（与 SSE 逐字符一致）。
 */
export function extractContentText(node) {
  const content = node?.content;
  // 兼容旧格式：无 content 字段时回落 parts 数组
  if (content === undefined || content === null) return node?.parts !== undefined ? JSON.stringify(node.parts) : '';
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const directReturn = textOf(node?.metadata?.[METADATA_GENERATE_REASON]) === 'TOOL_RETURN_DIRECT';
  let out = '';
  for (const block of content) {
    if (textOf(block?.type) !== 'text') continue;
    const text = textOf(block.text);
    if (directReturn) {
      out += text;
    } else if (!isJavaBlank(text)) {
      if (out !== '') out += '\n';
      out += text;
    }
  }
  return out;
}

/**
 * 提取工具结果文本：字符串直接用；ContentBlock 数组的文本块以换行拼接，无文本块（如纯图片结果）
 * 回落为紧凑 JSON——图片等二进制不内联进历史，但保留结果的形状。
 */
export function extractOutputText(output) {
  if (output === undefined || output === null) return '';
  if (typeof output === 'string') return output;
  if (Array.isArray(output)) {
    let out = '';
    let hasText = false;
    for (const block of output) {
      if (textOf(block?.type) !== 'text' || isJavaBlank(textOf(block.text))) continue;
      if (out !== '') out += '\n';
      out += textOf(block.text);
      hasText = true;
    }
    return hasText ? out : JSON.stringify(output);
  }
  return typeof output === 'object' ? JSON.stringify(output) : String(output);
}

/** SDK 合成提醒（后台子 agent 任务投递）：优先信 metadata.agentscope_synthetic，回落「user 且 name=system」。 */
export function isSyntheticReminder(node) {
  if (!node || typeof node !== 'object') return false;
  const metadata = node.metadata;
  if (metadata != null && typeof metadata === 'object' && metadata[METADATA_SYNTHETIC] === true) return true;
  return extractRole(node) === 'user' && textOf(node.name) === SYNTHETIC_REMINDER_NAME;
}

/** HITL 确认后的恢复控制消息（「人工已批准上述工具调用…」）：判据用 metadata 键。 */
export const isConfirmResume = (node) => node?.metadata != null && typeof node.metadata === 'object' && METADATA_CONFIRM_RESULTS in node.metadata;

/** 用户消息 metadata 里记录的上传文件 id 列表（写入侧 UploadWorkspaceInjector.METADATA_FILE_IDS）。 */
export function extractFileIds(node) {
  const ids = node?.metadata?.[METADATA_FILE_IDS];
  if (!Array.isArray(ids)) return [];
  return ids.map((n) => textOf(n)).filter((s) => !isJavaBlank(s));
}

/** 消息的逐轮归属锚点（turn replyId）：写入侧 user 消息 metadata 优先，其次 ASKING assistant 的 confirm replyId。 */
export function extractTurnReplyId(node) {
  const metadata = node?.metadata;
  if (metadata == null || typeof metadata !== 'object') return null;
  const written = textOf(metadata[METADATA_TURN_REPLY_ID]);
  if (!isJavaBlank(written)) return written;
  const confirm = textOf(metadata[METADATA_CONFIRM_REQUEST_REPLY_ID]);
  return isJavaBlank(confirm) ? null : confirm;
}

/** 已截断的工具结果（toolCallId → {state, output, truncated}）。 */
function collectToolResults(nodes, maxChars) {
  const byId = new Map();
  for (const node of nodes) {
    if (!Array.isArray(node?.content)) continue;
    for (const block of node.content) {
      if (textOf(block?.type) !== 'tool_result') continue;
      const id = textOf(block?.id);
      if (id === '') continue;
      const entry = {};
      const state = textOf(block.state);
      // 官方 ToolResultState 的序列化值：success/error/interrupted/denied/running
      if (!isJavaBlank(state)) entry.state = state;
      const raw = extractOutputText(block.output);
      if (raw !== '') {
        const fullLength = raw.length;
        if (maxChars > 0 && fullLength > maxChars) {
          // 预截断后再脱敏（防大输出 ReDoS / CPU 尖刺，保留边界 padding 避免截断破坏密钥匹配）
          entry.output = maskSensitiveTextBounded(raw, maxChars);
          entry.output_truncated = true;
          entry.output_full_length = fullLength;
        } else {
          const output = maskSensitiveText(raw);
          if (maxChars > 0 && output.length > maxChars) {
            entry.output = output.slice(0, maxChars);
            entry.output_truncated = true;
            entry.output_full_length = output.length;
          } else {
            entry.output = output;
          }
        }
      }
      byId.set(id, entry);
    }
  }
  return byId;
}

/**
 * 提取消息中的工具调用，并把配对的执行结果合并进来（{id, name, input, summary, state?, output?, …}）。
 * `state` 优先取工具结果状态（更能表达「执行结果」），无结果时回落到 tool_use 自身的调用状态
 * （如 HITL 拦截后的 asking）。
 */
function extractToolCalls(node, resultsByCallId) {
  const result = [];
  if (!Array.isArray(node?.content)) return result;
  for (const block of node.content) {
    if (textOf(block?.type) !== 'tool_use') continue;
    const id = textOf(block?.id);
    const name = textOf(block?.name);
    const call = { id, name, input: block.input };
    // 与 SSE 的 tool_call_summary 同一套人可读文案：历史回放直接携带，刷新后工具行不退回原始名
    if (!isJavaBlank(name)) call.summary = callSummary(name, JSON.stringify(block.input ?? null));
    const useState = textOf(block?.state);
    const outcome = resultsByCallId.get(id);
    if (outcome) Object.assign(call, outcome);
    if (!('state' in call) && !isJavaBlank(useState)) call.state = useState;
    result.push(call);
  }
  return result;
}

/**
 * 按 content 的原始块序产出「文本块 / 工具块」有序序列（只处理 assistant 消息）：
 * `{type:"text", text}`、`{type:"tool", id?, name}` 或 `{type:"image", media_type, data?/url?}`。
 * thinking 块不上屏、tool_result 块位于后续 TOOL 消息，两者均不进 blocks。
 */
function extractOrderedBlocks(node, stripStageTags) {
  const content = node?.content;
  if (!Array.isArray(content) || extractRole(node) !== 'assistant') return [];
  const blocks = [];
  for (const block of content) {
    const type = textOf(block?.type);
    if (type === 'text') {
      const rawBlockText = textOf(block.text);
      const text = stripStageTags ? parseStageContent(rawBlockText).cleanText : rawBlockText;
      if (isJavaBlank(text)) continue;
      blocks.push({ type: 'text', text });
    } else if (type === 'tool_use') {
      const id = textOf(block?.id);
      blocks.push({ type: 'tool', ...(id !== '' ? { id } : {}), name: textOf(block?.name) });
    } else if (type === 'image') {
      const source = block.source;
      const mediaType = textOf(source?.media_type) || textOf(source?.mime_type);
      const data = textOf(source?.data);
      const url = textOf(source?.url);
      blocks.push({
        type: 'image',
        ...(!isJavaBlank(mediaType) ? { media_type: mediaType } : {}),
        ...(!isJavaBlank(data) ? { data } : {}),
        ...(!isJavaBlank(url) ? { url } : {}),
      });
    }
  }
  return blocks;
}

/**
 * 消息节点 → 展示 DTO（StateDataParser.toRoleContentList）。
 * @param {object[]} nodes 会话消息节点（时间序）
 * @param {object} [p]
 * @param {number} [p.toolOutputMaxChars] 单个工具结果保留的最大字符数；<= 0 不截断
 * @param {boolean} [p.stageProgressEnabled] 阶段进度开关（关断时不解析 <stage>/<summary>、不兜底）
 */
export function toRoleContentList(nodes, { toolOutputMaxChars = TOOL_OUTPUT_MAX_CHARS, stageProgressEnabled = true } = {}) {
  if (!Array.isArray(nodes)) return [];
  // 先收集全量 tool_result（按 tool_use id 索引），再在遍历消息时与 tool_use 配对
  const resultsByCallId = collectToolResults(nodes, toolOutputMaxChars);
  const result = [];
  let turnStageEnabled = stageProgressEnabled;
  for (const m of nodes) {
    // SDK 合成提醒 / HITL 确认恢复控制消息：无用户输入语义，不得以 user 呈现
    if (isSyntheticReminder(m) || isConfirmResume(m)) continue;
    const role = extractRole(m);
    const user = role === 'user';
    if (user) {
      turnStageEnabled = stageProgressEnabled || m?.metadata?.[METADATA_STAGE_PROGRESS] === true;
    }
    // user 消息的可见文本只保留用户自己敲的内容：上传文件的路径提示与 /Skill 注入区块为框架
    // 自动追加，展示层剥离（AF StateDataParser → stripInjectedSkills；[/Skill:Name] 引用标记保留）
    const rawContent = user
      ? stripInjectedSkills(stripUploadHints(extractContentText(m)))
      : extractContentText(m);
    const generateReason = textOf(m?.metadata?.[METADATA_GENERATE_REASON]);
    const stopped = generateReason === 'INTERRUPTED';
    const directReturn = generateReason === 'TOOL_RETURN_DIRECT';
    const parseStages = turnStageEnabled && role === 'assistant' && !directReturn;
    const stageParsed = parseStages ? parseStageContent(rawContent) : { cleanText: rawContent, stages: [], turnSummary: null };
    let content = stageParsed.cleanText;
    if (stopped) content = '（本次回复已被用户停止）';
    const fileIds = user ? extractFileIds(m) : [];
    const tools = extractToolCalls(m, resultsByCallId);
    if (isJavaBlank(content) && tools.length === 0 && fileIds.length === 0 && !directReturn && stageParsed.stages.length === 0 && stageParsed.turnSummary == null) continue;
    const msg = { role, content };
    if (stopped) msg.stopped = true; // 附加字段：history 客户端据此渲染「已停止」徽标
    if (generateReason !== '') msg.generate_reason = generateReason;
    if (fileIds.length > 0) msg.file_ids = fileIds;
    const msgId = textOf(m?.id);
    if (msgId !== '') msg.msg_id = msgId;
    const name = textOf(m?.name);
    if (name !== '') msg.name = name;
    const turnReplyId = extractTurnReplyId(m);
    if (turnReplyId != null) msg.turn_reply_id = turnReplyId; // 逐轮归属锚点：回填 reply_id 后移除
    let resolvedStages = stageParsed.stages;
    if (turnStageEnabled && role === 'assistant' && !directReturn && resolvedStages.length === 0 && tools.length > 0) {
      const fb = fallbackStageForTools(tools.map((t) => t.name).filter((n) => n != null).map(String));
      if (fb !== '') resolvedStages = [fb];
    }
    if (resolvedStages.length > 0) msg.stages = resolvedStages;
    if (stageParsed.turnSummary != null) msg.turn_summary = stageParsed.turnSummary;
    if (tools.length > 0) msg.tool_calls = tools;
    const blocks = extractOrderedBlocks(m, parseStages);
    if (blocks.length > 0) msg.blocks = blocks;
    result.push(msg);
  }
  return result;
}

/**
 * 压缩摘要消息（SDK 落库形态：role=USER + name=__compaction_summary__）转为 role=compaction 合成项——
 * state-only 路径与归档合并视图口径一致，避免压缩摘要在无归档时以 user 身份上屏。
 */
export function normalizeCompactionSummaries(dtos) {
  return dtos.map((dto) => {
    if (dto.name !== SUMMARY_MESSAGE_NAME) return dto;
    const item = { role: 'compaction', type: 'compaction_summary', content: dto.content ?? '' };
    if (dto.msg_id != null) item.msg_id = dto.msg_id;
    return item;
  });
}

// ── ThreadController：归档合并视图 ──

/** 归档 msg_data JSON → 消息节点；解析失败返回 null（跳过该条，fail-soft）。 */
export function parseMsgNode(json) {
  if (json == null || json === '') return null;
  if (typeof json === 'object') return json;
  try {
    const node = JSON.parse(json);
    return node != null && typeof node === 'object' && !Array.isArray(node) ? node : null;
  } catch {
    return null;
  }
}

/** 归档合并后处理：摘要消息 → 压缩分隔条合成项；其余补 origin、reply_id（仅 assistant）与 trace_id。 */
function postProcessMerged(dtos, { archivedIds, replyByMsgId, createdAtByMsgId, traceIdByMsgId }) {
  const out = [];
  for (const dto of dtos) {
    const msgId = typeof dto.msg_id === 'string' && !isJavaBlank(dto.msg_id) ? dto.msg_id : null;
    if (dto.name === SUMMARY_MESSAGE_NAME) {
      const item = { role: 'compaction', type: 'compaction_summary', content: dto.content ?? '' };
      if (msgId != null) {
        item.msg_id = msgId;
        const createdAt = createdAtByMsgId.get(msgId);
        if (createdAt !== undefined) item.created_at = createdAt;
        const traceId = traceIdByMsgId.get(msgId);
        if (traceId != null && traceId !== '') item.trace_id = traceId;
      }
      out.push(item);
      continue;
    }
    dto.origin = msgId != null && archivedIds.has(msgId) ? 'archive' : 'state';
    // trace_id 仅归档行携带（state-only 尾部消息无 trace，前端显示 "-"）
    if (msgId != null) {
      const traceId = traceIdByMsgId.get(msgId);
      if (traceId != null && traceId !== '') dto.trace_id = traceId;
      // reply_id 仅 assistant 携带（前端按它关联 turn 的文件卡片）；最终值以 fillReplyIds 为准
      if (dto.role === 'assistant') {
        const replyId = replyByMsgId.get(msgId);
        if (replyId != null && replyId !== '') dto.reply_id = replyId;
      }
    }
    out.push(dto);
  }
  return out;
}

/** 取消息 metadata 锚点并移除内部字段。 */
function takeTurnReplyId(msg) {
  const value = msg.turn_reply_id;
  delete msg.turn_reply_id;
  return typeof value === 'string' && !isJavaBlank(value) ? value : null;
}

const hasTurnReplyId = (msg) => typeof msg.turn_reply_id === 'string' && !isJavaBlank(msg.turn_reply_id);

/** Redis reply 索引中下一个未使用的 id（index 已按首个事件 seq 升序）。 */
function nextReplyId(replyIds, used) {
  if (replyIds == null) return null;
  for (const id of replyIds) {
    if (id != null && !isJavaBlank(id) && !used.has(id)) return id;
  }
  return null;
}

/** 为 [start, end) 这一轮内的所有 assistant 消息写入同一个 reply_id；并清理内部锚点字段。 */
function assignSegmentReplyId(msgs, start, end, replyIds, used) {
  let anchor = null;
  let isTurn = false;
  // ① 归档行已盖戳的 reply_id 优先
  for (let i = start; i < end && anchor == null; i += 1) {
    const m = msgs[i];
    if (m.role === 'assistant') {
      isTurn = true;
      if (typeof m.reply_id === 'string' && !isJavaBlank(m.reply_id)) anchor = m.reply_id;
    } else if (m.role === 'user') {
      isTurn = true;
    }
  }
  // ② metadata 锚点（user 消息写入侧 / ASKING assistant）；读取即移除，不对外泄露
  for (let i = start; i < end; i += 1) {
    const id = takeTurnReplyId(msgs[i]);
    if (anchor == null && id != null) anchor = id;
  }
  // ③ Redis 顺序兜底：每个 turn 只消费一个 id（无 assistant 的轮次也占位，保持对齐）；
  //    仅 compaction 分隔条的段不是一轮，不消耗 reply id
  if (anchor == null) {
    if (!isTurn) return;
    anchor = nextReplyId(replyIds, used);
  }
  if (anchor == null) return;
  used.add(anchor);
  for (let i = start; i < end; i += 1) {
    const m = msgs[i];
    if (m.role === 'assistant' && !(typeof m.reply_id === 'string' && !isJavaBlank(m.reply_id))) m.reply_id = anchor;
  }
}

/**
 * reply_id 回填：把同一 turn 的 assistant 消息收敛到同一个 reply_id（ReAct 一轮可产生多条 assistant
 * 消息，而 reply 索引一轮只有一个 id）。轮次切分：user 消息开启新轮；ASKING 的 assistant 消息之后
 * 若仍有 assistant 消息，则视为 HITL 恢复段，开新轮。
 * @param {object[]} msgs
 * @param {string[]|null} replyIds Redis reply 索引（读不到时为 null：仅锚点生效，不得当成空列表）
 */
export function fillReplyIds(msgs, replyIds) {
  if (msgs.length === 0) return;
  if (!msgs.some((m) => m.role === 'assistant')) return;
  const used = new Set();
  for (const m of msgs) {
    if (m.role === 'assistant' && typeof m.reply_id === 'string' && !isJavaBlank(m.reply_id)) used.add(m.reply_id);
  }
  if (!msgs.some((m) => m.role === 'user')) {
    // 无用户消息（上下文已被裁剪的存量会话）无法切分轮次：维持逐条顺序分配兜底
    for (const m of msgs) {
      const anchor = takeTurnReplyId(m);
      if (m.role !== 'assistant') continue;
      if (typeof m.reply_id === 'string' && !isJavaBlank(m.reply_id)) continue;
      const id = anchor != null ? anchor : nextReplyId(replyIds, used);
      if (id != null) {
        m.reply_id = id;
        used.add(id);
      }
    }
    return;
  }
  let start = 0;
  let prevRole = null;
  let prevAnchored = false;
  for (let i = 0; i < msgs.length; i += 1) {
    const role = msgs[i].role;
    const boundary = i > start && (role === 'user' || (role === 'assistant' && prevRole === 'assistant' && prevAnchored));
    if (boundary) {
      assignSegmentReplyId(msgs, start, i, replyIds, used);
      start = i;
    }
    if (role === 'user' || role === 'assistant') {
      prevRole = role;
      prevAnchored = hasTurnReplyId(msgs[i]);
    }
  }
  assignSegmentReplyId(msgs, start, msgs.length, replyIds, used);
}

/**
 * 归档合并视图（ThreadController.loadMessagesMerged）：归档行为时间线基底，state 独有消息在首页末尾合入。
 * 分页：`rows` 是按 id 升序、至多 limit + 1 条的归档行（id < beforeId 中最新的）；多出的一条属于下一页，
 * 剔除后余下即本页，`nextBeforeId` = 本页最旧归档行 id。翻页（beforeId 非 null）只走归档行。
 *
 * @param {object} p
 * @param {Array<{id: number, msg_id: string, reply_id: string|null, trace_id: string|null, msg_data: string|object, created_at?: string|Date|null}>} p.rows 归档行（升序）
 * @param {Iterable<string>} [p.allArchivedIds] 全会话已归档 msg_id：首页过滤用全会话归档集而非当前页，
 *   否则「归档行在其他页」的 state 节点会在首页重复合入
 * @param {object[]} [p.stateNodes] state 的当前消息节点
 * @param {string[]|null} [p.replyIds] Redis reply 索引；读不到传 null
 * @param {number|null} [p.beforeId]
 * @param {number} [p.limit] <= 0 不分页
 */
export function mergeHistory({
  rows, allArchivedIds = new Set(), stateNodes = [], replyIds = null, beforeId = null, limit = DEFAULT_HISTORY_LIMIT,
  toolOutputMaxChars = TOOL_OUTPUT_MAX_CHARS, stageProgressEnabled = true,
}) {
  let page = rows ?? [];
  let hasMore = false;
  let nextBeforeId = null;
  if (limit > 0 && page.length > limit) {
    page = page.slice(1);
    hasMore = true;
    nextBeforeId = page.length > 0 ? page[0].id : null;
  }
  // 时间线基底：归档行（升序）→ 消息节点；同 msg_id 取较新行（多 slot 形态命中时去重）
  const merged = [];
  const archivedIds = new Set();
  const replyByMsgId = new Map();
  const createdAtByMsgId = new Map();
  const traceIdByMsgId = new Map();
  for (const row of page) {
    const node = parseMsgNode(row.msg_data);
    if (!node) continue;
    const id = textOf(node.id);
    if (id !== '' && !archivedIds.add(id)) continue;
    merged.push(node);
    if (id !== '') {
      if (!isJavaBlank(row.reply_id)) replyByMsgId.set(id, row.reply_id);
      if (row.created_at != null) createdAtByMsgId.set(id, formatUtcDateTime(row.created_at));
      if (!isJavaBlank(row.trace_id)) traceIdByMsgId.set(id, row.trace_id);
    }
  }
  // 首页才合入 state 独有消息（未归档尾部 / 存量会话）；深翻页只走归档行
  if (beforeId == null) {
    for (const node of stateNodes) {
      const id = textOf(node?.id);
      if (id !== '' && allArchivedIds.has(id)) continue;
      merged.push(node);
    }
  }
  const dtos = toRoleContentList(merged, { toolOutputMaxChars, stageProgressEnabled });
  const messages = postProcessMerged(dtos, { archivedIds, replyByMsgId, createdAtByMsgId, traceIdByMsgId });
  fillReplyIds(messages, replyIds);
  return { messages, hasMore, nextBeforeId };
}

/**
 * 仅 state 的现状视图（includeArchived=false / 归档不可用时的降级）：不分页、不带 origin。
 */
export function stateOnlyView(stateNodes, { replyIds = null, toolOutputMaxChars = TOOL_OUTPUT_MAX_CHARS, stageProgressEnabled = true } = {}) {
  const messages = normalizeCompactionSummaries(toRoleContentList(stateNodes, { toolOutputMaxChars, stageProgressEnabled }));
  fillReplyIds(messages, replyIds);
  return { messages, hasMore: false, nextBeforeId: null };
}

/**
 * 会话事件 → history 消息（全部视为已归档：origin 一律 archive）。单测与金标准比对的便捷入口；
 * 服务端的读取路径走 mergeHistory / stateOnlyView（归档行 + state 节点）。
 * 未提供归属锚点时按 dsh 轮次派生 reply_id（同一轮的 assistant 消息同属一个 reply_id）。
 */
export function buildHistoryView(events, opts = {}) {
  const turnReplyIdOf = opts.turnReplyIdOf ?? ((turn) => uuidOf([opts.sessionId, 'turn', String(turn)]));
  const nodes = historyNodes(events, { ...opts, turnReplyIdOf });
  const rows = nodes.map((node, i) => ({ id: i + 1, msg_id: node.id, reply_id: null, trace_id: null, msg_data: node }));
  return mergeHistory({ ...opts, rows, allArchivedIds: new Set(nodes.map((n) => n.id)), stateNodes: nodes, replyIds: opts.replyIds ?? null }).messages;
}

// ── 展示层文本处理 ──

/** AF UploadWorkspaceInjector 的路径提示块起始标记（history 展示据此剥离）。 */
export const UPLOAD_SECTION_MARKER = '\n\n---\n## Uploaded Files\n';

/** 用户消息里的上传文件路径提示块是框架追加的：只显示用户原文（AF stripUploadHints）。 */
export const stripUploadHints = (text) => {
  const idx = text.indexOf(UPLOAD_SECTION_MARKER);
  return idx >= 0 ? text.slice(0, idx).trimEnd() : text;
};

/** 遮掩标记（与前端 maskInput 的展示文案一致）。 */
const MASKED = '••••••（已遮掩）';
const SENSITIVE_KEY_WORD = /(?:password|passwd|pwd|secret|token|credential|authorization|api[_-]?key|access[_-]?key|private[_-]?key|密钥|密码)/i;

const isAsciiAlphaNum = (code) =>
  (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || (code >= 48 && code <= 57);
const isDigit = (code) => code >= 48 && code <= 57;
const isWhitespace = (ch) => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || /\s/.test(ch);
const isSensitiveKeyChar = (code) =>
  isAsciiAlphaNum(code) || code === 95 || code === 45 || code === 34 || code === 39 || (code >= 0x4e00 && code <= 0x9fff);
const isSensitiveValueChar = (code) =>
  isAsciiAlphaNum(code) || code === 95 || code === 45 || code === 46 || code === 47 || code === 43 || code === 61;
const isBearerValueChar = (code) =>
  isAsciiAlphaNum(code) || code === 46 || code === 95 || code === 45;

/**
 * 单遍 O(n) 字符扫描脱敏（AF StateDataParser.maskSensitiveTextInternal，commit 2519a3db）：
 * - 支持任意长度敏感键名（消除回溯 ReDoS）；
 * - 识别 `tp-[A-Za-z0-9]{16,}` 与 `Bearer <16+>`；
 * - maxChars > 0 时严格按输出边界截断且不在窗口边缘泄露明文凭据。
 */
function maskSensitiveTextInternal(text, maxChars) {
  if (!text) return text;
  const s = String(text);
  const n = s.length;
  let out = '';
  let lastCopied = 0;
  let i = 0;

  while (i < n) {
    if (maxChars > 0 && out.length + (i - lastCopied) >= maxChars) {
      const need = maxChars - out.length;
      if (need > 0) out += s.slice(lastCopied, lastCopied + need);
      return out;
    }
    const c = s[i];
    if (c === ':' || c === '：' || c === '=') {
      let keyEnd = i;
      while (keyEnd > lastCopied && isWhitespace(s[keyEnd - 1])) keyEnd -= 1;
      let keyStart = keyEnd;
      while (keyStart > lastCopied && isSensitiveKeyChar(s.charCodeAt(keyStart - 1))) keyStart -= 1;
      if (keyStart < keyEnd && SENSITIVE_KEY_WORD.test(s.slice(keyStart, keyEnd))) {
        let valPrefixEnd = i + 1;
        while (valPrefixEnd < n && isWhitespace(s[valPrefixEnd])) valPrefixEnd += 1;
        let valStart = valPrefixEnd;
        if (valStart < n && (s[valStart] === '"' || s[valStart] === "'")) valStart += 1;
        let valEnd = valStart;
        let allDigits = true;
        while (valEnd < n && isSensitiveValueChar(s.charCodeAt(valEnd))) {
          if (!isDigit(s.charCodeAt(valEnd))) allDigits = false;
          valEnd += 1;
        }
        if (valEnd - valStart >= 8 && !allDigits) {
          let afterVal = valEnd;
          if (afterVal < n && (s[afterVal] === '"' || s[afterVal] === "'")) afterVal += 1;
          out += s.slice(lastCopied, valPrefixEnd) + MASKED;
          lastCopied = afterVal;
          i = afterVal;
          if (maxChars > 0 && out.length >= maxChars) return out.slice(0, maxChars);
          continue;
        }
      }
    }
    if (c === 't' && i + 18 < n && s[i + 1] === 'p' && s[i + 2] === '-') {
      let end = i + 3;
      while (end < n && isAsciiAlphaNum(s.charCodeAt(end))) end += 1;
      if (end - (i + 3) >= 16) {
        out += s.slice(lastCopied, i) + MASKED;
        lastCopied = end;
        i = end;
        if (maxChars > 0 && out.length >= maxChars) return out.slice(0, maxChars);
        continue;
      }
    }
    if ((c === 'b' || c === 'B') && i + 22 < n && s.slice(i, i + 6).toLowerCase() === 'bearer') {
      let wsEnd = i + 6;
      while (wsEnd < n && isWhitespace(s[wsEnd])) wsEnd += 1;
      if (wsEnd > i + 6) {
        let tokEnd = wsEnd;
        while (tokEnd < n && isBearerValueChar(s.charCodeAt(tokEnd))) tokEnd += 1;
        if (tokEnd - wsEnd >= 16) {
          out += s.slice(lastCopied, wsEnd) + MASKED;
          lastCopied = tokEnd;
          i = tokEnd;
          if (maxChars > 0 && out.length >= maxChars) return out.slice(0, maxChars);
          continue;
        }
      }
    }
    i += 1;
  }

  out += s.slice(lastCopied, n);
  return maxChars > 0 && out.length > maxChars ? out.slice(0, maxChars) : out;
}

/** 工具结果文本里的敏感值遮掩（密钥键值对、平台 token、Bearer 凭据）；纯数字值不遮（用量统计）。 */
export function maskSensitiveText(text) {
  return maskSensitiveTextInternal(text, 0);
}

/** 单遍有界脱敏：输出严格不超过 maxChars 且不在截断边界泄露敏感值（AF StateDataParser.maskSensitiveTextBounded）。 */
export function maskSensitiveTextBounded(text, maxChars) {
  return maskSensitiveTextInternal(text, maxChars > 0 ? maxChars : 0);
}

/** confirm_context 行 → history 的 pendingConfirm 视图（content 为挂起时的原始参数 JSON，供恢复执行回填）。 */
export function pendingConfirmView(row) {
  let calls = [];
  try { calls = JSON.parse(row.tool_calls_json ?? '[]'); } catch { /* 损坏行按无挂起处理 */ }
  const replyId = row.reply_id ?? '';
  return {
    reply_id: replyId,
    source: 'agent_state',
    tools: calls.map((c) => ({
      tool_call_id: c.tool_call_id, name: c.name, input: c.input ?? {}, ...(c.content ? { content: c.content } : {}), reply_id: replyId,
    })),
  };
}
