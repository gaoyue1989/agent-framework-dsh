/**
 * Phase 1B AgentScope parity: Skills bundle version/export & User skill ZIP validation/packaging.
 *
 * Aligns with upstream AgentScope:
 * - SkillBundleController (`GET /internal/skills/version`, `GET /internal/skills/bundle?version=`)
 * - UserSkillController (`GET /skills/users/{name}/download`, `POST /skills/users/upload`,
 *   `POST /skills/users/validate`, `POST /skills/users/{name}/sync-from-package`)
 *
 * Pure ESM JS, Node 22+, zero external dependencies.
 *
 * @module skill-bundle
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { isReservedSkillName } from './skill-batch.js';
import {
  SKILL_STATES_FILE,
  isValidSkillFilePath,
  isValidSkillName,
  readDisabledSkillsFile,
} from './user-skills.js';

export const SERVER_PROTOCOL = 'v1';
export const MAX_USER_SKILL_ZIP_BYTES = 10 * 1024 * 1024;
export const MAX_ZIP_ENTRIES = 1000;
export const MAX_EXTRACTED_BYTES = 50 * 1024 * 1024;
export const MAX_WRAP_DEPTH = 4;

// Fixed deterministic DOS epoch (1980-01-01 00:00:00 UTC) so identical inputs produce identical ZIP bytes.
const FIXED_DOS_TIME = 0;
const FIXED_DOS_DATE = (1 << 5) | 1; // 1980-01-01

// ── CRC32 (table-driven, polynomial 0xEDB88320) ───────────────────────────────

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

// ── Deterministic Path-Preserving ZIP Builder ─────────────────────────────────

function normalizeZipPath(rawPath) {
  const normalized = String(rawPath ?? '').replaceAll('\\', '/').replace(/^\/+/, '');
  if (!normalized || normalized.endsWith('/')) {
    throw new Error(`Invalid ZIP entry path: ${rawPath}`);
  }
  const segments = normalized.split('/');
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') {
      throw new Error(`Unsafe ZIP entry path: ${rawPath}`);
    }
  }
  return normalized;
}

/**
 * Builds a deterministic ZIP buffer preserving relative directory paths.
 * Uses UTF-8 filename flag (0x0800), DEFLATED (8) for non-empty files (Stored=0 for empty),
 * and fixed DOS timestamps so identical entry sets yield byte-identical buffers.
 *
 * @param {Array<{ path?: string, name?: string, data: Buffer | Uint8Array | string }>} entries
 * @param {{ sort?: boolean }} [options]
 * @returns {Buffer}
 */
export function buildPathZip(entries, { sort = true } = {}) {
  const normalized = [];
  const seen = new Set();
  for (const entry of entries ?? []) {
    const entryPath = normalizeZipPath(entry.path ?? entry.name);
    if (seen.has(entryPath)) {
      throw new Error(`Duplicate ZIP entry path: ${entryPath}`);
    }
    seen.add(entryPath);
    const data = Buffer.isBuffer(entry.data)
      ? entry.data
      : (entry.data instanceof Uint8Array
        ? Buffer.from(entry.data)
        : Buffer.from(String(entry.data ?? ''), 'utf8'));
    normalized.push({ path: entryPath, data });
  }
  if (sort) {
    normalized.sort((a, b) => (a.path < b.path ? -1 : (a.path > b.path ? 1 : 0)));
  }

  const locals = [];
  const central = [];
  let offset = 0;

  for (const item of normalized) {
    const nameBuf = Buffer.from(item.path, 'utf8');
    const data = item.data;
    const method = data.length > 0 ? 8 : 0;
    const compressed = method === 8 ? deflateRawSync(data, { level: 6 }) : Buffer.alloc(0);
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(FIXED_DOS_TIME, 10);
    local.writeUInt16LE(FIXED_DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, compressed);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(FIXED_DOS_TIME, 12);
    cd.writeUInt16LE(FIXED_DOS_DATE, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBuf);

    offset += local.length + nameBuf.length + compressed.length;
  }

  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(normalized.length, 8);
  eocd.writeUInt16LE(normalized.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, centralBuf, eocd]);
}

// ── In-Memory ZIP Reader (Stored=0 / Deflate=8, zip-slip & zip-bomb safe) ────

class ZipParseError extends Error {
  constructor(code, message, entryPath = '') {
    super(message);
    this.code = code;
    this.entryPath = entryPath;
  }
}

function hasValidZipSignature(buf) {
  if (!buf || buf.length < 4) return false;
  if (buf[0] !== 0x50 || buf[1] !== 0x4b) return false;
  return (buf[2] === 0x03 && buf[3] === 0x04)
    || (buf[2] === 0x05 && buf[3] === 0x06)
    || (buf[2] === 0x07 && buf[3] === 0x08);
}

/**
 * Parses a ZIP buffer in memory with path-traversal, entry-count, and size-bomb guards.
 *
 * @param {Buffer | Uint8Array} input
 * @param {{ maxEntries?: number, maxExtractedBytes?: number }} [options]
 * @returns {Array<{ path: string, data: Buffer }>}
 */
export function readZipEntries(input, {
  maxEntries = MAX_ZIP_ENTRIES,
  maxExtractedBytes = MAX_EXTRACTED_BYTES,
} = {}) {
  const buf = Buffer.isBuffer(input)
    ? input
    : (input instanceof Uint8Array ? Buffer.from(input) : null);
  if (!buf || buf.length < 22 || !hasValidZipSignature(buf)) {
    throw new ZipParseError('invalid_zip', '无效的 zip 压缩包（缺少合法 zip 文件头或长度不足）');
  }

  const minPos = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minPos; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new ZipParseError('invalid_zip', '无效的 zip 压缩包（缺少 EOCD）');
  }

  const cdCount = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (cdCount > maxEntries) {
    throw new ZipParseError('zip_entries_too_many', `zip 包内条目数超过 ${maxEntries} 个上限`);
  }

  const entries = [];
  let ptr = cdOffset;
  let totalExtracted = 0;

  for (let i = 0; i < cdCount; i += 1) {
    if (ptr + 46 > buf.length || buf.readUInt32LE(ptr) !== 0x02014b50) {
      throw new ZipParseError('invalid_zip', '损坏的 zip 中央目录');
    }
    const method = buf.readUInt16LE(ptr + 10);
    const compSize = buf.readUInt32LE(ptr + 20);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localHeaderOffset = buf.readUInt32LE(ptr + 42);
    const rawName = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    ptr += 46 + nameLen + extraLen + commentLen;

    const normalized = rawName.replaceAll('\\', '/');
    if (
      normalized === ''
      || normalized.startsWith('/')
      || normalized.includes('\0')
      || normalized.split('/').includes('..')
    ) {
      throw new ZipParseError('zip_path_traversal', `zip 包含非法路径: ${rawName}`, rawName);
    }
    if (normalized.endsWith('/')) {
      continue;
    }
    if (
      normalized === '__MACOSX'
      || normalized.startsWith('__MACOSX/')
      || normalized.includes('/__MACOSX/')
      || normalized === '.DS_Store'
      || normalized.endsWith('/.DS_Store')
    ) {
      continue;
    }

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new ZipParseError('invalid_zip', '损坏的 zip 本地文件头', normalized);
    }
    const lNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    if (dataStart + compSize > buf.length) {
      throw new ZipParseError('invalid_zip', 'zip 条目数据截断', normalized);
    }
    const compBytes = buf.subarray(dataStart, dataStart + compSize);
    let data;
    if (method === 0) {
      data = Buffer.from(compBytes);
    } else if (method === 8) {
      try {
        data = inflateRawSync(compBytes);
      } catch (err) {
        throw new ZipParseError('invalid_zip', `zip 解压失败: ${err?.message ?? err}`, normalized);
      }
    } else {
      throw new ZipParseError('unsupported_compression', `不支持的 zip 压缩方法: ${method}`, normalized);
    }

    totalExtracted += data.length;
    if (totalExtracted > maxExtractedBytes) {
      throw new ZipParseError(
        'zip_extract_too_large',
        `解压后总大小超过 ${Math.floor(maxExtractedBytes / 1024 / 1024)}MB 上限`,
        normalized,
      );
    }
    entries.push({ path: normalized, data });
  }

  return entries;
}

// ── Text Decoding & Frontmatter Parsing ───────────────────────────────────────

const utf8Strict = new TextDecoder('utf-8', { fatal: true });
let gbkStrict = null;
try {
  gbkStrict = new TextDecoder('gbk', { fatal: true });
} catch {
  gbkStrict = null;
}

function looksLikeText(buf) {
  for (let i = 0; i < buf.length; i += 1) {
    const v = buf[i];
    if (v === 0) return false;
    if (v < 0x20 && v !== 0x09 && v !== 0x0a && v !== 0x0d && v !== 0x0c) return false;
  }
  return true;
}

/**
 * Decodes text strictly as UTF-8 (stripping BOM), falling back to GBK when the buffer
 * looks like plain text. Returns null for binary/undecodable buffers (AF SkillZipSupport.decodeText).
 */
export function decodeSkillText(buf) {
  if (!buf) return null;
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  try {
    const text = utf8Strict.decode(bytes);
    return text.startsWith('\uFEFF') ? text.slice(1) : text;
  } catch {
    if (!looksLikeText(bytes) || !gbkStrict) return null;
    try {
      return gbkStrict.decode(bytes);
    } catch {
      return null;
    }
  }
}

function stripMatchingQuotes(val) {
  const s = String(val ?? '').trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

/**
 * Parses SKILL.md YAML frontmatter fields (`name`, `description`, `displayName`, `version`).
 */
export function parseSkillFrontmatterFields(content) {
  const text = String(content ?? '').replace(/^\uFEFF/, '');
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) {
    return { hasFrontmatter: false, name: '', description: '', displayName: '', version: '' };
  }
  const head = match[1];
  const pick = (key) => {
    const m = new RegExp(`^${key}:\\s*(.*)$`, 'm').exec(head);
    return m ? stripMatchingQuotes(m[1]) : '';
  };
  return {
    hasFrontmatter: true,
    name: pick('name'),
    description: pick('description'),
    displayName: pick('displayName'),
    version: pick('version'),
  };
}

// ── Skills Bundle Version & Packaging (GET /internal/skills/version & /bundle) ─

function normalizeSkillsDirs(skillsDirs) {
  if (!skillsDirs) return [];
  const rawList = Array.isArray(skillsDirs) ? skillsDirs : [skillsDirs];
  return rawList
    .map((d) => (d == null ? '' : String(d).trim()))
    .filter((d) => d !== '');
}

function resolveCanonicalSkillName(skillDir) {
  const dirName = path.basename(skillDir);
  const mdPath = path.join(skillDir, 'SKILL.md');
  try {
    if (fs.existsSync(mdPath) && fs.statSync(mdPath).isFile()) {
      const text = decodeSkillText(fs.readFileSync(mdPath));
      if (text != null) {
        const { name } = parseSkillFrontmatterFields(text);
        if (name && isValidSkillName(name) && !isReservedSkillName(name)) {
          return name;
        }
      }
    }
  } catch {
    // Fallback to directory name
  }
  return dirName;
}

function walkSkillDirFiles(rootDir, canonicalName, out) {
  const stack = [{ dir: rootDir, relPrefix: '' }];
  while (stack.length > 0) {
    const { dir, relPrefix } = stack.pop();
    const dirents = fs.readdirSync(dir, { withFileTypes: true });
    for (const dirent of dirents) {
      if (dirent.name.startsWith('.') || dirent.isSymbolicLink()) continue;
      const fullPath = path.join(dir, dirent.name);
      const relInside = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
      if (dirent.isDirectory()) {
        stack.push({ dir: fullPath, relPrefix: relInside });
      } else if (dirent.isFile()) {
        const stat = fs.statSync(fullPath);
        out.push({
          skillName: canonicalName,
          relPath: `${canonicalName}/${relInside}`,
          fullPath,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
        });
      }
    }
  }
}

function collectActiveSkillFiles(skillsDirs, { disabled = null, loadSkillStates = true } = {}) {
  const dirs = normalizeSkillsDirs(skillsDirs);
  const disabledSet = new Set();
  if (disabled) {
    for (const name of disabled) {
      const s = String(name ?? '').trim();
      if (s) disabledSet.add(s);
    }
  }
  if (loadSkillStates) {
    for (const dir of dirs) {
      const statesPath = path.join(dir, SKILL_STATES_FILE);
      for (const name of readDisabledSkillsFile(statesPath)) {
        disabledSet.add(name);
      }
    }
  }

  const claimedCanonical = new Set();
  const activeSkills = [];
  const files = [];

  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    let stat;
    try {
      stat = fs.statSync(dir);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;

    const subdirs = fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !isReservedSkillName(e.name))
      .map((e) => e.name)
      .sort((a, b) => (a < b ? -1 : (a > b ? 1 : 0)));

    for (const sub of subdirs) {
      const skillDir = path.join(dir, sub);
      const canonical = resolveCanonicalSkillName(skillDir);
      if (claimedCanonical.has(canonical)) continue;
      claimedCanonical.add(canonical);
      if (disabledSet.has(canonical)) continue;
      activeSkills.push(canonical);
      walkSkillDirFiles(skillDir, canonical, files);
    }
  }

  files.sort((a, b) => (a.relPath < b.relPath ? -1 : (a.relPath > b.relPath ? 1 : 0)));
  activeSkills.sort((a, b) => (a < b ? -1 : (a > b ? 1 : 0)));

  let sizeBytes = 0;
  let maxMtimeMs = 0;
  for (const f of files) {
    sizeBytes += f.size;
    if (f.mtimeMs > maxMtimeMs) maxMtimeMs = f.mtimeMs;
  }

  return {
    files,
    skills: activeSkills,
    disabled: [...disabledSet].sort(),
    sizeBytes,
    maxMtimeMs,
  };
}

/**
 * Computes a deterministic SHA-256 version fingerprint over all active skill files
 * across configured skill directories (aligns with `GET /internal/skills/version`).
 *
 * @param {string | string[]} skillsDirs
 * @param {{ disabled?: Iterable<string> | null, loadSkillStates?: boolean }} [options]
 * @returns {{
 *   version: string,
 *   count: number,
 *   updated_at: string | null,
 *   skillCount: number,
 *   fileCount: number,
 *   sizeBytes: number,
 *   skills: string[],
 *   serverProtocol: string
 * }}
 */
export function computeSkillsBundleVersion(skillsDirs, options = {}) {
  const { files, skills, disabled, sizeBytes, maxMtimeMs } = collectActiveSkillFiles(skillsDirs, options);
  const hash = crypto.createHash('sha256');
  for (const file of files) {
    const contentHash = sha256Hex(fs.readFileSync(file.fullPath));
    hash.update(`file|${file.relPath}|${contentHash}\n`, 'utf8');
  }
  for (const name of disabled) {
    hash.update(`disabled|${name}\n`, 'utf8');
  }
  const version = hash.digest('hex');
  return {
    version,
    count: skills.length,
    updated_at: maxMtimeMs > 0 ? new Date(maxMtimeMs).toISOString() : null,
    skillCount: skills.length,
    fileCount: files.length,
    sizeBytes,
    skills,
    serverProtocol: SERVER_PROTOCOL,
  };
}

/**
 * ETag / `?version=` conditional check helper for `GET /internal/skills/bundle`.
 *
 * @param {string} currentVersion
 * @param {{ version?: string | null, ifNoneMatch?: string | null }} [params]
 * @returns {{ notModified: boolean, versionMatch: boolean | null, etag: string }}
 */
export function checkSkillsBundleETag(currentVersion, { version = null, ifNoneMatch = null } = {}) {
  const etag = `"${currentVersion}"`;
  let notModified = false;

  if (ifNoneMatch != null && String(ifNoneMatch).trim() !== '') {
    const candidates = String(ifNoneMatch)
      .split(',')
      .map((token) => token.trim().replace(/^W\//i, '').replace(/^"(.*)"$/, '$1'));
    if (candidates.includes('*') || candidates.includes(currentVersion)) {
      notModified = true;
    }
  }

  let versionMatch = null;
  if (version != null && String(version).trim() !== '') {
    versionMatch = String(version).trim() === currentVersion;
  }

  return { notModified, versionMatch, etag };
}

/**
 * Packages all active skills across configured directories into a deterministic ZIP buffer
 * for `GET /internal/skills/bundle`, with optional `?version=` / `If-None-Match` 304 support.
 *
 * @param {string | string[]} skillsDirs
 * @param {{
 *   disabled?: Iterable<string> | null,
 *   loadSkillStates?: boolean,
 *   version?: string | null,
 *   ifNoneMatch?: string | null,
 *   notModifiedOnVersionMatch?: boolean
 * }} [options]
 */
export function buildSkillsBundleZip(skillsDirs, options = {}) {
  const {
    disabled = null,
    loadSkillStates = true,
    version = null,
    ifNoneMatch = null,
    notModifiedOnVersionMatch = false,
  } = options;

  const { files, skills, disabled: disabledList, sizeBytes, maxMtimeMs } = collectActiveSkillFiles(
    skillsDirs,
    { disabled, loadSkillStates },
  );

  const hash = crypto.createHash('sha256');
  const filePayloads = [];
  for (const file of files) {
    const data = fs.readFileSync(file.fullPath);
    hash.update(`file|${file.relPath}|${sha256Hex(data)}\n`, 'utf8');
    filePayloads.push({ path: file.relPath, data });
  }
  for (const name of disabledList) {
    hash.update(`disabled|${name}\n`, 'utf8');
  }
  const currentVersion = hash.digest('hex');
  const updatedAt = maxMtimeMs > 0 ? new Date(maxMtimeMs).toISOString() : null;

  const etagCheck = checkSkillsBundleETag(currentVersion, { version, ifNoneMatch });
  const isNotModified = etagCheck.notModified || (notModifiedOnVersionMatch && etagCheck.versionMatch === true);

  if (isNotModified) {
    return {
      notModified: true,
      status: 304,
      version: currentVersion,
      etag: etagCheck.etag,
      versionMatch: etagCheck.versionMatch,
      count: skills.length,
      skillCount: skills.length,
      fileCount: files.length,
      sizeBytes,
      updated_at: updatedAt,
      skills,
      buffer: null,
      sha256: null,
      size: 0,
    };
  }

  const buffer = buildPathZip(filePayloads, { sort: true });
  return {
    notModified: false,
    status: 200,
    version: currentVersion,
    etag: etagCheck.etag,
    versionMatch: etagCheck.versionMatch,
    count: skills.length,
    skillCount: skills.length,
    fileCount: files.length,
    sizeBytes,
    updated_at: updatedAt,
    skills,
    buffer,
    sha256: sha256Hex(buffer),
    size: buffer.length,
  };
}

// ── User Skill ZIP Validation, Extraction & Packaging ────────────────────────

function locateSkillRootInEntries(entries) {
  // Find all SKILL.md entries within MAX_WRAP_DEPTH, pick the shallowest (alphabetical tie-break).
  const candidates = [];
  for (const entry of entries) {
    const parts = entry.path.split('/');
    const fileName = parts[parts.length - 1];
    if (fileName !== 'SKILL.md') continue;
    const depth = parts.length - 1;
    if (depth > MAX_WRAP_DEPTH) continue;
    // Skip hidden parent directories
    if (parts.slice(0, -1).some((seg) => seg.startsWith('.'))) continue;
    const prefix = depth === 0 ? '' : `${parts.slice(0, -1).join('/')}/`;
    candidates.push({ depth, prefix, entry });
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => (a.depth - b.depth) || (a.prefix < b.prefix ? -1 : (a.prefix > b.prefix ? 1 : 0)));
  return candidates[0];
}

function parseAndValidateUserSkillZip(zipBuffer, {
  maxZipBytes = MAX_USER_SKILL_ZIP_BYTES,
  maxEntries = MAX_ZIP_ENTRIES,
  maxExtractedBytes = MAX_EXTRACTED_BYTES,
  existingPackageSkills = null,
  existingUserSkills = null,
} = {}) {
  const emptyResult = (errors) => ({
    valid: false,
    name: '',
    description: '',
    displayName: '',
    version: '',
    content: '',
    files: [],
    skipped: [],
    skillRoot: '.',
    errors,
  });

  if (!zipBuffer || (!Buffer.isBuffer(zipBuffer) && !(zipBuffer instanceof Uint8Array)) || zipBuffer.length === 0) {
    return emptyResult([{ code: 'empty_file', path: '', message: '上传的 zip 文件为空' }]);
  }
  if (zipBuffer.length > maxZipBytes) {
    return emptyResult([{
      code: 'zip_too_large',
      path: '',
      message: `上传的 zip 包超过 ${Math.floor(maxZipBytes / 1024 / 1024)}MB 限制`,
    }]);
  }

  let entries;
  try {
    entries = readZipEntries(zipBuffer, { maxEntries, maxExtractedBytes });
  } catch (err) {
    const code = err instanceof ZipParseError ? err.code : 'invalid_zip';
    const entryPath = err instanceof ZipParseError ? err.entryPath : '';
    return emptyResult([{ code, path: entryPath, message: err?.message ?? String(err) }]);
  }

  const located = locateSkillRootInEntries(entries);
  if (!located) {
    return emptyResult([{
      code: 'missing_skill_md',
      path: 'SKILL.md',
      message: `Zip 包中未找到 SKILL.md 文件（支持根目录或最多 ${MAX_WRAP_DEPTH} 层包裹目录）`,
    }]);
  }

  const skillRoot = located.prefix === '' ? '.' : located.prefix.slice(0, -1);
  const content = decodeSkillText(located.entry.data);
  if (content == null) {
    return emptyResult([{
      code: 'skill_md_encoding',
      path: 'SKILL.md',
      message: 'SKILL.md 既不是 UTF-8 也不是 GBK 文本（不允许二进制文件）',
    }]);
  }
  if (content.trim() === '') {
    return emptyResult([{
      code: 'empty_skill_md',
      path: 'SKILL.md',
      message: 'SKILL.md 内容不能为空',
    }]);
  }

  const errors = [];
  const fm = parseSkillFrontmatterFields(content);
  if (!fm.name) {
    errors.push({
      code: 'missing_name',
      path: 'SKILL.md',
      message: 'SKILL.md frontmatter 缺少 name 字段',
    });
  } else if (!isValidSkillName(fm.name) || isReservedSkillName(fm.name)) {
    errors.push({
      code: 'invalid_name',
      path: 'SKILL.md',
      message: `无效的 Skill 名称: '${fm.name}'`,
    });
  }

  if (!fm.description) {
    errors.push({
      code: 'missing_description',
      path: 'SKILL.md',
      message: 'SKILL.md frontmatter 缺少 description 字段',
    });
  }

  if (fm.name && existingPackageSkills) {
    const pkgSet = existingPackageSkills instanceof Set ? existingPackageSkills : new Set(existingPackageSkills);
    const usrSet = existingUserSkills instanceof Set
      ? existingUserSkills
      : new Set(existingUserSkills ?? []);
    if (pkgSet.has(fm.name) && !usrSet.has(fm.name)) {
      errors.push({
        code: 'name_conflicts_with_package',
        path: 'SKILL.md',
        message: `技能名 '${fm.name}' 与包内公共技能重名`,
      });
    }
  }

  const files = [];
  const skipped = [];

  for (const entry of entries) {
    if (located.prefix && !entry.path.startsWith(located.prefix)) continue;
    const relPath = located.prefix ? entry.path.slice(located.prefix.length) : entry.path;
    if (!relPath) continue;

    // Skip dotfiles / hidden subdirectories inside the skill root
    if (relPath.split('/').some((seg) => seg.startsWith('.'))) continue;

    if (!isValidSkillFilePath(relPath)) {
      errors.push({
        code: 'invalid_file_path',
        path: relPath,
        message: `非法的技能文件路径: '${relPath}'`,
      });
      continue;
    }

    if (relPath === 'SKILL.md') {
      files.push({ path: 'SKILL.md', content, size: Buffer.byteLength(content, 'utf8') });
      continue;
    }

    const decoded = decodeSkillText(entry.data);
    if (decoded == null) {
      skipped.push(relPath);
    } else {
      files.push({ path: relPath, content: decoded, size: Buffer.byteLength(decoded, 'utf8') });
    }
  }

  files.sort((a, b) => {
    if (a.path === 'SKILL.md') return -1;
    if (b.path === 'SKILL.md') return 1;
    return a.path < b.path ? -1 : (a.path > b.path ? 1 : 0);
  });
  skipped.sort((a, b) => (a < b ? -1 : (a > b ? 1 : 0)));

  return {
    valid: errors.length === 0,
    name: fm.name,
    description: fm.description,
    displayName: fm.displayName,
    version: fm.version,
    content,
    files,
    skipped,
    skillRoot,
    errors,
  };
}

/**
 * Validates a user skill ZIP archive (`POST /skills/users/validate`).
 *
 * @param {Buffer | Uint8Array} zipBuffer
 * @param {object} [options]
 * @returns {{ valid: boolean, name: string, description: string, displayName: string, version: string, content: string, files: Array<{path: string, content: string, size: number}>, skipped: string[], skillRoot: string, errors: Array<{code: string, path: string, message: string}> }}
 */
export function validateUserSkillZip(zipBuffer, options = {}) {
  return parseAndValidateUserSkillZip(zipBuffer, options);
}

/**
 * Extracts and validates a user skill ZIP archive (`POST /skills/users/upload`).
 * Returns the same structured shape `{ valid, name, description, content, files, errors }`.
 *
 * @param {Buffer | Uint8Array} zipBuffer
 * @param {object} [options]
 */
export function extractUserSkillFromZip(zipBuffer, options = {}) {
  return parseAndValidateUserSkillZip(zipBuffer, options);
}

/**
 * Packages a user skill record (`{ name, content, files? }`) into a downloadable ZIP buffer
 * for `GET /skills/users/{name}/download`.
 *
 * Supports `files` as:
 * - `Array<{ path: string, content: string | Buffer }>` (or `{ name, data }`)
 * - `Record<string, string | Buffer>`
 * - `Map<string, string | Buffer>`
 *
 * @param {{ name?: string, content?: string | Buffer, files?: Array<object> | Record<string, string | Buffer> | Map<string, string | Buffer> }} skillRecord
 * @param {{ wrapDir?: boolean }} [options]
 * @returns {Buffer}
 */
export function buildUserSkillZip(skillRecord, { wrapDir = false } = {}) {
  if (!skillRecord || typeof skillRecord !== 'object') {
    throw new Error('skillRecord is required');
  }
  const name = skillRecord.name != null ? String(skillRecord.name).trim() : '';
  if (name && (!isValidSkillName(name) || isReservedSkillName(name))) {
    throw new Error(`Invalid skill name: '${name}'`);
  }
  if (wrapDir && !name) {
    throw new Error('skillRecord.name is required when wrapDir is true');
  }

  const entryMap = new Map();

  if (skillRecord.files) {
    const rawItems = skillRecord.files instanceof Map
      ? [...skillRecord.files.entries()].map(([p, data]) => ({ path: p, data }))
      : (Array.isArray(skillRecord.files)
        ? skillRecord.files.map((item) => ({
          path: item?.path ?? item?.name,
          data: item?.content ?? item?.data ?? '',
        }))
        : Object.entries(skillRecord.files).map(([p, data]) => ({ path: p, data })));

    for (const item of rawItems) {
      const relPath = String(item.path ?? '').replaceAll('\\', '/');
      if (!isValidSkillFilePath(relPath)) {
        throw new Error(`Invalid skill file path: '${item.path}'`);
      }
      entryMap.set(relPath, item.data);
    }
  }

  if (skillRecord.content != null && String(skillRecord.content) !== '') {
    entryMap.set('SKILL.md', skillRecord.content);
  }

  if (!entryMap.has('SKILL.md')) {
    throw new Error('skillRecord must provide SKILL.md content');
  }

  const prefix = wrapDir ? `${name}/` : '';
  const entries = [...entryMap.entries()].map(([relPath, data]) => ({
    path: `${prefix}${relPath}`,
    data,
  }));

  return buildPathZip(entries, { sort: true });
}

/**
 * Builds RFC 5987 Content-Disposition header value for `GET /skills/users/{name}/download`.
 */
export function skillDownloadContentDisposition(name) {
  const safeName = name && String(name).trim() ? `${String(name).trim()}.zip` : 'skill.zip';
  const encoded = encodeURIComponent(safeName).replaceAll("'", '%27');
  return `attachment; filename*=UTF-8''${encoded}`;
}
