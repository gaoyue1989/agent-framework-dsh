/**
 * 远程子任务在途登记存储与远程确认桥（对位 AF RemoteTaskRegistryStore.java + RemoteConfirmBridge.java）。
 *
 * - REMOTE_TASK_REGISTRY_MIGRATIONS：remote_task_registry 表 DDL（兼容 oaf-common migrate）
 * - upgradeConfirmContextSchema：安全幂等升级 confirm_context（新增 confirm_key / skills_json /
 *   remote_task / runtime_session_id / runtime_user_id 及复合主键 (session_id, confirm_key)）
 * - RemoteTaskRegistryStore：跨副本在途任务登记、状态更新、按会话查询、清理与唤醒 CAS
 * - RemoteConfirmBridge：POST ${endpoint}/tasks/${taskId}/resume 远程确认续跑客户端
 *
 * @module @oaf/oaf-server/remote-task-registry
 */

import { prefixTable } from '@oaf/oaf-common';

export const STATUS_IN_FLIGHT = 'IN_FLIGHT';
export const STATUS_TERMINAL = 'TERMINAL';
export const STATUS_GIVEN_UP = 'GIVEN_UP';

export const WAKE_CLAIM = Object.freeze({
  CLAIMED: 'CLAIMED',
  CONTENTED: 'CONTENTED',
  ABSENT: 'ABSENT',
  UNAVAILABLE: 'UNAVAILABLE',
});

/** 对位 AF V8__remote_task_registry.sql 的建表 DDL */
export const REMOTE_TASK_REGISTRY_DDL = `CREATE TABLE IF NOT EXISTS remote_task_registry (
  id         BIGINT AUTO_INCREMENT PRIMARY KEY,
  session_id VARCHAR(191) NOT NULL,
  task_id    VARCHAR(191) NOT NULL,
  service    VARCHAR(191) NOT NULL,
  endpoint   VARCHAR(512) NOT NULL,
  status     VARCHAR(16)  NOT NULL DEFAULT 'IN_FLIGHT',
  created_at DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uk_session_task (session_id, task_id),
  KEY idx_status_created (status, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;

/** confirm_context 远程确认/多键升级所需补充列定义（顺序幂等追加） */
export const CONFIRM_CONTEXT_UPGRADE_COLUMNS = Object.freeze([
  { name: 'confirm_key', ddl: "VARCHAR(191) NOT NULL DEFAULT 'local' AFTER session_id" },
  { name: 'skills_json', ddl: 'MEDIUMTEXT NULL' },
  { name: 'remote_task', ddl: 'MEDIUMTEXT NULL' },
  { name: 'runtime_session_id', ddl: 'VARCHAR(191) NULL' },
  { name: 'runtime_user_id', ddl: 'VARCHAR(191) NULL' },
]);

/** 供 oaf-common migrate() 使用的迁移定义 */
export const REMOTE_TASK_REGISTRY_MIGRATIONS = Object.freeze([
  Object.freeze({
    version: 1,
    name: 'remote_task_registry',
    sql: [REMOTE_TASK_REGISTRY_DDL],
  }),
]);

/**
 * 安全幂等地升级 confirm_context 表结构：
 * 1. 通过 INFORMATION_SCHEMA.COLUMNS 检查并按需补充 confirm_key、skills_json、remote_task、
 *    runtime_session_id、runtime_user_id；
 * 2. 回填历史空 confirm_key 为 'local'；
 * 3. 通过 INFORMATION_SCHEMA.KEY_COLUMN_USAGE 检查主键，若尚未包含 confirm_key，则原子演进为
 *    PRIMARY KEY (session_id, confirm_key)。
 *
 * 全程使用单语句查询（不依赖 multipleStatements），可在已升级库上安全重复执行。
 */
export async function upgradeConfirmContextSchema(pool, { tablePrefix = '' } = {}) {
  const table = prefixTable('confirm_context', tablePrefix);
  const quotedTable = `\`${table}\``;

  const [colRows] = await pool.query(
    `SELECT COLUMN_NAME AS col
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
    [table],
  );
  const existingCols = new Set(
    (colRows ?? []).map((r) => String(r.col ?? r.COLUMN_NAME ?? '').toLowerCase()),
  );

  const addedColumns = [];
  for (const col of CONFIRM_CONTEXT_UPGRADE_COLUMNS) {
    if (!existingCols.has(col.name)) {
      await pool.query(`ALTER TABLE ${quotedTable} ADD COLUMN ${col.name} ${col.ddl}`);
      addedColumns.push(col.name);
      existingCols.add(col.name);
    }
  }

  // 幂等回填存量空 confirm_key
  await pool.query(
    `UPDATE ${quotedTable} SET confirm_key = 'local' WHERE confirm_key IS NULL OR confirm_key = ''`,
  );

  const [pkRows] = await pool.query(
    `SELECT COLUMN_NAME AS col
     FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = ?
       AND CONSTRAINT_NAME = 'PRIMARY'
     ORDER BY ORDINAL_POSITION ASC`,
    [table],
  );
  const pkCols = (pkRows ?? []).map((r) => String(r.col ?? r.COLUMN_NAME ?? '').toLowerCase());
  const hasCompositePk =
    pkCols.length === 2 && pkCols[0] === 'session_id' && pkCols[1] === 'confirm_key';

  let upgradedPrimaryKey = false;
  if (!hasCompositePk) {
    if (pkCols.length > 0) {
      await pool.query(
        `ALTER TABLE ${quotedTable} DROP PRIMARY KEY, ADD PRIMARY KEY (session_id, confirm_key)`,
      );
    } else {
      await pool.query(`ALTER TABLE ${quotedTable} ADD PRIMARY KEY (session_id, confirm_key)`);
    }
    upgradedPrimaryKey = true;
  }

  return {
    table,
    addedColumns,
    upgradedPrimaryKey,
  };
}

function toMysqlDate(v) {
  if (v instanceof Date) return v;
  if (typeof v === 'number') return new Date(v);
  const ms = Date.parse(String(v ?? ''));
  if (!Number.isFinite(ms)) {
    throw new Error(`remote-task-registry: invalid cutoff timestamp: ${v}`);
  }
  return new Date(ms);
}

function mapRegistryRow(r) {
  return {
    sessionId: String(r.session_id),
    taskId: String(r.task_id),
    service: String(r.service),
    endpoint: String(r.endpoint),
    status: String(r.status),
    createdAt: r.created_at ?? null,
    updatedAt: r.updated_at ?? null,
  };
}

/**
 * 远程子任务在途登记存储（MySQL remote_task_registry）。
 */
export class RemoteTaskRegistryStore {
  constructor(pool, { tablePrefix = '' } = {}) {
    if (!pool || typeof pool.query !== 'function') {
      throw new Error('RemoteTaskRegistryStore: pool with query() is required');
    }
    this.pool = pool;
    this.table = prefixTable('remote_task_registry', tablePrefix);
  }

  /**
   * 登记在途远程任务（INSERT IGNORE 幂等，uk (session_id, task_id) 冲突时 no-op）。
   * 支持对象入参 `{ sessionId, taskId, service, endpoint, status }` 或位置入参。
   */
  async register(sessionIdOrRow, taskId, service, endpoint, status = STATUS_IN_FLIGHT) {
    let row;
    if (sessionIdOrRow && typeof sessionIdOrRow === 'object') {
      row = {
        sessionId: sessionIdOrRow.sessionId,
        taskId: sessionIdOrRow.taskId,
        service: sessionIdOrRow.service,
        endpoint: sessionIdOrRow.endpoint,
        status: sessionIdOrRow.status ?? STATUS_IN_FLIGHT,
      };
    } else {
      row = { sessionId: sessionIdOrRow, taskId, service, endpoint, status };
    }

    if (!row.sessionId || !row.taskId || !row.service || !row.endpoint) {
      throw new Error('RemoteTaskRegistryStore.register: sessionId, taskId, service, endpoint are required');
    }

    const [res] = await this.pool.query(
      `INSERT IGNORE INTO \`${this.table}\`
         (session_id, task_id, service, endpoint, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, NOW(3), NOW(3))`,
      [
        String(row.sessionId),
        String(row.taskId),
        String(row.service),
        String(row.endpoint),
        String(row.status),
      ],
    );
    return { inserted: Number(res?.affectedRows ?? 0) > 0 };
  }

  /**
   * 更新登记状态；传入 expectedStatus 时执行 CAS（WHERE status = ?）。
   * 返回是否实际更新了行。
   */
  async updateStatus(sessionId, taskId, status, { expectedStatus = null } = {}) {
    if (!sessionId || !taskId || !status) {
      throw new Error('RemoteTaskRegistryStore.updateStatus: sessionId, taskId, status are required');
    }
    if (expectedStatus != null) {
      const [res] = await this.pool.query(
        `UPDATE \`${this.table}\`
         SET status = ?, updated_at = NOW(3)
         WHERE session_id = ? AND task_id = ? AND status = ?`,
        [String(status), String(sessionId), String(taskId), String(expectedStatus)],
      );
      return Number(res?.affectedRows ?? 0) > 0;
    }
    const [res] = await this.pool.query(
      `UPDATE \`${this.table}\`
       SET status = ?, updated_at = NOW(3)
       WHERE session_id = ? AND task_id = ?`,
      [String(status), String(sessionId), String(taskId)],
    );
    return Number(res?.affectedRows ?? 0) > 0;
  }

  /** 按会话查询登记行（可选按 status 过滤），按 created_at 升序。 */
  async findBySession(sessionId, { status = null } = {}) {
    if (!sessionId) return [];
    const [rows] = status
      ? await this.pool.query(
          `SELECT session_id, task_id, service, endpoint, status, created_at, updated_at
           FROM \`${this.table}\`
           WHERE session_id = ? AND status = ?
           ORDER BY created_at ASC`,
          [String(sessionId), String(status)],
        )
      : await this.pool.query(
          `SELECT session_id, task_id, service, endpoint, status, created_at, updated_at
           FROM \`${this.table}\`
           WHERE session_id = ?
           ORDER BY created_at ASC`,
          [String(sessionId)],
        );
    return (rows ?? []).map(mapRegistryRow);
  }

  /** 查询全库在途任务（供重启/多副本重建轮询登记）。 */
  async findInFlight(limit = 500) {
    const lim = Math.max(1, Math.min(5000, Number(limit) || 500));
    const [rows] = await this.pool.query(
      `SELECT session_id, task_id, service, endpoint, status, created_at, updated_at
       FROM \`${this.table}\`
       WHERE status = ?
       ORDER BY created_at ASC
       LIMIT ?`,
      [STATUS_IN_FLIGHT, lim],
    );
    return (rows ?? []).map(mapRegistryRow);
  }

  /** 查询单个任务的 endpoint 快照（跨副本确认路由兜底）。 */
  async findEndpoint(sessionId, taskId) {
    const [rows] = await this.pool.query(
      `SELECT endpoint FROM \`${this.table}\` WHERE session_id = ? AND task_id = ? LIMIT 1`,
      [String(sessionId), String(taskId)],
    );
    const ep = rows?.[0]?.endpoint;
    return typeof ep === 'string' && ep.trim() ? ep : null;
  }

  /**
   * 跨副本唤醒认领 CAS（IN_FLIGHT → TERMINAL，认领即收口）：
   * 返回 CLAIMED / CONTENTED / ABSENT / UNAVAILABLE。
   */
  async tryClaimWake(sessionId, taskId) {
    try {
      const [res] = await this.pool.query(
        `UPDATE \`${this.table}\`
         SET status = ?, updated_at = NOW(3)
         WHERE session_id = ? AND task_id = ? AND status = ?`,
        [STATUS_TERMINAL, String(sessionId), String(taskId), STATUS_IN_FLIGHT],
      );
      if (Number(res?.affectedRows ?? 0) === 1) {
        return WAKE_CLAIM.CLAIMED;
      }
    } catch {
      return WAKE_CLAIM.UNAVAILABLE;
    }

    try {
      const [rows] = await this.pool.query(
        `SELECT 1 FROM \`${this.table}\` WHERE session_id = ? AND task_id = ? LIMIT 1`,
        [String(sessionId), String(taskId)],
      );
      return (rows?.length ?? 0) > 0 ? WAKE_CLAIM.CONTENTED : WAKE_CLAIM.ABSENT;
    } catch {
      return WAKE_CLAIM.UNAVAILABLE;
    }
  }

  /** 删除指定会话的全部登记行；返回已删行数。 */
  async deleteBySession(sessionId) {
    if (!sessionId) return 0;
    const [res] = await this.pool.query(
      `DELETE FROM \`${this.table}\` WHERE session_id = ?`,
      [String(sessionId)],
    );
    return Number(res?.affectedRows ?? 0);
  }

  /**
   * 清理 cutoff 之前的记录；默认仅清理终态行（TERMINAL / GIVEN_UP），
   * 传 `{ terminalOnly: false }` 时按 updated_at < cutoff 清理全部状态行。
   */
  async deleteBefore(cutoff, { terminalOnly = true } = {}) {
    const dt = toMysqlDate(cutoff);
    if (terminalOnly) {
      const [res] = await this.pool.query(
        `DELETE FROM \`${this.table}\` WHERE status IN (?, ?) AND updated_at < ?`,
        [STATUS_TERMINAL, STATUS_GIVEN_UP, dt],
      );
      return Number(res?.affectedRows ?? 0);
    }
    const [res] = await this.pool.query(
      `DELETE FROM \`${this.table}\` WHERE updated_at < ?`,
      [dt],
    );
    return Number(res?.affectedRows ?? 0);
  }
}

const TASK_ID_PATTERN = /task_id:\s*([A-Za-z0-9_-]+)/;

/**
 * 远程确认桥：向远程子 agent 协议端点发送确认续跑决策（POST ${endpoint}/tasks/${taskId}/resume）。
 */
export class RemoteConfirmBridge {
  static CONFIRM_KEY_PREFIX = 'task:';

  static confirmKeyFor(taskId) {
    return `${RemoteConfirmBridge.CONFIRM_KEY_PREFIX}${taskId}`;
  }

  static extractTaskId(resultText) {
    if (typeof resultText !== 'string' || !resultText) return null;
    const m = TASK_ID_PATTERN.exec(resultText);
    return m ? m[1] : null;
  }

  constructor({
    registryStore = null,
    authToken = null,
    defaultHeaders = null,
    timeoutMs = 15_000,
    fetchImpl = globalThis.fetch,
  } = {}) {
    this.registryStore = registryStore;
    this.authToken = authToken;
    this.defaultHeaders = defaultHeaders ? { ...defaultHeaders } : {};
    this.timeoutMs = timeoutMs > 0 ? timeoutMs : 15_000;
    this.fetchImpl = fetchImpl;
  }

  /**
   * 向 `${endpoint}/tasks/${taskId}/resume` 发送 POST 确认决策。
   */
  async resumeRemoteTask({
    endpoint,
    taskId,
    decision,
    decisions,
    authToken,
    headers,
    timeoutMs,
  } = {}) {
    const rawEndpoint = String(endpoint ?? '').trim();
    const rawTaskId = String(taskId ?? '').trim();
    if (!rawEndpoint) {
      throw new Error('RemoteConfirmBridge.resumeRemoteTask: endpoint is required');
    }
    if (!rawTaskId) {
      throw new Error('RemoteConfirmBridge.resumeRemoteTask: taskId is required');
    }
    if (typeof this.fetchImpl !== 'function') {
      throw new Error('RemoteConfirmBridge.resumeRemoteTask: fetch implementation is unavailable');
    }

    const base = rawEndpoint.replace(/\/+$/, '');
    const url = `${base}/tasks/${encodeURIComponent(rawTaskId)}/resume`;

    const reqHeaders = {
      'Content-Type': 'application/json',
      ...this.defaultHeaders,
      ...(headers ?? {}),
    };

    const effectiveToken = authToken ?? this.authToken;
    const hasAuthHeader = Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'authorization');
    if (effectiveToken && !hasAuthHeader) {
      const tokenStr = String(effectiveToken).trim();
      if (tokenStr) {
        reqHeaders.Authorization = /^Bearer\s+/i.test(tokenStr) ? tokenStr : `Bearer ${tokenStr}`;
      }
    }

    const payload = {};
    if (decision !== undefined) payload.decision = decision;
    if (decisions !== undefined) payload.decisions = decisions;

    const effectiveTimeout = Number(timeoutMs ?? this.timeoutMs);
    const controller = new AbortController();
    let timer = null;
    if (Number.isFinite(effectiveTimeout) && effectiveTimeout > 0) {
      timer = setTimeout(() => controller.abort(new Error(`resumeRemoteTask timed out after ${effectiveTimeout}ms`)), effectiveTimeout);
    }

    try {
      const res = await this.fetchImpl(url, {
        method: 'POST',
        headers: reqHeaders,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      const rawText = typeof res.text === 'function' ? await res.text() : '';
      let parsedBody = rawText;
      if (rawText) {
        try {
          parsedBody = JSON.parse(rawText);
        } catch {
          // 保留原始文本
        }
      }

      if (!res.ok) {
        const err = new Error(
          `RemoteConfirmBridge: resume failed for task ${rawTaskId} (HTTP ${res.status}): ${rawText || res.statusText || 'unknown error'}`,
        );
        err.status = res.status;
        err.url = url;
        err.body = parsedBody;
        throw err;
      }

      return {
        ok: true,
        status: res.status,
        taskId: rawTaskId,
        url,
        body: parsedBody,
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
