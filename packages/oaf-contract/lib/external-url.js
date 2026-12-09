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

// ── ExternalUrlGuard（present_url 外部交付物代理下载的白名单裁决）──

const IPV6_BRACKET = /^\[(.+)\]$/;

/** java.util.URI 的 effectivePort：显式端口优先，否则按 scheme 缺省（http 80 / https 443）。 */
const effectivePort = (protocol, port) => (port ? port : (protocol === 'https:' ? 443 : 80));

/** 路径编码规范性：normalize 不解码 percent-encoding，穿越类编码与反斜杠须显式拒绝。 */
function hasNoEncodedTraversal(rawPath) {
  if (rawPath == null) return true;
  if (rawPath.includes('\\')) return false;
  const lower = rawPath.toLowerCase();
  return !lower.includes('%2e') && !lower.includes('%2f') && !lower.includes('%5c');
}

/** 主机匹配：大小写不敏感；IPv6 字面量按文本比对（Java 侧按 InetAddress 归一，极罕见形态不等价）。 */
function hostsMatch(a, b) {
  if (a.toLowerCase() === b.toLowerCase()) return true;
  const ma = IPV6_BRACKET.exec(a);
  const mb = IPV6_BRACKET.exec(b);
  return ma != null && mb != null && ma[1].toLowerCase() === mb[1].toLowerCase();
}

function parseUrlLoose(url) {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/**
 * 白名单裁决（AF util/ExternalUrlGuard.allowlisted）：URL 与各前缀按 scheme / 有效端口 / 主机 /
 * 路径段边界比较，通过返回 WHATWG URL（Java 侧返回 normalize 后的 URI），拒绝返回 null。
 * 带 userinfo、非 http(s)、含 %2e/%2f/%5c 或反斜杠的路径一律拒绝（SSRF / 路径穿越收敛）。
 * @param {string} url 待裁决的绝对 URL
 * @param {string[] | readonly string[]} prefixes 形如 `https://host[:port]/base` 的前缀白名单
 * @returns {URL|null}
 */
export function externalUrlAllowlisted(url, prefixes) {
  if (url == null || prefixes == null || prefixes.length === 0) return null;
  const raw = String(url).trim();
  // 反斜杠：WHATWG URL 会把它归一成 /（Java URI.create 直接解析失败拒绝），按原样字符串先判
  if (raw.includes('\\')) return null;
  const uri = parseUrlLoose(raw);
  if (uri == null) return null;
  if (uri.protocol !== 'http:' && uri.protocol !== 'https:') return null;
  const host = uri.hostname;
  // userinfo：Java 的 getRawUserInfo 对 `http://@host` 返回 ""（非 null 同样拒绝）；
  // WHATWG URL 会把空 userinfo 归一掉，按原样字符串的 authority 段判
  if (!host || AUTHORITY_USERINFO.test(raw)) return null;
  const rawPath = (RAW_PATH.exec(raw)?.[1] ?? '') || '/';
  if (!hasNoEncodedTraversal(rawPath)) return null;
  const port = effectivePort(uri.protocol, uri.port ? Number(uri.port) : 0);
  for (const prefix of prefixes) {
    const rawPrefix = String(prefix).trim();
    if (rawPrefix.includes('\\')) continue;
    const p = parseUrlLoose(rawPrefix);
    if (p == null) continue;
    if (p.protocol !== uri.protocol || !p.hostname || AUTHORITY_USERINFO.test(rawPrefix)
      || port !== effectivePort(p.protocol, p.port ? Number(p.port) : 0)
      || !hostsMatch(host, p.hostname)) continue;
    const pPath = (RAW_PATH.exec(rawPrefix)?.[1] ?? '') || '/';
    if (pPath == null || pPath === '' || pPath === '/') return uri;
    if (!hasNoEncodedTraversal(pPath)) continue;
    const base = pPath.endsWith('/') ? pPath.slice(0, -1) : pPath;
    const path = rawPath.endsWith('/') && pPath === '/' ? '/' : uri.pathname;
    if (path === base || path.startsWith(`${base}/`)) return uri;
  }
  return null;
}

/** authority 段（// 与第一个 / ? # 之间）里是否有 @（userinfo present，含空 userinfo）。 */
const AUTHORITY_USERINFO = /\/\/[^/?#]*@/;
/** URL 里的 raw path 段（authority 之后、?/# 之前）；WHATWG 会把 %2e 归一成点段，穿越检查须用原样字节。 */
const RAW_PATH = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*([^?#]*)/;

