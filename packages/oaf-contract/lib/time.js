/**
 * 时间显示——AF `util/TimeDisplay` 的移植：库里按 UTC 存，对外按显示时区（缺省 Asia/Shanghai）
 * 以 ISO-8601 带偏移格式下发（如 `2026-08-08T16:08:08+08:00`）。
 */

const DEFAULT_ZONE = 'Asia/Shanghai';
const SQL_UTC = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?$/;

let cachedZone;

/** 显示时区（env `AGENT_DISPLAY_TIMEZONE`；非法或缺省回落 Asia/Shanghai）。 */
export function displayZone() {
  if (cachedZone) return cachedZone;
  const configured = String(process.env.AGENT_DISPLAY_TIMEZONE ?? '').trim();
  if (configured) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: configured });
      cachedZone = configured;
      return cachedZone;
    } catch {
      // 非法时区名：回落缺省
    }
  }
  cachedZone = DEFAULT_ZONE;
  return cachedZone;
}

// 仅测试用：切换 env 后重算缓存
export function resetDisplayZoneCache() {
  cachedZone = undefined;
}

const pad = (n, w = 2) => String(n).padStart(w, '0');

// 按显示时区缓存格式化器：Intl.DateTimeFormat 的构造要 ~100µs，逐行格式化（运营监控导出、历史列表）时是热点
const formatters = new Map();

function formatterFor(zone) {
  let formatter = formatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      timeZoneName: 'longOffset',
    });
    formatters.set(zone, formatter);
  }
  return formatter;
}

/**
 * epoch 毫秒 → 显示时区的 ISO_OFFSET_DATE_TIME（Java 同款：秒精度；毫秒非零时追加小数秒，
 * 且取最短位数——`.120` → `.12`、`.500` → `.5`，与 ISO_OFFSET_DATE_TIME 一致）。
 * @param ms epoch 毫秒（null → ""）
 */
export function formatInstant(ms, zone = displayZone()) {
  if (ms == null || !Number.isFinite(Number(ms))) return '';
  const d = new Date(Number(ms));
  const parts = formatterFor(zone).formatToParts(d);
  const get = type => parts.find(p => p.type === type)?.value ?? '';
  // longOffset 形如 "GMT+08:00"（UTC 为 "GMT"）→ 归一成 +08:00 / +00:00
  const off = (get('timeZoneName') || 'GMT').replace(/^GMT/, '') || '+00:00';
  const millis = d.getUTCMilliseconds();
  const fraction = millis ? `.${String(millis).padStart(3, '0').replace(/0+$/, '')}` : '';
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}:${get('second')}${fraction}${off}`;
}

/**
 * MySQL DATETIME 的 UTC 字面量（`YYYY-MM-DD HH:mm:ss[.SSS]`）→ 显示时区的 ISO_OFFSET_DATE_TIME。
 * @param value 字符串；Date 实例按其 epoch 毫秒直接格式化；null → ""
 */
export function formatUtcDateTime(value, zone = displayZone()) {
  if (value == null) return '';
  if (value instanceof Date) return formatInstant(value.getTime(), zone);
  const m = SQL_UTC.exec(String(value));
  if (!m) return '';
  const [, y, mo, da, h, mi, s, frac] = m;
  const ms = Number(frac ? frac.padEnd(3, '0').slice(0, 3) : 0);
  return formatInstant(Date.UTC(Number(y), Number(mo) - 1, Number(da), Number(h), Number(mi), Number(s ?? 0), ms), zone);
}

/** MySQL 的 UTC DATETIME（mysql2 的 Date 实例或 `YYYY-MM-DD HH:mm:ss[.SSS]` 字面量）→ epoch 毫秒；无法识别返回 NaN。 */
export function utcDateTimeToMs(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  if (value == null) return NaN;
  const text = String(value).trim();
  const sql = /^(\d{4}-\d{2}-\d{2})[ T](.*)$/.exec(text);
  return Date.parse(sql ? `${sql[1]}T${sql[2]}Z` : text);
}

/** Date → Java `Instant.toString()` 同款：UTC 的 ISO-8601，毫秒精度，整秒不带小数（记忆落盘的时间戳）。 */
export function toInstantString(date = new Date()) {
  return date.toISOString().replace(/\.000Z$/, 'Z');
}

/** Date → 本地日期 `YYYY-MM-DD`（Java `LocalDate.now()` + ISO_LOCAL_DATE；记忆的当天流水文件名）。 */
export function localDate(date = new Date()) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** epoch 毫秒 → MySQL UTC 字面量 `YYYY-MM-DD HH:mm:ss.SSS`（TimeDisplay.SQL_UTC_FMT）。 */
export function toUtcSql(ms) {
  const d = new Date(Number(ms));
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)}`;
}
