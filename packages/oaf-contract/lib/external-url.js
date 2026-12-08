/**
 * 子路径部署的前缀感知——AF `util/ExternalUrlSupport` 的移植（subpath-routing-design §3.1）。
 *
 * 代理层剥前缀转发并注入 `X-Forwarded-Prefix`（配套 `X-Forwarded-Proto`/`X-Forwarded-Host`），
 * 服务据此修正对外下发的自引用 URL（agent-card url、file_ready 的 download_url、endpoints 广告）。
 * 直连（无代理头）时全部返回 null，调用方回落现状行为。
 *
 * 入参 `headers` 是 Node 风格的全小写头表；多值头取首个 token。
 */

/** 前缀规范化：去空白、多值取首、剥全部尾斜杠；"/" 与空值归一为 null（无前缀）。 */
export function normalizePrefix(raw) {
  if (raw == null) return null;
  let s = String(raw).trim();
  const comma = s.indexOf(',');
  if (comma >= 0) s = s.slice(0, comma).trim();
  while (s.endsWith('/')) s = s.slice(0, -1);
  return s === '' || s === '/' ? null : s;
}

function firstToken(value) {
  if (value == null) return null;
  let s = String(value).trim();
  const comma = s.indexOf(',');
  if (comma >= 0) s = s.slice(0, comma).trim();
  return s === '' ? null : s;
}

/** 规范化外部前缀（如 "/agent/foo"）；无 X-Forwarded-Prefix 头返回 null。 */
export function forwardedPrefix(headers) {
  return normalizePrefix(headers?.['x-forwarded-prefix']);
}

/**
 * 302 Location 等路由语义出口可用的前缀（issue #116）：必须以单个 `/` 开头——
 * 拒绝协议相对（`//evil.com`）与绝对 URL 形态的开放重定向；不合法视为无前缀。
 */
export function safeLocationPrefix(headers) {
  const prefix = forwardedPrefix(headers);
  if (prefix == null || !prefix.startsWith('/') || prefix.startsWith('//')) return null;
  for (const ch of prefix) {
    const code = ch.codePointAt(0);
    if (ch === '\\' || code <= 0x20 || code === 0x7f || /\s/u.test(ch)) return null;
  }
  return prefix;
}

/**
 * 外部基址（如 "http://host:30080/agent/foo"，无尾斜杠）；无前缀头返回 null。
 * scheme/host 优先取代理链声明（X-Forwarded-Proto / X-Forwarded-Host，多值取首），缺失回落本跳观察值。
 *
 * @param headers 全小写头表
 * @param observed `{ scheme, host }`：本跳请求的观察值（host 缺省回落 `host` 头）
 */
export function externalBase(headers, observed = {}) {
  const prefix = forwardedPrefix(headers);
  if (prefix == null) return null;
  const scheme = firstToken(headers?.['x-forwarded-proto']) ?? observed.scheme ?? 'http';
  let host = firstToken(headers?.['x-forwarded-host']) ?? headers?.host ?? null;
  if (host == null || String(host).trim() === '') host = observed.serverNamePort ?? null;
  if (host == null) return null;
  return `${scheme}://${host}${prefix}`;
}
