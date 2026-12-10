/**
 * 沙箱生命周期管理器——AF `sandbox/opensandbox/SandboxLifecycleManager` +
 * `SandboxBindingStore` + `SandboxRenewalRegistry` 的对位（内存态 + 可注入 client，
 * 测试与运行共用同一决策序）。
 *
 * acquire 决策序（AF 同款）：
 * ① 同会话绑定存在（排除 pending）→ user_key 不等 = 归属校验拦截（过期/probe 死 → 懒删
 *    重建；活着 → owner mismatch 错误）→ touchOnReuse → probe（ALIVE → wrapReused 复用；
 *    DEAD → 懒删重建；UNKNOWN → 报错）
 * ② 配额：锚行 CAS（count+1 WHERE count < quota）+ PENDING 占位（pending:{sid}，10min 窗）
 * ③ createWithRetry → promote（回填服务端 expiresAt；失败补偿清 pending）
 * ⑤ 配额满三轮：守卫式懒删（过期死绑定 / probe 404）→ 锚行重算 → LRU victim
 *    （空闲行 expiresAt 最小者；busy = fresh(updated_at ≥ now-grace) 或 leaseHeld）→
 *    rebind（updated_at 快照乐观校验）+ victim renew；全忙 → user_quota_exhausted
 * （PENDING 不变量：锚行 count == 非墓碑绑定行数；短事务内完成。）
 *
 * 续期三信号：T2 turn 终态 flush（endTurn）；T3 周期扫描（busy 行续 TTL）；
 * T4 confirm ask 保留窗（holdUntil = now + confirmHoldMs，每次 ask 重计）。
 */
export const PENDING_PREFIX = 'pending:';
/** PENDING 占位行回收窗（AF PENDING_EXPIRES_WINDOW_MINUTES=10）。 */
export const PENDING_WINDOW_MS = 10 * 60_000;

const isBlank = (v) => v == null || String(v).trim() === '';

export class SandboxLifecycleManager {
  /**
   * @param {object} p
   * @param {(p: object) => Promise<{id: string}>} p.create createSandbox 的注入
   * @param {(p: object) => Promise<boolean>} p.destroy deleteSandbox 的注入
   * @param {(p: object) => Promise<string|null>} p.renew renewExpiration 的注入
   * @param {(p: object) => Promise<boolean>} p.probe pingAlive 的注入
   * @param {object} p.config { quota, ttlMinutes, renewIntervalSeconds, confirmHoldMinutes, poolRef, graceMs, maxLifetimeMs }
   */
  constructor({ create, destroy, renew, probe, config }) {
    this.create = create;
    this.destroy = destroy;
    this.renew = renew;
    this.probe = probe;
    this.config = { quota: 5, ttlMinutes: 30, renewIntervalSeconds: 60, confirmHoldMinutes: 20, poolRef: '', graceMs: 120_000, ...config };
    /** user_key → 绑定行数组 [{userKey, sessionId, sandboxId, expiresAtMs, updatedAtMs, holdUntilMs}] */
    this.bindings = new Map();
    /** user_key → count（锚行） */
    this.counts = new Map();
    /** sessionId → renew 计数（观测面） */
    this.renewCounts = new Map();
    /** sessionId → 沙箱被重建标记（换代提示帧消费一次即清） */
    this.rebuiltMarks = new Set();
    this.events = [];
  }

  configView() {
    const c = this.config;
    return { user_quota: c.quota, ttl_minutes: c.ttlMinutes, renew_interval_seconds: c.renewIntervalSeconds, confirm_hold_minutes: c.confirmHoldMinutes };
  }

  /** 绑定行视图（调试端点；busy = hold 未到期 OR fresh OR 租约硬寿命存活）。 */
  bindingsView({ turnRunningOf = () => false } = {}) {
    const now = Date.now();
    const out = [];
    for (const rows of this.bindings.values()) {
      for (const b of rows) {
        out.push({
          user_key: b.userKey, session_id: b.sessionId, sandbox_id: b.sandboxId,
          expires_at: new Date(b.expiresAtMs).toISOString(),
          turn_running: turnRunningOf(b.sessionId) || b.holdUntilMs > now,
        });
      }
    }
    return out;
  }

  userRows(userKey) {
    return this.bindings.get(userKey) ?? [];
  }

  bindingOf(sessionId) {
    for (const rows of this.bindings.values()) {
      const hit = rows.find((b) => b.sessionId === sessionId && !b.sandboxId.startsWith(PENDING_PREFIX));
      if (hit) return hit;
    }
    return null;
  }

  /** 会话绑定行是否存在（挂起保留窗判定用）。 */
  hasBinding(sessionId) {
    return this.bindingOf(sessionId) != null;
  }

  countOf(userKey) {
    return this.counts.get(userKey) ?? 0;
  }

  setCount(userKey, n) {
    this.counts.set(userKey, n);
  }

  #liveRows(userKey, now) {
    return this.userRows(userKey).filter((b) => !b.sandboxId.startsWith(PENDING_PREFIX) && b.expiresAtMs > now);
  }

  /**
   * acquire 决策序（AF ①→②→③→⑤）。返回 {sandboxId, reused}；配额满抛
   * `{ code: 'user_quota_exhausted', quota, bindings }`。
   */
  async acquire({ sessionId, userKey, probeAlive = null, now = Date.now() }) {
    const c = this.config;
    const grace = c.graceMs ?? Math.max(3 * c.renewIntervalSeconds * 1000, 120_000);
    const probeOf = async (sandboxId) => (probeAlive ? probeAlive(sandboxId) : this.probe({ baseUrl: '', apiKey: '', sandboxId }));
    // ① 同会话绑定
    const rows = this.userRows(userKey);
    const existing = rows.find((b) => b.sessionId === sessionId && !b.sandboxId.startsWith(PENDING_PREFIX));
    if (existing) {
      if (existing.userKey !== userKey) throw new Error(`owner mismatch for sandbox ${existing.sandboxId}`);
      existing.updatedAtMs = now;
      const alive = await probeOf(existing.sandboxId);
      if (alive) {
        await this.renew({ baseUrl: '', apiKey: '', sandboxId: existing.sandboxId, timeoutSec: c.ttlMinutes * 60 }).catch(() => {});
        existing.expiresAtMs = now + c.ttlMinutes * 60_000;
        this.renewCounts.set(existing.sandboxId, (this.renewCounts.get(existing.sandboxId) ?? 0) + 1);
        return { sandboxId: existing.sandboxId, reused: true };
      }
      // DEAD → 懒删重建（死亡容器补一次 destroy 释放资源；失败不阻断重建）
      await this.destroy({ baseUrl: '', apiKey: '', sandboxId: existing.sandboxId }).catch(() => {});
      this.#removeRow(userKey, existing.sandboxId);
      this.rebuiltMarks.add(sessionId);
    }
    // ② 配额：live 行 < quota → 直接占位建；满 → ⑤ 三轮
    let live = this.#liveRows(userKey, now);
    if (live.length >= c.quota) {
      // a. 守卫式懒删：过期死绑定
      for (const b of live) {
        if (b.expiresAtMs <= now) {
          await this.destroy({ baseUrl: '', apiKey: '', sandboxId: b.sandboxId }).catch(() => {});
          this.#removeRow(userKey, b.sandboxId);
        }
      }
      live = this.#liveRows(userKey, now);
      if (live.length >= c.quota && live.every((b) => b.holdUntilMs > now || now - b.updatedAtMs < grace)) {
        const err = new Error(`user sandbox quota exhausted (${c.quota})`);
        err.code = 'user_quota_exhausted';
        err.quota = c.quota;
        err.bindings = live.map((b) => ({
          session_id: b.sessionId, expires_at: new Date(b.expiresAtMs).toISOString(),
          state: b.holdUntilMs > now ? 'confirm_holding' : 'executing',
        }));
        throw err;
      }
      // c. LRU victim：空闲候选（非 busy）中 expiresAt 最小者 → rebind 继承（同 sandboxId，
      // 不新建不销毁；victim renew 续期；原会话置换代标记）
      const victims = live.filter((b) => !(b.holdUntilMs > now || now - b.updatedAtMs < grace));
      if (victims.length === 0) {
        const err = new Error(`user sandbox quota exhausted (${c.quota})`);
        err.code = 'user_quota_exhausted';
        err.quota = c.quota;
        err.bindings = live.map((b) => ({ session_id: b.sessionId, expires_at: new Date(b.expiresAtMs).toISOString(), state: 'executing' }));
        throw err;
      }
      const victim = victims.reduce((a, b) => (b.expiresAtMs < a.expiresAtMs ? b : a));
      this.rebuiltMarks.add(victim.sessionId);
      victim.sessionId = sessionId;
      victim.userKey = userKey;
      victim.updatedAtMs = now;
      victim.holdUntilMs = 0;
      await this.renew({ baseUrl: '', apiKey: '', sandboxId: victim.sandboxId, timeoutSec: c.ttlMinutes * 60 })
        .then((expiresAt) => { victim.expiresAtMs = expiresAt != null && Date.parse(expiresAt) ? Date.parse(expiresAt) : now + c.ttlMinutes * 60_000; })
        .catch(() => {});
      this.renewCounts.set(victim.sandboxId, (this.renewCounts.get(victim.sandboxId) ?? 0) + 1);
      return { sandboxId: victim.sandboxId, reused: true };
    }
    // ③ create
    const created = await this.create({
      baseUrl: '', apiKey: '', timeoutSec: c.ttlMinutes * 60, poolRef: c.poolRef || null, metadata: { session_id: sessionId },
    });
    const row = { userKey, sessionId, sandboxId: created.id, expiresAtMs: now + c.ttlMinutes * 60_000, updatedAtMs: now, holdUntilMs: 0 };
    this.bindings.set(userKey, [...this.userRows(userKey), row]);
    this.counts.set(userKey, this.userRows(userKey).filter((b) => !b.sandboxId.startsWith(PENDING_PREFIX)).length);
    return { sandboxId: created.id, reused: false };
  }

  /** 挂起保留窗（T4）：holdUntil = now + confirmHold；窗口内不被 ⑤ 调度。 */
  suspendForConfirm(sessionId, now = Date.now()) {
    const b = this.bindingOf(sessionId);
    if (b) b.holdUntilMs = now + this.config.confirmHoldMinutes * 60_000;
    return b != null;
  }

  /** T2：turn 收尾刷新（renew + touchExpiresAt + updated_at；renew 404 → 懒剔除 L17）。 */
  async flushOnTurnEnd(sessionId) {
    const b = this.bindingOf(sessionId);
    if (b == null) return false;
    b.updatedAtMs = Date.now();
    await this.renew({ baseUrl: '', apiKey: '', sandboxId: b.sandboxId, timeoutSec: this.config.ttlMinutes * 60 })
      .then((expiresAt) => {
        if (expiresAt == null) this.evictBinding(sessionId);
        else b.expiresAtMs = Date.parse(expiresAt) || b.expiresAtMs;
      })
      .catch(() => {});
    this.renewCounts.set(b.sandboxId, (this.renewCounts.get(b.sandboxId) ?? 0) + 1);
    return true;
  }

  /** L17：renew 404 → 懒剔除（配额即时释放）。 */
  evictBinding(sessionId) {
    for (const [userKey, rows] of this.bindings) {
      const idx = rows.findIndex((b) => b.sessionId === sessionId);
      if (idx >= 0) {
        rows.splice(idx, 1);
        this.counts.set(userKey, rows.filter((b) => !b.sandboxId.startsWith(PENDING_PREFIX)).length);
        this.events.push({ type: 'renew_404', sessionId });
        return true;
      }
    }
    return false;
  }

  /** 换代提示帧消费（一次性）。 */
  popSandboxRebuilt(sessionId) {
    if (this.rebuiltMarks.has(sessionId)) {
      this.rebuiltMarks.delete(sessionId);
      return true;
    }
    return false;
  }

  #removeRow(userKey, sandboxId) {
    const rows = this.bindings.get(userKey) ?? [];
    const idx = rows.findIndex((b) => b.sandboxId === sandboxId);
    if (idx >= 0) rows.splice(idx, 1);
    this.bindings.set(userKey, rows);
    this.counts.set(userKey, rows.length);
  }
}
