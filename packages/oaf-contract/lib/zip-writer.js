/**
 * 最小 ZIP 容器写出与文件名预算——AF `FileArchiveController`（Java ZipOutputStream，
 * UTF-8 名、DEFLATED 条目）与 `util/FileNameBudget` 的对位。纯内存、无 IO。
 *
 * 布局：每条目 [local file header + deflateRaw 数据]…[central directory]…[EOCD]。
 * CRC32 表驱动（poly 0xEDB88320，标准校验值 CRC32('123456789') = 0xCBF43926）。
 */

import { deflateRawSync } from 'node:zlib';

/** 文件名字节预算：预留 {uuid36}- 前缀与 .{uuid8}.tmp 原子写后缀共 50 字节（FileNameBudget）。 */
export const MAX_FILE_NAME_BYTES = 255 - 36 - 1 - 1 - 8 - 4;

/** UTF-8 字节预算截断：回退到最后一个完整字符边界（残缺序列不得产出替换字符）。 */
export function truncateUtf8Bytes(s, maxBytes) {
  const bytes = Buffer.from(String(s), 'utf8');
  if (bytes.length <= maxBytes) return s;
  let cut = maxBytes;
  while (cut > 0 && (bytes[cut] & 0xc0) === 0x80) cut -= 1;
  return bytes.subarray(0, cut).toString('utf8');
}

/** 按预算截断文件名，超预算时截 stem 保扩展名（下游扩展名 / MIME 关联依赖）。预算内原名返回。 */
export function truncatePreservingExtension(name) {
  const bytes = Buffer.from(String(name), 'utf8');
  if (bytes.length <= MAX_FILE_NAME_BYTES) return name;
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? truncateUtf8Bytes(name.slice(dot), MAX_FILE_NAME_BYTES) : '';
  return truncateUtf8Bytes(dot > 0 ? name.slice(0, dot) : name, MAX_FILE_NAME_BYTES - Buffer.byteLength(ext)) + ext;
}

// java.util.zip.ZipEntry 的名字保留字符（FileArchiveController.sanitizeEntryName）：
// 控制字符（Java \p{Cntrl} = ASCII 0x00-0x1F + 0x7F）与 <>:"|?*
const ENTRY_NAME_FORBIDDEN = /[\u0000-\u001f\u007f<>:"|?*]/g;
const WINDOWS_RESERVED_NAMES = new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
]);
/** Java `String.trim()`：剥除全部 ≤ U+0020 的首尾字符（区别于 Unicode 空白的 strip()）。 */
const javaTrim = (s) => String(s).replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '');

/** zip 条目名 sanitize（sanitizeEntryName）：basename、保留字符 → _、尾点尾空格、Windows 保留名、预算截断。 */
export function sanitizeEntryName(raw) {
  if (raw == null || javaTrim(raw) === '') return 'file';
  let p = String(raw).replaceAll('\\', '/');
  const slash = p.lastIndexOf('/');
  if (slash >= 0) p = p.slice(slash + 1);
  p = javaTrim(p.replaceAll(ENTRY_NAME_FORBIDDEN, '_'));
  while (p.endsWith('.') || p.endsWith(' ')) p = p.slice(0, -1);
  if (p === '' || p === '.' || p === '..') return 'file';
  const dot = p.indexOf('.');
  const stem = javaTrim(dot >= 0 ? p.slice(0, dot) : p).toLowerCase();
  if (WINDOWS_RESERVED_NAMES.has(stem)) p = `_${p}`;
  return truncatePreservingExtension(p);
}

/** 归档名 scope 标签（sanitizeEntryBase）：非白名单字符 → _、48 字符截断、空回落 bundle。 */
export function sanitizeEntryBase(raw) {
  let cleaned = String(raw).replaceAll(/[^A-Za-z0-9._-]/g, '_');
  if (cleaned.length > 48) cleaned = cleaned.slice(0, 48);
  return cleaned === '' ? 'bundle' : cleaned;
}

const MAX_DEDUP_ATTEMPTS = 10_000;

/** 同名去重（deduplicateName）：小写查重；`stem (i)ext` 递增；10000 次仍冲突回落 nanoTime 形态。 */
export function deduplicateName(name, usedLower) {
  const key = String(name).toLowerCase();
  if (!usedLower.has(key)) {
    usedLower.add(key);
    return name;
  }
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let i = 1; i < MAX_DEDUP_ATTEMPTS; i += 1) {
    const candidate = truncatePreservingExtension(`${base} (${i})${ext}`);
    const candidateKey = candidate.toLowerCase();
    if (!usedLower.has(candidateKey)) {
      usedLower.add(candidateKey);
      return candidate;
    }
  }
  const fallback = truncatePreservingExtension(`${base}-${process.hrtime.bigint()}${ext}`);
  usedLower.add(fallback.toLowerCase());
  return fallback;
}

// ── CRC32（表驱动，poly 0xEDB88320）──

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

const crc32 = (buf) => {
  let crc = 0xffffffff;
  for (const byte of buf) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
};

const DOS_TIME = (date) => ({
  time: ((date.getHours() & 0x1f) << 11) | ((date.getMinutes() & 0x3f) << 5) | ((Math.floor(date.getSeconds() / 2)) & 0x1f),
  date: (((date.getFullYear() - 1980) & 0x7f) << 9) | (((date.getMonth() + 1) & 0x0f) << 5) | (date.getDate() & 0x1f),
});

/**
 * 打包为 zip（Buffer）。条目名 UTF-8，数据 deflateRaw（Java ZipOutputStream 默认 DEFLATED）；
 * 同名条目按 deduplicateName 去重。输入 { name, data } 数组，data 为 Buffer / string。
 */
export function buildZip(files, { now = new Date() } = {}) {
  const { time, date } = DOS_TIME(now);
  const used = new Set();
  const locals = [];
  const central = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(deduplicateName(sanitizeEntryName(file.name), used), 'utf8');
    const data = Buffer.isBuffer(file.data) ? file.data : Buffer.from(String(file.data), 'utf8');
    const compressed = data.length > 0 ? deflateRawSync(data, { level: 6 }) : Buffer.alloc(0);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 名标志位
    local.writeUInt16LE(8, 8); // method = deflate
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28); // extra len
    locals.push(local, name, compressed);

    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4); // version made by
    entry.writeUInt16LE(20, 6); // version needed
    entry.writeUInt16LE(0x0800, 8);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt16LE(time, 12);
    entry.writeUInt16LE(date, 14);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(compressed.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt16LE(0, 30); // extra
    entry.writeUInt16LE(0, 32); // comment
    entry.writeUInt16LE(0, 34); // disk
    entry.writeUInt16LE(0, 36); // internal attrs
    entry.writeUInt32LE(0, 38); // external attrs
    entry.writeUInt32LE(offset, 42); // local header offset
    central.push(entry, name);
    offset += local.length + name.length + compressed.length;
  }
  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, centralBuf, eocd]);
}
