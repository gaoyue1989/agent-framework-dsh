/**
 * OpenSandbox 客户端（AF `sandbox/opensandbox/OpenSandboxClient` 的 TS 重写，对接
 * OpenSandbox HTTP 面：POST /v1/sandboxes（202 + {id, status}）、DELETE /v1/sandboxes/{id}/、
 * POST /v1/sandboxes/{id}/renew-expiration、容器内 POST /command（SSE 逐行 stdout）、
 * /files/upload|download|info、/directories/list、GET /ping 探活。
 *
 * create 契约（对齐 mock 与上游 §11）：body {timeout(秒), image, env, extensions.poolRef,
 * resource, entrypoint, metadata.session_id}；池耗尽 429 KUBERNETES::POOL_CAPACITY_EXHAUSTED。
 */
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { URL } from 'node:url';

/** POST/GET/DELETE 通用请求（http 简单封装；https 由 URL 协议决定走 tls）。 */
function httpCall(url, { method = 'GET', headers = {}, body = null, timeoutMs = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const request = target.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = request({
      hostname: target.hostname, port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: `${target.pathname}${target.search}`, method,
      headers: { ...headers, ...(body != null ? { 'Content-Length': Buffer.byteLength(body) } : {}) },
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('timeout', () => req.destroy(new Error(`request timeout after ${timeoutMs}ms`)));
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

/** 探活：容器内 /ping（200 = 活着；404/5xx = 未就绪/已死）。 */
export async function pingAlive({ baseUrl, apiKey, sandboxId, timeoutMs = 5000 }) {
  try {
    const res = await httpCall(`${baseUrl}/v1/sandboxes/${sandboxId}/proxies/execd/ping`, {
      method: 'GET', headers: authHeaders(apiKey), timeoutMs,
    });
    return res.status === 200;
  } catch {
    return false;
  }
}

const authHeaders = (apiKey) => (apiKey != null && apiKey !== '' ? { Authorization: `Bearer ${apiKey}` } : {});

/** 202 Accepted 载荷 → 沙箱句柄字段（id + state）。 */
const toSandbox = (payload) => ({ id: payload.id, state: payload.status?.state ?? payload.status, raw: payload });

/**
 * 创建沙箱。body 字段按 AF createNew：timeout（秒）、image、env、extensions.poolRef（池认领，
 * 耗尽 429）、resource（非池模式）、entrypoint、metadata.session_id（L7 注入）。
 * @returns {Promise<{id: string, state: string, raw: object}>}
 */
export async function createSandbox({ baseUrl, apiKey, timeoutSec = 3600, image = null, env = {}, poolRef = null, resource = null, entrypoint = null, metadata = null, timeoutMs = 30_000 }) {
  const body = JSON.stringify({
    timeout: timeoutSec,
    ...(image != null ? { image } : {}),
    ...(env != null && Object.keys(env).length > 0 ? { env } : {}),
    ...(poolRef != null ? { extensions: { poolRef } } : {}),
    ...(resource != null ? { resource } : {}),
    ...(entrypoint != null ? { entrypoint } : {}),
    ...(metadata != null ? { metadata } : {}),
  });
  const res = await httpCall(`${baseUrl}/v1/sandboxes`, {
    method: 'POST', headers: { ...authHeaders(apiKey), 'Content-Type': 'application/json' }, body, timeoutMs,
  });
  const text = res.body.toString('utf8');
  let payload = {};
  try { payload = JSON.parse(text); } catch { /* 保留原文于错误 */ }
  if (res.status === 202) return toSandbox(payload);
  throw new SandboxHttpError(res.status, payload.code ?? payload.message ?? text.slice(0, 200));
}

/** 删除沙箱（GC / 重建路径）；404 视为已死返回 false。 */
export async function deleteSandbox({ baseUrl, apiKey, sandboxId, timeoutMs = 30_000 }) {
  const res = await httpCall(`${baseUrl}/v1/sandboxes/${sandboxId}/`, {
    method: 'DELETE', headers: authHeaders(apiKey), timeoutMs,
  });
  if (res.status === 204 || res.status === 200) return true;
  if (res.status === 404) return false;
  throw new SandboxHttpError(res.status, res.body.toString('utf8').slice(0, 200));
}

/** 续期（生命周期 T2/T3：turn 收尾与长命令执行中刷新 expiresAt）；返回新 expiresAt 或 null（404 = 已被 GC）。 */
export async function renewExpiration({ baseUrl, apiKey, sandboxId, timeoutSec, timeoutMs = 30_000 }) {
  const res = await httpCall(`${baseUrl}/v1/sandboxes/${sandboxId}/renew-expiration`, {
    method: 'POST', headers: { ...authHeaders(apiKey), 'Content-Type': 'application/json' },
    body: JSON.stringify({ durationSeconds: timeoutSec }), timeoutMs,
  });
  if (res.status === 200 || res.status === 204) {
    try { return JSON.parse(res.body.toString('utf8')).expiresAt ?? null; } catch { return null; }
  }
  if (res.status === 404) return null;
  throw new SandboxHttpError(res.status, res.body.toString('utf8').slice(0, 200));
}

export class SandboxHttpError extends Error {
  constructor(status, message) {
    super(`OpenSandbox HTTP ${status}: ${message}`);
    this.name = 'SandboxHttpError';
    this.status = status;
  }
}

/**
 * 容器内命令执行（POST /command，SSE 逐行）：收集 stdout/exitCode。
 * @returns {Promise<{stdout: string, exitCode: number|null}>}
 */
export async function execCommand({ baseUrl, apiKey, sandboxId, command, timeoutMs = 120_000 }) {
  const res = await httpCall(`${baseUrl}/v1/sandboxes/${sandboxId}/proxies/execd/command`, {
    method: 'POST',
    headers: { ...authHeaders(apiKey), 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify({ command }),
    timeoutMs,
  });
  if (res.status !== 200) throw new SandboxHttpError(res.status, res.body.toString('utf8').slice(0, 200));
  const text = res.body.toString('utf8');
  let stdout = '';
  let exitCode = null;
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue;
    try {
      const evt = JSON.parse(line.slice(5).trim());
      if (evt.stdout != null) stdout += evt.stdout;
      if (evt.exitCode != null) exitCode = evt.exitCode;
    } catch { /* 跳过坏行 */ }
  }
  return { stdout, exitCode };
}

/** 读容器内文件（/files/download，GET ?filePath=）。 */
export async function downloadFile({ baseUrl, apiKey, sandboxId, path: filePath, timeoutMs = 60_000 }) {
  const res = await httpCall(`${baseUrl}/v1/sandboxes/${sandboxId}/proxies/execd/files/download?filePath=${encodeURIComponent(filePath)}`, {
    method: 'GET', headers: authHeaders(apiKey), timeoutMs,
  });
  if (res.status !== 200) throw new SandboxHttpError(res.status, res.body.toString('utf8').slice(0, 200));
  return res.body;
}

/** 列目录（/directories/list，GET ?dirPath=）。 */
export async function listDirectory({ baseUrl, apiKey, sandboxId, dirPath, timeoutMs = 60_000 }) {
  const res = await httpCall(`${baseUrl}/v1/sandboxes/${sandboxId}/proxies/execd/directories/list?dirPath=${encodeURIComponent(dirPath)}`, {
    method: 'GET', headers: authHeaders(apiKey), timeoutMs,
  });
  if (res.status !== 200) throw new SandboxHttpError(res.status, res.body.toString('utf8').slice(0, 200));
  try { return JSON.parse(res.body.toString('utf8')); } catch { return []; }
}
