/**
 * /status 的 turn 状态推导——AF `SessionStreamController.status` 的移植（纯函数）。
 *
 * 判定只基于 Pod 间共享的存储快照（租约、待确认上下文、排队意图、最新事件），不用任何
 * 进程内状态：跨副本部署下本副本可能从未执行过该会话。
 *
 * 六态（AF 词表）：
 *   waiting_confirm  有待确认的工具调用（HITL 挂起）
 *   failed           排队 turn 超时/建立失败（意图行 FAILED；刷新后能直接看到原因）
 *   working          租约被持有且在产出事件；或排队中（有意图行、尚无本 turn 事件）
 *   interrupted      有本 turn 的非终态事件、但租约已不在——执行副本崩溃/被抢占
 *   completed        最新事件是终态（AGENT_END / error / cancelled）
 *   idle             其余（含从未有过事件的会话）
 *
 * @module oaf-server/status（经 @oaf/oaf-server 内部使用）
 */
import { TERMINAL_TYPES } from './event-store.js';

/** 终止探测结果（AF SessionEventTailer.TurnProbe）。 */
export const TURN_PROBE = {
  RUNNING: { running: true, finished: false, interrupted: false },
  FINISHED: { running: false, finished: true, interrupted: false },
  INTERRUPTED: { running: false, finished: false, interrupted: true },
};

/**
 * 探测：租约被持有即短路（RUNNING）；否则看最新事件是否终态/缺失（FINISHED）、
 * 是否 HITL 暂停点（对观察者同样是可正常关流的边界）；其余 = 被中断。
 *
 * @param latest          最新事件 `{type}` 或 null
 * @param hasPendingConfirm 是否有待确认
 * @param leaseHeld       租约是否被持有
 */
export function probeTurn({ latest, hasPendingConfirm, leaseHeld }) {
  if (leaseHeld) return TURN_PROBE.RUNNING;
  if (latest == null || isTerminalType(latest.type)) return TURN_PROBE.FINISHED;
  if (hasPendingConfirm) return TURN_PROBE.FINISHED;
  return TURN_PROBE.INTERRUPTED;
}

export const isTerminalType = type => type != null && TERMINAL_TYPES.has(type);

/**
 * 状态推导。
 *
 * @param pendingConfirm 待确认上下文（对象）或 null
 * @param intent         排队意图 `{replyId, failed, error}` 或 null
 * @param latestEvent    最新事件 `{seq, type, replyId}` 或 null
 * @param leaseHeld      租约是否被持有
 * @returns `{{ state: string, replyId: string, error: string }}`
 */
export function deriveStatus({ pendingConfirm, intent, latestEvent, leaseHeld }) {
  const probe = probeTurn({ latest: latestEvent, hasPendingConfirm: pendingConfirm != null, leaseHeld });
  let state;
  if (pendingConfirm != null) {
    state = 'waiting_confirm';
  } else if (intent != null && intent.failed) {
    state = 'failed';
  } else if (probe.running) {
    state = 'working';
  } else if (intent != null) {
    // 意图行在租约到手后保留到终态，因此不能无条件当 working：无租约但有本 turn 非终态事件 =
    // 执行副本崩溃/被抢占 → interrupted；尚未开跑的排队 turn（无本 turn 事件）→ working
    state = probe.interrupted ? 'interrupted' : 'working';
  } else if (latestEvent != null && isTerminalType(latestEvent.type)) {
    state = 'completed';
  } else if (probe.interrupted) {
    state = 'interrupted';
  } else {
    state = 'idle';
  }

  let replyId = intent != null
    ? intent.replyId
    : (latestEvent != null && latestEvent.replyId != null ? latestEvent.replyId : '');
  if (state === 'working' && intent == null && latestEvent != null && isTerminalType(latestEvent.type)) {
    // 租约被持有、但最新事件仍是上一 turn 的终态 → 持锁的是「尚未产出任何事件」的下一 turn。
    // 下发旧 turn 的 replyId 会让客户端按旧 turn 过滤、永远收不到新 turn 的事件——留空。
    replyId = '';
  }
  const error = intent != null && intent.failed && intent.error != null ? intent.error : '';
  return { state, replyId, error };
}
