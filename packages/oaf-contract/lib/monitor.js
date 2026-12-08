/**
 * 运营监控的纯函数（无 IO）——AF `util/TimeDisplay.parseQueryBound*`（查询时间界 → UTC 时刻）与
 * `controller/DebugApiController` 的槽位归属、对话日志正文片段、QA 导出 CSV 的对位。
 * 时间界的接受范围逐条对照 Java 侧实测（严格日历校验；带偏移的 ISO 时间只认 `Z` / `±HH:MM`）。
 */

import { displayZone, toUtcSql } from './time.js';

/** 运营监控：跨用户会话列表返回上限（MONITOR_SESSION_MAX_LIMIT） */
export const SESSION_MAX_LIMIT = 500;
/** 运营监控「只看异常」时的扫描上限（MONITOR_PROBLEM_SCAN_LIMIT） */
export const PROBLEM_SCAN_LIMIT = 2000;
/** 运营监控：对话日志返回上限（MONITOR_MESSAGE_MAX_LIMIT） */
export const MESSAGE_MAX_LIMIT = 500;
/** 运营监控：工具调用最近明细返回上限（MONITOR_TOOL_RECENT_MAX_LIMIT） */
export const TOOL_RECENT_MAX_LIMIT = 200;
/** 对话正文检索的扫描上限（MONITOR_MESSAGE_SCAN_LIMIT） */
export const MESSAGE_SCAN_LIMIT = 1000;
/** 对话日志正文预览长度（无关键词时取前 N 字；MONITOR_MESSAGE_PREVIEW_CHARS） */
export const MESSAGE_PREVIEW_CHARS = 300;
/** 关键词命中的上下文窗口：前 N 字、后 2N 字（MONITOR_MESSAGE_SNIPPET_RADIUS） */
export const MESSAGE_SNIPPET_RADIUS = 60;
/** 问答导出：单次最多轮次（MONITOR_QA_EXPORT_MAX_TURNS） */
export const QA_EXPORT_MAX_TURNS = 5000;
/** 问答导出：扫描行数硬上限（MONITOR_QA_EXPORT_SCAN_ROWS） */
export const QA_EXPORT_SCAN_ROWS = 200_000;

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
// Java FLEX_LOCAL_DT：yyyy-MM-dd + 可选 T + 可选空格 + HH:mm + 可选 :ss + 可选小数秒（1–9 位）
const FLEX_LOCAL_DT = /^(\d{4})-(\d{2})-(\d{2})T? ?(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?$/;
// ISO_OFFSET_DATE_TIME：仅大写 Z 或 ±HH:MM
const ZONED = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:\d{2})$/;
// AF 的预判：含 T 且以 Z 结尾、或以 ±HH:MM / ±HHMM 结尾 → 交给 OffsetDateTime.parse（其余形态一律不合法）
const ZONED_GUESS = /[+-]\d{2}:?\d{2}$/;

const MINUTE_ONLY = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}$/;
const SECOND_ONLY = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}$/;

const formatters = new Map();

/** 显示时区在某 UTC 时刻的偏移（毫秒；东为正）。 */
function zoneOffsetMs(zone, utcMs) {
  let formatter = formatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longOffset' });
    formatters.set(zone, formatter);
  }
  const name = formatter.formatToParts(new Date(utcMs)).find((p) => p.type === 'timeZoneName')?.value ?? 'GMT';
  const offset = name.replace(/^GMT/, '') || '+00:00';
  const m = /^([+-])(\d{2}):(\d{2})$/.exec(offset);
  return m ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) * 60_000 : 0;
}

/** 显示时区下的本地墙钟时刻 → epoch 毫秒（java.time：间隙顺延、重叠取较早偏移）。 */
function wallClockToMs(wallMs, zone) {
  let offset = zoneOffsetMs(zone, wallMs);
  for (let i = 0; i < 2; i += 1) {
    const next = zoneOffsetMs(zone, wallMs - offset);
    if (next === offset) break;
    offset = next;
  }
  return wallMs - offset;
}

const isLeap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const daysInMonth = (y, m) => [31, isLeap(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];

/** UTC 墙钟毫秒（Date.UTC 会把 0–99 年当作 1900+，按字面年份修正）。 */
const utcMs = (y, mo, da, h, mi, s, ms) => {
  const wall = new Date(Date.UTC(y, mo - 1, da, h, mi, s, ms));
  if (y < 100) wall.setUTCFullYear(y);
  return wall.getTime();
};

/**
 * 严格口径（ISO_LOCAL_DATE / ISO_OFFSET_DATE_TIME）：月 1–12、日不超当月天数、时分秒不越界，否则 null。
 * 调用方传入的字段均为非负数字面量。
 */
function strictWallMs(y, mo, da, h, mi, s, ms) {
  if (mo < 1 || mo > 12 || da < 1 || da > daysInMonth(y, mo) || h > 23 || mi > 59 || s > 59) return null;
  return utcMs(y, mo, da, h, mi, s, ms);
}

/**
 * SMART 口径（AF 自建的 FLEX_LOCAL_DT）：日超当月天数时钳到月末（0 / 32 以上仍非法）；
 * 24:00:00.000…0 视为次日零点（分 / 秒 / 纳秒非零即非法）。
 * @param {string|undefined} frac 小数秒原文字段
 */
function smartWallMs(y, mo, da, h, mi, s, frac) {
  if (mo < 1 || mo > 12 || da < 1 || da > 31 || mi > 59 || s > 59 || h > 24) return null;
  const day = Math.min(da, daysInMonth(y, mo));
  if (h === 24) {
    if (mi !== 0 || s !== 0 || !/^0*$/.test(frac ?? '')) return null;
    return utcMs(y, mo, day + 1, 0, 0, 0, 0);
  }
  return utcMs(y, mo, day, h, mi, s, fractionMs(frac));
}

const fractionMs = (frac) => (frac ? Number(frac.padEnd(3, '0').slice(0, 3)) : 0);

/**
 * 监控查询的时间界 → epoch 毫秒（TimeDisplay.parseQueryBoundToInstant）；空 / 非法 → null（调用方忽略该界）。
 * - 含 T 且以 Z / ±HH:MM 结尾的 ISO 时间：严格校验，按字面时刻（endOfDay 不改动）；
 * - 纯日期：严格校验，显示时区的零点，`endOfDay` 取当天 `23:59:59.999`；
 * - 本地日期时间：SMART 校验，按显示时区解释，`endOfDay` 把缺省的秒 / 小数秒补到末尾。
 * @param {string} raw 查询参数原值
 * @param {boolean} [endOfDay] 是否取当日 / 当前分钟的末尾
 * @param {string} [zone] 显示时区
 */
export function parseQueryBoundToInstant(raw, endOfDay = false, zone = displayZone()) {
  if (raw == null || String(raw).trim() === '') return null;
  const trimmed = String(raw).trim();
  if (trimmed.includes('T') && (trimmed.endsWith('Z') || ZONED_GUESS.test(trimmed))) {
    const m = ZONED.exec(trimmed);
    if (!m) return null;
    const [, y, mo, da, h, mi, s, frac, off] = m;
    const wall = strictWallMs(Number(y), Number(mo), Number(da), Number(h), Number(mi), Number(s ?? 0), fractionMs(frac));
    if (wall == null) return null;
    if (off === 'Z') return wall;
    const minutes = Number(off.slice(1, 3)) * 60 + Number(off.slice(4, 6));
    if (minutes > 18 * 60) return null;
    return wall - (off[0] === '-' ? -minutes : minutes) * 60_000;
  }
  const date = DATE_ONLY.exec(trimmed);
  if (date) {
    const wall = strictWallMs(Number(date[1]), Number(date[2]), Number(date[3]), endOfDay ? 23 : 0, endOfDay ? 59 : 0, endOfDay ? 59 : 0, endOfDay ? 999 : 0);
    return wall == null ? null : wallClockToMs(wall, zone);
  }
  const local = FLEX_LOCAL_DT.exec(trimmed);
  if (!local) return null;
  const [, y, mo, da, h, mi, s, frac] = local;
  const wall = smartWallMs(Number(y), Number(mo), Number(da), Number(h), Number(mi), Number(s ?? 0), frac);
  if (wall == null) return null;
  // 补到末尾只认 `HH:mm` / `HH:mm:ss` 两种字面形态（T 与空格并存的形态不补，与 AF 的正则一致）
  let ms = wall;
  if (endOfDay && MINUTE_ONLY.test(trimmed)) ms += 59_999;
  else if (endOfDay && SECOND_ONLY.test(trimmed)) ms += 999;
  return wallClockToMs(ms, zone);
}

/** 时间界 → MySQL UTC 字面量 `YYYY-MM-DD HH:mm:ss.SSS`（TimeDisplay.parseQueryBoundToUtcSql）；非法 → null。 */
export function parseQueryBoundToUtcSql(raw, endOfDay = false, zone = displayZone()) {
  const ms = parseQueryBoundToInstant(raw, endOfDay, zone);
  return ms == null ? null : toUtcSql(ms);
}

/** 钳制到 [1, max]（AF 各端点的 limit 口径）。 */
export const capLimit = (limit, max) => Math.min(Math.max(limit, 1), max);

/**
 * slot 复合键 `{A}:{B}` 归属到已登记业务会话 id（DebugApiController.resolveBusinessSid）：
 * 优先前缀（Channel 形态 A=业务会话），否则后缀（规范形态 B=业务会话）；无冒号按整串匹配。
 * @param {string} slot
 * @param {Set<string>} known 已登记会话 id
 * @returns {string|null}
 */
export function resolveBusinessSid(slot, known) {
  if (slot == null || String(slot).trim() === '') return null;
  const text = String(slot);
  const firstColon = text.indexOf(':');
  if (firstColon < 0) return known.has(text) ? text : null;
  const prefix = text.slice(0, firstColon);
  if (known.has(prefix)) return prefix;
  const suffix = text.slice(text.lastIndexOf(':') + 1);
  return known.has(suffix) ? suffix : null;
}

// java.lang.Character.isWhitespace 的字符集（不含不换行空格 U+00A0 / U+2007 / U+202F 与 U+FEFF）
const JAVA_WS = '\\u0009-\\u000D\\u001C-\\u001F\\u0020\\u1680\\u2000-\\u2006\\u2008-\\u200A\\u2028\\u2029\\u205F\\u3000';
const JAVA_WS_LEADING = new RegExp(`^[${JAVA_WS}]+`);
const JAVA_WS_TRAILING = new RegExp(`[${JAVA_WS}]+$`);

/** Java `String.strip()`：按 Unicode 空白定义去掉首尾空白。 */
export function javaStrip(text) {
  return String(text).replace(JAVA_WS_LEADING, '').replace(JAVA_WS_TRAILING, '');
}

/** Java `String.stripLeading()`。 */
export function javaStripLeading(text) {
  return String(text).replace(JAVA_WS_LEADING, '');
}

const JAVA_WS_ALL = new RegExp(`^[${JAVA_WS}]*$`);

/** Java `String.isBlank()`。 */
export function javaIsBlank(text) {
  return text == null || JAVA_WS_ALL.test(String(text));
}

/** 正文归一：折叠空白（日志列表单行展示），保留语义。 */
export function normalizeMessageText(text) {
  return text == null ? '' : String(text).replace(/\s+/g, ' ').trim();
}

/** JSON 字符串转义形态（仅用于 SQL 粗筛，精确判定在应用侧）。 */
export const jsonEscaped = (s) => String(s).replaceAll('\\', '\\\\').replaceAll('"', '\\"');

/**
 * 正文片段：有关键词取命中窗口，否则取前 N 字；超长加省略号。
 * @param {string} content 已归一的单行正文
 * @param {string|null} keyword
 */
export function messageSnippet(content, keyword) {
  if (keyword != null) {
    const hit = content.toLowerCase().indexOf(keyword.toLowerCase());
    if (hit >= 0) {
      const start = Math.max(0, hit - MESSAGE_SNIPPET_RADIUS);
      const end = Math.min(content.length, hit + keyword.length + MESSAGE_SNIPPET_RADIUS * 2);
      return `${start > 0 ? '…' : ''}${content.slice(start, end)}${end < content.length ? '…' : ''}`;
    }
  }
  return content.length > MESSAGE_PREVIEW_CHARS ? `${content.slice(0, MESSAGE_PREVIEW_CHARS)}…` : content;
}

const FORMULA_LEADS = new Set(['=', '+', '-', '@', '＝', '＋', '－', '＠']);

/** CSV 公式中和：以 = + - @（含全角）或制表 / 换行类字符开头的单元格前置单引号（DebugApiController.needsCsvFormulaNeutralization）。 */
export function needsCsvFormulaNeutralization(value) {
  if (value === '') return false;
  const first = value.charAt(0);
  if (first === '\t' || first === '\r' || first === '\n') return true;
  const stripped = javaStripLeading(value);
  return stripped !== '' && FORMULA_LEADS.has(stripped.charAt(0));
}

/** RFC4180 单元格：始终加引号，内部引号双写（含逗号 / 换行天然安全）。 */
export function csvRow(...cells) {
  const quoted = cells.map((cell) => {
    const raw = cell != null ? cell : '';
    const v = needsCsvFormulaNeutralization(raw) ? `'${raw}` : raw;
    return `"${v.replaceAll('"', '""')}"`;
  });
  return `${quoted.join(',')}\r\n`;
}

/** QA 导出固定表头（上游 e2e MO2）。 */
export const QA_CSV_HEADER = ['用户', '会话ID', '会话标题', '提问时间', '用户提问', '回答时间', '助手回答', 'trace_id'];

/** QA 导出正文（不带 BOM）：固定表头 + 每轮一行。turns 为 {userId, sessionId, title, questionTime, question, answerTime, answer, traceId}。 */
export function qaCsv(turns) {
  return csvRow(...QA_CSV_HEADER) + turns.map((t) => csvRow(
    t.userId, t.sessionId, t.title, t.questionTime, t.question, t.answerTime, t.answer, t.traceId,
  )).join('');
}

/**
 * 落一轮问答（DebugApiController.flushQaTurn）：关键词轮级过滤 + 上限判定。
 * @returns {boolean} false 表示已达导出上限，调用方应停止扫描并置 truncated
 */
export function flushQaTurn(out, keyword, turn) {
  const { userId, sessionId, title, questionTime, question, answerTime, answer, questionTrace, answerTrace } = turn;
  if (question == null || question === '') return true;
  if (keyword != null) {
    const low = keyword.toLowerCase();
    if (!question.toLowerCase().includes(low) && !answer.toLowerCase().includes(low)) return true;
  }
  if (out.length >= QA_EXPORT_MAX_TURNS) return false;
  const trace = javaIsBlank(questionTrace) ? answerTrace : questionTrace;
  out.push({ userId, sessionId, title, questionTime, question, answerTime, answer, traceId: trace != null ? trace : '' });
  return true;
}

/** 导出文件名时间戳（`yyyyMMdd-HHmmss`，服务器本地时间）。 */
export function qaExportStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}
