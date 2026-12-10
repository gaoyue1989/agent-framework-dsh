/**
 * A2A 幂等 Job 层（AF A2aJobConfig + A2aJobAuthFilter + A2aJobRedisStore + A2aJobService + A2aJobController）。
 *
 * - 默认关闭（AGENT_A2A_JOB_ENABLED=false）：/a2a/jobs* 不注册，存量零影响
 * - 开启时 fail-fast：token 必填、数值边界校验、Redis 启动 PING 自检
 * - 认证头：Agent-A2A-Job-Token（与 /tasks 的 X-Agent-Protocol-Token 分域，常数时间比对）
 * - Redis 单键原子状态机（SET NX EX + Lua CAS），运行中 Redis 故障一律 503 fail-closed（无本地降级）
 *
 * @module oaf-server/a2a-job
 */
import { randomUUID } from 'node:crypto';

export const A2A_JOB_TOKEN_HEADER = 'agent-a2a-job-token';
export const KEY_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
export const MAX_TEXT_BYTES = 32 * 1024;
export const CLAIM_PREFIX = 'claim:';

const noopLog = { debug() {}, info() {}, warn() {}, error() {} };

export class JobInvalidException extends Error {
  constructor(message) { super(message); this.name = 'JobInvalidException'; this.status = 400; }
}
export class JobConflictException extends Error {
  constructor(message) { super(message); this.name = 'JobConflictException'; this.status = 409; }
}
export class JobUnavailableException extends Error {
  constructor(message) { super(message); this.name = 'JobUnavailableException'; this.status = 503; }
}
export class SendRejectedException extends Error {
  constructor(message) { super(message); this.name = 'SendRejectedException'; this.status = 502; }
}
export class SendUnknownException extends Error {
  constructor(message) { super(message); this.name = 'SendUnknownException'; }
}

export function readA2aJobConfig(env = process.env) {
  const enabled = String(env.AGENT_A2A_JOB_ENABLED ?? '').trim().toLowerCase() === 'true';
  const authToken = String(env.AGENT_A2A_JOB_TOKEN ?? '');
  const parseNum = (raw, fallback) => (raw === undefined || String(raw).trim() === '' ? fallback : Number(raw));
  return {
    enabled,
    authToken,
    sendTimeoutSeconds: parseNum(env.AGENT_A2A_JOB_SEND_TIMEOUT_SECONDS, 300),
    retentionHours: parseNum(env.AGENT_A2A_JOB_RETENTION_HOURS, 24),
    maxConcurrent: parseNum(env.AGENT_A2A_JOB_MAX_CONCURRENT, 32),
  };
}

export function validateA2aJobConfig(cfg) {
  if (!cfg?.enabled) return;
  if (!cfg.authToken || cfg.authToken.trim() === '') {
    throw new Error(
      'AGENT_A2A_JOB_ENABLED=true 时必须配置 AGENT_A2A_JOB_TOKEN（/a2a/jobs 入口认证）；'
      + '未启用 A2A Job 请保持 AGENT_A2A_JOB_ENABLED=false',
    );
  }
  if (!(cfg.sendTimeoutSeconds >= 1) || !(cfg.retentionHours >= 1) || !(cfg.maxConcurrent >= 1)) {
    throw new Error(
      `AGENT_A2A_JOB_SEND_TIMEOUT_SECONDS / RETENTION_HOURS / MAX_CONCURRENT 必须 >=1`
      + `（收到 ${cfg.sendTimeoutSeconds}/${cfg.retentionHours}/${cfg.maxConcurrent}）`,
    );
  }
  if (cfg.maxConcurrent > 96) {
    throw new Error(
      `AGENT_A2A_JOB_MAX_CONCURRENT 上限 96（收到 ${cfg.maxConcurrent}）`,
    );
  }
}

const LUA_COMPLETE = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
  return 1
end
return 0`;

const LUA_RELEASE = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  redis.call('DEL', KEYS[1])
  return 1
end
return 0`;

const LUA_EXTEND = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  redis.call('EXPIRE', KEYS[1], ARGV[2])
  return 1
end
return 0`;

export class A2aJobRedisStore {
  constructor({ conn, prefix = '' }) {
    this.conn = conn;
    this.prefix = prefix;
  }

  key(idempotencyKey) {
    return `${this.prefix}a2ajob:${idempotencyKey}`;
  }

  async ping() {
    const pong = await this.conn.cmd('PING');
    return String(pong ?? '').toUpperCase() === 'PONG';
  }

  async claim(idempotencyKey, token, leaseSeconds) {
    const k = this.key(idempotencyKey);
    for (let attempt = 0; attempt < 3; attempt++) {
      const ok = await this.conn.cmd('SET', k, `${CLAIM_PREFIX}${token}`, 'NX', 'EX', Math.max(1, Math.round(leaseSeconds)));
      if (ok != null) return null;
      const existing = await this.conn.cmd('GET', k);
      if (existing != null) return String(existing);
    }
    throw new Error(`a2a job claim race persisted for key ${idempotencyKey}`);
  }

  async get(idempotencyKey) {
    const v = await this.conn.cmd('GET', this.key(idempotencyKey));
    return v == null ? null : String(v);
  }

  async completeWithTaskId(idempotencyKey, token, taskId, retentionSeconds) {
    const r = await this.conn.cmd(
      'EVAL', LUA_COMPLETE, '1', this.key(idempotencyKey),
      `${CLAIM_PREFIX}${token}`, String(taskId), String(Math.max(1, Math.round(retentionSeconds))),
    );
    return Number(r) === 1;
  }

  async release(idempotencyKey, token) {
    const r = await this.conn.cmd('EVAL', LUA_RELEASE, '1', this.key(idempotencyKey), `${CLAIM_PREFIX}${token}`);
    return Number(r) === 1;
  }

  async extendLease(idempotencyKey, token, leaseSeconds) {
    const r = await this.conn.cmd(
      'EVAL', LUA_EXTEND, '1', this.key(idempotencyKey),
      `${CLAIM_PREFIX}${token}`, String(Math.max(1, Math.round(leaseSeconds))),
    );
    return Number(r) === 1;
  }
}

export class A2aJobService {
  constructor({ store, config, serverPort = 8100, sendBlocking = null, log = noopLog }) {
    this.store = store;
    this.config = config;
    this.serverPort = serverPort;
    this.log = log;
    this.maxConcurrent = Math.max(1, config.maxConcurrent);
    this.inFlight = 0;
    this.leaseSeconds = config.sendTimeoutSeconds * 2 + 60;
    this.retentionSeconds = config.retentionHours * 3600;
    this._sendBlocking = sendBlocking ?? ((key, text) => this.#sendBlockingViaHttp(key, text));
  }

  availablePermits() {
    return Math.max(0, this.maxConcurrent - this.inFlight);
  }

  metadataStatus() {
    if (!this.config?.enabled) return { enabled: false };
    return {
      enabled: true,
      maxConcurrent: this.maxConcurrent,
      availablePermits: this.availablePermits(),
    };
  }

  async submit(idempotencyKey, text) {
    if (typeof idempotencyKey !== 'string' || !KEY_PATTERN.test(idempotencyKey)) {
      throw new JobInvalidException('Idempotency-Key must match [A-Za-z0-9._-]{1,128}');
    }
    if (typeof text !== 'string' || text.trim() === '') {
      throw new JobInvalidException('text must not be blank');
    }
    if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) {
      throw new JobInvalidException('text exceeds 32KB');
    }
    if (this.inFlight >= this.maxConcurrent) {
      throw new JobUnavailableException('concurrent job admission saturated');
    }
    this.inFlight += 1;
    try {
      return await this.#submitWithPermit(idempotencyKey, text);
    } finally {
      this.inFlight -= 1;
    }
  }

  async #submitWithPermit(idempotencyKey, text) {
    const token = randomUUID();
    for (let attempt = 0; attempt < 2; attempt++) {
      let existing;
      try {
        existing = await this.store.claim(idempotencyKey, token, this.leaseSeconds);
      } catch (err) {
        this.log.error(`[A2aJob] redis claim failed for ${idempotencyKey}: ${err?.message ?? err}`);
        throw new JobUnavailableException('redis unavailable');
      }
      if (existing === null) break;
      if (!existing.startsWith(CLAIM_PREFIX)) {
        return jobPayload(idempotencyKey, existing, 'done', true);
      }
      await new Promise((r) => setTimeout(r, 50));
      let recheck = null;
      try {
        recheck = await this.store.get(idempotencyKey);
      } catch {
        throw new JobConflictException('job in flight; retry with the same Idempotency-Key until it settles');
      }
      if (recheck === null && attempt === 0) continue;
      if (recheck !== null && !recheck.startsWith(CLAIM_PREFIX)) {
        return jobPayload(idempotencyKey, recheck, 'done', true);
      }
      throw new JobConflictException('job in flight; retry with the same Idempotency-Key until it settles');
    }

    let taskId;
    try {
      taskId = await this._sendBlocking(idempotencyKey, text);
    } catch (err) {
      if (err instanceof SendRejectedException) {
        await this.#releaseQuietly(idempotencyKey, token);
        throw err;
      }
      if (err instanceof SendUnknownException) {
        try {
          await this.store.extendLease(idempotencyKey, token, this.leaseSeconds);
        } catch (ex) {
          this.log.error(`[A2aJob] extend lease failed for ${idempotencyKey}: ${ex?.message ?? ex}`);
          throw new JobUnavailableException('redis unavailable');
        }
        throw new JobConflictException('job outcome unknown; retry with the same Idempotency-Key until it settles');
      }
      this.log.error(`[A2aJob] submit failed for ${idempotencyKey}: ${err?.message ?? err}`);
      throw new JobUnavailableException('redis unavailable');
    }

    let settled;
    try {
      settled = await this.store.completeWithTaskId(idempotencyKey, token, taskId, this.retentionSeconds);
    } catch (err) {
      this.log.error(`[A2aJob] redis complete failed for ${idempotencyKey}: ${err?.message ?? err}`);
      throw new JobUnavailableException('redis unavailable');
    }
    if (!settled) {
      throw new JobConflictException('claim lost; job may have been resubmitted by another replica');
    }
    return jobPayload(idempotencyKey, taskId, 'done', false);
  }

  async status(idempotencyKey) {
    let v;
    try {
      v = await this.store.get(idempotencyKey);
    } catch (err) {
      this.log.error(`[A2aJob] redis get failed for ${idempotencyKey}: ${err?.message ?? err}`);
      throw new JobUnavailableException('redis unavailable');
    }
    if (v === null) return null;
    if (v.startsWith(CLAIM_PREFIX) || v.trim() === '') {
      return jobPayload(idempotencyKey, '', 'in_progress', false);
    }
    return jobPayload(idempotencyKey, v, 'done', false);
  }

  async #releaseQuietly(idempotencyKey, token) {
    try {
      await this.store.release(idempotencyKey, token);
    } catch (err) {
      this.log.error(`[A2aJob] release failed for ${idempotencyKey}: ${err?.message ?? err}`);
    }
  }

  async #sendBlockingViaHttp(idempotencyKey, text) {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: idempotencyKey,
      method: 'message/send',
      params: {
        message: {
          role: 'user',
          kind: 'message',
          messageId: `job-${idempotencyKey}-${randomUUID()}`,
          parts: [{ kind: 'text', text }],
        },
        configuration: { blocking: true },
      },
    });
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.config.sendTimeoutSeconds * 1000);
    let resp;
    try {
      resp = await fetch(`http://127.0.0.1:${this.serverPort}/`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: ac.signal,
      });
    } catch (err) {
      if (err?.name === 'AbortError') {
        throw new SendUnknownException(`send timeout after ${this.config.sendTimeoutSeconds}s`);
      }
      throw new SendRejectedException(`transport error: ${err?.message ?? err}`);
    } finally {
      clearTimeout(timer);
    }
    const respText = await resp.text();
    if (resp.status >= 500) throw new SendUnknownException(`member HTTP ${resp.status}`);
    if (resp.status >= 400) throw new SendRejectedException(`member HTTP ${resp.status}: ${respText.slice(0, 200)}`);
    return extractTaskId(respText);
  }
}

export function extractTaskId(jsonRpcBody) {
  let root;
  try {
    root = JSON.parse(String(jsonRpcBody ?? ''));
  } catch {
    throw new SendUnknownException('unparseable response');
  }
  if (root?.error != null) {
    throw new SendRejectedException(`json-rpc error: ${JSON.stringify(root.error).slice(0, 200)}`);
  }
  const result = root?.result;
  if (result && typeof result === 'object') {
    for (const field of ['taskId', 'id']) {
      if (typeof result[field] === 'string' && result[field].trim() !== '') {
        if (result[field].startsWith(CLAIM_PREFIX)) {
          throw new SendRejectedException(`abnormal taskId: ${result[field].slice(0, 200)}`);
        }
        return result[field];
      }
    }
    if (typeof result.task?.id === 'string' && result.task.id.trim() !== '') {
      return result.task.id;
    }
  }
  throw new SendUnknownException('no taskId in response');
}

function jobPayload(key, taskId, state, idempotent) {
  return {
    job: { idempotencyKey: key, taskId, state },
    idempotent,
  };
}
