/**
 * 沙箱生命周期管理器契约——AF SandboxLifecycleManager 的 acquire 决策序对位：
 * ① 同会话复用（probe 活）/ 懒删重建（probe 死 → rebuilt 标记）② 配额 ③ create
 * ⑤ 配额满三轮（守卫懒删 → LRU victim=expiresAt 最小空闲行 → 全忙 user_quota_exhausted
 * 载荷 {code,quota,bindings:[{session_id,expires_at,state}]}）；三信号：T2 flush /
 * T4 confirm 保留窗（confirm_holding 不被调度）；evict 释放。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SandboxLifecycleManager } from '../../packages/oaf-tools/lib/sandbox-world.js';

const NOW = 1_800_000_000_000;
const min = (m) => NOW + m * 60_000;

/** 假探针/客户端注入：createSeq 出新 id；aliveOf 按名字判活。 */
function harness({ quota = 5, ttlMinutes = 30, aliveOf = () => true } = {}) {
  const log = { creates: [], destroys: [], renews: [] };
  let seq = 0;
  const mgr = new SandboxLifecycleManager({
    create: async (p) => { log.creates.push(p); return { id: `sbx-${++seq}` }; },
    destroy: async (p) => { log.destroys.push(p.sandboxId); return true; },
    renew: async (p) => { log.renews.push(p.sandboxId); return new Date(NOW + ttlMinutes * 60_000).toISOString(); },
    probe: async (p) => aliveOf(p.sandboxId),
    config: { quota, ttlMinutes, renewIntervalSeconds: 60, confirmHoldMinutes: 20, poolRef: 'pool-e2e', graceMs: 120_000 },
  });
  return { mgr, log };
}

test('首次 acquire：create 携带 poolRef/metadata.session_id/timeout；count=1', async () => {
  const { mgr, log } = harness();
  const r = await mgr.acquire({ sessionId: 's1', userKey: 'u1', now: NOW });
  assert.equal(r.reused, false);
  assert.deepEqual([log.creates[0].poolRef, log.creates[0].metadata.session_id, log.creates[0].timeoutSec], ['pool-e2e', 's1', 1800]);
  assert.equal(mgr.countOf('u1'), 1);
});

test('同会话再 acquire：probe 活 → 复用同 sandboxId（renew +1、无新 create）；probe 死 → 懒删重建 + rebuilt 标记消费一次', async () => {
  const { mgr, log } = harness();
  const r1 = await mgr.acquire({ sessionId: 's1', userKey: 'u1', now: NOW });
  const r2 = await mgr.acquire({ sessionId: 's1', userKey: 'u1', now: min(1) });
  assert.deepEqual([r2.reused, r2.sandboxId, log.creates.length, log.renews.length], [true, r1.sandboxId, 1, 1]);
  assert.equal(mgr.popSandboxRebuilt('s1'), false);
  const dead = harness({ aliveOf: () => false });
  await dead.mgr.acquire({ sessionId: 's1', userKey: 'u1', now: NOW });
  const r3 = await dead.mgr.acquire({ sessionId: 's1', userKey: 'u1', now: min(1) });
  assert.deepEqual([r3.reused, dead.log.creates.length, dead.log.destroys], [false, 2, [r1.sandboxId]]);
  assert.equal(dead.mgr.popSandboxRebuilt('s1'), true);
  assert.equal(dead.mgr.popSandboxRebuilt('s1'), false);
});

test('配额满且全忙 → user_quota_exhausted：载荷 {quota, bindings:[{session_id,expires_at,state}]}，executing/confirm_holding 区分', async () => {
  const { mgr } = harness({ quota: 2 });
  await mgr.acquire({ sessionId: 'sA', userKey: 'u1', now: NOW });
  await mgr.acquire({ sessionId: 'sB', userKey: 'u1', now: NOW });
  mgr.suspendForConfirm('sB', NOW);
  await assert.rejects(
    mgr.acquire({ sessionId: 'sC', userKey: 'u1', now: NOW + 1000 }),
    (err) => {
      assert.equal(err.code, 'user_quota_exhausted');
      assert.equal(err.quota, 2);
      assert.equal(err.bindings.length, 2);
      const byS = Object.fromEntries(err.bindings.map((b) => [b.session_id, b]));
      assert.equal(byS.sA.state, 'executing');
      assert.equal(byS.sB.state, 'confirm_holding');
      assert.ok(byS.sA.expires_at.length > 0);
      return true;
    },
  );
});

test('L3 LRU 继承：配额满且有空闲 victim → rebind expiresAt 最小者（同 sandboxId + renew +1、不新建不销毁；原会话 rebuilt 标记）', async () => {
  const { mgr, log } = harness({ quota: 2 });
  const a = await mgr.acquire({ sessionId: 'sA', userKey: 'u1', now: NOW });
  await mgr.acquire({ sessionId: 'sB', userKey: 'u1', now: min(1) }); // sB 更新 → sA 成为最旧空闲行
  const c = await mgr.acquire({ sessionId: 'sC', userKey: 'u1', now: min(20) });
  assert.deepEqual([c.reused, c.sandboxId], [true, a.sandboxId]);
  assert.deepEqual([log.creates.length, log.destroys], [2, []]);
  assert.equal(mgr.popSandboxRebuilt('sA'), true);
  assert.equal(mgr.countOf('u1'), 2);
  assert.equal(mgr.bindingOf('sC').sandboxId, a.sandboxId);
  assert.equal(mgr.renewCounts.get(a.sandboxId), 1); // victim renew（sA 未被复用触摸）
});

test('T2 flushOnTurnEnd：renew 调用且 expiresAt 回填服务端值；T4 suspendForConfirm 设保留窗', async () => {
  const { mgr, log } = harness({ ttlMinutes: 30 });
  const b = await mgr.acquire({ sessionId: 's1', userKey: 'u1', now: NOW });
  assert.equal(await mgr.flushOnTurnEnd('s1'), true);
  assert.deepEqual(log.renews, [b.sandboxId]);
  assert.equal(mgr.bindingOf('s1').expiresAtMs, NOW + 30 * 60_000);
  mgr.suspendForConfirm('s1', NOW);
  assert.equal(mgr.bindingOf('s1').holdUntilMs, NOW + 20 * 60_000);
  assert.equal(await mgr.flushOnTurnEnd('missing'), false);
});

test('L17 evictBinding：renew 404 懒剔除 → count 释放；bindingsView 形状与 turn_running', async () => {
  const { mgr } = harness({ quota: 2 });
  await mgr.acquire({ sessionId: 's1', userKey: 'u1', now: NOW });
  assert.equal(mgr.evictBinding('s1'), true);
  assert.equal(mgr.countOf('u1'), 0);
  assert.equal(mgr.evictBinding('s1'), false);
  await mgr.acquire({ sessionId: 's2', userKey: 'u1', now: NOW });
  const view = mgr.bindingsView({ turnRunningOf: (sid) => sid === 's2' });
  assert.deepEqual(Object.keys(view[0]).sort(), ['expires_at', 'sandbox_id', 'session_id', 'turn_running', 'user_key']);
  assert.equal(view[0].turn_running, true);
  assert.equal(mgr.configView().user_quota, 2);
});
