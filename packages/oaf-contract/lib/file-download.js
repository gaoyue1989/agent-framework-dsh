/**
 * 文件下载的纯函数（无 IO）——AF `controller/FileController` 的对位：
 * 单段 Range 裁决、inline 可预览集合、可执行文档的 CSP 隔离、`filename*=UTF-8''`
 * 的编码（Java URLEncoder 同款：保留 A-Za-z0-9.`-_` 与 `*`，其余（含 `!~'()`）按
 * UTF-8 百分号编码（大写十六进制），空格经 `+` 归一成 %20）。
 */

const ASCII_DIGITS = /^\d+$/;
/** Java Long 的取值范围：数字段越界 = Long.parseLong 抛 NumberFormatException → IGNORE */
const LONG_MAX = 9223372036854775807n;

const parseLongOrNaN = (text) => {
  const n = BigInt(text);
  return n > LONG_MAX ? NaN : Number(n);
};
/** Java URLEncoder 的保留字符（`*` 不编码；`~` 编码为 %7E） */
const URL_SAFE = /[A-Za-z0-9._*-]/;

const RANGE_OK = (start, end) => ({ status: 'VALID', start, end });
const RANGE_BAD = () => ({ status: 'UNSATISFIABLE', start: 0, end: 0 });
const RANGE_IGNORE = () => ({ status: 'IGNORE', start: 0, end: 0 });

/**
 * 单段 Range 头裁决（FileController.evaluateSingleByteRange）：
 * - IGNORE（回落全量 200）：空 / 多段（含逗号）/ 非 `bytes=` 前缀 / 无连字符或双连字符 /
 *   两段皆空 / 含非 ASCII 数字的段 / end < start；
 * - UNSATISFIABLE（416）：语法合法但越界——start >= total、负后缀、total <= 0；
 * - VALID：start/end 落在 [0, total-1]（end 越界钳到末尾，后缀按末尾 N 字节）。
 */
export function evaluateSingleByteRange(header, totalSize) {
  if (header == null || String(header).trim() === '' || String(header).includes(',')) return RANGE_IGNORE();
  const trimmed = String(header).trim();
  if (!trimmed.toLowerCase().startsWith('bytes=')) return RANGE_IGNORE();
  const spec = trimmed.slice('bytes='.length).trim();
  const dash = spec.indexOf('-');
  if (dash < 0 || spec.indexOf('-', dash + 1) >= 0) return RANGE_IGNORE();
  const startText = spec.slice(0, dash).trim();
  const endText = spec.slice(dash + 1).trim();
  if (startText === '' && endText === '') return RANGE_IGNORE();
  if (startText !== '' && !ASCII_DIGITS.test(startText)) return RANGE_IGNORE();
  if (endText !== '' && !ASCII_DIGITS.test(endText)) return RANGE_IGNORE();
  if (totalSize <= 0) return RANGE_BAD();
  if (startText === '') {
    const suffix = parseLongOrNaN(endText);
    if (Number.isNaN(suffix)) return RANGE_IGNORE(); // parseLong 抛 NumberFormatException → 外层 catch → IGNORE
    if (suffix <= 0) return RANGE_BAD();
    return RANGE_OK(Math.max(0, totalSize - suffix), totalSize - 1);
  }
  const start = parseLongOrNaN(startText);
  if (Number.isNaN(start)) return RANGE_IGNORE();
  if (start >= totalSize) return RANGE_BAD();
  if (endText === '') return RANGE_OK(start, totalSize - 1);
  const parsedEnd = parseLongOrNaN(endText);
  if (Number.isNaN(parsedEnd)) return RANGE_IGNORE();
  if (parsedEnd < start) return RANGE_IGNORE();
  return RANGE_OK(start, Math.min(parsedEnd, totalSize - 1));
}

/** inline=1 时允许强制内联预览的 mime（FileController.isInlinePreviewable）。 */
export function isInlinePreviewable(mime) {
  if (mime == null) return false;
  const m = String(mime).toLowerCase();
  return m.startsWith('image/') || m.startsWith('text/') || m.startsWith('application/pdf')
    || m.startsWith('application/json') || m.startsWith('application/xml');
}

/**
 * 可执行 / 可嵌脚本文档（issue #224）：inline=1 预览时也必须以 `Content-Security-Policy: sandbox`
 * 交付——不透明源 + 禁脚本（html/mhtml 归档件与 SVG 的预览需求）。
 */
export function needsCspSandbox(mime) {
  if (mime == null) return false;
  const m = String(mime).toLowerCase();
  return m.startsWith('text/html') || m.startsWith('text/xml') || m.startsWith('application/xml')
    || m.includes('+xml') || m.startsWith('multipart/related') || m === 'application/x-mimearchive'
    || m.startsWith('image/svg');
}

/** Java `URLEncoder.encode(name, UTF_8)` 同款（`+` 归一为 %20）；编码失败回落 "file"。 */
export function javaUrlEncode(name) {
  try {
    let out = '';
    for (const pair of Buffer.from(String(name), 'utf8')) {
      const ch = String.fromCharCode(pair);
      if (URL_SAFE.test(ch)) out += ch;
      else if (ch === ' ') out += '%20';
      else out += `%${pair.toString(16).toUpperCase().padStart(2, '0')}`;
    }
    return out;
  } catch {
    return 'file';
  }
}
