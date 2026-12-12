/**
 * Streamable HTTP MCP 兼容层：修复 @modelcontextprotocol/client v2（dsh-mcp-client）
 * 在 versionNegotiation: { mode: "auto" } 下发送 `server/discover` 探针时，
 * 若 2025 代或自定义 MCP 服务端（如 mock-mcp-server.py）对未知方法返回
 * `{"jsonrpc":"2.0","error":{"code":-32601,"message":"Method not found"}}` 但省略 `id`
 *（或 `id: null`），SDK 的 ProbeWindow 因 `message.id !== pending.id` 丢弃回包并卡死 60s 的问题。
 *
 * 仅对已注册的 MCP URL 上发出的 `method === "server/discover"` POST 请求生效；
 * 对正常响应（含 `id` 或 `result`）与非 `application/json`（如 SSE 流）完全透明无副作用。
 *
 * @module @oaf/oaf-loader/mcp-fetch-compat
 */

const COMPAT_SYMBOL = Symbol.for('@oaf/oaf-loader/mcp-fetch-compat');

/** normalizedHref -> refCount */
const registeredUrls = new Map();

function normalizeUrl(raw) {
  try {
    return new URL(String(raw)).href;
  } catch {
    return null;
  }
}

function extractRequestUrl(input) {
  if (typeof input === 'string') return normalizeUrl(input);
  if (input instanceof URL) return input.href;
  if (input && typeof input === 'object' && typeof input.url === 'string') {
    return normalizeUrl(input.url);
  }
  return null;
}

function extractDiscoverProbeId(input, init) {
  const method = String(init?.method ?? (input && typeof input === 'object' ? input.method : '') ?? 'GET').toUpperCase();
  if (method !== 'POST') return undefined;
  const body = init?.body;
  if (typeof body !== 'string' || !body.includes('"server/discover"')) return undefined;
  try {
    const parsed = JSON.parse(body);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      && parsed.method === 'server/discover' && parsed.id !== undefined && parsed.id !== null) {
      return parsed.id;
    }
  } catch {
    // 非 JSON 请求体直接透传
  }
  return undefined;
}

/**
 * 修补缺失 `id`（或 `id: null`）的 `server/discover` JSON-RPC 错误回包，
 * 使 MCP SDK 的 ProbeWindow 立即识别 `-32601` 并回退到 legacy `initialize` 握手。
 */
export async function normalizeDiscoverErrorResponse(res, probeId) {
  const ct = String(res.headers?.get?.('content-type') ?? '').toLowerCase();
  if (!ct.includes('application/json')) return res;
  const text = await res.text();
  let body = text;
  let modified = false;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.id == null) {
      if (parsed.error && typeof parsed.error === 'object') {
        parsed.id = probeId;
        body = JSON.stringify(parsed);
        modified = true;
      } else if (parsed.result === undefined) {
        parsed.jsonrpc = parsed.jsonrpc ?? '2.0';
        parsed.id = probeId;
        parsed.error = { code: -32601, message: 'Method not found' };
        body = JSON.stringify(parsed);
        modified = true;
      }
    }
  } catch {
    // 不可解析则原样返回
  }
  const headers = new Headers(res.headers);
  if (modified) headers.delete('content-length');
  return new Response(body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

/** 幂等安装全局 fetch 兼容拦截器（仅对 registeredUrls 内的 server/discover POST 生效）。 */
export function installMcpFetchCompat() {
  const current = globalThis.fetch;
  if (typeof current !== 'function' || current[COMPAT_SYMBOL]) return;
  const wrapped = async function mcpCompatFetch(input, init) {
    let probeId;
    if (registeredUrls.size > 0) {
      const href = extractRequestUrl(input);
      if (href && registeredUrls.has(href)) {
        probeId = extractDiscoverProbeId(input, init);
      }
    }
    const res = await current.call(this, input, init);
    if (probeId !== undefined) {
      return normalizeDiscoverErrorResponse(res, probeId);
    }
    return res;
  };
  wrapped[COMPAT_SYMBOL] = true;
  globalThis.fetch = wrapped;
}

/**
 * 注册需要 `server/discover` 兼容的 streamable-http MCP URL，返回幂等注销函数。
 * @param {string} url
 * @returns {() => void}
 */
export function registerMcpCompatUrl(url) {
  const href = normalizeUrl(url);
  if (!href) return () => {};
  installMcpFetchCompat();
  registeredUrls.set(href, (registeredUrls.get(href) ?? 0) + 1);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    const count = (registeredUrls.get(href) ?? 0) - 1;
    if (count <= 0) registeredUrls.delete(href);
    else registeredUrls.set(href, count);
  };
}
