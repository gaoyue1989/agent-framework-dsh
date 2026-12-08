/**
 * OAF 对外面插件（C1/C2/C3/C6/C12）——与 agent-framework 对外 API 契约对齐
 * （api-frontend-sse.md / api-thread-spec / e2e api-core 套件为验收基准）。
 *
 * 端点全景（本文件实现）：
 * - 对话：POST /threads/chat（单次流 SSE）、GET /threads/{sid}/subscribe、/status
 * - 会话：GET /threads、GET /threads/{sid}、PATCH /threads/{sid}（title/model）、
 *   DELETE /threads/{sid}（级联清理）、GET /threads/{sid}/history、/llm-calls
 * - HITL：POST /threads/{sid}/confirm、/confirm-stream（approval 接缝桥接，H1-H6）
 * - 文件：POST /files/upload、GET /files/{fileId}（校验矩阵 / inline / RFC5987 / 代理回源）
 * - 元数据：/、/health、/metadata、/system-prompt、/.well-known/agent-card.json、
 *   /tools（includeInternal）、/mcp、/skills
 *
 * 架构对位见各节注释；已知差距见仓库 README（S5 userHeaders 注入、MCP Apps 代理、
 * A2A JSON-RPC、归档双源 history、models CRUD 等属 M1-M3 后续）。
 *
 * @module @oaf/oaf-server
 */
import { randomUUID } from 'node:crypto';
import { Service } from '@deepseek-ai/cordis';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { admitEncodedImages } from '@deepseek-ai/dsh-attachment';
import { createPool, ensureDatabase, migrate, withTxn } from '@oaf/oaf-common';
import { badRequest, requestRejected, threadNotFound } from '@oaf/oaf-contract/errors';
import { normalizeRequester, ownedBy } from '@oaf/oaf-contract/identity';
import { formatUtcDateTime } from '@oaf/oaf-contract/time';
import { externalBase, forwardedPrefix } from '@oaf/oaf-contract/external-url';
import { SessionEventStore, createEventLogFromEnv } from './event-store.js';
import { headerUserId, pathSessionId, readBody, readJson, requesterOf, requestPath, sendHttpError, sendJson, sendNotFound, sendSpringNotFound } from './http.js';
import { SseWriter, controlFrames } from './sse.js';
import { createTurnSerializer, settledEventFrames, liveStreamFrames, textOfBlocks, frameUsage, turnEndFrames } from './frames.js';
import { deriveStatus, isTerminalType, probeTurn } from './status.js';
import { tailStream } from './tailer.js';

export const name = 'oaf-server';
/** 服务依赖：webserver（路由）+ agents（协议驱动）+ sessionPersistence（resume/history）+ oafLoader（包元数据）+ oafTools（内置工具）。 */
export const inject = ['webServer', 'agents', 'sessionPersistence', 'oafLoader', 'oafTools', 'tools', 'attachments'];

const MIGRATIONS = [
  {
    version: 1,
    name: 'oaf-server-v1',
    sql: [
      `CREATE TABLE IF NOT EXISTS session_event (
         session_id VARCHAR(255) NOT NULL,
         seq BIGINT NOT NULL,
         event_type VARCHAR(64) NOT NULL,
         reply_id VARCHAR(64) NOT NULL DEFAULT '',
         payload JSON NOT NULL,
         created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
         PRIMARY KEY (session_id, seq),
         KEY idx_session_created (session_id, created_at)
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS session_user (
         session_id VARCHAR(255) NOT NULL PRIMARY KEY,
         user_id VARCHAR(255) NOT NULL,
         title VARCHAR(255) NOT NULL DEFAULT '',
         model VARCHAR(128) NOT NULL DEFAULT '',
         created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
         updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
         KEY idx_user_updated (user_id, updated_at)
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    ],
  },
  {
    version: 2,
    name: 'oaf-server-hitl-v2',
    sql: [
      // AF confirm_context 同构：CAS 防重复消费（consumed 0→1）
      `CREATE TABLE IF NOT EXISTS confirm_context (
         session_id VARCHAR(255) NOT NULL PRIMARY KEY,
         tool_calls_json MEDIUMTEXT NOT NULL,
         reply_id VARCHAR(64) NOT NULL DEFAULT '',
         decision VARCHAR(16) NOT NULL DEFAULT '',
         created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
         consumed TINYINT(1) NOT NULL DEFAULT 0
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      // LLM 调用记录（/threads/{sid}/llm-calls 数据源；llm/stream 观测写入）
      `CREATE TABLE IF NOT EXISTS llm_call (
         id BIGINT AUTO_INCREMENT PRIMARY KEY,
         session_id VARCHAR(255) NOT NULL,
         call_id VARCHAR(64) NOT NULL,
         model VARCHAR(128) NOT NULL DEFAULT '',
         request_json MEDIUMTEXT NOT NULL,
         created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
         KEY idx_session (session_id, created_at)
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `ALTER TABLE session_user ADD COLUMN title_source VARCHAR(16) NOT NULL DEFAULT ''`,
    ],
  },
  {
    version: 3,
    name: 'oaf-server-llm-calls-v3',
    sql: [
      'ALTER TABLE llm_call ADD COLUMN response_json MEDIUMTEXT NULL',
      'ALTER TABLE llm_call ADD COLUMN created_ms BIGINT NULL',
    ],
  },
  {
    version: 4,
    name: 'oaf-server-turn-intent-v4',
    sql: [
      // AF turn_intent 同构：排队 turn 的意图行（同一 session 只留最新一条，reply_id 做栅栏）
      `CREATE TABLE IF NOT EXISTS turn_intent (
         session_id VARCHAR(255) NOT NULL PRIMARY KEY,
         reply_id VARCHAR(64) NOT NULL,
         state VARCHAR(16) NOT NULL,
         error_text TEXT NULL,
         created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
         expires_at DATETIME(3) NOT NULL,
         KEY idx_expires (expires_at)
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    ],
  },
];

/** AF ChatStreamController 的排队参数（AGENT_QUEUE_TIMEOUT_SECONDS 可调等待上限） */
const WAITING_FRAME_INTERVAL_MS = 15_000;
const ACQUIRE_TIMEOUT_MS = 120_000;
/** 排队意图有效期：覆盖整个租约等待窗口 + 余量（崩溃遗留行由过期过滤兜底） */
const TURN_INTENT_TTL_MS = ACQUIRE_TIMEOUT_MS + 60_000;
/** 失败意图保留期：刷新后仍能看到失败原因；新 turn 登记会覆盖 */
const TURN_INTENT_FAILED_TTL_MS = 10 * 60_000;
/** 停止请求检查周期（排队等待 loop 用） */
const STOP_POLL_MS = 1000;
/** confirm 恢复段的抢锁等待上限（AF ConfirmController.ACQUIRE_WAIT = 10s：桥接 ask 段收尾窗口） */
const CONFIRM_ACQUIRE_WAIT_MS = 10_000;
/** 事件 id（AF：UUID 去连字符） */
const newEventId = () => randomUUID().replaceAll('-', '');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isJavaBlank = (value) => value == null || /^[ \t\n\u000b\f\r]*$/.test(String(value));

/** AF extractThreadId：`{slug}__{threadId}` 取最后一个 `__` 之后；无则原样。 */
function threadIdOf(sessionId) {
  const s = String(sessionId);
  const idx = s.lastIndexOf('__');
  return idx >= 0 && idx < s.length - 2 ? s.slice(idx + 2) : s;
}

/** 会话-用户映射的 MySQL 存储（dsh 自有表结构，接口级兼容）。 */
class SessionStore {
  constructor(pool) {
    this.pool = pool;
  }

  async upsertSessionUser(sessionId, userId) {
    await this.pool.query(
      `INSERT INTO session_user (session_id, user_id) VALUES (?, ?)
       ON DUPLICATE KEY UPDATE user_id = VALUES(user_id), updated_at = CURRENT_TIMESTAMP(3)`,
      [sessionId, userId],
    );
  }

  async renameSession(sessionId, title, source) {
    await this.pool.query(
      'UPDATE session_user SET title = ?, title_source = ?, updated_at = CURRENT_TIMESTAMP(3) WHERE session_id = ?',
      [title, source ?? 'manual', sessionId],
    );
  }

  async getSessionUser(sessionId) {
    const [rows] = await this.pool.query(
      'SELECT session_id, user_id, title, model, title_source, updated_at FROM session_user WHERE session_id = ?',
      [sessionId],
    );
    return rows[0];
  }

  /** 会话列表（AF：按 userId 过滤取 session_user 的行；无过滤返回全部）。 */
  async listSessions(userId) {
    const filtered = Boolean(userId);
    const [rows] = await this.pool.query(
      `SELECT session_id, user_id, title, model, updated_at FROM session_user ${filtered ? 'WHERE user_id = ?' : ''} ORDER BY updated_at DESC LIMIT 200`,
      filtered ? [userId] : [],
    );
    return rows.map((r) => ({
      session_id: r.session_id,
      thread_id: threadIdOf(r.session_id),
      user_id: r.user_id,
      title: r.title ?? '',
      model: r.model ?? '',
      updated_at: formatUtcDateTime(r.updated_at),
    }));
  }

  /** 级联删除；返回受影响行数（AF deleteThread 的 rows_affected）。 */
  async deleteSession(sessionId) {
    let affected = 0;
    await withTxn(this.pool, async (conn) => {
      for (const t of ['session_user', 'confirm_context', 'llm_call', 'file_asset', 'turn_intent', 'session_event']) {
        const [r] = await conn.query(`DELETE FROM ${t} WHERE session_id = ?`, [sessionId]);
        affected += r.affectedRows;
      }
      const [log] = await conn.query('DELETE FROM dsh_session_log WHERE session_id = ?', [sessionId]);
      const [head] = await conn.query('DELETE FROM dsh_session_header WHERE session_id = ?', [sessionId]);
      affected += log.affectedRows + head.affectedRows;
    });
    return affected;
  }
}

/** 排队 turn 意图（AF TurnIntentStore）：登记/失败/清除都以 reply_id 做栅栏，旧请求不得覆盖更新的意图。 */
class TurnIntentStore {
  constructor(pool) {
    this.pool = pool;
  }

  async register(sessionId, replyId, ttlMs) {
    await this.pool.query(
      `INSERT INTO turn_intent (session_id, reply_id, state, error_text, expires_at)
       VALUES (?, ?, 'QUEUED', NULL, DATE_ADD(NOW(3), INTERVAL ? SECOND))
       ON DUPLICATE KEY UPDATE reply_id = VALUES(reply_id), state = 'QUEUED', error_text = NULL,
         created_at = VALUES(created_at), expires_at = VALUES(expires_at)`,
      [sessionId, replyId, Math.max(1, Math.round(ttlMs / 1000))],
    ).catch((err) => console.warn(`[oaf-server] TurnIntentStore: register failed (sid=${sessionId}, rid=${replyId}): ${err?.message ?? err}`));
  }

  async fail(sessionId, replyId, error, ttlMs) {
    await this.pool.query(
      `INSERT INTO turn_intent (session_id, reply_id, state, error_text, expires_at)
       VALUES (?, ?, 'FAILED', ?, DATE_ADD(NOW(3), INTERVAL ? SECOND))
       ON DUPLICATE KEY UPDATE
         state = IF(reply_id = VALUES(reply_id), 'FAILED', state),
         error_text = IF(reply_id = VALUES(reply_id), VALUES(error_text), error_text),
         expires_at = IF(reply_id = VALUES(reply_id), VALUES(expires_at), expires_at)`,
      [sessionId, replyId, String(error ?? '').slice(0, 2000), Math.max(1, Math.round(ttlMs / 1000))],
    ).catch((err) => console.warn(`[oaf-server] TurnIntentStore: fail mark failed (sid=${sessionId}, rid=${replyId}): ${err?.message ?? err}`));
  }

  async clear(sessionId, replyId) {
    await this.pool.query('DELETE FROM turn_intent WHERE session_id = ? AND reply_id = ?', [sessionId, replyId])
      .catch((err) => console.warn(`[oaf-server] TurnIntentStore: clear failed (sid=${sessionId}, rid=${replyId}): ${err?.message ?? err}`));
  }

  /** 会话当前有效的意图（已过期的行视为不存在）。 */
  async find(sessionId) {
    try {
      const [rows] = await this.pool.query(
        'SELECT reply_id, state, error_text FROM turn_intent WHERE session_id = ? AND expires_at > NOW(3)',
        [sessionId],
      );
      const row = rows[0];
      if (!row) return null;
      return { replyId: row.reply_id, failed: row.state === 'FAILED', error: row.error_text ?? null };
    } catch (err) {
      console.warn(`[oaf-server] TurnIntentStore: find failed (sid=${sessionId}): ${err?.message ?? err}`);
      return null;
    }
  }
}

/**
 * turn 租约（单副本：进程内互斥；多副本阶段换共享存储实现，接口不变）。
 * 同一 session 同一时刻只有一个持有者；释放时唤醒全部等待者重新抢锁。
 */
class TurnLeaseStore {
  #holders = new Map();
  #waiters = new Map();

  tryAcquire(sessionId) {
    if (this.#holders.has(sessionId)) return null;
    const token = randomUUID();
    this.#holders.set(sessionId, token);
    return token;
  }

  /** 释放（token 必须是 tryAcquire 得到的同一个；null = 本轮并未持锁，no-op——误放会放掉别人的锁）。 */
  release(sessionId, token) {
    if (token == null || this.#holders.get(sessionId) !== token) return;
    this.#holders.delete(sessionId);
    for (const wake of this.#waiters.get(sessionId) ?? []) wake();
  }

  isHeld(sessionId) {
    return this.#holders.has(sessionId);
  }

  /** 等待租约释放（最多 timeoutMs）：释放即醒，超时兜底重试。 */
  waitForRelease(sessionId, timeoutMs) {
    return new Promise((resolve) => {
      const waiters = this.#waiters;
      function done() {
        clearTimeout(timer);
        const cur = waiters.get(sessionId);
        if (cur) {
          const i = cur.indexOf(done);
          if (i >= 0) cur.splice(i, 1);
        }
        resolve();
      }
      const list = waiters.get(sessionId) ?? [];
      list.push(done);
      waiters.set(sessionId, list);
      const timer = setTimeout(done, timeoutMs);
    });
  }
}

/** 单轮停止请求登记（session → 本轮 replyId；单副本进程内，多副本阶段换共享存储）。 */
class TurnStopStore {
  #requests = new Map();

  request(sessionId, replyId) {
    this.#requests.set(sessionId, replyId);
  }

  find(sessionId) {
    return this.#requests.get(sessionId) ?? null;
  }

  /** 消费本轮停止请求（replyId 栅栏：不匹配的行走不掉）。 */
  consume(sessionId, replyId) {
    if (this.#requests.get(sessionId) === replyId) this.#requests.delete(sessionId);
  }
}

/** 上传校验（AF F8 矩阵：扩展名黑名单 / MIME 白名单 / 大小 / 空文件）。 */
const DANGEROUS_EXT = new Set(['exe', 'bat', 'cmd', 'ps1', 'vbs', 'js', 'wsf', 'msi', 'scr', 'com', 'dll', 'sys', 'reg', 'inf', 'hta', 'cpl', 'msp', 'mst']);
const MIME_RULES = [
  { test: (m) => m.startsWith('image/'), exts: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg'] },
  { test: (m) => m.startsWith('text/'), exts: ['txt', 'md', 'csv', 'html', 'htm', 'json', 'xml', 'yaml', 'yml', 'log'] },
  { test: (m) => m === 'application/pdf', exts: ['pdf'] },
  { test: (m) => m.includes('openxmlformats') || m.startsWith('application/vnd.ms-'), exts: ['xlsx', 'docx', 'pptx', 'xls', 'doc', 'ppt'] },
];
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

/** JSON 容错解析（llm-calls 返回契约：坏行不给 500）。 */
function safeParse(text) {
  try { return JSON.parse(text ?? '{}'); } catch { return {}; }
}

export function validateUpload(fileName, mime, size) {
  if (size === 0) return { status: 400, error: 'no_file_uploaded' };
  if (size > MAX_UPLOAD_BYTES) return { status: 413, error: 'file_too_large' };
  const ext = fileName.split('.').pop()?.toLowerCase() ?? '';
  if (DANGEROUS_EXT.has(ext)) return { status: 400, error: 'extension_mime_mismatch' };
  const allowed = MIME_RULES.some((r) => r.test(mime));
  if (!allowed) return { status: 415, error: 'unsupported_file_type' };
  const rule = MIME_RULES.find((r) => r.test(mime));
  if (!rule.exts.includes(ext)) return { status: 400, error: 'extension_mime_mismatch' };
  return null;
}

/**
 * OAF 对外面服务。
 */
class OafServerService extends Service {
  static inject = ['webServer', 'agents', 'sessionPersistence', 'oafLoader', 'oafTools', 'tools', 'attachments'];

  constructor(ctx, config) {
    super(ctx, 'oafServer');
    this.config = { ...OafServerService.defaults(), ...(config ?? {}) };
    this.pool = undefined;
    /** MySQL：会话-用户映射 / 确认上下文 / 调用记录 / 文件资产 */
    this.store = undefined;
    /** Redis 连接与事件流存储（durable SSE 的回放源） */
    this.redis = undefined;
    this.eventStore = undefined;
    /** 排队 turn 意图（/status 在首个事件落下前据此暴露 reply_id） */
    this.intent = undefined;
    this.lease = new TurnLeaseStore();
    this.stops = new TurnStopStore();
    this.runtimes = new Map();
    /** HITL 挂起：callId → { resolve(decision), sessionId }。 */
    this.askPending = new Map();
    /** file_ready 待_flush 队列：sessionId → asset[]。 */
    this.fileReadyQueue = new Map();
    /** UI 代理已确认旁路（一次性）：qualified tool name → true（pre-execute 放行一次）。 */
    this.uiProxyBypass = new Set();
    /** 调试辅助（OAF_TRACE_EVENTS=1）：把 dsh 事件序列打到实例日志，对照 AF 帧序时用 */
    this.traceOn = process.env.OAF_TRACE_EVENTS === '1';
  }

  static defaults() {
    return {
      agentName: process.env.AGENT_NAME ?? 'oaf-dsh-agent',
      slug: process.env.AGENT_SLUG ?? process.env.AGENT_NAME ?? 'oaf-dsh-agent',
      version: process.env.AGENT_VERSION ?? '1.0.0',
      description: process.env.AGENT_DESCRIPTION ?? '',
      engine: process.env.AGENT_ENGINE ?? 'AgentScope Java 2.0',
      systemProvider: process.env.LLM_PROVIDER_ROUTE ?? 'oaf-system',
      systemModel: process.env.LLM_MODEL_ID ?? '',
      queueTimeoutSeconds: Number(process.env.AGENT_QUEUE_TIMEOUT_SECONDS ?? 120),
      waitingFrameIntervalSeconds: Number(process.env.AGENT_QUEUE_WAITING_INTERVAL_SECONDS ?? 15),
      heartbeatIntervalSeconds: Number(process.env.AGENT_SSE_HEARTBEAT_SECONDS ?? 20),
      // AGENT_TURN_STOP_ENABLED=false：/stop 回 503、属主不轮询（行为回退「只能断流」，AF 同款开关）
      turnStopEnabled: !['false', '0', 'no', 'off'].includes(String(process.env.AGENT_TURN_STOP_ENABLED ?? 'true').trim().toLowerCase()),
    };
  }

  /** SSE 心跳间隔（毫秒） */
  get heartbeatMs() {
    return (this.config.heartbeatIntervalSeconds ?? 20) * 1000;
  }

  async [Service.init]() {
    const jdbcUrl = process.env.CHECKPOINT_JDBC_URL;
    if (!jdbcUrl) throw new Error('oaf-server: 缺少 CHECKPOINT_JDBC_URL');
    const poolOpts = { jdbcUrl, username: process.env.CHECKPOINT_USERNAME, password: process.env.CHECKPOINT_PASSWORD };
    await ensureDatabase(poolOpts);
    this.pool = createPool(poolOpts);
    await migrate(this.pool, MIGRATIONS, 'oaf_schema_version_oaf_server');
    this.store = new SessionStore(this.pool);
    this.intent = new TurnIntentStore(this.pool);
    await this.initEventStore();
    this.installListeners();
    this.installHitlBridge();
    if (this.config.turnStopEnabled) this.installStopWatcher();
    // 裸名别名（AF 契约名）：MCP client 工具注册完成后兜底执行
    try {
      const stats = this.ctx.oafLoader.registerRawAliases();
      console.warn('[oaf-server] 裸名别名注册:', JSON.stringify(stats));
    } catch (err) { console.error('[oaf-server] 裸名别名注册失败:', err); }
    // S5：sessionId → userId 解析器（别名直调 userHeaders 注入用）
    this.ctx.oafLoader.userIdResolver = (sessionId) => this.runtimes.get(String(sessionId))?.userId ?? null;
    this.mountRoutes(this.ctx.webServer);
  }

  async [Service.dispose]() {
    this.redis?.conn?.close();
    await this.pool?.end?.().catch(() => {});
  }

  /** Redis 事件流（AF 核心组硬依赖：读不到时 /status 回 503，对话事件无法落库）。 */
  async initEventStore() {
    const { conn, eventLog } = createEventLogFromEnv(process.env, console);
    this.redis = { conn };
    this.eventStore = new SessionEventStore({ eventLog, log: console });
    await eventLog.selfCheck();
  }

  trace(kind, sessionId, detail) {
    if (this.traceOn) console.log(`[oaf-trace] ${kind} sid=${sessionId} ${detail}`);
  }

  // ── 归属（AF SessionAccessGuard.ownedBy）：按 sessionId 操作的端点读写前都过这里 ──

  /** @oaf/oaf-contract/identity 的 store 契约：existsAsUserId / findUserIdBySession。 */
  get ownerStore() {
    return {
      existsAsUserId: async (sessionId) => {
        const [rows] = await this.pool.query('SELECT 1 FROM session_user WHERE user_id = ? LIMIT 1', [sessionId]);
        return rows.length > 0;
      },
      findUserIdBySession: async (sessionId) => {
        const [rows] = await this.pool.query('SELECT user_id FROM session_user WHERE session_id = ? LIMIT 1', [sessionId]);
        return rows[0]?.user_id ?? null;
      },
    };
  }

  ownedBy(sessionId, req) {
    return ownedBy(this.ownerStore, sessionId, headerUserId(req));
  }

  /** 租约是否被持有 + 终止探测（tailer/status 共用；入参可用已取好的快照，避免重复查询）。 */
  async probe(sessionId, latest = undefined, hasPendingConfirm = undefined) {
    const held = this.lease.isHeld(sessionId);
    const latestEvent = latest === undefined ? await this.eventStore.findLatest(sessionId) : latest;
    const pending = hasPendingConfirm ?? ((await this.pendingConfirmOf(sessionId).catch(() => null)) != null);
    return probeTurn({ latest: latestEvent, hasPendingConfirm: pending, leaseHeld: held });
  }

  runtimeOf(sessionId) {
    let rt = this.runtimes.get(sessionId);
    if (!rt) {
      rt = {
        sessionId,
        userId: undefined,
        handle: undefined,
        agent: undefined,
        /** 当前/最近一轮的 turn 信封 id（帧的 turnId、/status 的 reply_id） */
        turnId: '',
        leaseToken: null,
        turnOpen: false,
        asking: false,
        /** 本轮源流已以 error 终态收尾（其后到达的 turn/end 只做清理，不再出帧） */
        terminalEmitted: false,
        /** 用户停止已请求（AGENT_END 前补 cancelled 终态帧） */
        stopRequested: false,
        turnState: undefined,
        lastAssistantText: '',
        /** 本轮对话请求的对外前缀（X-Forwarded-Prefix）：file_ready 的 download_url 据此加前缀 */
        externalPrefix: null,
        writers: new Set(),
        writeChain: undefined,
      };
      this.runtimes.set(sessionId, rt);
    }
    return rt;
  }

  installListeners() {
    const disposers = [
      this.ctx.on('session/event', (session, event) => {
        this.onSessionEvent(String(session.header.id), event).catch((err) => console.error('[oaf-server] session/event:', err));
      }),
      this.ctx.on('agent/assistant-stream', ({ agent, frame }) => {
        this.onLiveFrame(String(agent.id), frame).catch((err) => console.error('[oaf-server] assistant-stream:', err));
      }),
      this.ctx.on('agent/error', ({ agent, error }) => {
        this.onAgentError(String(agent.id), error).catch((err) => console.error('[oaf-server] agent/error:', err));
      }),
      // 会话标题（dsh session-title 服务产出）→ session_user.title（手动命名 sticky）
      this.ctx.on('session/title', (session, data) => this.onSessionTitle(String(session?.header?.id ?? ''), data)),
      // 交付物就绪 → file_ready 帧（在 present_* 工具 post-execute 后 flush，保证帧序在结果之后）
      this.ctx.on('oaf/file-ready', ({ sessionId, asset }) => {
        const q = this.fileReadyQueue.get(sessionId) ?? [];
        q.push(asset);
        this.fileReadyQueue.set(sessionId, q);
      }),
      this.ctx.on('tools/post-execute', async (exec, result, next) => {
        const out = await next();
        if (exec?.agent && ['present_file', 'present_url'].includes(exec.name)) {
          this.flushFileReady(String(exec.agent.id)).catch((err) => console.error('[oaf-server] file_ready:', err));
        }
        return out;
      }),
    ];
    this.ctx.effect(() => () => disposers.forEach((d) => d()));
  }

  /** 停止监视（AF TurnStopWatcher 的属主副本轮询）：运行中的 turn 命中停止行 → SDK 按会话 interrupt。 */
  installStopWatcher() {
    const tick = () => {
      for (const rt of this.runtimes.values()) {
        if (!rt.turnOpen || rt.asking || !rt.turnId) continue;
        if (this.stops.find(rt.sessionId) !== rt.turnId) continue;
        rt.stopRequested = true;
        try {
          rt.agent?.cancel({ kind: 'user' }, { keepInbox: true });
        } catch (err) {
          console.warn('[oaf-server] stop cancel failed:', err?.message ?? err);
        }
      }
    };
    const watcher = setInterval(tick, STOP_POLL_MS);
    watcher.unref?.();
    this.ctx.effect(() => () => clearInterval(watcher));
  }

  async flushFileReady(sessionId) {
    const q = this.fileReadyQueue.get(sessionId);
    if (!q?.length) return;
    this.fileReadyQueue.set(sessionId, []);
    const rt = this.runtimes.get(sessionId);
    if (!rt) return;
    // 经代理访问时 download_url 加对外前缀；直连（无代理头）保持服务根相对路径（契约不变）
    const prefix = rt.externalPrefix ?? '';
    await this.emitFrames(rt, q.map((asset) => ({ type: 'file_ready', ...asset, download_url: `${prefix}${asset.download_url}` })));
  }

  async onSessionTitle(sessionId, data) {
    if (!sessionId) return;
    const rt = this.runtimes.get(sessionId);
    if (rt?.manualTitle) return;
    const title = String(data?.title ?? '').trim();
    if (!title) return;
    await this.store.renameSession(sessionId, title.slice(0, 255), 'auto').catch(() => {});
  }

  /**
   * 事件帧出口：编 seq → 落 Redis（失败不广播——不留一条回放永远补不出来的实时帧）→ 广播给本会话的在线流。
   * 同一会话的帧经 writeChain 串行，保证 seq 与广播顺序一致。
   */
  emitFrames(rt, frames) {
    if (frames.length === 0) return Promise.resolve();
    const run = (rt.writeChain ?? Promise.resolve()).then(async () => {
      for (const payload of frames) {
        const seq = await this.eventStore.append(rt.sessionId, rt.turnId, payload.type, JSON.stringify(payload));
        if (seq >= 1) {
          for (const w of rt.writers) w.event(seq, payload);
        }
      }
    });
    rt.writeChain = run.then(() => undefined, (err) => console.error('[oaf-server] 帧落库失败:', err));
    return rt.writeChain;
  }

  async onSessionEvent(sessionId, event) {
    const rt = this.runtimes.get(sessionId);
    if (!rt) return;
    this.trace('event', sessionId, `${event.type} turn=${event.data?.turn ?? ''}`);
    const s = rt.turnState;
    if (s && rt.turnOpen) {
      const frames = settledEventFrames(s, event);
      if (event.type === 'turn/end' && (rt.terminalEmitted || rt.asking)) {
        // 源流已以 error 终态收尾、或挂起段已以 AGENT_END 收尾：这里只做清理，不再出帧
      } else if (event.type === 'turn/end' && rt.stopRequested) {
        // 用户停止：SDK 的中断恢复话术不上屏（不出 AGENT_RESULT），AGENT_END 前落一条 cancelled 终态帧
        rt.stopRequested = false;
        const turnId = rt.turnId;
        await this.emitFrames(rt, [
          { type: 'cancelled', reason: 'user_stopped', replyId: turnId, session_id: sessionId, turnId },
          ...frames.filter((f) => f.type === 'AGENT_END'),
        ]);
      } else if (frames.length) {
        await this.emitFrames(rt, frames);
      }
    }
    if (event.type === 'user/message') {
      // A5/A6 契约：llm-calls 的 request.messages 收真实用户消息（过滤 dsh 运行时快照）
      const t = textOfBlocks(event.data?.content);
      if (t && !t.startsWith('Current runtime context')) {
        rt.userMsgBuffer = [...(rt.userMsgBuffer ?? []), t.slice(0, 2000)].slice(-20);
      }
    }
    if (event.type === 'assistant/message') {
      const text = textOfBlocks(event.data?.message?.content);
      if (text) rt.lastAssistantText = text;
      this.recordLlmCall(rt, event);
    }
    if (event.type === 'turn/end' && rt.turnOpen) await this.endTurn(rt);
  }

  /** llm-calls 事件化记录（A5：call_id 带 call- 前缀、timestamp 毫秒、USER 大写、usage 三键）。 */
  recordLlmCall(rt, event) {
    // usage 与帧面同口径（全量，含缓存命中；见 frames.js frameUsage）
    const u = frameUsage(event.data?.usage ?? {});
    return this.pool.query(
      'INSERT INTO llm_call (session_id, call_id, model, request_json, response_json, created_ms) VALUES (?, ?, ?, ?, ?, ?)',
      [rt.sessionId, `call-${randomUUID()}`, String(event.data?.message?.source?.provider ?? ''),
        JSON.stringify({ messages: (rt.userMsgBuffer ?? []).map((c) => ({ role: 'USER', content: c })) }),
        JSON.stringify({ usage: { input_tokens: u.inputTokens, output_tokens: u.outputTokens, total_tokens: u.totalTokens } }),
        Number(event.time ?? Date.now())],
    ).catch(() => {});
  }

  /**
   * turn 收尾（AF TurnFinalizer.endTurn）：刷出缓冲 → 消费停止行 → 清意图 → 放锁 → 关流。
   * - 先刷后放锁：刷缓冲必须在仍持有租约时做完，否则另一个副本接管后按新的流顶播种，
   *   本副本迟到的缓冲行会与它的 seq 区间重叠。
   * - 先放锁后关流：客户端看到流结束即可发下一轮或查 /status，此刻锁与意图都已归位
   *   （AF 的 sink 在源 flux complete 时才关，天然晚于收尾；dsh 在这里收流，次序必须显式保证）。
   */
  async endTurn(rt) {
    rt.turnOpen = false;
    // 放锁前先圈定本轮的流：放锁后排队中的下一轮即可开跑并登记它的流，不能被这里迟到关掉
    const writers = [...rt.writers];
    await (rt.writeChain ?? Promise.resolve());
    await this.eventStore.finishTurn(rt.sessionId).catch((err) => console.error('[oaf-server] finishTurn:', err));
    this.stops.consume(rt.sessionId, rt.turnId);
    // 意图行先于放锁清理：否则放锁后的一瞬 /status 会把「意图仍在」读成排队中的 working
    await this.intent.clear(rt.sessionId, rt.turnId);
    this.lease.release(rt.sessionId, rt.leaseToken);
    rt.leaseToken = null;
    for (const w of writers) {
      w.end();
      rt.writers.delete(w);
    }
    // 标题兜底：dsh session-title 未产出时用首轮助手回复（去尾标点，AF 同款语义）
    if (!rt.manualTitle) await this.ensureAutoTitle(rt);
  }

  async ensureAutoTitle(rt) {
    const row = await this.store.getSessionUser(rt.sessionId).catch(() => undefined);
    if (!row || row.title) return;
    const raw = (rt.lastAssistantText || '').trim();
    if (!raw) return;
    const title = raw.replace(/[。！？.!?\s]+$/g, '').slice(0, 60);
    if (title) await this.store.renameSession(rt.sessionId, title, 'auto').catch(() => {});
  }

  loaderAgentName() {
    return this.ctx.oafLoader?.agentName || this.config.agentName;
  }

  /** 摘要文案里的工具名（mcp__{server}__tool → 裸名；AF TurnToolSummaryTracker 的 displayNameFor）。 */
  summaryToolName() {
    return (name) => {
      for (const server of this.ctx.oafLoader?.mcpServers ?? []) {
        const prefix = `mcp__${server}__`;
        if (String(name).startsWith(prefix)) return String(name).slice(prefix.length);
      }
      return String(name);
    };
  }

  async onLiveFrame(sessionId, frame) {
    const rt = this.runtimes.get(sessionId);
    const s = rt?.turnState;
    if (!s || !rt.turnOpen) return;
    this.trace('live', sessionId, frame.type === 'chunk' ? `chunk/${frame.chunk?.type}` : String(frame.type));
    const frames = liveStreamFrames(s, frame);
    if (frames.length) await this.emitFrames(rt, frames);
  }

  /** 源流异常：落一条 error 终态事件（可回放，带 seq）后收尾——与 AF 的 emitSynthetic("error") 同词表。 */
  async onAgentError(sessionId, error) {
    const rt = this.runtimes.get(sessionId);
    if (!rt || !rt.turnOpen) return;
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[oaf-server] session chat stream error (sid=${sessionId}): ${message}`);
    if (rt.terminalEmitted) return;
    rt.terminalEmitted = true;
    const turnId = rt.turnId;
    await this.emitFrames(rt, [{ type: 'error', id: newEventId(), session_id: sessionId, error: message, replyId: turnId, turnId }]);
    await this.endTurn(rt);
  }

  // ── 队列与租约（AF ChatStreamController）──

  /**
   * 抢租约：拿到返回 token。排队期间立即发一帧 waiting、之后每 waitingInterval 再发；超时回 error 帧
   * 并落失败意图（刷新后 /status 能看到原因）。
   * @returns token，或 null（已自行收流）
   */
  async acquireTurnLease(rt, replyId, writer, {
    registerIntent = true,
    timeoutMs = (this.config.queueTimeoutSeconds ?? 120) * 1000,
    timeoutError = null,
    waitingFrames = true,
  } = {}) {
    const sessionId = rt.sessionId;
    // 每轮都先登记意图再抢锁：既覆盖「排队中刷新」，也顺手清掉上一轮遗留的 FAILED 行
    if (registerIntent) await this.intent.register(sessionId, replyId, TURN_INTENT_TTL_MS);
    let token = this.lease.tryAcquire(sessionId);
    const deadline = Date.now() + timeoutMs;
    let nextWaitingAt = Date.now();
    while (!token && Date.now() < deadline) {
      const now = Date.now();
      if (waitingFrames && now >= nextWaitingAt) {
        if (writer) writer.control(controlFrames.waiting(sessionId));
        nextWaitingAt = now + (this.config.waitingFrameIntervalSeconds ?? 15) * 1000;
      }
      // 排队态的停止登记：命中停止行即收流，turn 不起跑、零副作用
      if (this.stops.find(sessionId) === replyId) {
        this.stops.consume(sessionId, replyId);
        await this.intent.clear(sessionId, replyId);
        if (writer) {
          writer.control(controlFrames.cancelled(sessionId, 'user_stopped'));
          writer.end();
        }
        return null;
      }
      await this.lease.waitForRelease(sessionId, STOP_POLL_MS);
      token = this.lease.tryAcquire(sessionId);
    }
    if (!token) {
      const err = timeoutError ?? `turn_in_progress: session '${sessionId}' has an active turn and queue timeout reached`;
      if (registerIntent) await this.intent.fail(sessionId, replyId, err, TURN_INTENT_FAILED_TTL_MS);
      console.warn(`[oaf-server] turn_in_progress: sessionId=${sessionId}, waiting timeout`);
      if (writer) {
        writer.control(controlFrames.error(err, sessionId));
        writer.end();
      }
      return null;
    }
    // 停止请求落在「末次检查之后～本拍 tryAcquire 得手」的竞态窗口内：放下刚到手的租约，同样取消
    if (this.stops.find(sessionId) === replyId) {
      this.stops.consume(sessionId, replyId);
      this.lease.release(sessionId, token);
      await this.intent.clear(sessionId, replyId);
      if (writer) {
        writer.control(controlFrames.cancelled(sessionId, 'user_stopped'));
        writer.end();
      }
      return null;
    }
    return token;
  }

  /**
   * 起一轮 turn（chat / A2A 共用）：意图登记 → 抢租约 → ASKING 预检 → 建序列化状态机 → followup。
   * @returns {{ ok: boolean, rt: object, error?: string }}；!ok 时 writer 已收流
   */
  async startTurn({ sessionId, userId, text, fileIds = [], writer = null, externalPrefix = null }) {
    const rt = this.runtimeOf(sessionId);
    rt.userId = userId;
    rt.externalPrefix = externalPrefix;
    // 本轮 turn id 在排队前就确定（事件统一使用同一个信封 id）
    const replyId = randomUUID();
    const token = await this.acquireTurnLease(rt, replyId, writer);
    if (!token) return { ok: false, rt, error: 'queue_timeout_or_cancelled' };

    // ASKING 预检（issue #47/#48）：挂起会话不接受新 turn。放在抢到租约之后——与 confirm 恢复 turn 互斥
    if ((await this.pendingConfirmOf(sessionId).catch(() => null)) != null) {
      this.lease.release(sessionId, token);
      await this.intent.clear(sessionId, replyId);
      const err = `turn_pending_confirm: session '${sessionId}' is in ASKING state (waiting for tool approval); `
        + 'approve or deny the pending tool call before sending new messages';
      console.warn(`[oaf-server] reject new turn: session pending confirmation (sid=${sessionId})`);
      if (writer) {
        writer.control(controlFrames.error(err, sessionId));
        writer.end();
      }
      return { ok: false, rt, error: err };
    }

    rt.turnId = replyId;
    rt.leaseToken = token;
    rt.terminalEmitted = false;
    rt.stopRequested = false;
    rt.turnState = createTurnSerializer({
      sessionId,
      turnId: replyId,
      createdAtMs: Date.now(),
      summaryToolName: this.summaryToolName(),
    });
    if (writer) rt.writers.add(writer);
    rt.turnOpen = true;
    try {
      await this.store.upsertSessionUser(sessionId, userId);
      // beginTurn：seq 计数器从流顶端播种（必须在拿到租约之后）
      await this.eventStore.seedSeq(sessionId);
      const agent = await this.attachAgent(rt);
      // fileIds 注入（F1/F2）：图片 → attachment ImageBlock 内联；文档 → 工作区 uploads/ 物化
      const { injected, imageContent } = await this.materializeFiles(sessionId, userId, fileIds, await this.workspaceFor(sessionId));
      const mentions = injected.length ? `\n\n[已注入工作区文件: ${injected.join(', ')}]` : '';
      agent.followup(createUserMessage({
        content: [{ type: 'text', text: text + mentions }, ...imageContent],
        source: { kind: 'user' },
      }));
      return { ok: true, rt };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const errText = `turn_setup_failed: ${message}`;
      console.warn(`[oaf-server] turn setup failed, rolling back (sid=${sessionId}): ${message}`);
      await this.intent.fail(sessionId, replyId, errText, TURN_INTENT_FAILED_TTL_MS);
      rt.turnOpen = false;
      if (writer) {
        rt.writers.delete(writer);
        writer.control(controlFrames.error(errText, sessionId));
        writer.end();
      }
      this.lease.release(sessionId, token);
      rt.leaseToken = null;
      return { ok: false, rt, error: errText };
    }
  }

  async attachAgent(rt) {
    if (rt.agent) return rt.agent;
    const cwd = await this.workspaceFor(rt.sessionId);
    const persisted = await this.ctx.sessionPersistence.stat(rt.sessionId).catch(() => undefined);
    const model = this.config.systemModel || process.env.LLM_MODEL_ID;
    const agentOptions = model
      ? { provider: this.config.systemProvider || 'oaf-system', model }
      : undefined;
    const handle = persisted
      ? await this.ctx.agents.resume({ resumeSessionId: rt.sessionId, agentOptions })
      : await this.ctx.agents.create({ sessionId: rt.sessionId, meta: { cwd }, agentOptions });
    rt.handle = handle;
    rt.agent = handle.agent;
    return rt.agent;
  }

  async workspaceFor(sessionId) {
    const { mkdir } = await import('node:fs/promises');
    const path = await import('node:path');
    const os = await import('node:os');
    const root = process.env.AGENT_WORKSPACE_DIR ?? path.join(os.tmpdir(), 'oaf-dsh-workspaces');
    const dir = path.join(root, String(sessionId).replace(/[^\w.:-]/g, '_'));
    await mkdir(dir, { recursive: true });
    return dir;
  }

  // ── HITL 桥（C6，H1-H6）：pre-execute ask → approval/request 挂起 → /confirm 恢复 ──

  installHitlBridge() {
    const loader = () => this.ctx.oafLoader;
    const isAskTool = (name) => {
      const l = loader();
      if (!l) return false;
      if (l.permission.ask.has(name)) return true;
      for (const serverName of l.mcpServers) {
        const prefix = `mcp__${serverName}__`;
        if (name.startsWith(prefix) && l.permission.ask.has(name.slice(prefix.length))) return true;
      }
      return false;
    };
    const disposers = [
      // ask 规则：变更类工具经审批接缝（approval/request）挂起
      this.ctx.on('tools/pre-execute', async (exec, next) => {
        // 裸名别名透传的内层调用：审批已在裸名层完成（oaf-loader rawAliasBypass），放行一次
        if (this.uiProxyBypass.delete(exec.name) || loader()?.rawAliasBypass?.delete(exec.name)) return next();
        if (!isAskTool(exec.name)) return next();
        return { kind: 'ask', reason: '需要人工确认后执行' };
      }),

      // 审批应答者：permission_ask 落库 + 帧广播 + 挂起段收尾 + 等待 /confirm 恢复
      this.ctx.on('approval/request', async (req, next) => {
        const sessionId = String(req.agent?.id ?? '');
        const rt = this.runtimes.get(sessionId);
        if (!rt || !rt.turnState) return next();
        const callId = req.callId ? String(req.callId) : randomUUID();
        // 帧面/确认卡用注册全名（AF 契约：mcp__{server}__{tool}；只有摘要文案用裸名）
        const toolName = String(req.toolName ?? 'tool');
        const replyId = rt.turnId;
        // input 取本轮已登记的 tool/call 参数（前端确认卡重建用）
        const input = this.toolInputOf(rt, callId);
        // confirm_context 落库（AF CAS：session 唯一挂起行）
        await this.pool.query(
          `INSERT INTO confirm_context (session_id, tool_calls_json, reply_id)
           VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE tool_calls_json = VALUES(tool_calls_json), reply_id = VALUES(reply_id), consumed = 0, decision = ''`,
          [sessionId, JSON.stringify([{ tool_call_id: callId, name: toolName, input }]), replyId],
        ).catch(() => {});
        // 恢复段兜底摘要登记 + ASKING 态先置位（subscribe/状态面在此窗口可见挂起）
        rt.turnState.resumeSummaries.add(callId);
        rt.asking = true;
        // ask 段帧序（api-thread-spec/frame-mapping 契约 v2，4db16ba+）：
        // permission_ask → REQUEST_STOP → AGENT_RESULT → AGENT_END（挂起段以 AGENT_END 自然收尾）
        // AGENT_END 与正常收尾同款（AF 走同一个 agentEndPayload：带本段用量汇总与耗时）
        await this.emitFrames(rt, [
          { type: 'permission_ask', id: newEventId(), session_id: sessionId, tool_calls: [{ tool_call_id: callId, name: toolName, input }], reply_id: replyId, replyId: replyId, turnId: replyId },
          { type: 'REQUEST_STOP', id: newEventId(), session_id: sessionId, replyId: replyId, turnId: replyId },
          ...turnEndFrames(rt.turnState),
        ]);
        // 挂起段收尾：关流 + 清意图 + 放锁（confirm 恢复时重新抢锁，与其它 turn 互斥）
        await this.endTurn(rt);
        const decision = await new Promise((resolve) => {
          this.askPending.set(callId, { resolve: resolve, sessionId, toolName });
        });
        rt.asking = false;
        if (decision === 'denied') rt.turnState?.deniedCalls.add(callId);
        return decision === 'approved' ? 'allowed-once' : 'rejected';
      }),
    ];
    this.ctx.effect(() => () => disposers.forEach((d) => d()));
  }

  /** 本轮已登记的工具调用参数（tool/call 结算时登记；查不到给空对象）。 */
  toolInputOf(rt, callId) {
    const raw = rt.turnState?.toolArgs?.get(callId);
    if (raw === undefined) return {};
    try {
      const v = JSON.parse(raw);
      return typeof v === 'object' && v !== null ? v : {};
    } catch {
      return {};
    }
  }

  /**
   * 确认续段（AF ConfirmController）：登记意图 → 抢租约（10s，不发 waiting 帧；超时 error 帧）→
   * 新 turn 信封 → AGENT_START + USER_CONFIRM_RESULT（恢复段首个业务事件）→ 放行挂起的工具调用。
   * @returns token（null = 抢锁超时，writer 已收流）
   */
  async resumeTurn(rt, decision, writer) {
    const sessionId = rt.sessionId;
    const turnId = randomUUID();
    // 与 /threads/chat 同构：本轮 turn id 在抢锁前登记意图——跨副本 stop 在首个事件落库前也能解析 replyId
    const token = await this.acquireTurnLease(rt, turnId, writer, {
      timeoutMs: CONFIRM_ACQUIRE_WAIT_MS,
      timeoutError: `turn_in_progress: session '${sessionId}' has an active turn`,
      waitingFrames: false,
    });
    if (!token) return null;
    const prev = rt.turnState;
    rt.turnId = turnId;
    rt.leaseToken = token;
    rt.turnOpen = true;
    rt.terminalEmitted = false;
    rt.stopRequested = false;
    rt.turnState = createTurnSerializer({
      sessionId,
      turnId,
      createdAtMs: Date.now(),
      summaryToolName: this.summaryToolName(),
    });
    // 恢复段沿用挂起前的调用台账：工具结果帧取名、兜底摘要去重、拒绝态都靠它
    if (prev) {
      Object.assign(rt.turnState, {
        resumeSummaries: prev.resumeSummaries,
        deniedCalls: prev.deniedCalls,
        toolNames: prev.toolNames,
        toolArgs: prev.toolArgs,
        endedToolCalls: prev.endedToolCalls,
        summarizedCalls: prev.summarizedCalls,
      });
    }
    if (writer) rt.writers.add(writer);
    await this.eventStore.seedSeq(sessionId);
    await this.emitFrames(rt, [
      { type: 'AGENT_START', id: newEventId(), session_id: sessionId, created_at: Date.now(), replyId: rt.turnState.startReplyId, turnId },
      { type: 'USER_CONFIRM_RESULT', id: newEventId(), session_id: sessionId, confirmed: decision === 'approved', replyId: turnId, turnId },
    ]);
    this.resolveAsk(sessionId, decision);
    return token;
  }

  /** confirm_context 消费（CAS）：返回 {ok, row} 或 {error, status}。 */
  async consumeConfirm(sessionId, results) {
    const [rows] = await this.pool.query(
      'SELECT session_id, tool_calls_json, reply_id, consumed FROM confirm_context WHERE session_id = ?',
      [sessionId],
    );
    const row = rows[0];
    if (!row || Number(row.consumed) === 1) {
      return row
        ? { error: 'confirm_already_consumed', status: 409 }
        : { error: 'confirm_context_not_found', status: 404 };
    }
    const calls = JSON.parse(row.tool_calls_json ?? '[]');
    for (const r of results ?? []) {
      if (!calls.some((c) => c.tool_call_id === r.tool_call_id)) {
        return { error: 'confirm_context_not_found', status: 404 };
      }
    }
    const decision = (results ?? []).some((r) => r.confirmed) ? 'approved' : 'denied';
    const [upd] = await this.pool.query(
      'UPDATE confirm_context SET consumed = 1, decision = ? WHERE session_id = ? AND consumed = 0',
      [decision, sessionId],
    );
    if (upd.affectedRows === 0) return { error: 'confirm_already_consumed', status: 409 };
    return { ok: true, row, decision };
  }

  /** 恢复挂起的审批应答。 */
  resolveAsk(sessionId, decision) {
    for (const [callId, pending] of this.askPending) {
      if (pending.sessionId === sessionId) {
        this.askPending.delete(callId);
        pending.resolve(decision);
      }
    }
  }

  // ── history 构建（从 dsh 会话事件日志派生，设计 §4.3 事件溯源）──

  async buildHistory(sessionId) {
    let events = [];
    try {
      const handle = await this.ctx.sessionPersistence.open(sessionId, 'read');
      try {
        const { events: evts } = await handle.read(0);
        events = evts;
      } finally {
        await handle.close().catch(() => {});
      }
    } catch {
      events = [];
    }
    const messages = [];
    let pendingCalls = [];
    const callResultIndex = new Map();
    for (const event of events) {
      const d = event.data ?? {};
      if (event.type === 'user/message') {
        const text = textOfBlocks(d.content);
        // 过滤 dsh 合成的运行时上下文快照（非真实用户消息）
        if (text.startsWith('Current runtime context') || text.includes('Current DSH file policy')) continue;
        messages.push({ role: 'user', content: text });
      } else if (event.type === 'tool/call') {
        pendingCalls.push({ id: d.callId, name: d.name, argsRaw: String(d.arguments ?? '') });
      } else if (event.type === 'tool/result') {
        const callId = d.message?.toolCallId;
        callResultIndex.set(callId, d);
      } else if (event.type === 'assistant/message') {
        const toolCalls = pendingCalls.map((c) => {
          const r = callResultIndex.get(c.id);
          let args = {};
          try { args = JSON.parse(c.argsRaw || '{}'); } catch { /* 容错 */ }
          const outputText = r ? textOfBlocks(r.message?.content) : '';
          // 拒绝态：审批拒绝（dsh 文案 "the user rejected tool"）或运行时降级拒绝（"已拒绝"）
          const denied = r?.message?.isError === true && (outputText.includes('the user rejected tool') || outputText.includes('已拒绝'));
          return { id: c.id, name: c.name, arguments: args, state: r ? (denied ? 'denied' : (r.message?.isError ? 'error' : 'success')) : 'running', output: outputText };
        });
        pendingCalls = [];
        messages.push({ role: 'agent', content: textOfBlocks(d.message?.content), ...(toolCalls.length ? { tool_calls: toolCalls } : {}) });
      }
    }
    if (pendingCalls.length) {
      for (const c of pendingCalls) {
        const r = callResultIndex.get(c.id);
        let args = {};
        try { args = JSON.parse(c.argsRaw || '{}'); } catch { /* 容错 */ }
        const outputText = r ? textOfBlocks(r.message?.content) : '';
        const denied = r?.isError && (outputText.includes('the user rejected tool') || outputText.includes('已拒绝'));
        messages.push({
          role: 'agent', content: '',
          tool_calls: [{ id: c.id, name: c.name, arguments: args, state: r ? (denied ? 'denied' : (r.message?.isError ? 'error' : 'success')) : 'running', output: outputText }],
        });
      }
    }
    return messages;
  }

  async pendingConfirmOf(sessionId) {
    const [rows] = await this.pool.query(
      'SELECT tool_calls_json, reply_id, created_at, consumed, decision FROM confirm_context WHERE session_id = ?',
      [sessionId],
    );
    const row = rows[0];
    if (!row || Number(row.consumed) === 1) return null;
    let calls = [];
    try { calls = JSON.parse(row.tool_calls_json ?? '[]'); } catch { /* 容错 */ }
    return {
      reply_id: row.reply_id ?? '',
      tools: calls.map((c) => ({ tool_call_id: c.tool_call_id, name: c.name, input: c.input ?? {} })),
      created_at: row.created_at,
      source: 'agent_state',
    };
  }

  async filesOf(sessionId) {
    const [rows] = await this.pool.query(
      "SELECT id, file_name, mime_type, size FROM file_asset WHERE session_id = ? AND origin = 'generated' ORDER BY created_at ASC",
      [sessionId],
    );
    return rows.map((r) => ({ file_id: r.id, file_name: r.file_name, mime_type: r.mime_type, size: Number(r.size) }));
  }

  // ── 路由 ──

  mountRoutes(web) {
    // 统一分发：URI 含 ; 被拒（Spring 防火墙，不进任何 handler）；handler 抛错走统一错误信封
    const register = (route) => this.ctx.effect(() => web.register({
      ...route,
      handler: (req, res) => this.dispatch(route.handler, req, res),
    }));

    register({ kind: 'exact', path: '/health', handler: (req, res) => this.handleHealth(req, res) });
    // GET / = 服务信息（AF InfoController）；POST / = A2A JSON-RPC（endpoints.jsonrpc = '/'）
    register({
      kind: 'exact',
      path: '/',
      handler: (req, res) => (req.method === 'POST' ? this.handleA2A(req, res) : this.handleRoot(req, res)),
    });
    register({ kind: 'exact', path: '/metadata', handler: (req, res) => this.handleMetadata(req, res) });
    register({ kind: 'exact', path: '/system-prompt', handler: (req, res) => this.handleSystemPrompt(req, res) });
    register({ kind: 'exact', path: '/.well-known/agent-card.json', handler: (req, res) => this.handleAgentCard(req, res) });
    register({ kind: 'exact', path: '/tools', handler: (req, res) => this.handleTools(req, res) });
    register({ kind: 'exact', path: '/mcp', handler: (req, res) => sendJson(res, 200, this.mcpSummaries()) });
    register({ kind: 'exact', path: '/skills', handler: (req, res) => sendJson(res, 200, this.ctx.oafLoader?.skills ?? []) });

    // 唯一对话入口
    register({ kind: 'exact', path: '/threads/chat', handler: (req, res) => this.handleChat(req, res) });

    // /threads/{sid}/** 与 /threads 列表
    register({ kind: 'prefix', path: '/threads', handler: (req, res) => this.handleThreads(req, res) });

    register({ kind: 'exact', path: '/files/upload', handler: (req, res) => this.handleFileUpload(req, res) });
    register({ kind: 'prefix', path: '/files', handler: (req, res) => this.handleFileDownload(req, res) });

    // MCP Apps：卡片工具代理（H8 ask 拦截 / M4 app_only 经代理可调）+ 资源占位
    register({ kind: 'prefix', path: '/mcp', handler: (req, res) => this.handleMcpProxy(req, res) });

    // 未匹配路径：AF NoResourceFoundException 的 404 信封
    this.ctx.effect(() => web.registerFallback((req, res) => {
      if (requestPath(req).includes(';')) return sendSpringNotFound(res, requestPath(req));
      sendNotFound(res, requestPath(req));
    }));
  }

  async dispatch(handler, req, res) {
    try {
      if (requestPath(req).includes(';')) return sendSpringNotFound(res, requestPath(req));
      await handler(req, res);
    } catch (err) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      sendHttpError(res, err);
    }
  }

  // ── 元数据（AF InfoController / HealthController / AgentCardController）──

  /** Agent Protocol（远程子 agent 服务端）状态词表——/metadata 与 agent-card 同源；未装配的协议按关闭态透出。 */
  agentProtocolStatus() {
    return { enabled: false, streaming: false, hitl: false, task_store: '' };
  }

  /** endpoints 广告词表：经代理访问（有外部前缀）时逐项加前缀，直连时保持根路径。 */
  endpointsMap(prefix) {
    const paths = {
      agent_card: '/.well-known/agent-card.json',
      jsonrpc: '/',
      threads: '/threads',
      health: '/health',
      debug: '/debug',
      metadata: '/metadata',
    };
    if (prefix == null) return paths;
    return Object.fromEntries(Object.entries(paths).map(([key, path]) => [key, prefix + path]));
  }

  /** A2A 通道 HITL 限制声明（AF AgentCardNotes.A2A_CHANNEL_LIMITATION），拼在卡片描述之后。 */
  static A2A_CHANNEL_LIMITATION = '【A2A 通道限制】message/send 不支持需人工确认（ask）的变更类工具'
    + '（publish_service/update_service_env/republish_service/unpublish_service/delete_service）：'
    + '调用会挂起且无法经 A2A 批准，同会话后续请求也会失败。'
    + '变更类操作请使用平台 HTTP 链路：POST /threads/chat + POST /threads/{sessionId}/confirm-stream。';

  handleHealth(req, res) {
    const loader = this.ctx.oafLoader;
    sendJson(res, 200, {
      status: 'healthy',
      agent: this.loaderAgentName(),
      version: loader?.frontmatter?.version || this.config.version,
      slug: loader?.slug || this.config.slug,
      engine: this.config.engine,
      llm_configured: Boolean(process.env.LLM_API_KEY && process.env.LLM_MODEL_ID && process.env.LLM_BASE_URL),
      tenant_prefix: loader?.slug || this.config.slug,
    });
  }

  handleRoot(req, res) {
    const loader = this.ctx.oafLoader;
    const headers = req.headers;
    const prefix = forwardedPrefix(headers);
    const body = {
      agent: this.loaderAgentName(),
      slug: loader?.slug || this.config.slug,
      version: loader?.frontmatter?.version || this.config.version,
      description: loader?.frontmatter?.description || this.config.description,
      protocols: {
        a2a: '1.0.0',
        a2ui: 'v0.8',
        oaf: 'v0.8.0',
        agent_protocol: this.agentProtocolStatus(),
      },
      oaf: {
        tools: loader?.frontmatter?.tools ?? [],
        skills: (loader?.frontmatter?.skills ?? []).length,
        mcp: loader?.mcpServers?.length ?? 0,
        sub_agents: (loader?.frontmatter?.subAgents ?? []).length,
      },
      endpoints: this.endpointsMap(prefix),
    };
    // additive 字段：仅经代理访问时存在，直连响应体逐字节不变
    if (prefix != null) body.base_url = externalBase(headers);
    body.engine = this.config.engine;
    sendJson(res, 200, body);
  }

  handleMetadata(req, res) {
    const loader = this.ctx.oafLoader;
    const headers = req.headers;
    const includeDetails = new URL(req.url, 'http://x').searchParams.get('includeDetails') === 'true';
    const body = {
      name: this.loaderAgentName(),
      slug: loader?.slug || this.config.slug,
      version: loader?.frontmatter?.version || this.config.version,
      description: loader?.frontmatter?.description || this.config.description,
      skills: (loader?.frontmatter?.skills ?? []).map((skill) => ({
        name: skill?.name,
        description: skill?.description ?? '',
      })),
      mcp: this.mcpSummaries(),
      protocols: { a2a: '1.0.0', a2ui: 'v0.8', oaf: 'v0.8.0' },
      agent_protocol: this.agentProtocolStatus(),
      a2a_job: { enabled: false },
    };
    if (includeDetails) {
      body.tools = loader?.frontmatter?.tools ?? [];
      body.subAgents = loader?.frontmatter?.subAgents ?? [];
      body.model = { provider: 'openai', name: '', embedding: '' };
      body.endpoints = this.endpointsMap(forwardedPrefix(headers));
      const base = externalBase(headers);
      if (base != null) body.base_url = base;
    }
    sendJson(res, 200, body);
  }

  handleSystemPrompt(req, res) {
    const loader = this.ctx.oafLoader;
    const base = loader?.promptText ?? '';
    sendJson(res, 200, { system_prompt: base, base_prompt: base });
  }

  handleAgentCard(req, res) {
    const loader = this.ctx.oafLoader;
    const headers = req.headers;
    const description = loader?.frontmatter?.description || this.config.description;
    const skills = (loader?.skills ?? []).map((skill) => ({
      id: skill.name,
      name: skill.name,
      description: skill.description,
      inputModes: ['text'],
      outputModes: ['text', 'text/plain'],
    }));
    // 对外可达地址：经代理（带 X-Forwarded-Prefix）时填外部基址；直连保持空串
    const base = externalBase(headers);
    sendJson(res, 200, {
      name: this.loaderAgentName(),
      description: description
        ? `${description} ${OafServerService.A2A_CHANNEL_LIMITATION}`
        : OafServerService.A2A_CHANNEL_LIMITATION,
      url: base == null ? '' : `${base}/`,
      version: loader?.frontmatter?.version || this.config.version,
      provider: { organization: loader?.frontmatter?.vendorKey ?? 'agentmanager' },
      capabilities: { streaming: true, pushNotifications: false, stateTransitionHistory: true },
      defaultInputModes: ['text', 'text/plain'],
      defaultOutputModes: ['text', 'text/plain', 'a2ui/v0.8'],
      skills: skills.length > 0 ? skills : [{
        id: 'default',
        name: 'General',
        description,
        tags: loader?.frontmatter?.tags ?? [],
        inputModes: ['text'],
        outputModes: ['text', 'text/plain', 'a2ui/v0.8'],
      }],
      extensions: [{
        params: {
          acceptsInlineCatalogs: true,
          supportedCatalogIds: ['https://a2ui.org/specification/v0_8/standard_catalog_definition.json'],
        },
        uri: 'https://a2ui.org/a2a-extension/a2ui/v0.8',
      }],
      agent_protocol: this.agentProtocolStatus(),
      securitySchemes: { bearer: { scheme: 'bearer', description: 'Bearer token authentication' } },
    });
  }

  /** 注册表里的工具名（工具服务未就绪时为空）。 */
  registryToolNames() {
    try {
      return (this.ctx.tools.schemas() ?? []).map((s) => s.name);
    } catch {
      return [];
    }
  }

  /** MCP server 摘要（AF McpManager.getMcpSummaries；/mcp 与 /metadata 共用）。 */
  mcpSummaries() {
    const registryNames = this.registryToolNames();
    const out = [];
    for (const [serverName, meta] of this.ctx.oafLoader?.mcpMeta ?? []) {
      const toolCount = registryNames.filter((n) => n.startsWith(`mcp__${serverName}__`)).length;
      out.push({
        server: serverName,
        vendor: meta.vendor,
        connection_type: String(meta.connectionType).toLowerCase(),
        url: meta.url,
        tool_count: toolCount,
        has_ui: Object.keys(meta.uiMap).length > 0,
      });
    }
    return out;
  }

  handleTools(req, res) {
    const includeInternal = new URL(req.url, 'http://x').searchParams.get('includeInternal') === 'true';
    const loader = this.ctx.oafLoader;
    const registryNames = this.registryToolNames();
    const visible = loader?.mcpToolView(registryNames) ?? []; // appOnly 工具保留在 /tools 列表并携带标记（仅对 LLM 隐藏）
    const declared = loader?.frontmatter?.tools ?? null;
    const INTERNAL_TOOLS = ['echo', 'get_current_time', 'present_file', 'present_url'];
    const internal = INTERNAL_TOOLS.filter((n) => registryNames.includes(n))
      .map((n) => ({ name: n, category: 'internal', source: 'builtin', declared: Array.isArray(declared) ? declared.includes(n) : false }));
    const body = {
      tools: visible.map(({ qualifiedName, ...rest }) => rest),
      totalCount: visible.length,
      mcpCount: visible.filter((t) => !t.appOnly).length,
      internalCount: includeInternal ? internal.length : 0,
    };
    if (includeInternal) {
      body.tools = [...body.tools, ...internal];
      body.internalCount = internal.length;
      body.sdkInternal = registryNames
        .filter((n) => !n.startsWith('mcp__') && !INTERNAL_TOOLS.includes(n))
        .map((n) => ({ name: n, category: 'sdk', source: 'sdk' }));
      body.sdkInternalCount = body.sdkInternal.length;
    }
    sendJson(res, 200, body);
  }

  /** /threads 与 /threads/{sid}[/<action>] 的分发（AF ThreadController / SessionStreamController / ConfirmController）。 */
  async handleThreads(req, res) {
    const query = new URL(req.url, 'http://x').searchParams;
    const sub = requestPath(req).replace(/^\/threads\/?/, '');
    const [sidRaw, action, ...rest] = sub.split('/');
    if (!sidRaw) {
      // /threads 列表：网关 Header 优先 > 请求参数；两者都没有 = 全量
      const rawUserId = headerUserId(req) ?? query.get('userId');
      const userId = isJavaBlank(rawUserId) ? '' : normalizeRequester(rawUserId);
      return sendJson(res, 200, await this.store.listSessions(userId));
    }
    if (rest.length > 0) return sendNotFound(res, requestPath(req));
    const sessionId = pathSessionId(sidRaw);
    const method = req.method;
    if (action === 'subscribe' && method === 'GET') return this.handleSubscribe(req, res, sessionId);
    if (action === 'status' && method === 'GET') return this.handleStatus(req, res, sessionId);
    if (action === 'history' && method === 'GET') return this.handleHistory(req, res, sessionId);
    if (action === 'llm-calls' && method === 'GET') return this.handleLlmCalls(req, res, sessionId);
    if (action === 'stop' && method === 'POST') return this.handleStop(req, res, sessionId);
    if (action === 'confirm' && method === 'POST') return this.handleConfirmSync(req, res, sessionId);
    if (action === 'confirm-stream' && method === 'POST') return this.handleConfirmStream(req, res, sessionId);
    if (!action && method === 'PATCH') return this.handlePatchThread(req, res, sessionId);
    if (!action && method === 'GET') return this.handleThreadDetail(req, res, sessionId);
    if (!action && method === 'DELETE') return this.handleDeleteThread(req, res, sessionId);
    return sendNotFound(res, requestPath(req));
  }

  /** chat 入口的前置拒绝：HTTP 200 + text/event-stream，流内只有一帧 error（AF errorSSE）。 */
  chatError(res, sessionId, message) {
    const writer = SseWriter.open(res, 0);
    writer.control(controlFrames.error(message, sessionId));
    writer.end();
  }

  /** POST /threads/chat —— 单次流 SSE（AF ChatStreamController.chat）。 */
  async handleChat(req, res) {
    let body;
    try {
      body = await readJson(req);
    } catch (err) {
      return sendHttpError(res, err);
    }
    // sessionId 在请求体中，可选：不传则自动生成 UUID。生成提前到入口校验之前——前置 error 帧也带 session_id
    const isNewSession = isJavaBlank(body.sessionId);
    const sessionId = pathSessionId(isNewSession ? randomUUID() : String(body.sessionId));

    const message = typeof body.message === 'string' ? body.message : '';
    const fileIds = Array.isArray(body.fileIds) ? body.fileIds : [];
    if (isJavaBlank(message) && fileIds.length === 0) {
      return this.chatError(res, sessionId, 'message or fileIds is required');
    }

    // 网关 Header 优先 > 请求体 userId > 默认 debug-user
    const rawUserId = headerUserId(req) ?? (isJavaBlank(body.userId) ? null : String(body.userId));
    const userId = normalizeRequester(rawUserId);
    console.info(`[chat] start: sessionId=${sessionId}, userId=${userId}, isNew=${isNewSession}, messageLen=${message.length}, fileCount=${fileIds.length}`);

    // 会话模型切换：未知/禁用模型 → 拒绝（不改变会话既有绑定）
    if (body.model != null) {
      const requested = String(body.model).trim();
      if (!['', 'system', process.env.LLM_MODEL_ID].includes(requested)) {
        return this.chatError(res, sessionId, `unknown_model: ${requested}`);
      }
    }

    // 归属校验（issue #158 防夺主）：已存在的会话只允许归属用户继续对话；无映射行（新会话/存量）放行。
    // chat 的请求者 = 上面解析出的 userId（头 > 请求体）——请求体 userId 在本端点同样构成归属主张
    if (!isNewSession && !(await ownedBy(this.ownerStore, sessionId, userId))) {
      console.info(`[chat] reject foreign session: sessionId=${sessionId}, userId=${userId}`);
      return this.chatError(res, sessionId, `thread_not_found: session '${sessionId}' not found`);
    }

    // 记录会话-用户映射
    await this.store.upsertSessionUser(sessionId, userId);

    const writer = SseWriter.open(res, this.heartbeatMs);
    const rt = this.runtimeOf(sessionId);
    req.on('close', () => {
      writer.detach();
      rt.writers.delete(writer);
    });
    // 新会话的首帧 session_created：在订阅线程同步写出，不受后续排队影响
    if (isNewSession) writer.control(controlFrames.sessionCreated(sessionId));

    // 对外前缀（subpath-routing-design §3.1）：入口解析一次，随行到 file_ready 的合成点
    const externalPrefix = forwardedPrefix(req.headers);
    void this.startTurn({ sessionId, userId, text: message, fileIds, writer, externalPrefix });
  }

  /** fileIds → 工作区物化（AF UploadWorkspaceInjector 语义的本地档）。 */
  async materializeFiles(sessionId, userId, fileIds, workspaceDir) {
    if (!fileIds?.length) return { injected: [], imageContent: [] };
    const { copyFileSync, mkdirSync, readFileSync } = await import('node:fs');
    const path = await import('node:path');
    const injected = [];
    const imageContent = [];
    const destDir = path.join(workspaceDir, 'uploads');
    mkdirSync(destDir, { recursive: true });
    const root = process.env.OAF_FILES_DIR ?? '/tmp/oaf-dsh-files';
    for (const fileId of fileIds) {
      const [rows] = await this.pool.query('SELECT file_name, mime_type, storage_type, storage_key FROM file_asset WHERE id = ?', [String(fileId)]);
      const row = rows[0];
      if (!row || row.storage_type !== 'local') continue;
      const bytes = readFileSync(path.join(root, row.storage_key));
      if (/^image\//.test(row.mime_type)) {
        // F2：图片走 attachment 管线（ImageBlock → 请求投影 image_url/data URL）
        try {
          const refs = await admitEncodedImages(this.ctx.attachments, [{
            data: bytes.toString('base64'), mediaType: row.mime_type, name: row.file_name,
          }]);
          for (const ref of refs) imageContent.push({ type: 'image', attachment: ref });
          continue;
        } catch (err) {
          console.error('[oaf-server] 图片 admission 失败，回落文本注入:', err?.message ?? err);
        }
      }
      copyFileSync(path.join(root, row.storage_key), path.join(destDir, row.file_name));
      injected.push(`uploads/${row.file_name}`);
    }
    return { injected, imageContent };
  }

  /** GET /threads/{sid}/subscribe —— 重连续传（AF SessionEventTailer.tail：回放 + 游标追赶 + 终态收流）。 */
  async handleSubscribe(req, res, sessionId) {
    // 归属校验（issue #158）：非归属 404（错误先于任何 SSE 帧写出；AF 走 ResponseStatusException → request_rejected）
    if (!(await this.ownedBy(sessionId, req))) {
      throw requestRejected(404, `Session '${sessionId}' not found`);
    }
    const query = new URL(req.url, 'http://x').searchParams;
    const afterSeqRaw = query.get('afterSeq');
    const afterSeq = afterSeqRaw == null ? 0 : Number(afterSeqRaw);
    if (!Number.isInteger(afterSeq)) throw badRequest(`afterSeq 参数不合法: ${afterSeqRaw}`);
    const replyId = query.get('replyId');
    const ac = new AbortController();
    req.on('close', () => ac.abort());
    const reason = await tailStream({
      store: this.eventStore,
      leaseHeld: (sid) => this.lease.isHeld(sid),
      probe: (sid) => this.probe(sid),
      findIntent: (sid) => this.intent.find(sid),
      openWriter: () => SseWriter.open(res, this.heartbeatMs),
      signal: ac.signal,
      sessionId,
      replyId,
      afterSeq,
      heartbeatMs: this.heartbeatMs,
    });
    this.trace('subscribe', sessionId, `closed reason=${reason} afterSeq=${afterSeq}`);
  }

  /** GET /threads/{sid}/status —— turn 状态（刷新恢复用；AF SessionStreamController.status 六态）。 */
  async handleStatus(req, res, sessionId) {
    if (!(await this.ownedBy(sessionId, req))) throw threadNotFound(sessionId);
    const pendingConfirm = await this.pendingConfirmOf(sessionId).catch(() => null);
    // 排队中的 turn 尚未产生任何事件：意图行把本轮 turn id 提前暴露出来，刷新后才能按它续传
    const intent = await this.intent.find(sessionId);
    // 必须用 strict 版：读不到时 503，而不是一个 latest_event_seq: 0 的成功响应
    //（前端会拿它把游标重置为 0，Redis 一恢复就是整场会话重放）
    let latestEvent;
    try {
      latestEvent = await this.eventStore.findLatestStrict(sessionId);
    } catch (err) {
      console.warn(`status: session_event store unavailable for ${sessionId}: ${err?.message ?? err}`);
      return sendJson(res, 503, {
        error: 'event_store_unavailable',
        message: 'Session event store is temporarily unavailable',
      });
    }
    const leaseHeld = this.lease.isHeld(sessionId);
    const { state, replyId, error } = deriveStatus({ pendingConfirm, intent, latestEvent, leaseHeld });

    let stopping = false;
    if (state === 'working') {
      const stopReplyId = this.stops.find(sessionId);
      if (stopReplyId != null) {
        const activeEventReplyId = leaseHeld && latestEvent != null && !isTerminalType(latestEvent.type)
          && latestEvent.replyId != null
          ? latestEvent.replyId
          : '';
        stopping = (replyId !== '' && replyId === stopReplyId)
          || (activeEventReplyId !== '' && activeEventReplyId === stopReplyId);
      }
    }
    sendJson(res, 200, {
      session_id: sessionId,
      state,
      stopping,
      latest_event_seq: latestEvent != null ? latestEvent.seq : 0,
      reply_id: replyId,
      pending_confirm: pendingConfirm != null ? pendingConfirm : '',
      error,
    });
  }

  /** POST /threads/{sid}/stop —— 协作式中断当前 turn（AF TurnStopService.request 的裁决序）。 */
  async handleStop(req, res, sessionId) {
    if (!(await this.ownedBy(sessionId, req))) throw threadNotFound(sessionId);
    // 停止能力未装配（fail-closed：不谎称已停止）
    if (!this.config.turnStopEnabled) {
      return sendJson(res, 503, {
        error: 'turn_stop_unavailable',
        message: 'Turn stop is not enabled on this deployment',
      });
    }
    // ① HITL 挂起：不是运行中的 turn（拒绝确认走 confirm 通道）
    if ((await this.pendingConfirmOf(sessionId).catch(() => null)) != null) {
      return sendJson(res, 409, {
        error: 'turn_waiting_confirm',
        message: 'Session is waiting for tool approval; deny the pending confirmation instead of stopping',
      });
    }
    let target = null;
    if (this.lease.isHeld(sessionId)) {
      // ② 执行中：用最新非终态事件的 replyId 定位本轮 turn
      const latest = await this.eventStore.findLatestStrict(sessionId).catch(() => null);
      if (latest != null && !isTerminalType(latest.type) && latest.replyId) target = latest.replyId;
      // ③ 租约在但事件还没产出：意图行在租约到手后保留到终态，正是为此窗口兜底
      if (target == null) {
        const intent = await this.intent.find(sessionId);
        if (intent != null && !intent.failed && intent.replyId) target = intent.replyId;
      }
      if (target == null) {
        return sendJson(res, 409, {
          error: 'turn_not_ready',
          message: 'Turn is starting but has not produced any event yet; retry shortly',
          retryable: true,
        });
      }
    } else {
      // ④ 无租约：排队 turn 还没有 session_event，用意图行 replyId
      const intent = await this.intent.find(sessionId);
      if (intent != null && !intent.failed && intent.replyId) target = intent.replyId;
      if (target == null) {
        return sendJson(res, 404, {
          error: 'nothing_to_stop',
          message: `Session '${sessionId}' has no running turn`,
        });
      }
    }
    this.stops.request(sessionId, target);
    console.info(`[turn-stop] requested: sid=${sessionId}, rid=${target}`);
    sendJson(res, 202, { session_id: sessionId, reply_id: target, state: 'stopping' });
  }

  /** GET /threads/{sid}/history —— 历史消息 + 待确认卡片 + 产出文件。 */
  async handleHistory(req, res, sessionId) {
    if (!(await this.ownedBy(sessionId, req))) throw threadNotFound(sessionId);
    const messages = await this.buildHistory(sessionId);
    const pendingConfirm = await this.pendingConfirmOf(sessionId).catch(() => null);
    const files = await this.filesOf(sessionId).catch(() => []);
    sendJson(res, 200, {
      session_id: sessionId,
      pendingConfirm: pendingConfirm ?? null,
      files,
      hasMore: false,
      nextBeforeId: null,
      context: [],
      messages,
    });
  }

  /** GET /threads/{sid} —— 会话元信息 + 历史首页 + pendingConfirm + 产出文件。 */
  async handleThreadDetail(req, res, sessionId) {
    if (!(await this.ownedBy(sessionId, req))) throw threadNotFound(sessionId);
    const row = await this.store.getSessionUser(sessionId).catch(() => undefined);
    const messages = await this.buildHistory(sessionId);
    const pendingConfirm = await this.pendingConfirmOf(sessionId).catch(() => null);
    const files = await this.filesOf(sessionId).catch(() => []);
    sendJson(res, 200, {
      session_id: sessionId,
      user_id: row?.user_id ?? null,
      model: row?.model ?? '',
      updated_at: row ? formatUtcDateTime(row.updated_at) : '',
      pendingConfirm: pendingConfirm ?? null,
      files,
      hasMore: false,
      nextBeforeId: null,
      context: [],
      messages,
    });
  }

  /** DELETE /threads/{sid} —— 级联清理（Redis 事件流按本实例前缀删，MySQL 行两实例共享）。 */
  async handleDeleteThread(req, res, sessionId) {
    if (!(await this.ownedBy(sessionId, req))) throw threadNotFound(sessionId);
    const rt = this.runtimes.get(sessionId);
    if (rt?.handle) await rt.handle.dispose().catch(() => {});
    this.runtimes.delete(sessionId);
    let affected = await this.store.deleteSession(sessionId).catch((err) => {
      console.error('[oaf-server] deleteSession failed:', err);
      return 0;
    });
    const eventKeys = await this.eventStore.deleteSession(sessionId);
    if (eventKeys >= 0) affected += eventKeys;
    affected += 1; // confirm_context 行（AF 同款近似计数）
    sendJson(res, 200, { session_id: sessionId, deleted: true, rows_affected: affected });
  }

  /** PATCH /threads/{sid} —— title（重命名）与 model（会话模型切换）。 */
  async handlePatchThread(req, res, sessionId) {
    if (!(await this.ownedBy(sessionId, req))) throw threadNotFound(sessionId);
    let body;
    try {
      body = await readJson(req);
    } catch (err) {
      return sendHttpError(res, err);
    }
    const rt = this.runtimes.get(sessionId);
    if (body.title != null && !isJavaBlank(body.title)) {
      await this.store.renameSession(sessionId, String(body.title).slice(0, 255), 'manual');
      if (rt) rt.manualTitle = true;
    }
    let appliedModel;
    if (body.model != null) {
      const modelId = String(body.model).trim();
      if (!['', 'system', process.env.LLM_MODEL_ID].includes(modelId)) {
        return sendJson(res, 400, { error: 'unknown_model', message: `unknown_model: ${modelId}` });
      }
      appliedModel = ['', 'system'].includes(modelId) ? '' : modelId;
      if (appliedModel === process.env.LLM_MODEL_ID) appliedModel = '';
      await this.pool.query('UPDATE session_user SET model = ? WHERE session_id = ?', [appliedModel, sessionId]);
    } else {
      appliedModel = (await this.store.getSessionUser(sessionId).catch(() => undefined))?.model;
    }
    sendJson(res, 200, {
      session_id: sessionId,
      title: body.title != null ? body.title : '',
      model: appliedModel != null ? appliedModel : '',
    });
  }

  /** GET /threads/{sid}/llm-calls —— LLM 调用记录。 */
  async handleLlmCalls(req, res, sessionId) {
    if (!(await this.ownedBy(sessionId, req))) throw threadNotFound(sessionId);
    const [rows] = await this.pool.query(
      'SELECT call_id, model, request_json, response_json, created_ms FROM llm_call WHERE session_id = ? ORDER BY id ASC LIMIT 500',
      [sessionId],
    );
    sendJson(res, 200, {
      session_id: sessionId,
      calls: rows.map((r) => ({
        call_id: r.call_id,
        timestamp: Number(r.created_ms ?? 0),
        request: safeParse(r.request_json),
        response: safeParse(r.response_json),
      })),
    });
  }

  /** JSON 响应（Content-Type: application/json，AF 同款不带 charset）与请求体读取（迁自 http.js 的薄转发）。 */
  json(res, code, body) {
    sendJson(res, code, body);
  }

  readBody(req, limitBytes) {
    return readBody(req, limitBytes);
  }

  // ── HITL 确认双端点（AF ConfirmController）──

  /** 挂起不在本副本存活（实例重启后残留的 confirm_context 行）：无法恢复执行，按上下文失效处理。 */
  static CONFIRM_CONTEXT_EXPIRED = 'confirm_context_not_found: Session not found or confirm context expired';

  /** POST /threads/{sid}/confirm —— 同步确认：等 turn 收敛，返回最终回复。 */
  async handleConfirmSync(req, res, sessionId) {
    if (!(await this.ownedBy(sessionId, req))) throw threadNotFound(sessionId);
    let body;
    try {
      body = await readJson(req);
    } catch (err) {
      return sendHttpError(res, err);
    }
    const verdict = await this.consumeConfirm(sessionId, body.results);
    if (verdict.error) return sendJson(res, verdict.status, { error: verdict.error });
    const rt = this.runtimeOf(sessionId);
    if (!rt.asking) {
      return sendJson(res, 404, { error: 'confirm_context_not_found', message: OafServerService.CONFIRM_CONTEXT_EXPIRED });
    }
    const token = await this.resumeTurn(rt, verdict.decision, null);
    if (!token) {
      return sendJson(res, 409, {
        error: 'conflict',
        message: `turn_in_progress: session '${sessionId}' has an active turn`,
      });
    }
    // 同步确认：等 turn 收敛，返回最终回复
    const deadline = Date.now() + 120_000;
    while (rt.turnOpen && Date.now() < deadline) await sleep(300);
    sendJson(res, 200, { response: rt.lastAssistantText ?? '', thread_id: sessionId });
  }

  /** POST /threads/{sid}/confirm-stream —— 流式确认：恢复段的帧实时下发。 */
  async handleConfirmStream(req, res, sessionId) {
    if (!(await this.ownedBy(sessionId, req))) {
      // 错误先于任何 SSE 帧写出（AF 走 ResponseStatusException → request_rejected）
      throw requestRejected(404, `Session '${sessionId}' not found`);
    }
    let body;
    try {
      body = await readJson(req);
    } catch (err) {
      return sendHttpError(res, err);
    }
    const writer = SseWriter.open(res, this.heartbeatMs);
    const rt = this.runtimeOf(sessionId);
    req.on('close', () => {
      writer.detach();
      rt.writers.delete(writer);
    });
    const verdict = await this.consumeConfirm(sessionId, body.results);
    if (verdict.error) {
      writer.control(controlFrames.error(verdict.error === 'confirm_already_consumed'
        ? `confirm_already_consumed: session '${sessionId}' 的确认上下文已被消费`
        : OafServerService.CONFIRM_CONTEXT_EXPIRED));
      writer.end();
      return;
    }
    if (!rt.asking) {
      writer.control(controlFrames.error(OafServerService.CONFIRM_CONTEXT_EXPIRED));
      writer.end();
      return;
    }
    // 抢锁超时时 writer 已收流；恢复段的帧经 writer 实时下发，turn 终态统一收尾
    await this.resumeTurn(rt, verdict.decision, writer);
  }

  // ── 文件（C12）──

  async handleFileUpload(req, res) {
    const ct = req.headers['content-type'] ?? '';
    if (!ct.includes('multipart/form-data')) {
      return this.json(res, 400, { error: 'no_file_uploaded' });
    }
    const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(ct);
    if (!m) return this.json(res, 400, { error: 'no_file_uploaded' });
    const boundary = Buffer.from(`--${m[1] ?? m[2]}`);
    const body = await this.readBody(req);
    // Buffer 级 multipart 解析：文件名字段按 UTF-8 解码（中文 RFC5987 契约）、内容保持原始字节
    let fileName = '';
    let mime = '';
    let content = null;
    let userId = '';
    let sessionId = '';
    let pos = body.indexOf(boundary);
    while (pos >= 0) {
      const next = body.indexOf(boundary, pos + boundary.length);
      if (next < 0) break;
      const part = body.subarray(pos + boundary.length, next);
      const headerEnd = part.indexOf(Buffer.from('\r\n\r\n'));
      if (headerEnd >= 0) {
        const headers = part.subarray(0, headerEnd).toString('utf8');
        const data = part.subarray(headerEnd + 4, part.length - 2); // 去尾部 \r\n
        const nameMatch = /name="([^"]*)"/.exec(headers);
        const fileMatch = /filename="([^"]*)"/.exec(headers);
        const ctMatch = /Content-Type:\s*([^\r\n]+)/i.exec(headers);
        const field = nameMatch?.[1] ?? '';
        if (fileMatch) {
          fileName = fileMatch[1];
          mime = ctMatch?.[1]?.trim() ?? 'application/octet-stream';
          content = data;
        } else if (field === 'userId') {
          userId = data.toString('utf8');
        } else if (field === 'sessionId') {
          sessionId = data.toString('utf8');
        }
      }
      pos = next;
    }
    if (!fileName || !content) return this.json(res, 400, { error: 'no_file_uploaded' });
    try { fileName = decodeURIComponent(fileName); } catch { /* 原样 */ }
    const bad = validateUpload(fileName, mime, content.length);
    if (bad) return this.json(res, bad.status, { error: bad.error });
    const id = randomUUID();
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const path = await import('node:path');
    const root = process.env.OAF_FILES_DIR ?? '/tmp/oaf-dsh-files';
    mkdirSync(root, { recursive: true });
    const storageKey = `${id}${fileName.replace(/[^\w.-]/g, '_')}`;
    writeFileSync(path.join(root, storageKey), content);
    await this.pool.query(
      `INSERT INTO file_asset (id, user_key, session_id, file_name, mime_type, size, storage_type, storage_key, origin, status)
       VALUES (?, ?, ?, ?, ?, ?, 'local', ?, 'upload', 'injected')`,
      [id, userId, sessionId, fileName, mime, content.length, storageKey],
    );
    this.json(res, 200, { file_id: id, file_name: fileName, mime_type: mime, size: content.length });
  }

  async handleFileDownload(req, res, overrideId) {
    try {
      return await this.downloadImpl(req, res, overrideId);
    } catch (err) {
      console.error('[oaf-server] file download error:', err);
      return this.json(res, 500, { error: 'download_failed', message: err instanceof Error ? err.message : String(err) });
    }
  }

  async downloadImpl(req, res, overrideId) {
    const sub = req.url.split('?')[0].replace(/^\/files\/?/, '');
    const fileId = overrideId ?? decodeURIComponent(sub.split('/')[0] ?? '');
    if (!/^[0-9a-f-]{36}$/.test(fileId)) return this.json(res, 400, { error: 'invalid_file_id' });
    const [rows] = await this.pool.query('SELECT file_name, mime_type, storage_type, storage_key, external_url FROM file_asset WHERE id = ?', [fileId]);
    const row = rows[0];
    if (!row) return this.json(res, 404, { error: 'file_not_found' });
    const u = new URL(req.url, 'http://x');
    const inline = u.searchParams.get('inline') === '1' && /^(image\/|text\/)/.test(row.mime_type);
    // header 明文部分必须 ASCII 安全（非 ASCII 走 RFC5987 编码段）
    const asciiName = row.file_name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
    const encoded = encodeURIComponent(row.file_name).replace(/['()]/g, escape);
    const disposition = `${inline ? 'inline' : 'attachment'}; filename="${asciiName}"; filename*=UTF-8''${encoded}`;
    // 外部交付：代理回源（前缀白名单收敛 SSRF，AF FILE_EXTERNAL_URL_PREFIXES 语义）
    if (row.storage_type === 'external') {
      const prefixes = (process.env.FILE_EXTERNAL_URL_PREFIXES ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      if (!prefixes.some((p) => row.external_url.startsWith(p))) {
        return this.json(res, 403, { error: 'external_url_not_allowed' });
      }
      try {
        const upstream = await fetch(row.external_url);
        if (!upstream.ok) return this.json(res, 502, { error: 'upstream_fetch_failed' });
        const buf = Buffer.from(await upstream.arrayBuffer());
        res.writeHead(200, {
          'Content-Type': row.mime_type,
          'Content-Length': buf.length,
          'Content-Disposition': disposition,
          'X-Content-Type-Options': 'nosniff',
        });
        return res.end(buf);
      } catch {
        return this.json(res, 502, { error: 'upstream_fetch_failed' });
      }
    }
    const path = await import('node:path');
    const root = process.env.OAF_FILES_DIR ?? '/tmp/oaf-dsh-files';
    const file = path.join(root, row.storage_key);
    const { statSync, createReadStream } = await import('node:fs');
    let size;
    try {
      size = statSync(file).size;
    } catch {
      return this.json(res, 502, { error: 'storage_object_missing' });
    }
    res.writeHead(200, {
      'Content-Type': row.mime_type,
      'Content-Length': size,
      'Content-Disposition': disposition,
      'X-Content-Type-Options': 'nosniff',
    });
    createReadStream(file).pipe(res);
  }

  /** A2A v1.0.0 JSON-RPC（C8）：message/send（阻塞）、message/stream（SSE）、tasks/get。
   *  已声明限制（AF 同款语义）：A2A 通道不支持 ask 工具——ask 挂起以 input-required 终态回。 */
  parseA2aMessage(msg) {
    const parts = Array.isArray(msg?.parts) ? msg.parts : [];
    const text = parts.filter((p) => p?.kind === 'text').map((p) => String(p.text ?? '')).join('');
    const meta = msg?.metadata ?? {};
    return {
      text,
      userId: meta.userId ? String(meta.userId) : undefined,
      sessionId: meta.sessionId ? String(meta.sessionId) : undefined,
    };
  }

  async handleA2A(req, res) {
    let body;
    try {
      body = JSON.parse((await this.readBody(req, 2 * 1024 * 1024)).toString('utf8') || '{}');
    } catch {
      return this.json(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    }
    const { id, method, params } = body;
    const reply = (result) => this.json(res, 200, { jsonrpc: '2.0', id, result });
    const replyError = (code, message) => this.json(res, 200, { jsonrpc: '2.0', id, error: { code, message } });

    switch (method) {
      case 'message/send': {
        const { text, userId, sessionId: metaSid } = this.parseA2aMessage(params?.message);
        const sessionId = metaSid || randomUUID();
        const { ok, rt, error } = await this.startTurn({
          sessionId, userId: userId ?? 'debug-user', text: text || '[A2A empty message]',
        });
        if (!ok) return replyError(-32002, error);
        const taskId = randomUUID();
        const deadline = Date.now() + 120_000;
        while (rt.turnOpen && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 250));
        }
        return reply({
          kind: 'message',
          messageId: randomUUID(),
          role: 'agent',
          taskId,
          parts: [{ kind: 'text', text: rt?.lastAssistantText ?? '' }],
          contextId: sessionId,
        });
      }
      case 'message/stream': {
        const { text, userId, sessionId: metaSid } = this.parseA2aMessage(params?.message);
        const sessionId = metaSid || randomUUID();
        const taskId = randomUUID();
        SseWriter.open(res, 0);
        let closed = false;
        const a2aWriter = {
          tail: false,
          lastWrittenSeq: 0,
          alive: true,
          detach() { this.alive = false; },
          control() { /* A2A 无控制帧 */ },
          event(_seq, payload) {
            if (closed || !this.alive) return;
            let update;
            if (payload.type === 'AGENT_START') {
              update = { kind: 'status-update', taskId, contextId: sessionId, status: { state: 'working' }, final: false };
            } else if (payload.type === 'AGENT_END') {
              update = { kind: 'status-update', taskId, contextId: sessionId, status: { state: 'completed' }, final: true };
            } else if (payload.type === 'permission_ask') {
              update = { kind: 'status-update', taskId, contextId: sessionId, status: { state: 'input-required', message: { role: 'agent', parts: [{ kind: 'text', text: 'A2A 通道不支持 ask 工具，请走 /threads/chat 确认链路' }] } }, final: true };
            } else {
              return; // 内容帧不透传（A2A 面只发任务状态；AF 同款 convertToSse 语义）
            }
            try { res.write(`data:${JSON.stringify({ jsonrpc: '2.0', id, result: update })}\n\n`); } catch { this.alive = false; }
            if (payload.type === 'AGENT_END' || payload.type === 'permission_ask') {
              closed = true;
              try { res.end(); } catch { /* 已断开 */ }
            }
          },
          end() {
            if (closed) return;
            closed = true;
            try { res.end(); } catch { /* 已断开 */ }
          },
        };
        const { ok, error } = await this.startTurn({
          sessionId, userId: userId ?? 'debug-user', text: text || '[A2A empty message]', writer: a2aWriter,
        });
        if (!ok) {
          res.write(`data:${JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32002, message: error } })}\n\n`);
          return res.end();
        }
        // 流由 a2aWriter 随 turn 事件下发、终态处关流（startTurn 已接管）
        return;
      }
      case 'tasks/get': {
        // 任务快照：从会话日志派生（AF MySqlTaskStore「读日志构造、save no-op」思路）。
        // A2A 发起的 turn 无独立 task 持久化，返回 unknown 态快照（不报 Method not found）。
        return reply({ kind: 'task', id: String(params?.id ?? ''), status: { state: 'unknown' } });
      }
      case 'tasks/cancel':
      case 'tasks/resubscribe':
        return replyError(-32001, 'task not found（当前运行时未持久化 A2A task 索引）');
      default:
        return replyError(-32601, `Method not found: ${method}`);
    }
  }

  /** /mcp/{server}/tools/{tool}（POST）与 /mcp/{server}/resources（GET，占位）。 */
  async handleMcpProxy(req, res) {
    const sub = req.url.split('?')[0].replace(/^\/mcp\/?/, '');
    const parts = sub.split('/').map(decodeURIComponent);
    const [server, action, ...rest] = parts;
    if (!server) return this.json(res, 404, { error: 'not_found' });
    const loader = this.ctx.oafLoader;
    const meta = loader?.mcpMeta.get(server);
    if (action === 'tools' && rest[0] && req.method === 'POST') {
      const toolName = rest[0];
      let body;
      try {
        body = JSON.parse((await this.readBody(req, 1024 * 1024)).toString('utf8') || '{}');
      } catch {
        return this.json(res, 400, { error: 'invalid_request' });
      }
      const qualified = `mcp__${server}__${toolName}`;
      const isAsk = (() => {
        if (!loader) return false;
        if (loader.permission.ask.has(toolName)) return true;
        return loader.mcpServers.includes(server) && loader.permission.ask.has(toolName);
      })();
      // ask 工具未经确认 → 403 needsConfirm（H8 契约）
      if (isAsk && body.confirmed !== true) {
        return this.json(res, 403, {
          needsConfirm: true,
          toolCalls: [{ tool_call_id: randomUUID(), name: toolName, input: body.arguments ?? {} }],
        });
      }
      if (isAsk) this.uiProxyBypass.add(qualified);
      try {
        const result = await this.ctx.tools.execute({
          callId: randomUUID(),
          name: qualified,
          arguments: body.arguments ?? {},
          signal: new AbortController().signal,
        });
        const content = Array.isArray(result?.content)
          ? result.content
          : [{ type: 'text', text: String(result?.content ?? result ?? '') }];
        return this.json(res, 200, { content, isError: Boolean(result?.isError) });
      } catch (err) {
        return this.json(res, 200, {
          content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
          isError: true,
        });
      }
    }
    if (action === 'resources' && req.method === 'GET') {
      // MCP Apps UI 资源代理属 M1-M3（/resources/ui HtmlResource 拉取 + CSP 注入）
      const ui = meta ? Object.values(meta.uiMap) : [];
      return this.json(res, 200, { server, resources: ui.map((uri) => `${uri}`) });
    }
    return this.json(res, 404, { error: 'not_found' });
  }

}

/** Cordis 插件入口：注册服务（激活期完成迁移/监听/HITL 桥/路由）。 */
export function apply(ctx, config) {
  new OafServerService(ctx, config ?? {});
}

export { OafServerService as default };
