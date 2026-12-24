/**
 * 沙箱生命周期管理器（DB 持久化 + T2/T3/T4 续期注册表 + 调试/清理钩子）
 * 对位 AF `SandboxLifecycleManager` + `SandboxRenewalRegistry` + `DebugApiController` + `SandboxCleanupHookController`。
 */
import { randomUUID } from 'node:crypto';

export function parseJvmProp(optsStr, key, defaultVal) {
  if (!optsStr || typeof optsStr !== 'string') return defaultVal;
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = optsStr.match(new RegExp(`-D${escaped}=([^\\s]+)`));
  if (!m) return defaultVal;
  const num = Number(m[1]);
  return Number.isFinite(num) ? num : defaultVal;
}

export function maskUserKey(key) {
  const s = String(key ?? '');
  if (s.length <= 4) return '***';
  return `${s.slice(0, 4)}***`;
}

function isNotFoundErr(err) {
  const st = Number(err?.status ?? err?.statusCode ?? 0);
  return st === 404 || st === 410;
}

export class SandboxRenewalRegistry {
  constructor({
    bindingStore,
    renewIntervalSeconds = 60,
    confirmHoldMinutes = 20,
    overageMinutes = 120,
    nowFn = () => Date.now(),
    onEvent = () => {},
  }) {
    this.bindingStore = bindingStore;
    this.renewIntervalSeconds = renewIntervalSeconds;
    this.confirmHoldMinutes = confirmHoldMinutes;
    this.overageMinutes = overageMinutes;
    this.nowFn = nowFn;
    this.onEvent = onEvent;

    /** sandboxId -> { sandboxId, sessionId, ttlSeconds, renewFn, registeredAtMs, lastRenewAtMs, refCount, holdUntilMs } */
    this.entries = new Map();
    /** active sessionIds currently running a turn */
    this.activeTurns = new Set();
    this.lastSweepAtMs = null;
    this.loopLagMs = 0;
    this.expectedNextSweepMs = null;
  }

  size() {
    return this.entries.size;
  }

  registerTurn(sessionId) {
    this.activeTurns.add(String(sessionId));
  }

  unregisterTurn(sessionId) {
    this.activeTurns.delete(String(sessionId));
  }

  acquireRef(sandboxId, sessionId, ttlSeconds, renewFn) {
    const sid = String(sandboxId);
    const now = this.nowFn();
    const existing = this.entries.get(sid);
    if (existing) {
      existing.sessionId = String(sessionId);
      existing.ttlSeconds = ttlSeconds;
      existing.renewFn = renewFn;
      existing.refCount += 1;
      return existing;
    }
    const entry = {
      sandboxId: sid,
      sessionId: String(sessionId),
      ttlSeconds,
      renewFn,
      registeredAtMs: now,
      lastRenewAtMs: now,
      refCount: 1,
      holdUntilMs: 0,
    };
    this.entries.set(sid, entry);
    return entry;
  }

  releaseRef(sandboxId) {
    const sid = String(sandboxId);
    const existing = this.entries.get(sid);
    if (!existing) return;
    existing.refCount = Math.max(0, existing.refCount - 1);
    // 条目保留（与 AF SandboxRenewalRegistry.releaseRef 一致）：不再续期即自然进入 grace，
    // 由 bornAt 超龄剔除（L16 registry_overage）或服务端 GC 404 兜底清理
  }

  holdForConfirm(sandboxId, sessionId, ttlSeconds, renewFn, holdMs = this.confirmHoldMinutes * 60_000) {
    const sid = String(sandboxId);
    const now = this.nowFn();
    const holdUntilMs = now + holdMs;
    const existing = this.entries.get(sid);
    if (existing) {
      existing.sessionId = String(sessionId);
      existing.ttlSeconds = ttlSeconds;
      existing.renewFn = renewFn;
      existing.holdUntilMs = Math.max(existing.holdUntilMs, holdUntilMs);
      return existing;
    }
    const entry = {
      sandboxId: sid,
      sessionId: String(sessionId),
      ttlSeconds,
      renewFn,
      registeredAtMs: now,
      lastRenewAtMs: now,
      refCount: 0,
      holdUntilMs,
    };
    this.entries.set(sid, entry);
    return entry;
  }

  evict(sandboxId) {
    return this.entries.delete(String(sandboxId));
  }

  async sweep() {
    const now = this.nowFn();
    if (this.expectedNextSweepMs != null) {
      this.loopLagMs = Math.max(0, now - this.expectedNextSweepMs);
    }
    this.lastSweepAtMs = now;
    this.expectedNextSweepMs = now + this.renewIntervalSeconds * 1000;

    for (const [sandboxId, entry] of [...this.entries.entries()]) {
      // L16: registry overage hard eviction
      const maxAgeMs = Math.max(entry.ttlSeconds * 2 * 1000, this.overageMinutes * 60_000);
      if (now - entry.registeredAtMs > maxAgeMs) {
        this.entries.delete(sandboxId);
        this.onEvent('registry_overage', sandboxId, `age_ms=${now - entry.registeredAtMs} > max_ms=${maxAgeMs}`);
        continue;
      }

      const isActive = this.activeTurns.has(entry.sessionId) || entry.refCount > 0 || entry.holdUntilMs > now;
      if (!isActive) {
        // 非活跃条目保留于 entries 以便 bornAt 超龄检测（L16），仅跳过本拍续期
        continue;
      }

      try {
        const expiresAt = await entry.renewFn();
        if (expiresAt == null) {
          // 404/410 returned as null by OpenSandbox client
          this.entries.delete(sandboxId);
          await this.bindingStore.lazyDeleteOwned(sandboxId, null).catch(() => {});
          this.onEvent('renew_404', sandboxId, 'sandbox gone during renewal sweep');
          continue;
        }
        entry.lastRenewAtMs = now;
        await this.bindingStore.touchExpiresAt(sandboxId, expiresAt, now).catch(() => {});
      } catch (err) {
        if (isNotFoundErr(err)) {
          this.entries.delete(sandboxId);
          await this.bindingStore.lazyDeleteOwned(sandboxId, null).catch(() => {});
          this.onEvent('renew_404', sandboxId, err?.message ?? '404');
        } else {
          this.onEvent('renew_error', sandboxId, err?.message ?? String(err));
        }
      }
    }
  }

  debugView() {
    const now = this.nowFn();
    let oldestAgeMs = 0;
    const entries = [];
    for (const e of this.entries.values()) {
      const age = Math.max(0, now - e.registeredAtMs);
      if (age > oldestAgeMs) oldestAgeMs = age;
      entries.push({
        sandbox_id: e.sandboxId,
        session_id: e.sessionId,
        ref_count: e.refCount,
        hold_until: e.holdUntilMs > 0 ? new Date(e.holdUntilMs).toISOString() : null,
        age_ms: age,
      });
    }
    return {
      size: this.entries.size,
      active_turns: this.activeTurns.size,
      oldest_entry_age_ms: oldestAgeMs,
      loop_lag_ms: this.loopLagMs,
      last_sweep_at: this.lastSweepAtMs != null ? new Date(this.lastSweepAtMs).toISOString() : null,
      entries,
    };
  }
}

export class DbSandboxLifecycleManager {
  constructor({
    bindingStore,
    create,
    destroy,
    renew,
    probe,
    config = {},
    nowFn = () => Date.now(),
  }) {
    this.bindingStore = bindingStore;
    this.create = create;
    this.destroy = destroy;
    this.renew = renew;
    this.probe = probe;
    this.nowFn = nowFn;

    const enabled = config.enabled !== false;
    const quota = Number(config.quota ?? 5);
    const ttlMinutes = Number(config.ttlMinutes ?? 30);
    const renewIntervalSeconds = Number(config.renewIntervalSeconds ?? 60);
    const confirmHoldMinutes = Number(config.confirmHoldMinutes ?? 20);
    const graceFloorSeconds = Number(config.graceFloorSeconds ?? 120);
    const overageMinutes = Number(config.overageMinutes ?? 120);
    const poolRef = String(config.poolRef ?? '');
    const graceSeconds = Math.max(3 * renewIntervalSeconds, graceFloorSeconds);

    this.config = {
      enabled,
      quota,
      ttlMinutes,
      renewIntervalSeconds,
      confirmHoldMinutes,
      graceFloorSeconds,
      graceSeconds,
      overageMinutes,
      poolRef,
    };

    this.events = [];
    this.rebuiltMarks = new Set();
    /** sessionId -> { sandboxId, userKey, expiresAtMs } (sync lookup for sandbox-tools & present_file) */
    this.sessionCache = new Map();
    /** L8 bypass map when lifecycle is disabled */
    this.bypassBindings = new Map();

    this.registry = new SandboxRenewalRegistry({
      bindingStore: this.bindingStore,
      renewIntervalSeconds,
      confirmHoldMinutes,
      overageMinutes,
      nowFn,
      onEvent: (type, sandboxId, detail) => {
        this.emitEvent(type, sandboxId, detail);
        if (type === 'renew_404') {
          for (const [sid, b] of this.sessionCache.entries()) {
            if (b.sandboxId === sandboxId) {
              this.sessionCache.delete(sid);
              this.rebuiltMarks.add(sid);
            }
          }
        }
      },
    });
  }

  emitEvent(type, sandboxId, detail = '') {
    this.events.push({
      type,
      sandbox_id: sandboxId ?? null,
      detail: String(detail ?? ''),
      at: new Date(this.nowFn()).toISOString(),
    });
    if (this.events.length > 100) this.events.shift();
  }

  configView() {
    const c = this.config;
    return {
      lifecycle_enabled: c.enabled,
      pool_ref: c.poolRef,
      user_quota: c.quota,
      ttl_minutes: c.ttlMinutes,
      renew_interval_seconds: c.renewIntervalSeconds,
      confirm_hold_minutes: c.confirmHoldMinutes,
      grace_seconds: c.graceSeconds,
    };
  }

  bindingOf(sessionId) {
    const sid = String(sessionId);
    if (!this.config.enabled) return this.bypassBindings.get(sid) ?? null;
    return this.sessionCache.get(sid) ?? null;
  }

  hasBinding(sessionId) {
    return this.bindingOf(sessionId) != null;
  }

  #renewFnFor(sandboxId) {
    const timeoutSec = this.config.ttlMinutes * 60;
    return () => this.renew({ sandboxId, timeoutSec });
  }

  async acquire({ sessionId, userKey, probeAlive = null }) {
    const sid = String(sessionId);
    const ukey = String(userKey ?? 'anonymous');
    const c = this.config;
    const now = this.nowFn();
    const timeoutSec = c.ttlMinutes * 60;

    // L8: lifecycle disabled -> bypass DB, quota, and renewal completely
    if (!c.enabled) {
      const existing = this.bypassBindings.get(sid);
      if (existing) {
        const alive = probeAlive ? await probeAlive(existing.sandboxId) : await this.probe({ sandboxId: existing.sandboxId });
        if (alive) return { sandboxId: existing.sandboxId, reused: true };
        this.bypassBindings.delete(sid);
      }
      const created = await this.create({ timeoutSec, poolRef: c.poolRef || null, metadata: { session_id: sid } });
      const row = { sandboxId: created.id, userKey: ukey, expiresAtMs: now + timeoutSec * 1000 };
      this.bypassBindings.set(sid, row);
      return { sandboxId: created.id, reused: false };
    }

    const probeOf = async (sandboxId) => (probeAlive ? probeAlive(sandboxId) : this.probe({ sandboxId }));

    // ① 同会话绑定存在
    const existing = await this.bindingStore.findBySession(sid);
    if (existing) {
      if (existing.userKey !== ukey) {
        throw new Error(`owner mismatch for sandbox ${existing.sandboxId}`);
      }
      await this.bindingStore.touchOnReuse(sid, existing.sandboxId, now);
      const alive = await probeOf(existing.sandboxId);
      if (alive) {
        let renewed = null;
        let gone = false;
        try {
          renewed = await this.renew({ sandboxId: existing.sandboxId, timeoutSec });
          if (renewed == null) gone = true;
        } catch (err) {
          if (isNotFoundErr(err)) gone = true;
        }
        if (!gone) {
          const expiresAtIso = renewed ?? new Date(now + timeoutSec * 1000).toISOString();
          await this.bindingStore.touchExpiresAt(existing.sandboxId, expiresAtIso, now);
          this.sessionCache.set(sid, { sandboxId: existing.sandboxId, userKey: ukey, expiresAtMs: Date.parse(expiresAtIso) || (now + timeoutSec * 1000) });
          return { sandboxId: existing.sandboxId, reused: true };
        }
      }
      // DEAD -> 懒删重建 + 换代标记
      await this.destroy({ sandboxId: existing.sandboxId }).catch(() => {});
      await this.bindingStore.lazyDeleteOwned(existing.sandboxId, sid, now);
      this.registry.evict(existing.sandboxId);
      this.sessionCache.delete(sid);
      this.rebuiltMarks.add(sid);
      this.emitEvent('probe_dead', existing.sandboxId, `session=${sid}`);
    } else if (this.sessionCache.has(sid)) {
      // 本副本缓存曾有绑定但 DB 已消失（如另一副本 LRU 抢占或 GC）-> 换代标记（M2/L14）
      this.sessionCache.delete(sid);
      this.rebuiltMarks.add(sid);
    }

    // ② 配额占位 + ⑤ 满额三轮（reconcile -> retry -> LRU rebind）
    const pendingId = `pending:${sid}:${randomUUID().slice(0, 8)}`;
    let reserved = await this.bindingStore.tryReserveQuota(ukey, sid, c.quota, pendingId, now);
    if (!reserved.reserved && reserved.reason === 'quota_full') {
      // Round 1: reconcile expired bindings & stale pending rows (L13)
      await this.bindingStore.reconcileUser(ukey, now);
      reserved = await this.bindingStore.tryReserveQuota(ukey, sid, c.quota, pendingId, now);
    }

    if (!reserved.reserved && reserved.reason === 'quota_full') {
      // Round 2: LRU victim rebind (L3/L14/M3)
      const victim = await this.bindingStore.tryRebindLruVictim(ukey, sid, c.graceSeconds, now);
      if (victim) {
        this.rebuiltMarks.add(victim.victimSessionId);
        this.sessionCache.delete(victim.victimSessionId);
        this.registry.evict(victim.sandboxId);
        let renewed = null;
        let gone = false;
        try {
          renewed = await this.renew({ sandboxId: victim.sandboxId, timeoutSec });
          if (renewed == null) gone = true;
        } catch (err) {
          if (isNotFoundErr(err)) gone = true;
        }
        if (gone) {
          await this.bindingStore.lazyDeleteOwned(victim.sandboxId, sid, now);
          reserved = await this.bindingStore.tryReserveQuota(ukey, sid, c.quota, pendingId, now);
        } else {
          const expiresAtIso = renewed ?? new Date(now + timeoutSec * 1000).toISOString();
          await this.bindingStore.touchExpiresAt(victim.sandboxId, expiresAtIso, now);
          this.sessionCache.set(sid, { sandboxId: victim.sandboxId, userKey: ukey, expiresAtMs: Date.parse(expiresAtIso) || (now + timeoutSec * 1000) });
          this.emitEvent('lru_rebind', victim.sandboxId, `from=${victim.victimSessionId} to=${sid}`);
          return { sandboxId: victim.sandboxId, reused: true };
        }
      }
    }

    if (!reserved.reserved && reserved.reason === 'duplicate_session') {
      const concurrent = await this.bindingStore.findBySession(sid);
      if (concurrent) {
        this.sessionCache.set(sid, { sandboxId: concurrent.sandboxId, userKey: concurrent.userKey, expiresAtMs: concurrent.expiresAtMs });
        return { sandboxId: concurrent.sandboxId, reused: true };
      }
    }

    if (!reserved.reserved) {
      const live = await this.bindingStore.findLiveByUser(ukey, c.graceSeconds, now);
      const err = new Error(`user sandbox quota exhausted (${c.quota})`);
      err.code = 'user_quota_exhausted';
      err.quota = c.quota;
      err.bindings = live.map((b) => ({
        session_id: b.sessionId,
        expires_at: new Date(b.expiresAtMs).toISOString(),
        state: 'executing',
      }));
      throw err;
    }

    // ③ create -> promote (or releasePending on failure)
    let created;
    try {
      created = await this.create({
        timeoutSec,
        poolRef: c.poolRef || null,
        metadata: { session_id: sid },
      });
    } catch (err) {
      await this.bindingStore.releasePending(ukey, pendingId, now).catch(() => {});
      throw err;
    }

    const expiresAtIso = created.expiresAt ?? new Date(now + timeoutSec * 1000).toISOString();
    await this.bindingStore.promotePending(pendingId, created.id, expiresAtIso, now);
    this.sessionCache.set(sid, { sandboxId: created.id, userKey: ukey, expiresAtMs: Date.parse(expiresAtIso) || (now + timeoutSec * 1000) });
    return { sandboxId: created.id, reused: false };
  }

  onTurnStart(sessionId, sandboxId = null) {
    if (!this.config.enabled) return;
    const sid = String(sessionId);
    const sbxId = sandboxId ?? this.bindingOf(sid)?.sandboxId;
    this.registry.registerTurn(sid);
    if (sbxId) {
      this.registry.acquireRef(sbxId, sid, this.config.ttlMinutes * 60, this.#renewFnFor(sbxId));
    }
    if (typeof this.bindingStore?.markInUse === 'function') {
      void this.bindingStore.markInUse(sid).catch(() => {});
    }
  }

  suspendForConfirm(sessionId) {
    if (!this.config.enabled) return false;
    const sid = String(sessionId);
    if (typeof this.bindingStore?.markInUse === 'function') {
      void this.bindingStore.markInUse(sid).catch(() => {});
    }
    const b = this.bindingOf(sid);
    if (!b) return false;
    this.registry.holdForConfirm(b.sandboxId, sid, this.config.ttlMinutes * 60, this.#renewFnFor(b.sandboxId));
    void this.bindingStore.heartbeat(b.sandboxId).catch(() => {});
    return true;
  }

  async #renewAndRecord(sid, b, phase) {
    const now = this.nowFn();
    try {
      const expiresAt = await this.renew({ sandboxId: b.sandboxId, timeoutSec: this.config.ttlMinutes * 60 });
      if (expiresAt == null) {
        this.registry.evict(b.sandboxId);
        await this.bindingStore.lazyDeleteOwned(b.sandboxId, null, now).catch(() => {});
        this.sessionCache.delete(sid);
        this.rebuiltMarks.add(sid);
        this.emitEvent('renew_404', b.sandboxId, `${phase} sid=${sid}`);
        return false;
      }
      await this.bindingStore.touchExpiresAt(b.sandboxId, expiresAt, now).catch(() => {});
      b.expiresAtMs = Date.parse(expiresAt) || b.expiresAtMs;
      return true;
    } catch (err) {
      if (isNotFoundErr(err)) {
        this.registry.evict(b.sandboxId);
        await this.bindingStore.lazyDeleteOwned(b.sandboxId, null, now).catch(() => {});
        this.sessionCache.delete(sid);
        this.rebuiltMarks.add(sid);
        this.emitEvent('renew_404', b.sandboxId, err?.message ?? '404');
      }
      return false;
    }
  }

  async flushOnTurnEnd(sessionId, { hasPendingConfirm = false } = {}) {
    if (!this.config.enabled) return false;
    const sid = String(sessionId);
    this.registry.unregisterTurn(sid);
    if (!hasPendingConfirm && typeof this.bindingStore?.markIdle === 'function') {
      await this.bindingStore.markIdle(sid).catch(() => {});
    }
    const b = this.bindingOf(sid);
    if (!b) return false;
    // 1. T2 turn_flush（对位 AF TurnFinalizer -> onTurnEnd）：关流后立即终刷
    const ok = await this.#renewAndRecord(sid, b, 'flush_on_turn_end');
    // 2. per-call stop_flush（对位 AF HarnessAgent doFinally -> OpenSandbox.stop() -> onCallStop）：
    //    异步收尾释放 callRef 并补一次 stop_flush（不阻塞当前 turn 返回；timer unref 防阻止退出）
    const sbxId = b.sandboxId;
    const timer = setTimeout(() => {
      if (!this.registry.entries.has(sbxId)) return;
      this.registry.releaseRef(sbxId);
      const cur = this.bindingOf(sid);
      if (cur && cur.sandboxId === sbxId) {
        void this.#renewAndRecord(sid, cur, 'stop_flush');
      }
    }, 600);
    timer.unref?.();
    return ok;
  }

  async sweep() {
    if (!this.config.enabled) return;
    await this.registry.sweep();
  }

  popSandboxRebuilt(sessionId) {
    const sid = String(sessionId);
    if (this.rebuiltMarks.has(sid)) {
      this.rebuiltMarks.delete(sid);
      return true;
    }
    return false;
  }

  async debugView() {
    if (!this.config.enabled) {
      return { enabled: false, reason: 'SANDBOX_LIFECYCLE_ENABLED=false' };
    }
    const rows = await this.bindingStore.listAll(this.config.graceSeconds, 200);
    const bindings = rows.map((r) => ({
      user_key: maskUserKey(r.userKey),
      session_id: r.sessionId,
      sandbox_id: r.sandboxId,
      expires_at: r.expiresAt,
      updated_at: r.updatedAt,
      turn_running: Boolean(r.fresh || this.registry.activeTurns.has(r.sessionId)),
    }));
    return {
      enabled: true,
      config: this.configView(),
      bindings,
      binding_count: bindings.length,
      registry: this.registry.debugView(),
      events: [...this.events],
    };
  }

  async runCleanup(retentionDays) {
    if (!this.config.enabled) {
      return { enabled: false, reason: 'SANDBOX_LIFECYCLE_ENABLED=false' };
    }
    const days = Number(retentionDays);
    const cutoffMs = this.nowFn() - days * 24 * 60 * 60 * 1000;
    const bindingsDeleted = await this.bindingStore.cleanupExpired(cutoffMs);
    const anchorsDeleted = await this.bindingStore.cleanupEmptyAnchors(cutoffMs);
    return {
      enabled: true,
      retention_days: days,
      bindings_deleted: bindingsDeleted,
      anchors_deleted: anchorsDeleted,
    };
  }
}
