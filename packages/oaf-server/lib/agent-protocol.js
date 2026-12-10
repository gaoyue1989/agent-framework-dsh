/**
 * Agent Protocol 服务端与远程子 Agent 委派层（AF AgentProtocolConfig + AgentProtocolAuthFilter
 * + ProtocolRedisEventBus + HarnessAgentFactory.buildRemoteSubagentDeclarations）。
 *
 * - 默认关闭（AGENT_PROTOCOL_ENABLED=false）：/tasks* 路由不注册，存量零影响
 * - 开启时 fail-fast：AGENT_PROTOCOL_AUTH_TOKEN 必须非空白；/tasks* 前置常数时间校验 X-Agent-Protocol-Token
 * - 跨副本事件总线：Redis Streams（proto:task:<id>:events / seq / done），Redis 异常 fail-soft 降级内存
 * - 远程子 Agent 委派：AGENTS.md `agents[].endpoint` 非空者注册为 `agent_spawn` 工具，经 HTTP /tasks 委派并轮询收敛
 *
 * @module oaf-server/agent-protocol
 */
import { timingSafeEqual } from 'node:crypto';
export { createAgentSpawnTool } from '@oaf/oaf-tools/remote-spawn-tool';

export const PROTOCOL_TOKEN_HEADER = 'x-agent-protocol-token';

const EVENT_TTL_SECONDS = 24 * 3600;
const COMPLETE_TTL_SECONDS = 3600;

const noopLog = { debug() {}, info() {}, warn() {}, error() {} };

export function readProtocolConfig(env = process.env) {
  const enabled = String(env.AGENT_PROTOCOL_ENABLED ?? '').trim().toLowerCase() === 'true';
  const authToken = String(env.AGENT_PROTOCOL_AUTH_TOKEN ?? '');
  const eventBus = String(env.AGENT_PROTOCOL_EVENT_BUS ?? 'redis').trim().toLowerCase() || 'redis';
  const taskStore = String(env.AGENT_PROTOCOL_TASK_STORE ?? '');
  const remoteHeadersJson = String(env.AGENT_REMOTE_HEADERS_JSON ?? '');
  const remotePollSeconds = Math.max(1, Number(env.AGENT_REMOTE_POLL_SECONDS) || 5);
  const remoteConfirmTtlHours = Math.max(0.001, Number(env.AGENT_REMOTE_CONFIRM_TTL_HOURS) || 24);
  const remoteSpawnSyncWait = String(env.AGENT_REMOTE_SPAWN_SYNC_WAIT ?? 'true').trim().toLowerCase() !== 'false';
  const remoteSpawnSyncWaitSeconds = Math.max(1, Number(env.AGENT_REMOTE_SPAWN_SYNC_WAIT_SECONDS) || 120);
  return {
    enabled,
    authToken,
    eventBus,
    taskStore,
    remoteHeadersJson,
    remotePollSeconds,
    remoteConfirmTtlHours,
    remoteSpawnSyncWait,
    remoteSpawnSyncWaitSeconds,
  };
}

export function validateProtocolConfig(cfg) {
  if (!cfg?.enabled) return;
  if (!cfg.authToken || cfg.authToken.trim() === '') {
    throw new Error(
      'AGENT_PROTOCOL_ENABLED=true 时必须配置 AGENT_PROTOCOL_AUTH_TOKEN（服务间认证）；'
      + '未启用远程调度请保持 AGENT_PROTOCOL_ENABLED=false',
    );
  }
}

export function agentProtocolStatus(cfg) {
  const enabled = Boolean(cfg?.enabled);
  return {
    enabled,
    streaming: enabled,
    hitl: enabled,
    task_store: String(cfg?.taskStore ?? ''),
  };
}

/** 常数时间 token 比对（缺失/空白/错值一律 false，不区分原因防探测）。 */
export function verifyProtocolToken(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  if (expected.trim() === '' || provided === '') return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** 解析 AGENT_REMOTE_HEADERS_JSON（fail-soft：非 JSON/非对象/非字符串值记 warn 跳过）。 */
export function parseRemoteHeaders(json, log = noopLog) {
  if (typeof json !== 'string' || json.trim() === '') return {};
  let parsed;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    log.warn(`AGENT_REMOTE_HEADERS_JSON parse failed, skipped: ${err?.message ?? err}`);
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    log.warn('AGENT_REMOTE_HEADERS_JSON is not a JSON object, skipped');
    return {};
  }
  const out = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v !== 'string') {
      log.warn(`AGENT_REMOTE_HEADERS_JSON entry '${k}' is not a string, skipped`);
      continue;
    }
    out[k] = v;
  }
  return out;
}

/** 提取 AGENTS.md frontmatter 中带 endpoint 的远程子 agent 声明。 */
export function extractRemoteSubagents(frontmatter) {
  const list = Array.isArray(frontmatter?.agents)
    ? frontmatter.agents
    : (Array.isArray(frontmatter?.subAgents) ? frontmatter.subAgents : []);
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const endpoint = String(item.endpoint ?? '').trim();
    if (!endpoint) continue;
    const name = String(item.agent ?? item.name ?? '').trim();
    if (!name) continue;
    const role = String(item.role ?? item.description ?? name).trim() || name;
    out.push({ name, role, endpoint: endpoint.replace(/\/+$/, '') });
  }
  return out;
}

/**
 * 协议任务事件总线（AF ProtocolRedisEventBus 1:1 键布局）：
 *   proto:task:<id>:events  Stream（显式 <seq>-0 ID，绝不 XADD *）
 *   proto:task:<id>:seq     INCR 发号器
 *   proto:task:<id>:done    终态标记（"1"）
 * Redis 缺失或运行期异常自动 fail-soft 降级内存通道。
 */
export class ProtocolEventBus {
  constructor({ conn = null, prefix = '', clusterMode = false, mode = 'redis', log = noopLog } = {}) {
    this.conn = mode === 'memory' ? null : conn;
    this.prefix = prefix;
    this.clusterMode = clusterMode;
    this.log = log;
    /** 内存降级/纯内存通道：taskId -> { seq, events: [], done: boolean } */
    this.mem = new Map();
  }

  #tagged(taskId) {
    return this.clusterMode ? `{${taskId}}` : taskId;
  }

  eventsKey(taskId) {
    return `${this.prefix}proto:task:${this.#tagged(taskId)}:events`;
  }

  seqKey(taskId) {
    return `${this.prefix}proto:task:${this.#tagged(taskId)}:seq`;
  }

  doneKey(taskId) {
    return `${this.prefix}proto:task:${this.#tagged(taskId)}:done`;
  }

  #memChannel(taskId) {
    let ch = this.mem.get(taskId);
    if (!ch) {
      ch = { seq: 0, events: [], done: false };
      this.mem.set(taskId, ch);
    }
    return ch;
  }

  #publishMemory(taskId, event) {
    const ch = this.#memChannel(taskId);
    ch.seq += 1;
    const enriched = {
      ...event,
      seq: ch.seq,
      taskId,
      timestamp: event.timestamp ?? new Date().toISOString(),
    };
    ch.events.push(enriched);
    if (ch.events.length > 512) ch.events.shift();
    return enriched;
  }

  async publish(taskId, event) {
    if (!this.conn) return this.#publishMemory(taskId, event);
    try {
      const seq = Number(await this.conn.cmd('INCR', this.seqKey(taskId)));
      if (!Number.isInteger(seq) || seq < 1) throw new Error('INCR returned invalid seq');
      const enriched = {
        ...event,
        seq,
        taskId,
        timestamp: event.timestamp ?? new Date().toISOString(),
      };
      const id = `${seq}-0`;
      await this.conn.cmd('XADD', this.eventsKey(taskId), id, id, JSON.stringify(enriched));
      await this.conn.cmd('EXPIRE', this.eventsKey(taskId), EVENT_TTL_SECONDS);
      await this.conn.cmd('EXPIRE', this.seqKey(taskId), EVENT_TTL_SECONDS);
      return enriched;
    } catch (err) {
      this.log.warn(`[ProtocolEventBus] redis publish failed for ${taskId}, degraded to memory: ${err?.message ?? err}`);
      return this.#publishMemory(taskId, event);
    }
  }

  async complete(taskId) {
    this.#memChannel(taskId).done = true;
    if (!this.conn) return;
    try {
      await this.conn.cmd('SET', this.doneKey(taskId), '1', 'EX', COMPLETE_TTL_SECONDS);
      await this.conn.cmd('EXPIRE', this.eventsKey(taskId), COMPLETE_TTL_SECONDS);
      await this.conn.cmd('EXPIRE', this.seqKey(taskId), COMPLETE_TTL_SECONDS);
    } catch (err) {
      this.log.warn(`[ProtocolEventBus] redis complete failed for ${taskId}: ${err?.message ?? err}`);
    }
  }

  /** 回放 fromSeq 之后的事件并 tail 至 done（或 signal 中止）。 */
  async replayAndTail(taskId, fromSeq = 0, { onEvent, signal, pollIntervalMs = 100, maxWaitMs = 120_000 } = {}) {
    const startSeq = Math.max(0, Number(fromSeq) || 0);
    if (!this.conn) {
      return this.#replayMemory(taskId, startSeq, { onEvent, signal, pollIntervalMs, maxWaitMs });
    }
    let cursor = startSeq;
    const deadline = Date.now() + maxWaitMs;
    try {
      while (!signal?.aborted && Date.now() < deadline) {
        const rows = await this.conn.cmd('XRANGE', this.eventsKey(taskId), `${cursor + 1}-0`, '+');
        if (Array.isArray(rows) && rows.length > 0) {
          for (const entry of rows) {
            if (signal?.aborted) return;
            const [id, pairs] = entry;
            const seq = Number(String(id).split('-')[0]);
            const raw = Array.isArray(pairs) && pairs.length >= 2 ? pairs[1] : null;
            if (raw != null) {
              try {
                const parsed = JSON.parse(String(raw));
                await onEvent?.(parsed);
              } catch { /* skip malformed frame */ }
            }
            if (Number.isInteger(seq) && seq > cursor) cursor = seq;
          }
          continue;
        }
        const done = await this.conn.cmd('GET', this.doneKey(taskId));
        if (done === '1') return;
        await new Promise((r) => setTimeout(r, pollIntervalMs));
      }
    } catch (err) {
      this.log.warn(`[ProtocolEventBus] redis subscribe failed for ${taskId}, degraded to memory: ${err?.message ?? err}`);
      return this.#replayMemory(taskId, 0, { onEvent, signal, pollIntervalMs, maxWaitMs });
    }
  }

  async #replayMemory(taskId, fromSeq, { onEvent, signal, pollIntervalMs = 50, maxWaitMs = 60_000 } = {}) {
    let cursor = fromSeq;
    const deadline = Date.now() + maxWaitMs;
    while (!signal?.aborted && Date.now() < deadline) {
      const ch = this.mem.get(taskId);
      if (ch) {
        const fresh = ch.events.filter((e) => e.seq > cursor);
        for (const ev of fresh) {
          if (signal?.aborted) return;
          await onEvent?.(ev);
          cursor = ev.seq;
        }
        if (ch.done) return;
      }
      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }
  }
}

/**
 * 协议任务持久化存储：MySQL `protocol_task`（跨副本共享，member A 受理 member B 可查）+ 无 pool 时内存回退（单测用）。
 */
export class ProtocolTaskStore {
  constructor(pool = null) {
    this.pool = pool;
    this.mem = new Map();
  }

  async create(task) {
    const now = task.created_at_ms ?? Date.now();
    const rec = {
      task_id: String(task.task_id),
      status: String(task.status ?? 'running'),
      input: String(task.input ?? ''),
      output: String(task.output ?? ''),
      error: task.error ?? null,
      metadata: task.metadata ?? {},
      created_at_ms: now,
      updated_at_ms: task.updated_at_ms ?? now,
    };
    if (!this.pool) {
      this.mem.set(rec.task_id, { ...rec });
      return rec;
    }
    await this.pool.query(
      `INSERT INTO protocol_task (task_id, status, input_text, output_text, error_text, metadata_json, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [rec.task_id, rec.status, rec.input, rec.output, rec.error, JSON.stringify(rec.metadata), rec.created_at_ms, rec.updated_at_ms],
    );
    return rec;
  }

  async get(taskId) {
    if (!this.pool) {
      const rec = this.mem.get(String(taskId));
      return rec ? { ...rec } : null;
    }
    const [rows] = await this.pool.query(
      'SELECT task_id, status, input_text, output_text, error_text, metadata_json, created_at_ms, updated_at_ms FROM protocol_task WHERE task_id = ? LIMIT 1',
      [String(taskId)],
    );
    if (!rows.length) return null;
    return rowToTask(rows[0]);
  }

  async list(limit = 50) {
    const cap = Math.max(1, Math.min(200, Number(limit) || 50));
    if (!this.pool) {
      return [...this.mem.values()].sort((a, b) => b.created_at_ms - a.created_at_ms).slice(0, cap);
    }
    const [rows] = await this.pool.query(
      'SELECT task_id, status, input_text, output_text, error_text, metadata_json, created_at_ms, updated_at_ms FROM protocol_task ORDER BY created_at_ms DESC LIMIT ?',
      [cap],
    );
    return rows.map(rowToTask);
  }

  async update(taskId, patch) {
    const now = Date.now();
    if (!this.pool) {
      const cur = this.mem.get(String(taskId));
      if (!cur) return null;
      const next = { ...cur, ...patch, updated_at_ms: patch.updated_at_ms ?? now };
      this.mem.set(String(taskId), next);
      return { ...next };
    }
    const fields = [];
    const values = [];
    if (patch.status !== undefined) { fields.push('status = ?'); values.push(String(patch.status)); }
    if (patch.output !== undefined) { fields.push('output_text = ?'); values.push(String(patch.output)); }
    if (patch.error !== undefined) { fields.push('error_text = ?'); values.push(patch.error == null ? null : String(patch.error)); }
    if (patch.metadata !== undefined) { fields.push('metadata_json = ?'); values.push(JSON.stringify(patch.metadata)); }
    fields.push('updated_at_ms = ?');
    values.push(patch.updated_at_ms ?? now);
    values.push(String(taskId));
    await this.pool.query(`UPDATE protocol_task SET ${fields.join(', ')} WHERE task_id = ?`, values);
    return this.get(taskId);
  }

  /** TTL 治理（CAS 语义）：把超时未消费的 awaiting_confirm 任务一次性收口为 cancelled。 */
  async sweepExpired(ttlMs, nowMs = Date.now()) {
    const cutoff = nowMs - Math.max(1, Number(ttlMs) || 1);
    const swept = [];
    if (!this.pool) {
      for (const rec of this.mem.values()) {
        if (rec.status === 'awaiting_confirm' && rec.updated_at_ms <= cutoff) {
          rec.status = 'cancelled';
          rec.error = 'confirm_timeout';
          rec.updated_at_ms = nowMs;
          swept.push(rec.task_id);
        }
      }
      return swept;
    }
    const [rows] = await this.pool.query(
      'SELECT task_id FROM protocol_task WHERE status = ? AND updated_at_ms <= ?',
      ['awaiting_confirm', cutoff],
    );
    for (const row of rows) {
      const [res] = await this.pool.query(
        'UPDATE protocol_task SET status = ?, error_text = ?, updated_at_ms = ? WHERE task_id = ? AND status = ?',
        ['cancelled', 'confirm_timeout', nowMs, row.task_id, 'awaiting_confirm'],
      );
      if (res.affectedRows > 0) swept.push(row.task_id);
    }
    return swept;
  }
}

function rowToTask(row) {
  let metadata = {};
  try { metadata = row.metadata_json ? JSON.parse(row.metadata_json) : {}; } catch { /* ignore */ }
  return {
    task_id: String(row.task_id),
    status: String(row.status),
    input: String(row.input_text ?? ''),
    output: String(row.output_text ?? ''),
    error: row.error_text ?? null,
    metadata,
    created_at_ms: Number(row.created_at_ms ?? 0),
    updated_at_ms: Number(row.updated_at_ms ?? 0),
  };
}
