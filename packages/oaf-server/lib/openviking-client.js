/**
 * OpenViking 外部记忆客户端（对齐 AgentScope `VikingConfig` / `VikingMemoryClient`）。
 *
 * - 零第三方依赖：Node 22 原生 `fetch` + `AbortController` + `node:crypto`。
 * - 严格 fail-soft：超时、网络异常、非 2xx 或 `stats.retrieval_error` 均降级为空结果，不阻塞主链路。
 * - 支持 per-user/query TTL 注入缓存、会话提交（OVK_SESSION_COMMIT）与 MCP 共享上下文（OVK_MCP_SHARED_CONTEXT）。
 *
 * @module oaf-server/openviking-client
 */
import { createHash } from 'node:crypto';

const noopLog = { debug() {}, info() {}, warn() {}, error() {} };
const USER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.@-]*$/;

function parseBool(value, fallback = false) {
  if (value == null || String(value).trim() === '') return fallback;
  const norm = String(value).trim().toLowerCase();
  if (norm === 'true' || norm === '1' || norm === 'yes' || norm === 'on') return true;
  if (norm === 'false' || norm === '0' || norm === 'no' || norm === 'off') return false;
  return fallback;
}

function parseIntOr(value, fallback, min = 0) {
  if (value == null || String(value).trim() === '') return fallback;
  const n = Number.parseInt(String(value).trim(), 10);
  if (!Number.isFinite(n) || n < min) return fallback;
  return n;
}

function trimSlash(url) {
  return String(url ?? '').trim().replace(/\/+$/, '');
}

/**
 * 解析 OpenViking 相关环境变量（与 upstream `application.yml` `agent.viking.*` 逐项对齐）。
 */
export function parseOpenVikingConfig(env = process.env) {
  const rawProvider = String(env.AGENT_MEMORY_PROVIDER ?? 'local').trim().toLowerCase();
  const provider = rawProvider === 'openviking' ? 'openviking' : 'local';
  return {
    provider,
    url: trimSlash(env.OPENVIKING_URL ?? ''),
    account: String(env.OPENVIKING_ACCOUNT ?? '').trim(),
    adminKey: String(env.OVK_ADMIN_KEY ?? '').trim(),
    userSeed: String(env.OVK_USER_SEED ?? '').trim(),
    sessionCommit: parseBool(env.OVK_SESSION_COMMIT, false),
    mcpSharedContext: parseBool(env.OVK_MCP_SHARED_CONTEXT, false),
    searchTimeoutMs: parseIntOr(env.OVK_SEARCH_TIMEOUT_MS, 2000, 1),
    injectCacheTtlSeconds: parseIntOr(env.OVK_INJECT_CACHE_TTL_SECONDS, 300, 0),
  };
}

/**
 * 本地确定性推导三段式 OpenViking user key（与 AgentScope `VikingMemoryClient.deriveUserKey` 同公式）：
 * `b64url(account).b64url(userId).b64url(hex(sha256(userId + "\0" + seed)))`
 */
export function deriveVikingUserKey(account, userId, seed) {
  const hex = createHash('sha256')
    .update(`${userId}\0${seed}`, 'utf8')
    .digest('hex');
  const b64url = s => Buffer.from(s, 'utf8').toString('base64url');
  return `${b64url(account)}.${b64url(userId)}.${b64url(hex)}`;
}

function normalizeSearchResults(data) {
  if (!data) return [];
  if (Array.isArray(data)) return data;
  if (typeof data !== 'object') return [];

  if (data.status && String(data.status).toLowerCase() !== 'ok') {
    return [];
  }

  const result = data.result && typeof data.result === 'object' ? data.result : data;

  // 检查上游 stats.retrieval_error（embedding 429 等会被包装为 status=ok + 空 entries）
  const retrievalError = result?.stats?.retrieval_error;
  if (retrievalError != null) {
    if (typeof retrievalError === 'string' && retrievalError.trim() !== '') return null;
    if (Array.isArray(retrievalError) && retrievalError.length > 0) return null;
    if (typeof retrievalError === 'object' && !Array.isArray(retrievalError) && Object.keys(retrievalError).length > 0) {
      return null;
    }
  }

  for (const key of ['entries', 'results', 'items', 'memories', 'contexts']) {
    if (Array.isArray(result[key])) return result[key];
  }

  if (typeof result.rendered === 'string' && result.rendered.trim() !== '') {
    return [{ content: result.rendered, rendered: result.rendered }];
  }

  return [];
}

/**
 * OpenViking 外部记忆 HTTP 客户端。
 */
export class OpenVikingClient {
  #cache = new Map();

  /**
   * @param {ReturnType<typeof parseOpenVikingConfig>} [config]
   * @param {{ fetchImpl?: typeof fetch, now?: () => number, log?: typeof noopLog }} [opts]
   */
  constructor(config = parseOpenVikingConfig(), opts = {}) {
    this.config = config;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.now = opts.now ?? (() => Date.now());
    this.log = opts.log ?? noopLog;
  }

  /** provider === 'openviking' 且 url 非空时启用。 */
  isEnabled() {
    return this.config.provider === 'openviking' && this.config.url.length > 0;
  }

  clearCache() {
    this.#cache.clear();
  }

  #resolveApiKey(userId) {
    const { account, userSeed, adminKey } = this.config;
    if (account && userSeed && userId && USER_ID_RE.test(userId)) {
      return deriveVikingUserKey(account, userId, userSeed);
    }
    return adminKey || '';
  }

  async #fetchJson(path, body, { apiKey, timeoutMs }) {
    const controller = new AbortController();
    const ms = timeoutMs ?? this.config.searchTimeoutMs;
    const timer = setTimeout(() => controller.abort(new Error(`OpenViking timeout (${ms}ms)`)), ms);
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (apiKey) headers['X-API-Key'] = apiKey;
      const res = await this.fetchImpl(`${this.config.url}${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await res.text();
      let data = null;
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = null;
        }
      }
      return { ok: res.ok, status: res.status, data, text };
    } finally {
      clearTimeout(timer);
    }
  }

  async #ensureUser(userId) {
    const { account, adminKey, userSeed, searchTimeoutMs } = this.config;
    if (!adminKey || !account || !userId || !USER_ID_RE.test(userId)) return false;
    try {
      const res = await this.#fetchJson(
        `/api/v1/admin/accounts/${encodeURIComponent(account)}/users`,
        { user_id: userId, role: 'user', seed: userSeed },
        { apiKey: adminKey, timeoutMs: Math.max(searchTimeoutMs, 2000) },
      );
      if (res.ok || res.status === 409) return true;
      if (res.text && /CONFLICT|ALREADY_EXISTS|EXISTS/i.test(res.text)) return true;
      return false;
    } catch {
      return false;
    }
  }

  async #postWithReauth(path, body, { userId, timeoutMs }) {
    const apiKey = this.#resolveApiKey(userId);
    let res = await this.#fetchJson(path, body, { apiKey, timeoutMs });
    if (res.status === 401 && userId && await this.#ensureUser(userId)) {
      res = await this.#fetchJson(path, body, { apiKey, timeoutMs });
    }
    return res;
  }

  /**
   * 检索用户记忆；带 AbortController 超时控制、per-user/query TTL 缓存与 fail-soft 降级（失败返回 []）。
   */
  async search(query, { userId = '', limit = 5 } = {}) {
    if (!this.isEnabled()) return [];
    const q = String(query ?? '').trim();
    if (!q) return [];

    const ttlMs = this.config.injectCacheTtlSeconds * 1000;
    const cacheKey = `${userId}\0${limit}\0${q}`;
    const now = this.now();

    if (ttlMs > 0) {
      const cached = this.#cache.get(cacheKey);
      if (cached && now < cached.expiresAt) {
        return cached.value;
      }
      if (cached) this.#cache.delete(cacheKey);
    }

    try {
      const payload = { query: q, mode: 'context', limit };
      if (userId) payload.user_id = userId;
      const res = await this.#postWithReauth('/api/v1/search/search', payload, {
        userId,
        timeoutMs: this.config.searchTimeoutMs,
      });
      if (!res.ok) {
        this.log.warn('[openviking] search failed: HTTP %d', res.status);
        return [];
      }
      const normalized = normalizeSearchResults(res.data);
      if (normalized === null) {
        this.log.warn('[openviking] search reported retrieval_error for user=%s', userId);
        return [];
      }
      if (ttlMs > 0) {
        this.#cache.set(cacheKey, { value: normalized, expiresAt: this.now() + ttlMs });
      }
      return normalized;
    } catch (err) {
      this.log.warn('[openviking] search error: %s', err?.message ?? err);
      return [];
    }
  }

  /**
   * 提交会话消息（仅在 `OVK_SESSION_COMMIT=true` 且启用时执行；fail-soft，永不抛异常）。
   */
  async commitSession(sessionId, { userId = '', messages = [] } = {}) {
    if (!this.isEnabled() || !this.config.sessionCommit) {
      return { ok: false, skipped: true };
    }
    const sid = String(sessionId ?? '').trim();
    if (!sid || !Array.isArray(messages) || messages.length === 0) {
      return { ok: false, skipped: true };
    }
    try {
      const payload = { session_id: sid, messages };
      if (userId) payload.user_id = userId;
      const res = await this.#postWithReauth(
        `/api/v1/sessions/${encodeURIComponent(sid)}/commit`,
        payload,
        { userId, timeoutMs: this.config.searchTimeoutMs },
      );
      if (!res.ok) {
        this.log.warn('[openviking] commitSession failed (sid=%s): HTTP %d', sid, res.status);
        return { ok: false, status: res.status };
      }
      return { ok: true, status: res.status, data: res.data };
    } catch (err) {
      this.log.warn('[openviking] commitSession error (sid=%s): %s', sid, err?.message ?? err);
      return { ok: false, error: err?.message ?? String(err) };
    }
  }

  /**
   * 拉取 MCP 共享上下文（仅在 `OVK_MCP_SHARED_CONTEXT=true` 且启用时执行；fail-soft 返回 []）。
   */
  async getSharedContext(query, { userId = '', limit = 5 } = {}) {
    if (!this.isEnabled() || !this.config.mcpSharedContext) return [];
    const q = String(query ?? '').trim();
    if (!q) return [];
    try {
      const payload = { query: q, limit };
      if (userId) payload.user_id = userId;
      const res = await this.#postWithReauth('/api/v1/search/shared', payload, {
        userId,
        timeoutMs: this.config.searchTimeoutMs,
      });
      if (!res.ok) {
        this.log.warn('[openviking] getSharedContext failed: HTTP %d', res.status);
        return [];
      }
      const normalized = normalizeSearchResults(res.data);
      return normalized ?? [];
    } catch (err) {
      this.log.warn('[openviking] getSharedContext error: %s', err?.message ?? err);
      return [];
    }
  }
}
