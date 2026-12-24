/**
 * 会话保留期清理（AF `service/SessionCleanupService`）：每天凌晨 3 点跑一遍（@Scheduled cron "0 0 3 * * ?"），
 * 清掉——
 * - 内存里超期未活动的会话运行时（AF SessionManager 的默认会话 TTL 30 天）；
 * - 过期的确认上下文（AGENT_CLEANUP_CONFIRM_TTL_MINUTES，默认 30）、排队意图（expires_at）、
 *   停止请求孤儿行（属主崩溃未收尾，超过 1 天）；
 * - 超保留期的工具审计（AGENT_CLEANUP_AUDIT_RETENTION_DAYS，默认 30 天）；
 * - 超会话保留期（AGENT_CLEANUP_SESSION_RETENTION_DAYS，默认 30 天；<= 0 关闭）的会话数据：
 *   会话消息轨里早于截止线的归档、dsh 会话日志（agent_state 轨的对位）与会话-用户映射、
 *   已无归属会话的孤儿上下文、超期的产出文件；
 * - 超保留期的上传文件。
 * 清理属兜底职责：任一步失败只告警，不阻断其余步骤，次日重试。
 *
 * @module session-cleanup
 */
import { toInstantString } from '@oaf/oaf-contract/time';

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60_000;
/** AgentScope SessionManager 的默认会话 TTL：30 天 */
export const DEFAULT_SESSION_RETENTION_DAYS = 30;
export const DEFAULT_AUDIT_RETENTION_DAYS = 30;
export const DEFAULT_GUARD_LOG_RETENTION_DAYS = 14;
export const DELETE_BATCH_SIZE = 1000;
export const MAX_BATCHES_PER_RUN = 200;
/** 停止请求孤儿行的保留窗：属主崩溃未收尾的行超过 1 天即清 */
const TURN_STOP_RETENTION_MS = DAY_MS;
/** 孤儿上下文的扫描上限（每批 1000，至多 20 批） */
const ORPHAN_BATCH_SIZE = 1000;
const ORPHAN_MAX_BATCHES = 20;

const intFromEnv = (env, key, dflt) => {
  const raw = env?.[key];
  if (raw == null || String(raw).trim() === '') return dflt;
  const n = Number(raw);
  return Number.isInteger(n) ? n : dflt;
};

/** AGENT_CLEANUP_* 绑定（AF AgentManagerProperties.CleanupConfig 的缺省值）。 */
export function cleanupConfigFromEnv(env = process.env) {
  return {
    /** confirm_context 有效时长（分钟），默认 30 */
    confirmTtlMinutes: intFromEnv(env, 'AGENT_CLEANUP_CONFIRM_TTL_MINUTES', 30),
    /** turn_lease 租约 TTL（秒），默认 60 */
    turnLeaseTtlSeconds: intFromEnv(env, 'AGENT_CLEANUP_TURN_LEASE_TTL_SECONDS', 60),
    /** turn 续租间隔（秒），默认 20 */
    turnLeaseRenewSeconds: intFromEnv(env, 'AGENT_CLEANUP_TURN_LEASE_RENEW_SECONDS', 20),
    /** 工具审计日志保留天数，默认 30 */
    auditRetentionDays: intFromEnv(env, 'AGENT_CLEANUP_AUDIT_RETENTION_DAYS', DEFAULT_AUDIT_RETENTION_DAYS),
    /** 会话记录保留天数，默认 30；<= 0 关闭会话类清理 */
    sessionRetentionDays: intFromEnv(env, 'AGENT_CLEANUP_SESSION_RETENTION_DAYS', DEFAULT_SESSION_RETENTION_DAYS),
  };
}

/**
 * @param {object} p
 * @param {object} p.pool MySQL 连接池
 * @param {{deleteBefore(cutoff: Date): Promise<number>}} [p.audit] 工具审计存储
 * @param {Map<string, object>} [p.runtimes] 会话运行时表（内存回收）
 * @param {object} [p.config] cleanupConfigFromEnv() 的结果
 * @param {object} [p.hooks] 后续阶段的清理步骤（缺省跳过）：
 *   evictRuntime(rt)、deleteTerminalRemoteTasks(cutoff)、deleteExpiredSessionFiles(cutoff)、
 *   deleteExpiredUploads()、scanExpiredProtocolTaskRecords()、cleanupSandboxBindings()
 * @param {(rt: object, olderThan: Date) => Promise<number>} [p.deleteStops] 停止请求孤儿行清理
 */
export class SessionCleanupService {
  constructor({
    pool, audit = null, guardJudgeLogStore = null, guardLogRetentionDays = null,
    runtimes = new Map(), config = cleanupConfigFromEnv(), hooks = {}, deleteStops = null,
    log = console, now = () => Date.now(),
  } = {}) {
    this.pool = pool;
    this.audit = audit;
    this.guardJudgeLogStore = guardJudgeLogStore;
    this.guardLogRetentionDays = guardLogRetentionDays;
    this.runtimes = runtimes;
    this.config = config;
    this.hooks = hooks;
    this.deleteStopsHook = deleteStops;
    this.log = log;
    this.now = now;
    this.timer = null;
  }

  sessionRetentionDays() {
    return this.config.sessionRetentionDays ?? DEFAULT_SESSION_RETENTION_DAYS;
  }

  /** 单步清理：失败只告警，不阻断其余步骤。 */
  async step(name, fn) {
    try {
      return await fn();
    } catch (err) {
      this.log.warn(`cleanup: ${name} failed: ${err?.message ?? err}`);
      return 0;
    }
  }

  /** 每天 03:00（本地时区）触发一次；定时器不阻止进程退出。 */
  start() {
    this.stop();
    const schedule = () => {
      const next = new Date(this.now());
      next.setHours(3, 0, 0, 0);
      if (next.getTime() <= this.now()) next.setDate(next.getDate() + 1);
      this.firesAtTime = next.getTime();
      this.timer = setTimeout(() => {
        this.timer = null;
        this.cleanup().catch((err) => this.log.warn(`cleanup: run failed: ${err?.message ?? err}`));
        schedule();
      }, next.getTime() - this.now());
      this.timer.unref?.();
    };
    schedule();
  }

  /** 下一次触发的本地时刻（epoch 毫秒）；未调度为 null。 */
  firesAt() {
    return this.timer ? this.firesAtTime : null;
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** 内存里超期未活动的会话运行时（执行中的会话不动）。 */
  async evictIdleRuntimes(now) {
    let cleaned = 0;
    for (const [sessionId, rt] of this.runtimes) {
      if (rt.turnOpen || rt.asking || rt.writers?.size > 0) continue;
      if (rt.touchedAt == null) rt.touchedAt = now;
      if (now - rt.touchedAt < DEFAULT_SESSION_RETENTION_DAYS * DAY_MS) continue;
      this.runtimes.delete(sessionId);
      cleaned += 1;
      await this.step('evict runtime', () => this.hooks.evictRuntime?.(rt) ?? Promise.resolve());
    }
    if (cleaned > 0) this.log.info(`[SessionManager] cleaned ${cleaned} expired sessions, active=${this.runtimes.size}`);
    return cleaned;
  }

  /** 过期的确认上下文（本地行 confirmTtl 分钟；远程行独立 TTL，HITL 阶段接入）。 */
  async deleteExpiredConfirmContexts(confirmTtlMinutes) {
    const [r] = await this.pool.query(
      'DELETE FROM confirm_context WHERE created_at < DATE_SUB(NOW(3), INTERVAL ? SECOND)',
      [Math.max(1, Math.round(confirmTtlMinutes * MINUTE_MS / 1000))],
    );
    const n = Number(r?.affectedRows ?? 0);
    if (n > 0) this.log.info(`ConfirmContextStore: cleaned ${n} expired confirm(s)`);
    return n;
  }

  async deleteExpiredTurnIntents() {
    const [r] = await this.pool.query('DELETE FROM turn_intent WHERE expires_at < NOW(3)');
    return Number(r?.affectedRows ?? 0);
  }

  async deleteStaleTurnStops(now) {
    if (!this.deleteStopsHook) return 0;
    return this.deleteStopsHook(new Date(now - TURN_STOP_RETENTION_MS));
  }

  /**
   * 分批删除（每批 LIMIT 1000，至多 200 批）；返回删除行数。
   * @param {string} table 白名单里的表名
   * @param {Date} cutoff
   */
  async deleteBefore(table, cutoff) {
    const timeColumn = SESSION_TABLE_TIME_COLUMNS[table];
    if (!timeColumn) throw new Error(`Table not in cleanup whitelist: ${table}`);
    let total = 0;
    for (let batch = 0; batch < MAX_BATCHES_PER_RUN; batch += 1) {
      const [r] = await this.pool.query(`DELETE FROM ${table} WHERE ${timeColumn} < ? LIMIT ${DELETE_BATCH_SIZE}`, [cutoff]);
      const deleted = Number(r?.affectedRows ?? 0);
      total += deleted;
      if (deleted < DELETE_BATCH_SIZE) break;
    }
    return total;
  }

  /**
   * 超保留期的会话（session_user.updated_at 早于截止线）：删它们的会话日志（dsh 的 agent_state 轨）
   * 与随会话的行；映射行随后由 deleteSessionUsers 统一清。返回删除的行数。
   */
  async deleteExpiredSessionState(cutoff) {
    let state = 0;
    for (let batch = 0; batch < MAX_BATCHES_PER_RUN; batch += 1) {
      const [rows] = await this.pool.query('SELECT session_id FROM session_user WHERE updated_at < ? LIMIT ?', [cutoff, DELETE_BATCH_SIZE]);
      if (rows.length === 0) break;
      for (const { session_id: sid } of rows) {
        for (const table of ['dsh_session_log', 'dsh_session_header', 'confirm_context', 'llm_call', 'turn_intent', 'session_context', 'direct_return']) {
          const [r] = await this.pool.query(`DELETE FROM ${table} WHERE session_id = ?`, [sid]);
          state += Number(r?.affectedRows ?? 0);
        }
      }
      if (rows.length < DELETE_BATCH_SIZE) break;
    }
    return state;
  }

  /** 已无归属会话（session_user 里没有）的上下文行。 */
  async deleteOrphanSessionContext() {
    let removed = 0;
    for (let batch = 0; batch < ORPHAN_MAX_BATCHES; batch += 1) {
      const [r] = await this.pool.query(
        'DELETE FROM session_context WHERE NOT EXISTS (SELECT 1 FROM session_user su WHERE su.session_id = session_context.session_id) LIMIT ?',
        [ORPHAN_BATCH_SIZE],
      );
      const n = Number(r?.affectedRows ?? 0);
      removed += n;
      if (n < ORPHAN_BATCH_SIZE) break;
    }
    if (removed > 0) this.log.info(`cleanup: session_context orphans=${removed}`);
    return removed;
  }

  /**
   * Archive-ack protected session_message cleanup (AF SessionCleanupService.cleanupAckedMessages parity):
   * only deletes expired rows with id <= session_archive_ack.ack_id.
   */
  async cleanupAckedMessages(cutoff) {
    const join = `(sm.session_id = a.session_id
      OR sm.session_id LIKE CONCAT(a.session_id, ':%')
      OR sm.session_id LIKE CONCAT('%:', a.session_id)
      OR sm.session_id LIKE CONCAT('%:', a.session_id, ':%'))`;
    const sql = `DELETE FROM session_message WHERE id IN (
      SELECT id FROM (
        SELECT sm.id FROM session_message sm
        JOIN session_archive_ack a ON ${join}
        WHERE sm.id <= a.ack_id AND sm.created_at < ?
        LIMIT ${DELETE_BATCH_SIZE}
      ) t
    )`;
    let total = 0;
    for (let batch = 0; batch < MAX_BATCHES_PER_RUN; batch += 1) {
      const [r] = await this.pool.query(sql, [cutoff]);
      const deleted = Number(r?.affectedRows ?? 0);
      total += deleted;
      if (deleted < DELETE_BATCH_SIZE) break;
    }
    return total;
  }

  /** 跑一遍清理；返回各步计数（日志行与 AF 同词）。 */
  async cleanup() {
    const c = this.config;
    const now = this.now();
    this.log.info('Starting session cleanup...');
    // 1. 内存：超期未活动的会话运行时
    const memCleaned = await this.step('memory', () => this.evictIdleRuntimes(now));
    // 2. 库：确认上下文 / 排队意图 / 停止请求 / 工具审计（session_event 已迁 Redis，留存由 key TTL 承担，不在这里清）
    await this.step('confirm context', () => this.deleteExpiredConfirmContexts(c.confirmTtlMinutes));
    await this.step('turn intent', () => this.deleteExpiredTurnIntents());
    await this.step('turn stop', () => this.deleteStaleTurnStops(now));
    await this.step('tool audit', () => this.audit?.deleteBefore(new Date(now - c.auditRetentionDays * DAY_MS)));
    if (this.guardJudgeLogStore) {
      const guardDays = this.guardLogRetentionDays ?? this.guardJudgeLogStore.retentionDays ?? DEFAULT_GUARD_LOG_RETENTION_DAYS;
      await this.step('guard judge log', () => this.guardJudgeLogStore.deleteBefore(new Date(now - guardDays * DAY_MS)));
    }
    // 3. 会话保留期
    const counts = { state: 0, fs: 0, message: 0, uiContext: 0, sessionFiles: 0, userMapping: 0 };
    if (this.sessionRetentionDays() > 0) {
      const cutoff = new Date(now - this.sessionRetentionDays() * DAY_MS);
      const archiveEnabled = Boolean(
        c.archiveEnabled
        ?? ['true', '1', 'yes'].includes(String(process.env.BUDDY_ARCHIVE_ENABLED ?? 'false').trim().toLowerCase()),
      );
      await this.step('remote task registry', () => this.hooks.deleteTerminalRemoteTasks?.(cutoff));
      await this.step('session state', async () => { counts.state = await this.deleteExpiredSessionState(cutoff); });
      // 归档行按自身的创建时间清理（开启 BUDDY_ARCHIVE_ENABLED 时受 session_archive_ack 保护）
      await this.step('session message', async () => {
        counts.message = archiveEnabled
          ? await this.cleanupAckedMessages(cutoff)
          : await this.deleteBefore('session_message', cutoff);
      });
      await this.step('ui context', async () => { counts.uiContext = Number(await this.hooks.deleteUiContexts?.(cutoff) ?? 0); });
      await this.step('session files', async () => { counts.sessionFiles = Number(await this.hooks.deleteExpiredSessionFiles?.(cutoff) ?? 0); });
      await this.step('session user', async () => { counts.userMapping = await this.deleteSessionUsers(cutoff); });
    } else {
      this.log.info(`Session retention cleanup disabled (retentionDays=${this.sessionRetentionDays()})`);
    }
    // 4. 孤儿上下文
    await this.step('session context orphans', () => this.deleteOrphanSessionContext());
    // 5. 超期上传文件 / 协议终态记录 / 沙箱绑定（后续阶段接入）
    await this.step('expired uploads', () => this.hooks.deleteExpiredUploads?.());
    await this.step('protocol task scan', () => this.hooks.scanExpiredProtocolTaskRecords?.());
    await this.step('sandbox bindings', () => this.hooks.cleanupSandboxBindings?.());
    this.log.info(`Session cleanup done: memory=${memCleaned}, agent_state=${counts.state}, agent_fs=${counts.fs}, session_message=${counts.message}, `
      + `ui_context=${counts.uiContext}, session_files=${counts.sessionFiles}, session_user=${counts.userMapping}`);
    return { memory: memCleaned, ...counts };
  }

  /** 会话-用户映射超保留期的行（updated_at 早于截止线）。 */
  async deleteSessionUsers(cutoff) {
    const [r] = await this.pool.query('DELETE FROM session_user WHERE updated_at < ?', [cutoff]);
    const n = Number(r?.affectedRows ?? 0);
    if (n > 0) this.log.info(`SessionUserStore: cleaned ${n} record(s) before ${toInstantString(cutoff)}`);
    return n;
  }
}

/** 参与按时间清理的表 → 时间列（白名单）。 */
const SESSION_TABLE_TIME_COLUMNS = {
  session_message: 'created_at',
};
