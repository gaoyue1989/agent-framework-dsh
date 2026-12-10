import test from 'node:test';
import assert from 'node:assert/strict';
import { SandboxRenewalRegistry, DbSandboxLifecycleManager, parseJvmProp } from '../../packages/oaf-server/lib/sandbox-lifecycle.js';

function createMemoryBindingStore() {
  const users = new Map(); // userKey -> { bindingCount, updatedAtMs }
  const rows = []; // { id, userKey, sessionId, sandboxId, expiresAtMs, createdAtMs, updatedAtMs }
  let seq = 1;
  const activeLeases = new Set();

  return {
    users, rows, activeLeases,
    async findBySession(sessionId) {
      const r = rows.find((x) => x.sessionId === sessionId && !x.sandboxId.startsWith('pending:'));
      return r ? { ...r } : null;
    },
    async findLiveByUser(userKey, graceSeconds, now = Date.now()) {
      const graceMs = graceSeconds * 1000;
      return rows
        .filter((r) => r.userKey === userKey && !r.sandboxId.startsWith('pending:') && r.expiresAtMs > now)
        .map((r) => ({
          ...r,
          fresh: activeLeases.has(r.sessionId) || (now - r.updatedAtMs) < graceMs,
        }));
    },
    async listAll(graceSeconds, limit = 200, now = Date.now()) {
      const graceMs = graceSeconds * 1000;
      return rows.slice(0, limit).map((r) => ({
        ...r,
        expiresAt: new Date(r.expiresAtMs).toISOString(),
        updatedAt: new Date(r.updatedAtMs).toISOString(),
        fresh: activeLeases.has(r.sessionId) || (now - r.updatedAtMs) < graceMs,
      }));
    },
    async touchOnReuse(sessionId, sandboxId, now = Date.now()) {
      const r = rows.find((x) => x.sessionId === sessionId && x.sandboxId === sandboxId);
      if (!r) return false;
      r.updatedAtMs = now;
      return true;
    },
    async touchExpiresAt(sandboxId, expiresAtIso, now = Date.now()) {
      const r = rows.find((x) => x.sandboxId === sandboxId);
      if (!r) return false;
      const ms = Date.parse(expiresAtIso);
      if (Number.isFinite(ms)) r.expiresAtMs = ms;
      r.updatedAtMs = now;
      return true;
    },
    async heartbeat(sandboxId, now = Date.now()) {
      const r = rows.find((x) => x.sandboxId === sandboxId);
      if (!r) return false;
      r.updatedAtMs = now;
      return true;
    },
    async tryReserveQuota(userKey, sessionId, quota, pendingId, now = Date.now()) {
      if (!users.has(userKey)) users.set(userKey, { bindingCount: 0, updatedAtMs: now });
      const u = users.get(userKey);
      if (u.bindingCount >= quota) return { reserved: false, reason: 'quota_full' };
      if (rows.some((x) => x.sessionId === sessionId)) return { reserved: false, reason: 'duplicate_session' };
      rows.push({
        id: seq++, userKey, sessionId, sandboxId: pendingId,
        expiresAtMs: now + 10 * 60_000, createdAtMs: now, updatedAtMs: now,
      });
      u.bindingCount += 1;
      u.updatedAtMs = now;
      return { reserved: true, pendingId };
    },
    async promotePending(pendingId, realSandboxId, expiresAtIso, now = Date.now()) {
      const r = rows.find((x) => x.sandboxId === pendingId);
      if (!r) return false;
      r.sandboxId = realSandboxId;
      const ms = Date.parse(expiresAtIso);
      if (Number.isFinite(ms)) r.expiresAtMs = ms;
      r.updatedAtMs = now;
      return true;
    },
    async releasePending(userKey, pendingId, now = Date.now()) {
      const idx = rows.findIndex((x) => x.sandboxId === pendingId);
      if (idx >= 0) rows.splice(idx, 1);
      const count = rows.filter((x) => x.userKey === userKey).length;
      users.set(userKey, { bindingCount: count, updatedAtMs: now });
    },
    async lazyDeleteOwned(sandboxId, expectedSessionId = null, now = Date.now()) {
      const idx = rows.findIndex((x) => x.sandboxId === sandboxId && (expectedSessionId == null || x.sessionId === expectedSessionId));
      if (idx < 0) return false;
      const [removed] = rows.splice(idx, 1);
      const count = rows.filter((x) => x.userKey === removed.userKey).length;
      users.set(removed.userKey, { bindingCount: count, updatedAtMs: now });
      return true;
    },
    async reconcileUser(userKey, now = Date.now()) {
      for (let i = rows.length - 1; i >= 0; i--) {
        const r = rows[i];
        if (r.userKey !== userKey) continue;
        const isPending = r.sandboxId.startsWith('pending:');
        if ((!isPending && r.expiresAtMs <= now) || (isPending && now - r.createdAtMs > 10 * 60_000)) {
          rows.splice(i, 1);
        }
      }
      const count = rows.filter((x) => x.userKey === userKey).length;
      users.set(userKey, { bindingCount: count, updatedAtMs: now });
      return count;
    },
    async tryRebindLruVictim(userKey, newSessionId, graceSeconds, now = Date.now()) {
      const graceMs = graceSeconds * 1000;
      const idle = rows
        .filter((r) => r.userKey === userKey && !r.sandboxId.startsWith('pending:') && r.expiresAtMs > now
          && !activeLeases.has(r.sessionId) && (now - r.updatedAtMs) >= graceMs)
        .sort((a, b) => a.expiresAtMs - b.expiresAtMs || a.id - b.id);
      if (idle.length === 0) return null;
      const victim = idle[0];
      const victimSessionId = victim.sessionId;
      victim.sessionId = newSessionId;
      victim.updatedAtMs = now;
      return { id: victim.id, sandboxId: victim.sandboxId, victimSessionId };
    },
    async cleanupExpired(cutoffMs) {
      let deleted = 0;
      const touched = new Set();
      for (let i = rows.length - 1; i >= 0; i--) {
        if (rows[i].expiresAtMs < cutoffMs) {
          touched.add(rows[i].userKey);
          rows.splice(i, 1);
          deleted++;
        }
      }
      for (const uk of touched) {
        users.set(uk, { bindingCount: rows.filter((x) => x.userKey === uk).length, updatedAtMs: Date.now() });
      }
      return deleted;
    },
    async cleanupEmptyAnchors(cutoffMs) {
      let deleted = 0;
      for (const [uk, u] of users.entries()) {
        if (u.bindingCount === 0 && u.updatedAtMs < cutoffMs && !rows.some((x) => x.userKey === uk)) {
          users.delete(uk);
          deleted++;
        }
      }
      return deleted;
    },
  };
}

test('parseJvmProp parses -D flags from AGENT_JVM_OPTS', () => {
  const opts = '-Dagent.sandbox.lifecycle.grace-floor-seconds=6 -Dagent.sandbox.lifecycle.registry-overage-minutes=2';
  assert.equal(parseJvmProp(opts, 'agent.sandbox.lifecycle.grace-floor-seconds', 120), 6);
  assert.equal(parseJvmProp(opts, 'agent.sandbox.lifecycle.registry-overage-minutes', 120), 2);
  assert.equal(parseJvmProp(opts, 'agent.missing', 42), 42);
});

test('SandboxRenewalRegistry: sweep renews active turn, evicts overage (L16), evicts renew_404 (L17)', async () => {
  let now = 1_000_000;
  const store = createMemoryBindingStore();
  const events = [];
  let renewCalls = 0;
  let force404 = false;

  const reg = new SandboxRenewalRegistry({
    bindingStore: store,
    renewIntervalSeconds: 3,
    confirmHoldMinutes: 1,
    overageMinutes: 2,
    nowFn: () => now,
    onEvent: (type, sandboxId, detail) => events.push({ type, sandbox_id: sandboxId, detail }),
  });

  await store.tryReserveQuota('u1', 's1', 2, 'pending:1', now);
  await store.promotePending('pending:1', 'sbx-1', new Date(now + 60_000).toISOString(), now);

  reg.registerTurn('s1');
  reg.acquireRef('sbx-1', 's1', 60, async () => {
    renewCalls++;
    if (force404) {
      const err = new Error('not found');
      err.status = 404;
      throw err;
    }
    return new Date(now + 60_000).toISOString();
  });

  await reg.sweep();
  assert.equal(renewCalls, 1);

  // L16: overage eviction after > 2min
  now += 125_000;
  await reg.sweep();
  assert.equal(reg.size(), 0);
  assert.ok(events.some((e) => e.type === 'registry_overage' && e.sandbox_id === 'sbx-1'));

  // L17: renew 404 evicts entry and lazily deletes binding
  now += 10_000;
  reg.acquireRef('sbx-1', 's1', 60, async () => {
    const err = new Error('gone');
    err.status = 404;
    throw err;
  });
  await reg.sweep();
  assert.equal(reg.size(), 0);
  assert.ok(events.some((e) => e.type === 'renew_404' && e.sandbox_id === 'sbx-1'));
  assert.equal(await store.findBySession('s1'), null);
});

test('DbSandboxLifecycleManager: L13 ghost quota reconcile + L3/L14 LRU steal & rebuilt mark', async () => {
  let now = 1_000_000;
  const store = createMemoryBindingStore();
  let seq = 1;
  const renews = [];
  const mgr = new DbSandboxLifecycleManager({
    bindingStore: store,
    create: async () => ({ id: `sbx-${seq++}`, expiresAt: new Date(now + 60_000).toISOString() }),
    destroy: async () => true,
    renew: async ({ sandboxId }) => {
      renews.push(sandboxId);
      return new Date(now + 60_000).toISOString();
    },
    probe: async () => true,
    config: { enabled: true, quota: 2, ttlMinutes: 1, renewIntervalSeconds: 3, confirmHoldMinutes: 1, graceFloorSeconds: 6, overageMinutes: 2 },
    nowFn: () => now,
  });

  const a = await mgr.acquire({ sessionId: 's1', userKey: 'u1' });
  assert.equal(a.sandboxId, 'sbx-1');

  // L13: inject ghost quota=9 + stale pending
  store.users.get('u1').bindingCount = 9;
  store.rows.push({
    id: 99, userKey: 'u1', sessionId: 'stale-p', sandboxId: 'pending:stale',
    expiresAtMs: now - 60_000, createdAtMs: now - 11 * 60_000, updatedAtMs: now - 11 * 60_000,
  });
  const b = await mgr.acquire({ sessionId: 's2', userKey: 'u1' });
  assert.equal(b.sandboxId, 'sbx-2');
  assert.equal(store.users.get('u1').bindingCount, 2);

  // L3: advance past grace (9s) -> s3 steals s1's sandbox via LRU
  now += 12_000;
  const c = await mgr.acquire({ sessionId: 's3', userKey: 'u1' });
  assert.equal(c.sandboxId, 'sbx-1');
  assert.ok(renews.includes('sbx-1'));
  // L14: victim s1 marked rebuilt when it re-acquires
  assert.equal(mgr.popSandboxRebuilt('s1'), true);
});
