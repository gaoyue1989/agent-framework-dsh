/**
 * OpenSandbox 客户端（AF `sandbox/opensandbox/OpenSandboxClient` + `OpenSandboxEndpoints`
 * 的 TS 重写，对齐上游 OpenSandbox HTTP 面与 e2e mock sandbox-server.mjs）：
 *
 * 控制面：POST /v1/sandboxes（202 + {id, status}）、GET /v1/sandboxes/{id}/（200/404）、
 * DELETE /v1/sandboxes/{id}/（204）、POST /v1/sandboxes/{id}/renew-expiration。
 * 数据面：GET /v1/sandboxes/{id}/endpoints/{execdPort} → {endpoint: "host:port/path"}
 * （录制件形态：server 代理路径，端口不变）→ 此后 ping /command /files/* 全部走该前缀。
 * /command 事件流（NDJSON 逐行）：{type:'init'|'ping'} → {type:'stdout'|'stderr', text}*
 * → {type:'execution_complete'} | {type:'error', error:{ename, evalue, traceback}}。
 * 文件：POST /files/upload（multipart：metadata JSON{path} + file 字节）、
 * GET /files/download?path=、GET /files/info?path=（可多个）。
 */
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { URL } from 'node:url';

/** 默认 execd 端口（AF EXECD_PORT）。 */
export const EXECD_PORT_DEFAULT = 44772;

const authHeaders = (apiKey) => (apiKey != null && apiKey !== '' ? { Authorization: `Bearer ${apiKey}` } : {});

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

export class SandboxHttpError extends Error {
  constructor(status, message) {
    super(`OpenSandbox HTTP ${status}: ${message}`);
    this.name = 'SandboxHttpError';
    this.status = status;
  }
}

/** 202 Accepted 载荷 → 沙箱句柄（id + state）。 */
const toSandbox = (payload) => ({ id: payload.id, state: payload.status?.state ?? payload.status, raw: payload });

/**
 * 创建沙箱。body {timeout(秒), image, env, extensions.poolRef, resource, entrypoint,
 * metadata.session_id}；池耗尽 429 KUBERNETES::POOL_CAPACITY_EXHAUSTED → SandboxHttpError。
 */
export async function createSandbox({ baseUrl, apiKey, timeoutSec = 3600, image = null, env = {}, poolRef = null, resource = null, entrypoint = null, metadata = null, timeoutMs = 30_000 }) {
  const body = JSON.stringify({
    timeout: timeoutSec,
    ...(image != null ? { image } : {}),
    ...(env != null && Object.keys(env).length > 0 ? { env } : {}),
    ...(poolRef != null && poolRef !== '' ? { extensions: { poolRef } } : {}),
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

/** 删除沙箱（GC / 懒删重建路径）；404 视为已死返回 false。 */
export async function deleteSandbox({ baseUrl, apiKey, sandboxId, timeoutMs = 30_000 }) {
  const res = await httpCall(`${baseUrl}/v1/sandboxes/${sandboxId}/`, {
    method: 'DELETE', headers: authHeaders(apiKey), timeoutMs,
  });
  if (res.status === 204 || res.status === 200) return true;
  if (res.status === 404) return false;
  throw new SandboxHttpError(res.status, res.body.toString('utf8').slice(0, 200));
}

/** 续期（T2/T3 信号）；返回新 expiresAt 或 null（404/410 = 已被 GC，配额即时释放）。 */
export async function renewExpiration({ baseUrl, apiKey, sandboxId, timeoutSec, expiresAt = null, timeoutMs = 30_000 }) {
  const targetExpiresAt = expiresAt ?? new Date(Date.now() + Math.max(1, Number(timeoutSec) || 60) * 1000).toISOString();
  const res = await httpCall(`${baseUrl}/v1/sandboxes/${sandboxId}/renew-expiration`, {
    method: 'POST', headers: { ...authHeaders(apiKey), 'Content-Type': 'application/json' },
    body: JSON.stringify({ expiresAt: targetExpiresAt }), timeoutMs,
  });
  if (res.status === 200 || res.status === 204) {
    try { return JSON.parse(res.body.toString('utf8')).expiresAt ?? targetExpiresAt; } catch { return targetExpiresAt; }
  }
  if (res.status === 404 || res.status === 410) return null;
  throw new SandboxHttpError(res.status, res.body.toString('utf8').slice(0, 200));
}

/**
 * 数据面代理基址解析（OpenSandboxEndpoints）：GET /endpoints/{execdPort} →
 * {endpoint: "host:port/path"}；endpoint 已带 scheme 则原样，否则补 http://。
 * 调用方按 sandbox 缓存结果（代理路径端口不变，代内稳定）。
 */
export async function resolveProxyBase({ baseUrl, apiKey, sandboxId, execdPort = EXECD_PORT_DEFAULT, timeoutMs = 10_000 }) {
  const res = await httpCall(`${baseUrl}/v1/sandboxes/${sandboxId}/endpoints/${execdPort}`, {
    method: 'GET', headers: authHeaders(apiKey), timeoutMs,
  });
  if (res.status !== 200) throw new SandboxHttpError(res.status, res.body.toString('utf8').slice(0, 200));
  let endpoint = '';
  try { endpoint = String(JSON.parse(res.body.toString('utf8')).endpoint ?? ''); } catch { /* 保留空 */ }
  if (endpoint === '') throw new SandboxHttpError(res.status, 'empty endpoint');
  return /^https?:\/\//.test(endpoint) ? endpoint : `http://${endpoint}`;
}

/** 探活：代理面 /ping（200 = 活着）。 */
export async function pingAlive({ baseUrl, apiKey, sandboxId, execdPort = EXECD_PORT_DEFAULT, timeoutMs = 5000 }) {
  try {
    const base = await resolveProxyBase({ baseUrl, apiKey, sandboxId, execdPort, timeoutMs });
    const res = await httpCall(`${base}/ping`, { method: 'GET', headers: authHeaders(apiKey), timeoutMs });
    return res.status === 200;
  } catch {
    return false;
  }
}

/**
 * 容器内命令执行（POST /command，NDJSON 事件流逐行）。
 * @returns {Promise<{exitCode: number|null, stdout: string, stderr: string}>}
 */
export async function execCommand({ baseUrl, apiKey, sandboxId, command, execdPort = EXECD_PORT_DEFAULT, timeoutMs = 240_000 }) {
  const base = await resolveProxyBase({ baseUrl, apiKey, sandboxId, execdPort });
  const res = await httpCall(`${base}/command`, {
    method: 'POST',
    headers: { ...authHeaders(apiKey), 'Content-Type': 'application/json' },
    body: JSON.stringify({ command }),
    timeoutMs,
  });
  if (res.status !== 200) throw new SandboxHttpError(res.status, res.body.toString('utf8').slice(0, 200));
  let stdout = '';
  let stderr = '';
  let exitCode = null;
  let error = null;
  for (const line of res.body.toString('utf8').split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    // 兼容 SSE data: 前缀与 NDJSON 裸行两形态（真实 execd / mock）
    const jsonText = trimmed.startsWith('data:') ? trimmed.slice(5).trim() : trimmed;
    let evt;
    try { evt = JSON.parse(jsonText); } catch { continue; }
    if (evt.type === 'stdout' && evt.text != null) stdout += (stdout === '' ? '' : '\n') + evt.text;
    else if (evt.type === 'stderr' && evt.text != null) stderr += (stderr === '' ? '' : '\n') + evt.text;
    else if (evt.type === 'execution_complete') exitCode = evt.exitCode ?? 0;
    else if (evt.type === 'error') {
      exitCode = Number(evt.error?.evalue ?? -1);
      error = evt.error?.ename ?? 'CommandExecError';
      if (Array.isArray(evt.error?.traceback) && evt.error.traceback.length > 0) {
        stderr += (stderr === '' ? '' : '\n') + evt.error.traceback.join('\n');
      }
    }
  }
  return { exitCode, stdout, stderr, ...(error != null ? { error } : {}) };
}

/** multipart 编码：metadata JSON{path} + file 原始字节（mock parseMultipart 按 name 取 part）。 */
function multipartBody(metaObj, fileName, bytes) {
  const boundary = `----oaf${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="metadata"\r\nContent-Type: application/json\r\n\r\n`
    + `${JSON.stringify(metaObj)}\r\n`
    + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return { body: Buffer.concat([head, bytes, tail]), contentType: `multipart/form-data; boundary=${boundary}` };
}

/** 写容器内文件（/files/upload：metadata {path} + 字节；对齐真实 execd 原样落盘）。 */
export async function uploadFile({ baseUrl, apiKey, sandboxId, path: filePath, bytes, execdPort = EXECD_PORT_DEFAULT, timeoutMs = 60_000 }) {
  const base = await resolveProxyBase({ baseUrl, apiKey, sandboxId, execdPort });
  const { body, contentType } = multipartBody({ path: filePath }, filePath.split('/').pop() ?? 'file', bytes);
  const res = await httpCall(`${base}/files/upload`, {
    method: 'POST', headers: { ...authHeaders(apiKey), 'Content-Type': contentType }, body, timeoutMs,
  });
  if (res.status !== 200) throw new SandboxHttpError(res.status, res.body.toString('utf8').slice(0, 200));
  return true;
}

/** 读容器内文件（/files/download?path=）；404 → null。 */
export async function downloadFile({ baseUrl, apiKey, sandboxId, path: filePath, execdPort = EXECD_PORT_DEFAULT, timeoutMs = 60_000 }) {
  const base = await resolveProxyBase({ baseUrl, apiKey, sandboxId, execdPort });
  const res = await httpCall(`${base}/files/download?path=${encodeURIComponent(filePath)}`, {
    method: 'GET', headers: authHeaders(apiKey), timeoutMs,
  });
  if (res.status === 404) return null;
  if (res.status !== 200) throw new SandboxHttpError(res.status, res.body.toString('utf8').slice(0, 200));
  return res.body;
}

/** 批量文件信息（/files/info?path=…&path=…）；返回 {path → {path,size,type,...}}，缺失键 = 不存在。 */
export async function fileInfo({ baseUrl, apiKey, sandboxId, paths, execdPort = EXECD_PORT_DEFAULT, timeoutMs = 30_000 }) {
  const base = await resolveProxyBase({ baseUrl, apiKey, sandboxId, execdPort });
  const qs = paths.map((p) => `path=${encodeURIComponent(p)}`).join('&');
  const res = await httpCall(`${base}/files/info?${qs}`, { method: 'GET', headers: authHeaders(apiKey), timeoutMs });
  if (res.status !== 200) throw new SandboxHttpError(res.status, res.body.toString('utf8').slice(0, 200));
  try { return JSON.parse(res.body.toString('utf8')); } catch { return {}; }
}
