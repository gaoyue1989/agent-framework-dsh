/**
 * /status 状态推导契约单测——规范出处：AF `controller/SessionStreamController.status`
 * 与 `service/SessionEventTailer.probe`（钉版基线）。
 *
 * 判定只基于共享存储快照（待确认上下文、排队意图、最新事件、租约），不用进程内状态。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveStatus, probeTurn, TURN_PROBE, isTerminalType } from '@oaf/oaf-server/status';

const intent = (replyId, { failed = false, error = null } = {}) => ({ replyId, failed, error });
const latest = (type, replyId = 'old-turn') => ({ seq: 7, type, replyId });

test('终态帧词表：AGENT_END / error / cancelled（error 也是终态——以 error 收尾的 turn 不能落进 idle）', () => {
  for (const type of ['AGENT_END', 'error', 'cancelled']) assert.equal(isTerminalType(type), true, type);
  for (const type of ['AGENT_RESULT', 'TEXT_BLOCK_DELTA', 'permission_ask', null, undefined, '']) {
    assert.equal(isTerminalType(type), false, String(type));
  }
});

test('探测顺序：租约短路 RUNNING → 最新事件缺失/终态 FINISHED → 待确认 FINISHED → 其余 INTERRUPTED', () => {
  assert.equal(probeTurn({ latest: latest('TEXT_BLOCK_START'), hasPendingConfirm: true, leaseHeld: true }), TURN_PROBE.RUNNING);
  assert.equal(probeTurn({ latest: null, leaseHeld: false }), TURN_PROBE.FINISHED);
  assert.equal(probeTurn({ latest: latest('AGENT_END'), hasPendingConfirm: false, leaseHeld: false }), TURN_PROBE.FINISHED);
  assert.equal(probeTurn({ latest: latest('error'), hasPendingConfirm: false, leaseHeld: false }), TURN_PROBE.FINISHED);
  // HITL 暂停点：lease 已让出但 turn 未结束——对观察者同样是可正常关流的边界
  assert.equal(probeTurn({ latest: latest('permission_ask'), hasPendingConfirm: true, leaseHeld: false }), TURN_PROBE.FINISHED);
  // 有事件、非终态、无租约、无待确认：执行副本已崩溃或被抢占
  assert.equal(probeTurn({ latest: latest('TEXT_BLOCK_DELTA'), hasPendingConfirm: false, leaseHeld: false }), TURN_PROBE.INTERRUPTED);
});

test('六态判定表（分支优先序：待确认 > 失败意图 > 租约 > 意图 > 终态 > 中断 > 空闲）', () => {
  const cases = [
    ['waiting_confirm', { pendingConfirm: {}, intent: null, latestEvent: latest('permission_ask', 'cur'), leaseHeld: false }],
    ['waiting_confirm', { pendingConfirm: {}, intent: intent('cur', { failed: true, error: 'boom' }), latestEvent: null, leaseHeld: false }],
    ['waiting_confirm', { pendingConfirm: {}, intent: null, latestEvent: null, leaseHeld: true }],
    ['failed', { pendingConfirm: null, intent: intent('cur', { failed: true, error: 'turn_in_progress: x' }), latestEvent: null, leaseHeld: false }],
    ['failed', { pendingConfirm: null, intent: intent('cur', { failed: true }), latestEvent: latest('AGENT_END'), leaseHeld: false }],
    ['working', { pendingConfirm: null, intent: null, latestEvent: latest('TEXT_BLOCK_DELTA', 'cur'), leaseHeld: true }],
    ['working', { pendingConfirm: null, intent: null, latestEvent: latest('AGENT_END'), leaseHeld: true }],
    ['working', { pendingConfirm: null, intent: null, latestEvent: null, leaseHeld: true }],
    // 排队中（有意图行、尚无本 turn 事件）：即使最新事件是上一 turn 的终态也是 working
    ['working', { pendingConfirm: null, intent: intent('cur'), latestEvent: latest('AGENT_END'), leaseHeld: false }],
    ['working', { pendingConfirm: null, intent: intent('cur'), latestEvent: null, leaseHeld: false }],
    // 意图行在租约到手后保留到终态：无租约但有本 turn 非终态事件 = 执行副本崩溃/被抢占
    ['interrupted', { pendingConfirm: null, intent: intent('cur'), latestEvent: latest('TEXT_BLOCK_START', 'cur'), leaseHeld: false }],
    ['completed', { pendingConfirm: null, intent: null, latestEvent: latest('AGENT_END'), leaseHeld: false }],
    ['completed', { pendingConfirm: null, intent: null, latestEvent: latest('error'), leaseHeld: false }],
    ['completed', { pendingConfirm: null, intent: null, latestEvent: latest('cancelled'), leaseHeld: false }],
    ['interrupted', { pendingConfirm: null, intent: null, latestEvent: latest('TOOL_RESULT_END'), leaseHeld: false }],
    ['idle', { pendingConfirm: null, intent: null, latestEvent: null, leaseHeld: false }],
  ];
  for (const [expected, input] of cases) {
    assert.equal(deriveStatus(input).state, expected, JSON.stringify(input));
  }
});

test('reply_id：意图行优先，其次最新事件的 replyId；都没有则空串', () => {
  assert.equal(deriveStatus({ pendingConfirm: null, intent: intent('cur'), latestEvent: latest('AGENT_END'), leaseHeld: false }).replyId, 'cur');
  assert.equal(deriveStatus({ pendingConfirm: null, intent: null, latestEvent: latest('AGENT_END', 'last'), leaseHeld: false }).replyId, 'last');
  assert.equal(deriveStatus({ pendingConfirm: null, intent: null, latestEvent: { seq: 3, type: 'AGENT_END', replyId: null }, leaseHeld: false }).replyId, '');
  assert.equal(deriveStatus({ pendingConfirm: null, intent: null, latestEvent: null, leaseHeld: false }).replyId, '');
});

test('reply_id 留空：租约被持有但最新事件仍是上一 turn 的终态（持锁的是尚未产出事件的下一 turn）', () => {
  // 下发旧 turn 的 replyId 会让客户端按旧 turn 过滤、永远收不到新 turn 的事件
  const st = deriveStatus({ pendingConfirm: null, intent: null, latestEvent: latest('AGENT_END', 'old-turn'), leaseHeld: true });
  assert.deepEqual([st.state, st.replyId], ['working', '']);
});

test('error 字段：仅失败意图携带原因；其余（含失败但无原因）为空串', () => {
  assert.equal(deriveStatus({ pendingConfirm: null, intent: intent('cur', { failed: true, error: 'turn_in_progress: x' }), latestEvent: null, leaseHeld: false }).error, 'turn_in_progress: x');
  assert.equal(deriveStatus({ pendingConfirm: null, intent: intent('cur', { failed: true }), latestEvent: null, leaseHeld: false }).error, '');
  assert.equal(deriveStatus({ pendingConfirm: null, intent: intent('cur'), latestEvent: latest('AGENT_END'), leaseHeld: false }).error, '');
  assert.equal(deriveStatus({ pendingConfirm: null, intent: null, latestEvent: latest('error'), leaseHeld: false }).error, '');
});

test('返回形状固定为 { state, replyId, error }', () => {
  const st = deriveStatus({ pendingConfirm: null, intent: null, latestEvent: null, leaseHeld: false });
  assert.deepEqual(Object.keys(st), ['state', 'replyId', 'error']);
  assert.deepEqual(st, { state: 'idle', replyId: '', error: '' });
});
