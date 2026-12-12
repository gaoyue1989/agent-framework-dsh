/**
 * Guard 判别日志持久化存储——AF `guard/GuardJudgeLogStore` 与 `V27__guard_judge_log.sql` 的对位。
 *
 * 内存有界环形队列（上限 10,000，满时丢弃最旧记录），按批（50 条 / 100ms unref 定时器）异步写入
 * `guard_judge_log` 表；支持优雅停机排空（`shutdown()`）和分批按时间清理（`deleteBefore(cutoffDate)`）。
 *
 * @module guard-judge-log
 */

export const MAX_QUEUE_SIZE = 10_000;
export const BATCH_SIZE = 50;
export const FLUSH_INTERVAL_MS = 100;
export const DELETE_BATCH_SIZE = 2000;
export const MAX_DELETE_BATCHES = 50;
export const DEFAULT_GUARD_LOG_RETENTION_DAYS = 14;

/** 与 AF `V27__guard_judge_log.sql` 逐列逐索引一致的 DDL，供 oaf-server MIGRATIONS 引入。 */
export const GUARD_JUDGE_LOG_DDL = `CREATE TABLE IF NOT EXISTS guard_judge_log (
  id              BIGINT AUTO_INCREMENT PRIMARY KEY,
  session_id      VARCHAR(255) NOT NULL,
  turn_id         VARCHAR(64)  NOT NULL DEFAULT '',
  mode            VARCHAR(16)  NOT NULL,
  model           VARCHAR(64)  NOT NULL,
  verdict         VARCHAR(32)  NOT NULL,
  confidence      DOUBLE       NOT NULL DEFAULT 0,
  suggested_tool  VARCHAR(128) NOT NULL DEFAULT '',
  nudge_triggered TINYINT(1)   NOT NULL DEFAULT 0,
  error_fail_open TINYINT(1)   NOT NULL DEFAULT 0,
  latency_ms      INT          NOT NULL DEFAULT 0,
  probs_json      TEXT         NULL,
  request_json    MEDIUMTEXT   NULL,
  reason          VARCHAR(255) NOT NULL DEFAULT '',
  human_label     VARCHAR(32)  NULL,
  created_at      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_created_cover (created_at, model, mode, verdict, nudge_triggered, error_fail_open, latency_ms),
  INDEX idx_model_created_cover (model, created_at, mode, verdict, nudge_triggered, error_fail_open, latency_ms),
  INDEX idx_verdict_id (verdict, id),
  INDEX idx_session_id (session_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`;

function truncate(s, maxLen) {
  if (s == null) return '';
  const str = String(s);
  return str.length <= maxLen ? str : str.slice(0, maxLen);
}

export class GuardJudgeLogStore {
  /**
   * @param {object} pool MySQL 连接池（提供 `query(sql, params)`）
   * @param {object} [opts]
   * @param {number} [opts.retentionDays] 默认 14
   * @param {number} [opts.maxQueueSize] 默认 10,000
   * @param {number} [opts.batchSize] 默认 50
   * @param {number} [opts.flushIntervalMs] 默认 100
   * @param {string} [opts.tableName] 默认 'guard_judge_log'
   * @param {boolean} [opts.autoFlush] 默认 true
   * @param {object} [opts.log] 默认 console
   */
  constructor(pool, opts = {}) {
    this.pool = pool;
    this.retentionDays = Math.max(1, Number(opts.retentionDays ?? DEFAULT_GUARD_LOG_RETENTION_DAYS) || DEFAULT_GUARD_LOG_RETENTION_DAYS);
    this.maxQueueSize = opts.maxQueueSize > 0 ? Math.trunc(opts.maxQueueSize) : MAX_QUEUE_SIZE;
    this.batchSize = opts.batchSize > 0 ? Math.trunc(opts.batchSize) : BATCH_SIZE;
    this.flushIntervalMs = opts.flushIntervalMs > 0 ? Math.trunc(opts.flushIntervalMs) : FLUSH_INTERVAL_MS;
    this.tableName = opts.tableName || 'guard_judge_log';
    this.log = opts.log || console;
    this.queue = [];
    this.flushing = false;
    this.timer = null;

    if (opts.autoFlush !== false) {
      this.timer = setInterval(() => {
        if (this.queue.length > 0 && !this.flushing) {
          this.flush().catch((err) => {
            this.log?.warn?.(`GuardJudgeLogStore scheduled flush failed: ${err?.message ?? err}`);
          });
        }
      }, this.flushIntervalMs);
      this.timer.unref?.();
    }
  }

  /** 入队一条判别日志；队列满时丢弃最旧记录（与 AF queue.pollFirst() 一致）。 */
  enqueue(entry) {
    if (!entry) return;
    if (this.queue.length >= this.maxQueueSize) {
      this.queue.shift();
      this.log?.warn?.(`GuardJudgeLogStore queue reached cap ${this.maxQueueSize}, dropping oldest record`);
    }
    this.queue.push(entry);
  }

  /** AF 同名别名。 */
  record(entry) {
    this.enqueue(entry);
  }

  queueSize() {
    return this.queue.length;
  }

  /** 刷出至多 batchSize 条日志到数据库；返回本批写入条数（失败返回 0 不抛出）。 */
  async flush() {
    if (this.queue.length === 0) return 0;
    const batch = this.queue.splice(0, this.batchSize);
    if (batch.length === 0) return 0;

    const placeholders = batch.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
    const sql = `INSERT INTO ${this.tableName} `
      + '(session_id, turn_id, mode, model, verdict, confidence, suggested_tool, '
      + 'nudge_triggered, error_fail_open, latency_ms, probs_json, request_json, reason, created_at) '
      + `VALUES ${placeholders}`;

    const params = [];
    for (const r of batch) {
      const createdAt = r.createdAt instanceof Date
        ? r.createdAt
        : (r.createdAt != null ? new Date(r.createdAt) : new Date());
      params.push(
        truncate(r.sessionId, 255),
        truncate(r.turnId, 64),
        truncate(r.mode, 16),
        truncate(r.model, 64),
        truncate(r.verdict, 32),
        Number.isFinite(Number(r.confidence)) ? Number(r.confidence) : 0,
        truncate(r.suggestedTool, 128),
        r.nudgeTriggered ? 1 : 0,
        r.errorFailOpen ? 1 : 0,
        Math.max(0, Math.trunc(Number(r.latencyMs) || 0)),
        r.probsJson != null ? String(r.probsJson) : null,
        r.requestJson != null ? String(r.requestJson) : null,
        truncate(r.reason, 255),
        createdAt,
      );
    }

    this.flushing = true;
    try {
      await this.pool.query(sql, params);
      return batch.length;
    } catch (err) {
      this.log?.warn?.(`GuardJudgeLogStore flush batch failed (discarded ${batch.length}): ${err?.message ?? err}`);
      return 0;
    } finally {
      this.flushing = false;
    }
  }

  /** 停止定时器并排空内存队列。 */
  async shutdown() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    let totalFlushed = 0;
    while (this.queue.length > 0) {
      const n = await this.flush();
      totalFlushed += n;
    }
    return totalFlushed;
  }

  /** 分批删除早于 cutoffDate 的日志（每批 LIMIT 2000，最多 50 批），返回总删除行数。 */
  async deleteBefore(cutoffDate) {
    if (!cutoffDate) return 0;
    const cutoff = cutoffDate instanceof Date ? cutoffDate : new Date(cutoffDate);
    const sql = `DELETE FROM ${this.tableName} WHERE created_at < ? ORDER BY id ASC LIMIT ${DELETE_BATCH_SIZE}`;
    let totalDeleted = 0;
    try {
      for (let i = 0; i < MAX_DELETE_BATCHES; i += 1) {
        const [r] = await this.pool.query(sql, [cutoff]);
        const n = Number(r?.affectedRows ?? 0);
        totalDeleted += n;
        if (n < DELETE_BATCH_SIZE) break;
      }
      if (totalDeleted > 0) {
        this.log?.info?.(`GuardJudgeLogStore cleaned ${totalDeleted} record(s) before ${cutoff.toISOString()}`);
      }
    } catch (err) {
      this.log?.warn?.(`GuardJudgeLogStore deleteBefore failed: ${err?.message ?? err}`);
    }
    return totalDeleted;
  }
}
