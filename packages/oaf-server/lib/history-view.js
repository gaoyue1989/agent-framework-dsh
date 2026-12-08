/**
 * GET /threads/{sid}/history 的消息视图——AF `service/StateDataParser`（toRoleContentList /
 * extractOrderedBlocks / maskSensitiveText）与 `ThreadController#threadHistory` 的对位，纯函数。
 *
 * dsh 会话日志 → AF 形状的 history 消息：
 * - user：`{role, content, msg_id, name: 用户, origin: "archive"}`；提问气泡只留用户自己敲的内容
 *   （上传文件的路径提示块是框架追加的，展示层剥离）；
 * - assistant：`{role, content, msg_id, name: agent, [stages], [turn_summary], [tool_calls], [blocks], origin, reply_id}`；
 *   工具调用并入产出它的那条助手消息（`{id, name, input, summary, state, output…}`），结果按 callId 回查；
 * - 结果直返（SDK returnDirect）：直返那笔工具结果在记忆里是占位文案，原文另成一条带
 *   `generate_reason: "TOOL_RETURN_DIRECT"` 的收尾消息——text 块无分隔拼接成 content，图片经 blocks 下发。
 *
 * msg_id / reply_id 是落库行 id 与 turn id（金标准比对时剔除）；这里由会话键 + 事件位置确定性派生，
 * 同一会话重复读取稳定。
 *
 * @module history-view
 */
import { createHash } from 'node:crypto';
import { isJavaBlank } from '@oaf/oaf-contract/identity';
import { callSummary } from '@oaf/oaf-contract/tool-summary';
import { DIRECT_RETURN_PLACEHOLDER } from './model-wire.js';
import { historyStages, textOfBlocks } from './frames.js';

export { DIRECT_RETURN_PLACEHOLDER };

/** 单个工具结果保留的最大字符数（StateDataParser.DEFAULT_TOOL_OUTPUT_MAX_CHARS）。 */
export const TOOL_OUTPUT_MAX_CHARS = 8000;

/** AF UploadWorkspaceInjector 的路径提示块起始标记（history 展示据此剥离）。 */
export const UPLOAD_SECTION_MARKER = '\n\n---\n## Uploaded Files\n';

/** 用户消息里的上传文件路径提示块是框架追加的：只显示用户原文（AF stripUploadHints）。 */
export const stripUploadHints = (text) => {
  const idx = text.indexOf(UPLOAD_SECTION_MARKER);
  return idx >= 0 ? text.slice(0, idx).trimEnd() : text;
};

/** 遮掩标记（与前端 maskInput 的展示文案一致）。 */
const MASKED = '••••••（已遮掩）';
// 键值形态：敏感键 + 分隔符 + 可选引号 + 值（≥8 位凭据字符集）+ 可选引号；引号随值一并吞掉
const SENSITIVE_KV = /(["'\w-]*(?:password|passwd|pwd|secret|token|credential|authorization|api[_-]?key|access[_-]?key|private[_-]?key|密钥|密码)["'\w-]*\s*[:：=]\s*)(["']?)([A-Za-z0-9_\-./+=]{8,})(["']?)/gi;
const PLATFORM_TOKEN = /tp-[A-Za-z0-9]{16,}/g;
const BEARER_TOKEN = /(bearer\s+)[A-Za-z0-9._\-]{16,}/gi;

/** 工具结果文本里的敏感值遮掩（密钥键值对、平台 token、Bearer 凭据）；纯数字值不遮（用量统计）。 */
export function maskSensitiveText(text) {
  if (!text) return text;
  return String(text)
    .replace(SENSITIVE_KV, (whole, key, _q1, value) => (/^\d+$/.test(value) ? whole : `${key}${MASKED}`))
    .replace(PLATFORM_TOKEN, MASKED)
    .replace(BEARER_TOKEN, (whole, prefix) => `${prefix}${MASKED}`);
}

/** 会话键 + 用途 + 事件位置 → 稳定的 UUID 形态 id。 */
const uuidOf = (parts) => {
  const hex = createHash('sha256').update(parts.join('\u0000')).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${(parseInt(hex[16], 16) & 0x3 | 0x8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

/** dsh 合成的运行时上下文快照 / 文件策略通告：不是用户说的话。 */
const isRuntimeNotice = (text) => text.startsWith('Current runtime context') || text.includes('Current DSH file policy');

/** 工具参数 JSON → 对象（非法 JSON 回空对象：AF 记忆里的 input 恒为对象）。 */
const inputOf = (raw) => {
  try {
    const value = JSON.parse(String(raw ?? ''));
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
};

/** 工具结果状态（官方 ToolResultState 的序列化值）。 */
const stateOf = (result) => {
  if (result.message?.isError !== true) return 'success';
  const text = textOfBlocks(result.message?.content);
  // 人工拒绝 / 白名单拦截 / 运行时降级拒绝：denied；其余失败：error
  return text.includes('the user rejected tool') || text.includes('已拒绝') || text.includes("is not in this turn's allowed tools list")
    ? 'denied' : 'error';
};

/** 工具结果文本（extractOutputText）：非空 text 块以换行拼接；无文本块回落为紧凑 JSON。 */
const outputOf = (content) => {
  const blocks = Array.isArray(content) ? content : [];
  const texts = blocks.filter((b) => b?.type === 'text' && !isJavaBlank(b.text)).map((b) => String(b.text));
  return texts.length > 0 ? texts.join('\n') : (blocks.length > 0 ? JSON.stringify(blocks) : '');
};

/** 直返收尾消息的原始块 → 有序块序列（text 原样、image 取 media_type / data）。 */
const directBlocksOf = (blocks) => (blocks ?? []).map((b) => {
  if (b?.type === 'image') {
    const out = { type: 'image' };
    if (b.mimeType) out.media_type = b.mimeType;
    if (b.data) out.data = b.data;
    return out;
  }
  return { type: 'text', text: String(b?.text ?? '') };
}).filter((b) => b.type === 'image' || b.text.trim() !== '');

/**
 * 会话事件 → history 消息列表。
 * @param {Array<{type: string, seq?: number, turn?: number, data?: object}>} events dsh 会话日志（时间序）
 * @param {object} p
 * @param {string} p.sessionId 会话键（msg_id / reply_id 的派生盐）
 * @param {string} [p.userName] 提问者（user 消息的 name）
 * @param {string} [p.agentName] agent 名（assistant 消息的 name）
 * @param {boolean} [p.stageEnabled] 阶段进度开关（关断时不解析 <stage>/<summary>、不兜底）
 * @param {Map<string, {blocks: object[], lastCallId: string}>} [p.directReturns] callId → 直返留痕
 * @param {Set<string>} [p.askingCalls] 挂起确认中的 callId
 */
export function buildHistoryView(events, { sessionId, userName = '', agentName = '', stageEnabled = true, directReturns = new Map(), askingCalls = new Set() } = {}) {
  const results = new Map();
  for (const event of events) {
    if (event.type === 'tool/result') results.set(event.data?.message?.toolCallId, event.data);
  }
  const out = [];
  for (const event of events) {
    const d = event.data ?? {};
    const seq = event.seq ?? 0;
    const replyId = uuidOf([sessionId, 'turn', String(event.turn ?? d.turn ?? 0)]);
    if (event.type === 'user/message') {
      const blocks = Array.isArray(d.content) ? d.content : [];
      const text = textOfBlocks(blocks);
      if (isRuntimeNotice(text)) continue;
      // 无字的纯文本合成消息（运行时注入的空壳）不成行；带图片的空文本提问保留
      if (text.trim() === '' && blocks.every((b) => b?.type === 'text')) continue;
      out.push({ role: 'user', content: stripUploadHints(text), msg_id: uuidOf([sessionId, 'user', String(seq)]), name: userName, origin: 'archive' });
    } else if (event.type === 'assistant/message') {
      const blocks = Array.isArray(d.message?.content) ? d.message.content : [];
      const calls = blocks.filter((b) => b?.type === 'tool-call');
      // 非直返消息的 content：非空 text 块以换行拼接
      const rawText = blocks.filter((b) => b?.type === 'text' && !isJavaBlank(b.text)).map((b) => String(b.text)).join('\n');
      const stage = stageEnabled ? historyStages(rawText, calls.map((c) => c.name)) : { content: rawText, stages: [], turnSummary: null };
      const direct = calls.map((c) => directReturns.get(c.id)).find(Boolean);
      if (stage.content.trim() === '' && calls.length === 0 && !direct && stage.stages.length === 0 && stage.turnSummary == null) continue;
      const toolCalls = calls.map((call) => {
        const entry = { id: String(call.id ?? ''), name: String(call.name ?? ''), input: inputOf(call.arguments) };
        if (entry.name !== '') entry.summary = callSummary(entry.name, String(call.arguments ?? ''));
        const result = results.get(call.id);
        if (result) {
          entry.state = stateOf(result);
          const output = maskSensitiveText(directReturns.get(call.id) ? DIRECT_RETURN_PLACEHOLDER : outputOf(result.message?.content));
          if (output !== '') {
            if (output.length > TOOL_OUTPUT_MAX_CHARS) {
              entry.output = output.slice(0, TOOL_OUTPUT_MAX_CHARS);
              entry.output_truncated = true;
              entry.output_full_length = output.length;
            } else {
              entry.output = output;
            }
          }
        } else {
          entry.state = askingCalls.has(call.id) ? 'asking' : 'running';
        }
        return entry;
      });
      // 有序块序列（thinking 不上屏；text 块逐块剥阶段标签，空块跳过）
      const ordered = [];
      for (const block of blocks) {
        if (block?.type === 'text') {
          const text = stageEnabled ? historyStages(String(block.text ?? '')).content : String(block.text ?? '');
          if (text.trim() !== '') ordered.push({ type: 'text', text });
        } else if (block?.type === 'tool-call') {
          ordered.push({ type: 'tool', ...(block.id ? { id: String(block.id) } : {}), name: String(block.name ?? '') });
        }
      }
      const message = { role: 'assistant', content: stage.content, msg_id: `${uuidOf([sessionId, 'msg', String(seq)])}_${uuidOf([sessionId, 'sub', String(seq)]).replaceAll('-', '')}`, name: agentName };
      if (stage.stages.length > 0) message.stages = stage.stages;
      if (stage.turnSummary != null) message.turn_summary = stage.turnSummary;
      if (toolCalls.length > 0) message.tool_calls = toolCalls;
      if (ordered.length > 0) message.blocks = ordered;
      message.origin = 'archive';
      message.reply_id = replyId;
      out.push(message);
      if (!direct) continue;
      // 直返收尾消息：原文跟在带工具调用的助手消息之后，同属一轮（content = text 块无分隔拼接）
      const closingBlocks = directBlocksOf(direct.blocks);
      out.push({
        role: 'assistant',
        content: direct.blocks.map((b) => (b?.type === 'text' ? String(b.text ?? '') : '')).join(''),
        msg_id: uuidOf([sessionId, 'direct', direct.lastCallId ?? '']),
        name: agentName,
        generate_reason: 'TOOL_RETURN_DIRECT',
        ...(closingBlocks.length > 0 ? { blocks: closingBlocks } : {}),
        origin: 'archive',
        reply_id: replyId,
      });
    }
  }
  return out;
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
