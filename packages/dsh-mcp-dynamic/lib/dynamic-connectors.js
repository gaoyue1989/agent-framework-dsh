/**
 * Buddy Dynamic Connectors & Catalog Client — AgentScope `io.agentmanager.framework.connector.*`
 * & `ConnectorToolFilterMiddleware` parity module (commit 45c94697).
 *
 * Pure ESM, Node 22, zero external dependencies.
 *
 * @module @oaf/oaf-server/dynamic-connectors
 */

export const MAX_CONNECTORS = 20;
const KEY_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const VERSION_RE = /^\d+\.\d+\.\d+$/;

export class ConnectorError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {number} [status=400]
   */
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'ConnectorError';
    this.code = code;
    this.errorMessage = message;
    this.status = status;
  }
}

/**
 * Validate and normalize a list of connector specs (`{ connectorKey, version }`).
 * Returns `null` when `raw == null`, throws `ConnectorError('invalid_connectors', ...)` on invalid input.
 */
export function validateConnectorSpecs(raw) {
  if (raw == null) return null;
  if (!Array.isArray(raw)) {
    throw new ConnectorError('invalid_connectors', 'connectors 必须为数组', 400);
  }
  if (raw.length > MAX_CONNECTORS) {
    throw new ConnectorError('invalid_connectors', `连接器数量超过上限: ${raw.length} > ${MAX_CONNECTORS}`, 400);
  }
  const normalized = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item !== 'object') {
      throw new ConnectorError('invalid_connectors', '连接器条目不能为空', 400);
    }
    const rawKey = item.connectorKey ?? item.connector_key;
    const rawVer = item.version;
    if (typeof rawKey !== 'string' || typeof rawVer !== 'string') {
      throw new ConnectorError('invalid_connectors', 'connectorKey 与 version 必须为字符串', 400);
    }
    const connectorKey = rawKey.trim();
    const version = rawVer.trim();
    if (!KEY_RE.test(connectorKey)) {
      throw new ConnectorError('invalid_connectors', `connectorKey 不合法: ${rawKey}`, 400);
    }
    if (!VERSION_RE.test(version)) {
      throw new ConnectorError('invalid_connectors', `version 不合法: ${rawVer}`, 400);
    }
    const dedup = `${connectorKey}@${version}`;
    if (seen.has(dedup)) {
      throw new ConnectorError('invalid_connectors', `重复连接器: ${dedup}`, 400);
    }
    seen.add(dedup);
    normalized.push(Object.freeze({ connectorKey, version }));
  }
  return Object.freeze(normalized);
}

/**
 * Parse connector specs from metadata (JSON string or array).
 */
export function parseConnectorSpecsFromMetadata(raw) {
  if (raw == null) return null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return Object.freeze([]);
    try {
      return validateConnectorSpecs(JSON.parse(trimmed));
    } catch (err) {
      if (err instanceof ConnectorError) throw err;
      throw new ConnectorError('invalid_connectors', 'connectors 格式不合法', 400);
    }
  }
  return validateConnectorSpecs(raw);
}

/**
 * Parse a connector definition payload returned by the Buddy internal catalog API.
 */
export function parseConnectorDefinition(node, spec, etag = null) {
  if (!node || typeof node !== 'object') {
    throw new ConnectorError('invalid_connector_definition', `连接器定义为空: ${spec.connectorKey}@${spec.version}`, 502);
  }
  const serversRaw = Array.isArray(node.mcpServers)
    ? node.mcpServers
    : (node.mcpServers && typeof node.mcpServers === 'object'
      ? Object.entries(node.mcpServers).map(([name, cfg]) => ({ server: name, ...(cfg && typeof cfg === 'object' ? cfg : {}) }))
      : (Array.isArray(node.servers) ? node.servers : []));

  const mcpServers = serversRaw.map((srv, idx) => {
    const serverName = String(srv.server ?? srv.name ?? `${spec.connectorKey}_${idx}`).trim();
    const url = srv.url != null ? String(srv.url).trim() : '';
    const transport = String(srv.transport ?? srv.type ?? 'streamable_http').trim();
    const headers = srv.headers && typeof srv.headers === 'object' ? { ...srv.headers } : {};
    const forwardHeaders = Array.isArray(srv.forwardHeaders ?? srv.forward_headers)
      ? (srv.forwardHeaders ?? srv.forward_headers).map((h) => String(h).trim()).filter(Boolean)
      : [];
    return Object.freeze({
      server: serverName,
      url,
      transport,
      headers,
      forwardHeaders,
    });
  });

  const tools = Array.isArray(node.tools)
    ? node.tools.map((t) => ({
      name: String(t.name ?? '').trim(),
      fullName: String(t.fullName ?? t.displayName ?? `mcp__${spec.connectorKey}__${t.name ?? ''}`).trim(),
      server: String(t.server ?? spec.connectorKey).trim(),
      description: String(t.description ?? ''),
      appOnly: Boolean(t.appOnly),
      directReturn: Boolean(t.directReturn),
      uiResourceUri: t.uiResourceUri ?? null,
    })).filter((t) => t.name)
    : [];

  return Object.freeze({
    connectorKey: spec.connectorKey,
    version: spec.version,
    etag: etag ?? null,
    displayName: String(node.displayName ?? node.name ?? spec.connectorKey),
    description: String(node.description ?? ''),
    mcpServers: Object.freeze(mcpServers),
    tools: Object.freeze(tools),
    forwardHeaders: Object.freeze(
      Array.from(new Set(mcpServers.flatMap((s) => s.forwardHeaders))),
    ),
  });
}

/**
 * Parse Buddy dynamic connector config from environment variables.
 */
export function parseDynamicConnectorConfig(env = process.env) {
  const rawEnabled = String(env?.BUDDY_CONNECTOR_REGISTRY_ENABLED ?? 'false').trim().toLowerCase();
  const enabled = rawEnabled === 'true' || rawEnabled === '1' || rawEnabled === 'yes';
  const chatInternalUrl = String(env?.BUDDY_CHAT_INTERNAL_URL ?? '').trim().replace(/\/+$/, '');
  const internalToken = String(env?.BUDDY_INTERNAL_TOKEN ?? '').trim();
  const requestTimeoutMs = Math.max(500, Number(env?.BUDDY_CONNECTOR_FETCH_TIMEOUT_MS ?? 5000) || 5000);
  const cacheTtlSeconds = Math.max(0, Number(env?.BUDDY_CONNECTOR_CACHE_TTL_SECONDS ?? 300) || 300);
  return Object.freeze({
    enabled,
    chatInternalUrl,
    internalToken,
    requestTimeoutMs,
    cacheTtlSeconds,
  });
}

/**
 * HTTP client for fetching connector definitions from Buddy internal catalog with TTL + ETag caching.
 */
export class ConnectorCatalogClient {
  constructor(config = parseDynamicConnectorConfig(), { fetchImpl = globalThis.fetch, nowFn = () => Date.now() } = {}) {
    this.config = config;
    this.fetchImpl = fetchImpl;
    this.nowFn = nowFn;
    /** @type {Map<string, { material: object, expiresAtMs: number, etag: string | null }>} */
    this.cache = new Map();
  }

  async fetchDefinition(spec) {
    const cacheKey = `${spec.connectorKey}@${spec.version}`;
    const now = this.nowFn();
    const cached = this.cache.get(cacheKey);
    if (cached && cached.expiresAtMs > now) {
      return cached.material;
    }

    if (!this.config.chatInternalUrl) {
      throw new ConnectorError('connector_catalog_unconfigured', 'BUDDY_CHAT_INTERNAL_URL 未配置', 500);
    }

    const url = `${this.config.chatInternalUrl}/internal/buddy/connectors/${encodeURIComponent(spec.connectorKey)}/${encodeURIComponent(spec.version)}`;
    const headers = { Accept: 'application/json' };
    if (this.config.internalToken) {
      headers['X-Buddy-Internal-Token'] = this.config.internalToken;
    }
    if (cached?.etag) {
      headers['If-None-Match'] = cached.etag;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.requestTimeoutMs);
    timer.unref?.();
    let res;
    try {
      res = await this.fetchImpl(url, { method: 'GET', headers, signal: controller.signal });
    } catch (err) {
      throw new ConnectorError('connector_fetch_failed', `拉取连接器失败 (${cacheKey}): ${err?.message ?? err}`, 502);
    } finally {
      clearTimeout(timer);
    }

    const ttlMs = this.config.cacheTtlSeconds * 1000;
    if (res.status === 304 && cached) {
      cached.expiresAtMs = now + ttlMs;
      return cached.material;
    }
    if (res.status === 404) {
      throw new ConnectorError('connector_not_found', `连接器不存在: ${cacheKey}`, 404);
    }
    if (!res.ok) {
      throw new ConnectorError('connector_fetch_failed', `拉取连接器 HTTP ${res.status}: ${cacheKey}`, 502);
    }

    const etag = res.headers?.get?.('etag') ?? null;
    let body;
    try {
      body = await res.json();
    } catch (err) {
      throw new ConnectorError('invalid_connector_definition', `连接器定义 JSON 解析失败 (${cacheKey}): ${err?.message ?? err}`, 502);
    }
    const material = parseConnectorDefinition(body, spec, etag);
    if (ttlMs > 0) {
      this.cache.set(cacheKey, { material, expiresAtMs: now + ttlMs, etag });
    }
    return material;
  }
}

/**
 * Dynamic connector registry service: resolves per-turn connector specs, tracks registered
 * dynamic tools, and filters tool visibility to active connectors.
 */
export class DynamicConnectorService {
  constructor(config = parseDynamicConnectorConfig(), { catalogClient = null } = {}) {
    this.config = config;
    this.catalogClient = catalogClient ?? new ConnectorCatalogClient(config);
    /** @type {Map<string, object>} connectorKey@version -> material */
    this.registered = new Map();
  }

  get enabled() {
    return Boolean(this.config.enabled);
  }

  async resolve(specs) {
    const validated = validateConnectorSpecs(specs);
    if (!validated || validated.length === 0) return [];
    if (!this.enabled) {
      throw new ConnectorError('connector_registry_disabled', '连接器注册中心未启用', 500);
    }
    const materials = await Promise.all(validated.map((spec) => this.catalogClient.fetchDefinition(spec)));
    for (const mat of materials) {
      this.registered.set(`${mat.connectorKey}@${mat.version}`, mat);
    }
    return materials;
  }

  getDynamicTools() {
    const seen = new Set();
    const out = [];
    for (const mat of this.registered.values()) {
      for (const tool of mat.tools ?? []) {
        const key = `${tool.server}::${tool.name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(tool);
      }
    }
    return out;
  }

  /**
   * Filter tool definitions so dynamic connector tools are only visible when their
   * connector is active for the current turn (AF `ConnectorToolFilterMiddleware` parity).
   */
  filterToolsForTurn(tools, activeMaterials) {
    if (!Array.isArray(tools) || tools.length === 0) return tools ?? [];
    const registeredDynamicNames = new Set();
    for (const mat of this.registered.values()) {
      for (const t of mat.tools ?? []) {
        registeredDynamicNames.add(t.name);
        registeredDynamicNames.add(t.fullName);
      }
    }
    if (registeredDynamicNames.size === 0) return tools;
    const activeNames = new Set();
    for (const mat of activeMaterials ?? []) {
      for (const t of mat.tools ?? []) {
        activeNames.add(t.name);
        activeNames.add(t.fullName);
      }
    }
    return tools.filter((t) => {
      const name = String(t?.name ?? '');
      const fullName = String(t?.fullName ?? '');
      const isDynamic = registeredDynamicNames.has(name) || (fullName && registeredDynamicNames.has(fullName));
      if (!isDynamic) return true;
      return activeNames.has(name) || (fullName && activeNames.has(fullName));
    });
  }
}
