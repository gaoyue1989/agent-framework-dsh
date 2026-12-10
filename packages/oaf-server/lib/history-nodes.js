/**
 * dsh 会话日志 → 会话消息节点（AF `session_message.msg_data` 的形态：SDK Msg 的序列化），
 * 以及节点 → 归档行记录（AF `SessionMessageStore.MessageRecord`）。纯函数。
 *
 * 节点形态（AgentScope Msg）：
 * - user：`{ id, name, role: "USER", content: [text 块], metadata? }`——写入侧（turn 起始）给本轮
 *   user 消息打上逐轮归属锚点 `agent_turn_reply_id`，读取侧据此收敛同轮 assistant 的 reply_id；
 * - assistant：`{ id, name, role: "ASSISTANT", content: [thinking | text | tool_use 块], metadata? }`
 *   （tool_use 块携带调用状态：pending 未派发 / submitted 已派发未有结果 / asking 挂起确认中）；
 * - tool：`{ id, name, role: "TOOL", content: [{ type: "tool_result", id, name, output: [块], state }] }`。
 *
 * 结果直返（SDK returnDirect）：直返那笔结果在记忆里是占位文案，原文另成一条带
 * `metadata.generate_reason = TOOL_RETURN_DIRECT` 的 assistant 收尾消息。
 *
 * msg_id / reply_id 是落库行 id 与 turn id（金标准比对时剔除）；这里由会话键 + 事件位置确定性派生，
 * 同一会话重复读取稳定。
 *
 * @module history-nodes
 */
import { createHash } from 'node:crypto';
import { isJavaBlank } from '@oaf/oaf-contract/identity';
import { DIRECT_RETURN_PLACEHOLDER } from './model-wire.js';

/** 普通消息（用户/助手/工具等 SDK 上下文消息）。 */
export const KIND_MESSAGE = 'message';
/** 压缩摘要消息（SDK ConversationCompactor.buildSummaryMessage 产物）。 */
export const KIND_COMPACTION_SUMMARY = 'compaction_summary';
/** SDK 压缩摘要消息名常量（与 ConversationCompactor 字节码一致）。 */
export const SUMMARY_MESSAGE_NAME = '__compaction_summary__';
/** turn 失败留痕的消息名（ArchiveStore.archiveTurnError）。 */
export const TURN_ERROR_NAME = '__turn_error__';

// SDK Msg 元数据键（agentscope-core `Msg.METADATA_*`）
export const METADATA_GENERATE_REASON = 'agentscope_generate_reason';
export const METADATA_CONFIRM_REQUEST_REPLY_ID = 'agentscope_confirm_request_reply_id';
export const METADATA_CONFIRM_RESULTS = 'agentscope_confirm_results';
export const METADATA_SYNTHETIC = 'agentscope_synthetic';
export const METADATA_TURN_REPLY_ID = 'agent_turn_reply_id';
export const METADATA_FILE_IDS = 'file_ids';
export const METADATA_STAGE_PROGRESS = 'agent_stage_progress';

/** 会话键 + 用途 + 事件位置 → 稳定的 UUID 形态 id。 */
export const uuidOf = (parts) => {
  const hex = createHash('sha256').update(parts.join('\u0000')).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${(parseInt(hex[16], 16) & 0x3 | 0x8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

/** content 块数组 → 文本（text 块无分隔拼接；其余块忽略）。 */
const textOf = (blocks) => (Array.isArray(blocks) ? blocks : [])
  .filter((b) => b?.type === 'text' && typeof b.text === 'string')
  .map((b) => b.text)
  .join('');

/** dsh 合成的运行时上下文快照（source.kind = runtime-context）：不是用户说的话。 */
const isRuntimeNotice = (text) => text.startsWith('Current runtime context') || text.includes('Current DSH file policy');

/** 工具参数 JSON → 对象（非法 JSON 回空对象）。 */
const inputOf = (raw) => {
  try {
    const value = JSON.parse(String(raw ?? ''));
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
};

/** 工具结果状态（官方 ToolResultState 的序列化值）。 */
export function resultStateOf(result) {
  if (result?.message?.isError !== true) return 'success';
  const text = textOf(result.message?.content);
  // 人工拒绝 / 白名单拦截 / 运行时降级拒绝：denied；其余失败：error
  return text.includes('the user rejected tool') || text.includes('已拒绝') || text.includes("is not in this turn's allowed tools list")
    ? 'denied' : 'error';
}

/** 直返收尾消息（SDK returnDirect 短路产物）：原文 = 整批直返结果的原始块，另成一条 assistant 消息。 */
export function directClosingNode(sessionId, agentName, direct) {
  const blocks = Array.isArray(direct?.blocks) ? direct.blocks : [];
  return {
    id: uuidOf([sessionId, 'direct', direct?.lastCallId ?? '']),
    name: agentName,
    role: 'ASSISTANT',
    content: blocks.map((b) => (b?.type === 'image'
      ? { type: 'image', source: { media_type: b.mimeType, data: b.data } }
      : { type: 'text', text: String(b?.text ?? '') })),
    metadata: { [METADATA_GENERATE_REASON]: 'TOOL_RETURN_DIRECT' },
  };
}

/**
 * 会话事件 → 消息节点（时间序）。
 * @param {Array<{type: string, seq?: number, turn?: number, data?: object}>} events dsh 会话日志
 * @param {object} p
 * @param {string} p.sessionId 会话键（msg_id 的派生盐）
 * @param {string} [p.userName] 提问者（user 消息的 name）
 * @param {string} [p.agentName] agent 名（assistant 消息的 name）
 * @param {Map<string, {blocks: object[], lastCallId: string}>} [p.directReturns] callId → 直返留痕
 * @param {Set<string>} [p.askingCalls] 挂起确认中的 callId
 * @param {(turn: number) => string|null} [p.turnReplyIdOf] dsh 轮次 → 本轮 reply_id（user 消息的归属锚点）
 * @param {(seq: number) => string[]} [p.fileIdsOf] user 消息事件位置 → 上传文件 id（history 的文件卡片）
 */
export function historyNodes(events, {
  sessionId, userName = '', agentName = '', directReturns = new Map(), askingCalls = new Set(),
  turnReplyIdOf = null, fileIdsOf = null,
} = {}) {
  const results = new Map();
  const dispatched = new Set();
  const names = new Map();
  for (const event of events) {
    const d = event.data ?? {};
    if (event.type === 'tool/result') results.set(d.message?.toolCallId, d);
    else if (event.type === 'tool/call') {
      dispatched.add(d.callId);
      names.set(d.callId, String(d.name ?? ''));
    }
  }
  const out = [];
  const closings = new Map(); // 末笔直返调用 id → 收尾消息（等它的结果节点落位后再跟上）
  let turn = 0;
  for (const event of events) {
    const d = event.data ?? {};
    const seq = event.seq ?? 0;
    if (event.type === 'turn/start') turn = d.turn ?? turn;
    if (event.type === 'user/message') {
      // 运行时上下文快照等合成 user 消息不是用户说的话
      if ((d.source?.kind != null && d.source.kind !== 'user') || isRuntimeNotice(textOf(d.content))) continue;
      const node = {
        id: uuidOf([sessionId, 'user', String(seq)]),
        name: userName,
        role: 'USER',
        content: (Array.isArray(d.content) ? d.content : []).filter((b) => b?.type === 'text').map((b) => ({ type: 'text', text: String(b.text ?? '') })),
      };
      const metadata = {};
      const replyId = turnReplyIdOf?.(event.turn ?? d.turn ?? turn);
      if (replyId) metadata[METADATA_TURN_REPLY_ID] = replyId;
      const fileIds = fileIdsOf?.(seq) ?? [];
      if (fileIds?.length) metadata[METADATA_FILE_IDS] = fileIds.filter((id) => !isJavaBlank(id));
      if (Object.keys(metadata).length > 0) node.metadata = metadata;
      out.push(node);
    } else if (event.type === 'assistant/message') {
      // SDK 取消结算：event 顶层 interrupted=true（AF StateDataParser INTERRUPTED 分支的对位源）
      const interrupted = d.interrupted === true;
      const blocks = Array.isArray(d.message?.content) ? d.message.content : [];
      if (blocks.length === 0 && !interrupted) continue;
      const content = [];
      let direct = null;
      for (const block of blocks) {
        if (block?.type === 'text') {
          content.push({ type: 'text', text: String(block.text ?? '') });
        } else if (block?.type === 'reasoning') {
          content.push({ type: 'thinking', text: String(block.text ?? '') });
        } else if (block?.type === 'tool-call') {
          const id = String(block.id ?? '');
          content.push({
            type: 'tool_use',
            id,
            name: String(block.name ?? ''),
            input: inputOf(block.arguments),
            state: askingCalls.has(block.id) ? 'asking' : (dispatched.has(block.id) ? 'submitted' : 'pending'),
          });
          direct = directReturns.get(block.id) ?? direct;
        }
      }
      out.push({
        id: `${uuidOf([sessionId, 'msg', String(seq)])}_${uuidOf([sessionId, 'sub', String(seq)]).replaceAll('-', '')}`,
        name: agentName,
        role: 'ASSISTANT',
        content,
        ...(interrupted ? { metadata: { [METADATA_GENERATE_REASON]: 'INTERRUPTED' } } : {}),
      });
      if (direct) {
        // SDK 在最后一笔直返结果之后短路：收尾消息挂在它的结果节点之后；没有登记末笔调用时直接跟在助手消息之后
        const closing = directClosingNode(sessionId, agentName, direct);
        if (direct.lastCallId) closings.set(direct.lastCallId, closing);
        else out.push(closing);
      }
    } else if (event.type === 'tool/result') {
      const callId = String(d.message?.toolCallId ?? '');
      const name = names.get(callId) ?? '';
      const output = directReturns.has(callId)
        ? [{ type: 'text', text: DIRECT_RETURN_PLACEHOLDER }]
        : (Array.isArray(d.message?.content) ? d.message.content : []);
      out.push({
        id: uuidOf([sessionId, 'tool', callId]),
        name,
        role: 'TOOL',
        content: [{ type: 'tool_result', id: callId, name, ...(output.length > 0 ? { output } : {}), state: resultStateOf(d) }],
      });
      const closing = closings.get(callId);
      if (closing) {
        closings.delete(callId);
        out.push(closing);
      }
    }
  }
  return out;
}

/** 节点 → 归档行记录（msg_data 是节点的 JSON 文本）。 */
export function archiveRecords(nodes, replyId = null) {
  return nodes.map((node) => ({
    msgId: node.id,
    kind: node.name === SUMMARY_MESSAGE_NAME ? KIND_COMPACTION_SUMMARY : KIND_MESSAGE,
    role: node.role,
    replyId,
    msgJson: JSON.stringify(node),
  }));
}

/**
 * turn 失败留痕（AF SessionMessageStore.archiveTurnError）：一条 assistant 消息写进会话消息轨，
 * 刷新后 history 可见「本次执行失败：…」。msg_id 固定为 `__turn_error__:{turnId}`，同一回合重复
 * 收尾不产生重复行；turnId 缺失时回退随机 id（不幂等但不丢留痕）。
 */
export function turnErrorNode(turnId, message) {
  const msgId = `${TURN_ERROR_NAME}:${turnId || uuidOf([TURN_ERROR_NAME, String(Math.random())])}`;
  return { id: msgId, name: TURN_ERROR_NAME, role: 'ASSISTANT', content: [{ type: 'text', text: message }] };
}

/**
 * turn 被用户停止的留痕节点（AF SDK INTERRUPTED 恢复消息的对位）：content 留空，
 * history 视图按 GENERATE_REASON=INTERRUPTED 渲染「（本次回复已被用户停止）」+ stopped 徽标。
 * msg_id 固定 `__turn_stopped__:{turnId}`——同一回合重复收尾不重复落行。
 */
export function turnStoppedNode(turnId) {
  const msgId = `__turn_stopped__:${turnId || uuidOf(['__turn_stopped__', String(Math.random())])}`;
  return {
    id: msgId, name: '__turn_stopped__', role: 'ASSISTANT', content: [],
    metadata: { [METADATA_GENERATE_REASON]: 'INTERRUPTED' },
  };
}
