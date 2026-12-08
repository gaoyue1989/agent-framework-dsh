/**
 * HTTP 公共件——AF `controller/GlobalExceptionHandler` / `util/PathSafe` / 身份头的对位。
 *
 * - JSON 响应的 Content-Type 恒为 `application/json`（AF 走 Jackson 转换器，不带 charset）
 * - 错误一律 `{error, message}` 信封（@oaf/oaf-contract/errors 的 HttpError），未预期异常落 500 internal_error
 * - 未匹配路径 404 `not_found`；URI 含 `;` 等被 Spring 防火墙拒绝的请求不进任何 handler，
 *   回 Spring Boot 默认错误体
 *
 * @module oaf-server/http（经 @oaf/oaf-server 内部使用）
 */
import { bodyNotReadable, toHttpError } from '@oaf/oaf-contract/errors';
import { normalizeRequester, pathSafe } from '@oaf/oaf-contract/identity';

/** Spring 的 CORS 处理器在「无 handler」404 上留下的 Vary（其余 JSON 响应不带） */
const VARY_CORS = 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers';
/** 请求体缺省上限（与 dsh 既有读入上限一致） */
const DEFAULT_BODY_LIMIT = 32 * 1024 * 1024;

export function sendJson(res, code, body, extraHeaders) {
  res.writeHead(code, { 'Content-Type': 'application/json', ...(extraHeaders ?? {}) });
  res.end(JSON.stringify(body));
}

/** 统一错误出口：HttpError → 信封 + 状态码；其余异常 → 500 internal_error（不回显内部文案）。 */
export function sendHttpError(res, err) {
  const http = toHttpError(err);
  if (http.status === 500) console.error('[oaf-server] internal_error:', err);
  sendJson(res, http.status, http.body(), http.error === 'not_found' ? { Vary: VARY_CORS } : undefined);
}

/** 未匹配路径/条件端点未装配（AF NoResourceFoundException）。path 为不带前导斜杠的资源路径。 */
export function sendNotFound(res, path) {
  sendJson(res, 404, { error: 'not_found', message: `请求的资源不存在: ${String(path).replace(/^\/+/, '')}` }, { Vary: VARY_CORS });
}

/** Spring Boot 默认错误体（URI 含 `;` 被防火墙拒绝时不经 GlobalExceptionHandler）。 */
export function sendSpringNotFound(res, path) {
  sendJson(res, 404, {
    timestamp: new Date().toISOString().replace('Z', '+00:00'),
    status: 404,
    error: 'Not Found',
    path,
  });
}

/** 请求路径（不含查询串）。 */
export function requestPath(req) {
  return String(req.url ?? '/').split('?')[0];
}

/** 请求路径里的会话段：解码后 pathSafe（AF 的 `sessionId = PathSafe.sanitize(sessionId)`）。 */
export function pathSessionId(raw) {
  let decoded = String(raw ?? '');
  try { decoded = decodeURIComponent(decoded); } catch { /* 保留原样 */ }
  return pathSafe(decoded);
}

/** X-User-Id 头原值（缺失为 null）——归属校验按原值走，展示/落库用 requesterOf。 */
export function headerUserId(req) {
  const value = req.headers['x-user-id'];
  return value == null || value === '' ? null : String(value);
}

/** 请求者身份（AF SessionAccessGuard.normalizeRequester：头缺失/空白 → debug-user）。 */
export function requesterOf(req) {
  return normalizeRequester(headerUserId(req));
}

/** 读完整请求体；超限抛 413。 */
export async function readBody(req, limitBytes = DEFAULT_BODY_LIMIT) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limitBytes) {
      const err = new Error('request body too large');
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * 读 JSON 请求体（AF `@RequestBody`：缺失或非法 JSON 都是 400 bad_request「请求体格式不合法」）。
 * @returns 解析后的对象；非对象 JSON（数字/数组等）按 AF Jackson 的 record 反序列化语义视为空对象
 */
export async function readJson(req, limitBytes = 1024 * 1024) {
  const text = (await readBody(req, limitBytes)).toString('utf8');
  if (text.trim() === '') throw bodyNotReadable();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw bodyNotReadable();
  }
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}
