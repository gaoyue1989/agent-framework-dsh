/**
 * 时间显示契约单测——规范出处：AF `util/TimeDisplay`（UTC 存储、Asia/Shanghai 显示、
 * ISO_OFFSET_DATE_TIME）。期望值与上游 e2e FW1/FW2/FW3 的断言同款：
 * 库里 `2026-08-08 08:08:08`（UTC）→ 下发 `2026-08-08T16:08:08+08:00`。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { formatInstant, formatUtcDateTime, toInstantString, localDate, toUtcSql, utcDateTimeToMs, displayZone, resetDisplayZoneCache } from '@oaf/oaf-contract/time';

test('缺省显示时区 Asia/Shanghai；env 可覆盖，非法值回落缺省', () => {
  const saved = process.env.AGENT_DISPLAY_TIMEZONE;
  try {
    delete process.env.AGENT_DISPLAY_TIMEZONE;
    resetDisplayZoneCache();
    assert.equal(displayZone(), 'Asia/Shanghai');

    process.env.AGENT_DISPLAY_TIMEZONE = ' Asia/Tokyo ';
    resetDisplayZoneCache();
    assert.equal(displayZone(), 'Asia/Tokyo', 'env 值 trim 后生效');

    process.env.AGENT_DISPLAY_TIMEZONE = 'Mars/Olympus_Mons';
    resetDisplayZoneCache();
    assert.equal(displayZone(), 'Asia/Shanghai', '非法时区名回落缺省');
  } finally {
    if (saved === undefined) delete process.env.AGENT_DISPLAY_TIMEZONE;
    else process.env.AGENT_DISPLAY_TIMEZONE = saved;
    resetDisplayZoneCache();
  }
});

test('formatInstant：UTC 存储的时刻按显示时区带偏移下发（FW 组断言同款）', () => {
  // 2026-08-08 08:08:08Z → 上海 16:08:08
  assert.equal(formatInstant(Date.UTC(2026, 7, 8, 8, 8, 8)), '2026-08-08T16:08:08+08:00');
  // 跨日：UTC 18:30 → 上海次日 02:30
  assert.equal(formatInstant(Date.UTC(2026, 0, 2, 18, 30, 0)), '2026-01-03T02:30:00+08:00');
  // 毫秒非零才追加小数秒，且取最短位数（Java ISO_OFFSET_DATE_TIME 实测：.120 → .12、.500 → .5）
  assert.equal(formatInstant(Date.UTC(2026, 7, 8, 8, 8, 8, 5)), '2026-08-08T16:08:08.005+08:00');
  for (const [ms, text] of [[1, '.001'], [10, '.01'], [100, '.1'], [120, '.12'], [123, '.123'], [500, '.5'], [50, '.05'], [700, '.7'], [70, '.07'], [900, '.9'], [999, '.999']]) {
    assert.equal(formatInstant(Date.UTC(2026, 11, 8, 3, 20, 0, ms)), `2026-12-08T11:20:00${text}+08:00`, `${ms}ms`);
  }
  // 显式时区
  assert.equal(formatInstant(Date.UTC(2026, 7, 8, 8, 8, 8), 'UTC'), '2026-08-08T08:08:08+00:00');
  assert.equal(formatInstant(Date.UTC(2026, 7, 8, 8, 8, 8), 'America/New_York'), '2026-08-08T04:08:08-04:00', '夏令时偏移');
  // null → ""
  assert.equal(formatInstant(null), '');
  assert.equal(formatInstant(NaN), '');
});

test('formatUtcDateTime：MySQL 的 UTC 字面量（DATETIME(3)）→ 显示时区', () => {
  assert.equal(formatUtcDateTime('2026-08-08 08:08:08'), '2026-08-08T16:08:08+08:00');
  assert.equal(formatUtcDateTime('2026-01-02 03:04:05.000'), '2026-01-02T11:04:05+08:00', '毫秒全零不追加小数');
  assert.equal(formatUtcDateTime('2026-01-02 03:04:05.250'), '2026-01-02T11:04:05.25+08:00', '小数秒取最短位数（Java 实测）');
  assert.equal(formatUtcDateTime('2026-08-08T08:08:08'), '2026-08-08T16:08:08+08:00', 'T 分隔符同样接受');
  assert.equal(formatUtcDateTime(null), '');
  assert.equal(formatUtcDateTime('not-a-date'), '');
  // Date 实例按 epoch 直接格式化
  assert.equal(formatUtcDateTime(new Date(Date.UTC(2026, 7, 8, 8, 8, 8))), '2026-08-08T16:08:08+08:00');
});

test('toUtcSql：epoch 毫秒 → `YYYY-MM-DD HH:mm:ss.SSS`（UTC）', () => {
  assert.equal(toUtcSql(0), '1970-01-01 00:00:00.000');
  assert.equal(toUtcSql(Date.UTC(2026, 7, 8, 8, 8, 8, 5)), '2026-08-08 08:08:08.005');
});

test('toInstantString / localDate：Java `Instant.toString()` 与 `LocalDate.now()` 的同款输出（记忆落盘的时间戳与日期）', () => {
  assert.equal(toInstantString(new Date(Date.UTC(2026, 11, 8, 5, 53, 51))), '2026-12-08T05:53:51Z', '整秒不带小数');
  assert.equal(toInstantString(new Date(Date.UTC(2026, 11, 8, 5, 53, 51, 250))), '2026-12-08T05:53:51.250Z');
  // 本地日期：与运行机器时区无关的构造方式（本地时间字段）
  assert.equal(localDate(new Date(2026, 0, 5, 23, 59, 59)), '2026-01-05');
  assert.equal(localDate(new Date(2026, 11, 31, 0, 0, 1)), '2026-12-31');
});

test('utcDateTimeToMs：mysql2 的 Date 实例、MySQL 的 UTC 字面量（T / 空格分隔）→ epoch 毫秒；无法识别为 NaN', () => {
  const iso = Date.UTC(2026, 11, 8, 3, 20, 0, 120);
  assert.equal(utcDateTimeToMs(new Date(iso)), iso);
  assert.equal(utcDateTimeToMs('2026-12-08 03:20:00.120'), iso, '字面量按 UTC 解释');
  assert.equal(utcDateTimeToMs('2026-12-08T03:20:00.120'), iso);
  assert.equal(utcDateTimeToMs('2026-12-08 03:20:00'), Date.UTC(2026, 11, 8, 3, 20, 0, 0));
  assert.equal(utcDateTimeToMs(123456), 123456);
  assert.ok(Number.isNaN(utcDateTimeToMs(null)));
  assert.ok(Number.isNaN(utcDateTimeToMs('not a time')));
});
