/**
 * S3 对象存储客户端（AWS Signature Version 4）与技能目录同步服务。
 *
 * - 零第三方依赖：Node 22 原生 `node:crypto`、`node:fs/promises`、`node:path`、全局 `fetch`。
 * - 配置解析与 upstream AgentScope `application.yml`（`FILE_STORAGE_*`、`SKILL_STORAGE_*`）完全对齐。
 * - 支持 path-style（`endpoint/bucket/key`）与 virtual-hosted-style（`bucket.host/key`）URL。
 *
 * @module oaf-server/s3-storage
 */
import { createHash, createHmac } from 'node:crypto';
import { access, mkdir, writeFile } from 'node:fs/promises';
import { dirname, posix, resolve, sep } from 'node:path';

const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const noopLog = { debug() {}, info() {}, warn() {}, error() {} };

function parseIntOr(value, fallback, min = 0) {
  if (value == null || String(value).trim() === '') return fallback;
  const n = Number.parseInt(String(value).trim(), 10);
  if (!Number.isFinite(n) || n < min) return fallback;
  return n;
}

function parseBool(value, fallback) {
  if (value == null || String(value).trim() === '') return fallback;
  const norm = String(value).trim().toLowerCase();
  if (norm === 'true' || norm === '1' || norm === 'yes') return true;
  if (norm === 'false' || norm === '0' || norm === 'no') return false;
  return fallback;
}

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

function hmac(key, data) {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

function hmacHex(key, data) {
  return createHmac('sha256', key).update(data, 'utf8').digest('hex');
}

/** RFC 3986 URI 编码（AWS SigV4 要求编码 ! ' ( ) * 等字符）。 */
function awsUriEncode(str, encodeSlash = true) {
  let out = '';
  for (const ch of Buffer.from(String(str), 'utf8')) {
    const isUnreserved =
      (ch >= 0x41 && ch <= 0x5a) || // A-Z
      (ch >= 0x61 && ch <= 0x7a) || // a-z
      (ch >= 0x30 && ch <= 0x39) || // 0-9
      ch === 0x5f || ch === 0x2d || ch === 0x7e || ch === 0x2e; // _ - ~ .
    if (isUnreserved || (!encodeSlash && ch === 0x2f)) {
      out += String.fromCharCode(ch);
    } else {
      out += `%${ch.toString(16).toUpperCase().padStart(2, '0')}`;
    }
  }
  return out;
}

function formatAmzDate(date) {
  const d = date instanceof Date ? date : new Date(date);
  const pad = n => String(n).padStart(2, '0');
  const dateStamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
  const amzDate = `${dateStamp}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
  return { dateStamp, amzDate };
}

function normalizePrefix(prefix) {
  return String(prefix ?? '').trim().replace(/^\/+/, '').replace(/\/+$/, '');
}

/**
 * 解析文件存储配置（与 AgentScope `agent.file.storage-*` / `FILE_STORAGE_*` 对齐）。
 */
export function parseFileS3Config(env = process.env) {
  const rawType = String(env.FILE_STORAGE_TYPE ?? 'local').trim().toLowerCase();
  return {
    type: rawType === 's3' ? 's3' : 'local',
    localDir: String(env.FILE_STORAGE_LOCAL_DIR ?? '/data/files').trim() || '/data/files',
    endpoint: String(env.FILE_STORAGE_S3_ENDPOINT ?? '').trim().replace(/\/+$/, ''),
    accessKeyId: String(env.FILE_STORAGE_S3_ACCESS_KEY ?? '').trim(),
    secretAccessKey: String(env.FILE_STORAGE_S3_SECRET_KEY ?? '').trim(),
    bucket: String(env.FILE_STORAGE_S3_BUCKET ?? 'agent-files').trim() || 'agent-files',
    prefix: normalizePrefix(env.FILE_STORAGE_S3_PREFIX ?? ''),
    region: String(env.FILE_STORAGE_S3_REGION ?? '').trim() || 'us-east-1',
    spoolDir: String(env.FILE_SPOOL_DIR ?? '').trim(),
    pathStyle: parseBool(env.FILE_STORAGE_S3_PATH_STYLE, true),
  };
}

/**
 * 解析技能存储与同步配置（与 AgentScope `agent.skills.storage.*` / `SKILL_STORAGE_*` 对齐，
 * S3 凭证与桶未单独配置时自动回退到 `FILE_STORAGE_S3_*`）。
 */
export function parseSkillS3Config(env = process.env) {
  const fileCfg = parseFileS3Config(env);
  const rawType = String(env.SKILL_STORAGE_TYPE ?? 'local').trim().toLowerCase();
  const rawPolicy = String(env.SKILL_UPGRADE_POLICY ?? 'merge').trim().toLowerCase();
  const upgradePolicy = ['overwrite', 'skip_existing', 'merge'].includes(rawPolicy) ? rawPolicy : 'merge';

  const pick = (primary, fallback) => {
    const v = String(primary ?? '').trim();
    return v !== '' ? v : fallback;
  };

  return {
    type: rawType === 's3' ? 's3' : 'local',
    stagingDir: String(env.SKILL_STAGING_DIR ?? '/oaf-skills-staging').trim() || '/oaf-skills-staging',
    packageVersion: String(env.OAF_PACKAGE_VERSION ?? '').trim(),
    endpoint: pick(env.SKILL_STORAGE_S3_ENDPOINT, fileCfg.endpoint).replace(/\/+$/, ''),
    accessKeyId: pick(env.SKILL_STORAGE_S3_ACCESS_KEY, fileCfg.accessKeyId),
    secretAccessKey: pick(env.SKILL_STORAGE_S3_SECRET_KEY, fileCfg.secretAccessKey),
    bucket: pick(env.SKILL_STORAGE_S3_BUCKET, fileCfg.bucket),
    prefix: normalizePrefix(env.SKILL_STORAGE_S3_PREFIX ?? ''),
    region: pick(env.SKILL_STORAGE_S3_REGION, fileCfg.region),
    syncIntervalMs: parseIntOr(env.SKILL_SYNC_INTERVAL_MS, 5000, 100),
    upgradePolicy,
    pathStyle: parseBool(env.SKILL_STORAGE_S3_PATH_STYLE, fileCfg.pathStyle),
  };
}

/**
 * 标准 AWS Signature Version 4 请求签名器。
 *
 * @param {{
 *   method: string,
 *   url: string | URL,
 *   headers?: Record<string, string>,
 *   payloadHash?: string,
 *   accessKeyId: string,
 *   secretAccessKey: string,
 *   region?: string,
 *   service?: string,
 *   now?: Date | number | string,
 * }} params
 * @returns {Record<string, string>} 包含 `Authorization`、`x-amz-date`、`x-amz-content-sha256`、`host` 的请求头
 */
export function signS3Request({
  method,
  url,
  headers = {},
  payloadHash = EMPTY_SHA256,
  accessKeyId,
  secretAccessKey,
  region = 'us-east-1',
  service = 's3',
  now = new Date(),
}) {
  const u = url instanceof URL ? url : new URL(String(url));
  const upperMethod = String(method).toUpperCase();
  const effectiveRegion = String(region || 'us-east-1').trim() || 'us-east-1';
  const effectiveService = String(service || 's3').trim() || 's3';
  const { dateStamp, amzDate } = formatAmzDate(now);

  // 合并并归一化待签名请求头
  const lowerHeaders = new Map();
  for (const [k, v] of Object.entries(headers)) {
    if (v == null) continue;
    lowerHeaders.set(k.toLowerCase(), String(v).trim().replace(/\s+/g, ' '));
  }
  if (!lowerHeaders.has('host')) {
    lowerHeaders.set('host', u.host);
  }
  lowerHeaders.set('x-amz-date', amzDate);
  lowerHeaders.set('x-amz-content-sha256', payloadHash);

  const sortedKeys = Array.from(lowerHeaders.keys()).sort();
  const canonicalHeaders = sortedKeys.map(k => `${k}:${lowerHeaders.get(k)}\n`).join('');
  const signedHeaders = sortedKeys.join(';');

  // Canonical URI：对已解码路径按段重新做 AWS URI 编码
  const decodedPath = u.pathname ? decodeURIComponent(u.pathname) : '/';
  const canonicalUri = awsUriEncode(decodedPath || '/', false);

  // Canonical Query String：按编码后的 key、value 字典序排列
  const queryPairs = [];
  for (const [k, v] of u.searchParams.entries()) {
    queryPairs.push([awsUriEncode(k, true), awsUriEncode(v, true)]);
  }
  queryPairs.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : (a[0] < b[0] ? -1 : 1)));
  const canonicalQueryString = queryPairs.map(([k, v]) => `${k}=${v}`).join('&');

  const canonicalRequest = [
    upperMethod,
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${effectiveRegion}/${effectiveService}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, effectiveRegion);
  const kService = hmac(kRegion, effectiveService);
  const kSigning = hmac(kService, 'aws4_request');
  const signature = hmacHex(kSigning, stringToSign);

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const out = {};
  for (const [k, v] of lowerHeaders.entries()) {
    out[k] = v;
  }
  out.Authorization = authorization;
  return out;
}

function decodeXmlEntities(str) {
  return String(str ?? '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function extractXmlTag(xml, tag) {
  const re = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`);
  const m = re.exec(xml);
  return m ? decodeXmlEntities(m[1]) : null;
}

function parseListObjectsXml(xml) {
  const contents = [];
  const blockRe = /<Contents>([\s\S]*?)<\/Contents>/g;
  let m;
  while ((m = blockRe.exec(xml)) !== null) {
    const block = m[1];
    const key = extractXmlTag(block, 'Key');
    if (key == null) continue;
    const sizeStr = extractXmlTag(block, 'Size');
    const etag = extractXmlTag(block, 'ETag');
    const lastModified = extractXmlTag(block, 'LastModified');
    contents.push({
      key,
      size: sizeStr != null ? Number(sizeStr) : 0,
      etag: etag ? etag.replace(/^"|"$/g, '') : '',
      lastModified: lastModified ?? '',
    });
  }
  const isTruncated = extractXmlTag(xml, 'IsTruncated') === 'true';
  const nextContinuationToken = extractXmlTag(xml, 'NextContinuationToken');
  return { contents, isTruncated, nextContinuationToken };
}

/**
 * 轻量 S3 客户端（支持 path-style 与 virtual-hosted-style）。
 */
export class S3StorageClient {
  /**
   * @param {{
   *   endpoint: string,
   *   accessKeyId: string,
   *   secretAccessKey: string,
   *   bucket: string,
   *   prefix?: string,
   *   region?: string,
   *   pathStyle?: boolean,
   *   fetchImpl?: typeof fetch,
   * }} opts
   */
  constructor(opts = {}) {
    this.endpoint = String(opts.endpoint ?? '').trim().replace(/\/+$/, '');
    this.accessKeyId = String(opts.accessKeyId ?? '').trim();
    this.secretAccessKey = String(opts.secretAccessKey ?? '').trim();
    this.bucket = String(opts.bucket ?? '').trim();
    this.prefix = normalizePrefix(opts.prefix ?? '');
    this.region = String(opts.region ?? 'us-east-1').trim() || 'us-east-1';
    this.pathStyle = opts.pathStyle !== false;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  }

  #fullKey(key) {
    const clean = String(key ?? '').replace(/^\/+/, '');
    if (!this.prefix) return clean;
    if (clean === this.prefix || clean.startsWith(`${this.prefix}/`)) return clean;
    return clean ? `${this.prefix}/${clean}` : this.prefix;
  }

  /**
   * 构造对象或桶请求 URL（支持 path-style 与 virtual-hosted-style）。
   */
  buildUrl(key = '', query = {}) {
    const u = new URL(this.endpoint);
    const basePath = u.pathname.replace(/\/+$/, '');
    const cleanKey = String(key ?? '').replace(/^\/+/, '');
    const encodedKey = cleanKey ? cleanKey.split('/').map(encodeURIComponent).join('/') : '';

    if (this.pathStyle) {
      const bucketSeg = encodeURIComponent(this.bucket);
      u.pathname = encodedKey
        ? `${basePath}/${bucketSeg}/${encodedKey}`
        : `${basePath}/${bucketSeg}`;
    } else {
      u.hostname = `${this.bucket}.${u.hostname}`;
      u.pathname = encodedKey ? `${basePath}/${encodedKey}` : `${basePath}/`;
    }

    for (const [k, v] of Object.entries(query)) {
      if (v != null && v !== '') u.searchParams.set(k, String(v));
    }
    return u;
  }

  async #signedFetch(method, url, { headers = {}, body } = {}) {
    const buf = body == null
      ? null
      : (Buffer.isBuffer(body) ? body : (body instanceof Uint8Array ? Buffer.from(body) : Buffer.from(String(body), 'utf8')));
    const payloadHash = buf ? sha256Hex(buf) : EMPTY_SHA256;
    const signedHeaders = signS3Request({
      method,
      url,
      headers,
      payloadHash,
      accessKeyId: this.accessKeyId,
      secretAccessKey: this.secretAccessKey,
      region: this.region,
      service: 's3',
    });
    return this.fetchImpl(url.toString(), {
      method,
      headers: signedHeaders,
      body: buf ?? undefined,
    });
  }

  async putObject(key, body, { contentType = 'application/octet-stream', headers = {} } = {}) {
    const fullKey = this.#fullKey(key);
    const url = this.buildUrl(fullKey);
    const res = await this.#signedFetch('PUT', url, {
      headers: { 'content-type': contentType, ...headers },
      body: body ?? Buffer.alloc(0),
    });
    if (!res.ok) {
      const msg = await res.text().catch(() => '');
      throw new Error(`S3 putObject(${fullKey}) failed: HTTP ${res.status} ${msg}`.trim());
    }
    const etag = (res.headers.get('etag') ?? '').replace(/^"|"$/g, '');
    return { etag, status: res.status };
  }

  async getObject(key) {
    const fullKey = this.#fullKey(key);
    const url = this.buildUrl(fullKey);
    const res = await this.#signedFetch('GET', url);
    if (res.status === 404) return null;
    if (!res.ok) {
      const msg = await res.text().catch(() => '');
      throw new Error(`S3 getObject(${fullKey}) failed: HTTP ${res.status} ${msg}`.trim());
    }
    const buffer = Buffer.from(await res.arrayBuffer());
    const contentType = res.headers.get('content-type') ?? 'application/octet-stream';
    const etag = (res.headers.get('etag') ?? '').replace(/^"|"$/g, '');
    const contentLength = res.headers.get('content-length');
    const size = contentLength != null ? Number(contentLength) : buffer.length;
    return { buffer, contentType, etag, size };
  }

  async headObject(key) {
    const fullKey = this.#fullKey(key);
    const url = this.buildUrl(fullKey);
    const res = await this.#signedFetch('HEAD', url);
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(`S3 headObject(${fullKey}) failed: HTTP ${res.status}`);
    }
    const contentType = res.headers.get('content-type') ?? 'application/octet-stream';
    const etag = (res.headers.get('etag') ?? '').replace(/^"|"$/g, '');
    const contentLength = res.headers.get('content-length');
    const size = contentLength != null ? Number(contentLength) : 0;
    const lastModified = res.headers.get('last-modified') ?? '';
    return { contentType, etag, size, lastModified };
  }

  async deleteObject(key) {
    const fullKey = this.#fullKey(key);
    const url = this.buildUrl(fullKey);
    const res = await this.#signedFetch('DELETE', url);
    if (res.status === 404) return false;
    if (!res.ok) {
      const msg = await res.text().catch(() => '');
      throw new Error(`S3 deleteObject(${fullKey}) failed: HTTP ${res.status} ${msg}`.trim());
    }
    return true;
  }

  async listObjects(prefix = '', { maxKeys } = {}) {
    const effectivePrefix = this.#fullKey(prefix);
    const all = [];
    let continuationToken = null;

    for (;;) {
      const query = { 'list-type': '2' };
      if (effectivePrefix) query.prefix = effectivePrefix;
      if (maxKeys != null) query['max-keys'] = String(maxKeys);
      if (continuationToken) query['continuation-token'] = continuationToken;

      const url = this.buildUrl('', query);
      const res = await this.#signedFetch('GET', url);
      if (!res.ok) {
        const msg = await res.text().catch(() => '');
        throw new Error(`S3 listObjects(${effectivePrefix}) failed: HTTP ${res.status} ${msg}`.trim());
      }
      const xml = await res.text();
      const page = parseListObjectsXml(xml);
      all.push(...page.contents);
      if (!page.isTruncated || !page.nextContinuationToken) break;
      continuationToken = page.nextContinuationToken;
    }

    return all;
  }
}

async function fileExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * 定时从 S3 前缀拉取技能文件到本地 staging 目录的同步服务。
 */
export class SkillS3SyncService {
  #timer = null;
  #syncing = false;

  /**
   * @param {{
   *   client: S3StorageClient,
   *   stagingDir: string,
   *   prefix?: string,
   *   syncIntervalMs?: number,
   *   upgradePolicy?: 'overwrite' | 'skip_existing' | 'merge',
   *   log?: typeof noopLog,
   * }} opts
   */
  constructor({
    client,
    stagingDir,
    prefix = '',
    syncIntervalMs = 5000,
    upgradePolicy = 'overwrite',
    log = noopLog,
  }) {
    this.client = client;
    this.stagingDir = resolve(stagingDir);
    this.prefix = normalizePrefix(prefix);
    this.syncIntervalMs = syncIntervalMs;
    this.upgradePolicy = upgradePolicy;
    this.log = log;
  }

  #relativeKey(fullKey) {
    const clean = String(fullKey ?? '').replace(/^\/+/, '');
    if (!this.prefix) return clean;
    const pref = `${this.prefix}/`;
    return clean.startsWith(pref) ? clean.slice(pref.length) : clean;
  }

  /**
   * 执行单次同步，返回 `{ downloaded, skipped, errors }`。
   */
  async syncOnce() {
    if (this.#syncing) {
      return { downloaded: 0, skipped: 0, errors: [], busy: true };
    }
    this.#syncing = true;
    let downloaded = 0;
    let skipped = 0;
    const errors = [];

    try {
      await mkdir(this.stagingDir, { recursive: true });
      const objects = await this.client.listObjects(this.prefix);

      for (const obj of objects) {
        if (!obj.key || obj.key.endsWith('/')) continue;
        const rel = posix.normalize(this.#relativeKey(obj.key));
        if (!rel || rel === '.' || rel.startsWith('..') || posix.isAbsolute(rel)) {
          skipped += 1;
          continue;
        }

        const dest = resolve(this.stagingDir, rel);
        if (dest !== this.stagingDir && !dest.startsWith(`${this.stagingDir}${sep}`)) {
          skipped += 1;
          continue;
        }

        try {
          if (this.upgradePolicy === 'skip_existing' && await fileExists(dest)) {
            skipped += 1;
            continue;
          }
          const fetched = await this.client.getObject(obj.key);
          if (!fetched) {
            skipped += 1;
            continue;
          }
          await mkdir(dirname(dest), { recursive: true });
          await writeFile(dest, fetched.buffer);
          downloaded += 1;
        } catch (err) {
          errors.push({ key: obj.key, error: err?.message ?? String(err) });
          this.log.warn('[s3-skill-sync] failed to sync %s: %s', obj.key, err?.message ?? err);
        }
      }
    } catch (err) {
      errors.push({ key: this.prefix, error: err?.message ?? String(err) });
      this.log.warn('[s3-skill-sync] listObjects failed: %s', err?.message ?? err);
    } finally {
      this.#syncing = false;
    }

    return { downloaded, skipped, errors };
  }

  /** 启动周期同步循环（不阻塞进程退出）。 */
  start() {
    if (this.#timer) return;
    this.#timer = setInterval(() => {
      void this.syncOnce();
    }, this.syncIntervalMs);
    if (typeof this.#timer.unref === 'function') {
      this.#timer.unref();
    }
  }

  /** 停止周期同步循环。 */
  stop() {
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }
}
