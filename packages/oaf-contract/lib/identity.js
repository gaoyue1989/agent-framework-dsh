/**
 * 身份与会话键命名空间——AF `service/SessionAccessGuard` / `service/SessionKeyNamespace` /
 * `util/PathSafe` 的逐条移植（issue #158 IDOR 修复、#558 命名空间裁决）。
 *
 * 请求者身份 = `X-User-Id` 头 > 匿名 `debug-user`（与 chat 的 userId 解析同口径）。
 * 所有按 sessionId 操作的端点在读写前都走 ownedBy：非归属一律 404（不泄露会话存在性）。
 */

/** 无 X-User-Id 头时的匿名身份（与 chat 的缺省 userId 一致） */
export const ANONYMOUS_USER = 'debug-user';

/** session_user 占位归属（PATCH 先于首聊补建的行）：不构成归属主张 */
export const PLACEHOLDER_USER = 'unknown';

// PathSafe.UNSAFE：Windows 非法字符 + 反斜杠 + 控制字符（Java \p{Cntrl} = [\x00-\x1F\x7F]）
const UNSAFE = /[:*?"<>|%\\[\u0000-\u001f\u007f]/g;
// Java String.trim() 只剥 ≤ U+0020 的字符；Java 正则 \s = [ \t\n\x0B\f\r]
const JAVA_TRIM_LEAD = /^[\u0000-\u0020]+/;
const JAVA_TRIM_TRAIL = /[\u0000-\u0020]+$/;
const JAVA_BLANK = /^[ \t\n\u000b\f\r]*$/;
const JAVA_WS = /[ \t\n\u000b\f\r]+/g;

/** Java `String.isBlank()`：null 或全是 Java 空白。 */
export const isJavaBlank = s => s == null || JAVA_BLANK.test(s);

/**
 * 把字符串安全化为路径段（AF PathSafe.sanitize）：
 * null/blank → "unknown"；非法字符与 `..` → 下划线；trim、折叠空白；清空后 → "unknown"；超 128 截断。
 */
export function pathSafe(key) {
  if (key == null || JAVA_BLANK.test(String(key))) return 'unknown';
  let s = String(key).replace(UNSAFE, '_');
  s = s.replaceAll('..', '_');
  s = s.replace(JAVA_TRIM_LEAD, '').replace(JAVA_TRIM_TRAIL, '');
  s = s.replace(JAVA_WS, ' ');
  if (s === '' || /^_+$/.test(s)) return 'unknown';
  return s.length > 128 ? s.slice(0, 128) : s;
}

/** 请求者身份归一：头缺失/空白 → 匿名；占位值同样归匿名（AF SessionAccessGuard.normalizeRequester）。 */
export function normalizeRequester(headerUserId) {
  if (isJavaBlank(headerUserId)) return ANONYMOUS_USER;
  const sanitized = pathSafe(headerUserId);
  return sanitized === PLACEHOLDER_USER ? ANONYMOUS_USER : sanitized;
}

const lower = s => String(s).toLowerCase();

function isUserIdentityLowerCase(lowered) {
  return /^u-\d+(__[a-z0-9][a-z0-9_-]{0,63})?$/.test(lowered) || lowered === ANONYMOUS_USER;
}

/** 用户身份键：网关注入的 `u-{uid}` / 复合伙伴身份 `u-{uid}__{buddyKey}` 或匿名 `debug-user`（大小写不敏感）。 */
export function isUserIdentity(value) {
  return value != null && isUserIdentityLowerCase(lower(value));
}

/** 复合伙伴身份提取基础 userId（`u-42__ui-designer` → `u-42`；其余原样返回；AF SessionKeyNamespace.baseUserId）。 */
export function baseUserId(value) {
  if (value == null) return null;
  const text = String(value);
  const idx = text.indexOf('__');
  if (idx <= 0 || !isUserIdentity(text)) return text;
  return text.slice(0, idx);
}

/** Channel 链路网关派生的会话键：`gw-` + 12 位 hex。 */
export function isGatewaySessionId(value) {
  return value != null && /^gw-[0-9a-f]{12}$/.test(value);
}

/** 保留命名空间：客户端 sessionId 不得认领（用户身份 + 网关运行时键，大小写不敏感）。 */
export function isReservedSessionId(value) {
  if (value == null) return false;
  const lowered = lower(value);
  return lowered.startsWith('gw-') || isUserIdentityLowerCase(lowered);
}

/** 归属判定：无映射行放行（存量会话）；占位行不构成归属；其余要求严格相等。 */
export function isOwner(owner, requester) {
  return owner == null || owner === PLACEHOLDER_USER || owner === requester;
}

/**
 * 归属裁决（AF SessionAccessGuard.ownedBy）：true = 放行。
 *
 * @param store `{ existsAsUserId(sessionId), findUserIdBySession(sessionId) }`——均为 async
 * @param sessionId   已 pathSafe 的会话 ID
 * @param headerUserId X-User-Id 头原值（可空）
 */
export async function ownedBy(store, sessionId, headerUserId) {
  if (isReservedSessionId(sessionId)) return false;
  const requester = normalizeRequester(headerUserId);
  if (sessionId !== requester && (await store.existsAsUserId(sessionId))) return false;
  return isOwner(await store.findUserIdBySession(sessionId), requester);
}

/**
 * 已建立归属的会话所有者（fail-closed，issue #559；浏览器接管/VNC 等实时控制端点用）：
 * 无映射行/占位行不构成归属证明，一律返回 null。
 */
export async function establishedOwner(store, sessionId, headerUserId) {
  if (isReservedSessionId(sessionId)) return null;
  const requester = normalizeRequester(headerUserId);
  if (sessionId !== requester && (await store.existsAsUserId(sessionId))) return null;
  const owner = await store.findUserIdBySession(sessionId);
  if (owner == null || owner === PLACEHOLDER_USER || owner !== requester) return null;
  return owner;
}
