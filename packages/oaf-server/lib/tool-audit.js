/**
 * 工具调用轻量审计（tool_audit_log 表）——AF `service/ToolAuditStore` 的对位。
 *
 * 写入范围：每次工具调用 2 行——TOOL_CALL_START + TOOL_RESULT_END（含 result_state success/error），
 * 不含文本 delta 与参数累积 delta。审计粒度仅元信息——何时、何工具、何状态，不落参数
 * （END 行的 payload 是该结果帧的序列化载荷）。写入方式：异步入队 + 定时合并，失败静默降级，
 * 不阻塞 SSE 直吐。保留期：默认 30 天（AGENT_CLEANUP_AUDIT_RETENTION_DAYS），日级定时清理
 * （SessionCleanupService）。
 *
 * @module tool-audit
 */
import { toInstantString } from '@oaf/oaf-contract/time';

/** 批量写间隔：每 100ms 合并一次 */
const FLUSH_INTERVAL_MS = 100;
/** 单批最大条数 */
const BATCH_SIZE = 50;
/** 队列上限：超出时丢弃最旧的条目 */
const MAX_QUEUE_SIZE = 10_000;
const OVERFLOW_WARN_INTERVAL_MS = 60_000;

const DEFAULT_RETENTION_DAYS = 30;
const retentionDaysFromEnv = (env) => {
  const raw = env?.AGENT_CLEANUP_AUDIT_RETENTION_DAYS;
  if (raw == null || String(raw).trim() === '') return DEFAULT_RETENTION_DAYS;
  const n = Number(raw);
  return Number.isFinite(n) ? n : DEFAULT_RETENTION_DAYS;
};

export class ToolAuditStore {
  constructor(pool, {
    env = process.env, flushIntervalMs = FLUSH_INTERVAL_MS, batchSize = BATCH_SIZE, maxQueueSize = MAX_QUEUE_SIZE, log = console,
  } = {}) {
    this.pool = pool;
    this.retentionDaysValue = retentionDaysFromEnv(env);
    this.flushIntervalMs = flushIntervalMs;
    this.batchSize = batchSize;
    this.maxQueueSize = maxQueueSize;
    this.log = log;
    this.queue = [];
    this.running = false;
    this.lastOverflowWarnAt = 0;
    this.flusher = flushIntervalMs > 0 ? setInterval(() => this.flushQueue().catch(() => {}), flushIntervalMs) : null;
    this.flusher?.unref?.();
  }

  retentionDays() {
    return this.retentionDaysValue;
  }

  /**
   * 异步入队（不阻塞事件流）；幂等。resultState 仅 TOOL_RESULT_END 行携带（success/error），其余行传 null。
   * @param {Date} [createdAt] 事件时刻（缺省取当前时间）
   */
  record(sessionId, toolName, toolCallId, state, resultState = null, payloadJson = null, createdAt = new Date()) {
    let dropped = false;
    while (this.queue.length >= this.maxQueueSize) {
      this.queue.shift();
      dropped = true;
    }
    this.queue.push({ sessionId, toolName, toolCallId, state, resultState, payloadJson, createdAt });
    if (dropped && Date.now() - this.lastOverflowWarnAt >= OVERFLOW_WARN_INTERVAL_MS) {
      this.lastOverflowWarnAt = Date.now();
      this.log.warn(`ToolAuditStore: queue reached cap ${this.maxQueueSize}, dropping oldest entries`);
    }
  }

  queueSize() {
    return this.queue.length;
  }

  /** 批量落库（定时触发；错误静默降级，避免影响主链路）。同一时刻只有一个刷出在跑。 */
  async flushQueue() {
    if (this.running) return;
    this.running = true;
    try {
      const batch = this.queue.splice(0, this.batchSize);
      if (batch.length === 0) return;
      const params = [];
      for (const e of batch) {
        params.push(e.sessionId, e.toolName, e.toolCallId, e.state, e.resultState, e.payloadJson, e.createdAt);
      }
      try {
        await this.pool.query(
          'INSERT INTO tool_audit_log (session_id, tool_name, tool_call_id, state, result_state, payload_json, created_at) VALUES '
          + batch.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', '),
          params,
        );
      } catch (err) {
        this.log.warn(`ToolAuditStore: flush batch failed (discarded ${batch.length}): ${err?.message ?? err}`);
      }
    } finally {
      this.running = false;
    }
  }

  /** 把队列里的记录全部刷完（关停 / 测试前同步）。 */
  async flush() {
    while (this.queueSize() > 0) await this.flushQueue();
  }

  /** 清理保留期之外的审计记录。 */
  async deleteBefore(cutoff) {
    try {
      const [result] = await this.pool.query('DELETE FROM tool_audit_log WHERE created_at < ?', [cutoff]);
      const n = Number(result?.affectedRows ?? 0);
      if (n > 0) this.log.info(`ToolAuditStore: cleaned ${n} audit record(s) before ${toInstantString(cutoff)}`);
      return n;
    } catch (err) {
      this.log.warn(`ToolAuditStore: deleteBefore failed: ${err?.message ?? err}`);
      return 0;
    }
  }

  close() {
    if (this.flusher) clearInterval(this.flusher);
    this.flusher = null;
  }
}
