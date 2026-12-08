/**
 * 运营监控的纯函数（@oaf/oaf-contract/monitor）——AF `util/TimeDisplay.parseQueryBound*` 与
 * `controller/DebugApiController` 的槽位归属 / 正文片段 / QA 导出 CSV 的对位。
 * 时间界的期望值取自 Java 侧的实测输出（同一组输入逐条跑 TimeDisplay.parseQueryBoundToInstant）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MESSAGE_PREVIEW_CHARS, MESSAGE_SCAN_LIMIT, QA_CSV_HEADER, QA_EXPORT_MAX_TURNS, capLimit, csvRow, flushQaTurn,
  javaIsBlank, javaStrip, javaStripLeading, jsonEscaped, messageSnippet, needsCsvFormulaNeutralization,
  normalizeMessageText, parseQueryBoundToInstant, parseQueryBoundToUtcSql, qaCsv, qaExportStamp, resolveBusinessSid,
} from '@oaf/oaf-contract/monitor';
import { toUtcSql } from '@oaf/oaf-contract/time';

const ZONE = 'Asia/Shanghai';

// [输入, start, end]——Java 实测（Asia/Shanghai，UTC 字面量；null = 解析失败被忽略）
const JAVA_PROBE = [
  // 纯日期：严格校验
  ['2026-12-08', '2026-12-07 16:00:00.000', '2026-12-08 15:59:59.999'],
  ['2024-02-29', '2024-02-28 16:00:00.000', '2024-02-29 15:59:59.999'],
  ['9999-12-31', '9999-12-30 16:00:00.000', '9999-12-31 15:59:59.999'],
  ['2026-13-45', null, null],
  ['2026-02-30', null, null],
  ['2026-02-29', null, null],
  ['2026-02-31', null, null],
  ['2026-04-31', null, null],
  ['2026-00-10', null, null],
  ['2026-01-00', null, null],
  ['2026-12-8', null, null],
  ['26-12-08', null, null],
  ['+2026-12-08', null, null],
  ['昨天', null, null],
  [' 2026-12-08 ', '2026-12-07 16:00:00.000', '2026-12-08 15:59:59.999'],
  // 本地日期时间：SMART——日超当月天数钳到月末，月 0 / 13、日 0 / 32 仍非法
  ['2026-12-08T10:30', '2026-12-08 02:30:00.000', '2026-12-08 02:30:59.999'],
  ['2026-12-08 10:30:15', '2026-12-08 02:30:15.000', '2026-12-08 02:30:15.999'],
  ['2026-12-08 10:30:15.5', '2026-12-08 02:30:15.500', '2026-12-08 02:30:15.500'],
  ['2026-12-08T 10:30', '2026-12-08 02:30:00.000', '2026-12-08 02:30:00.000'],
  ['2026-01-31T10:00', '2026-01-31 02:00:00.000', '2026-01-31 02:00:59.999'],
  ['2026-02-30T10:00', '2026-02-28 02:00:00.000', '2026-02-28 02:00:59.999'],
  ['2026-02-30 10:00', '2026-02-28 02:00:00.000', '2026-02-28 02:00:59.999'],
  ['2026-02-29T10:00', '2026-02-28 02:00:00.000', '2026-02-28 02:00:59.999'],
  ['2026-02-31T10:00', '2026-02-28 02:00:00.000', '2026-02-28 02:00:59.999'],
  ['2026-04-31T10:00', '2026-04-30 02:00:00.000', '2026-04-30 02:00:59.999'],
  ['2026-04-31 10:00', '2026-04-30 02:00:00.000', '2026-04-30 02:00:59.999'],
  ['2026-13-01T10:00', null, null],
  ['2026-00-01T10:00', null, null],
  ['2026-01-32T10:00', null, null],
  ['2026-01-00T10:00', null, null],
  ['2026-13-45T10:00', null, null],
  ['2026-12-08T10:60', null, null],
  ['2026-12-08T10:60:30', null, null],
  ['2026-12-08T23:60', null, null],
  ['2026-12-08T10:30:60', null, null],
  ['2026-12-08T10:30:60.5', null, null],
  // 24:00:00.000…0 视为次日零点（仅本地形态；分 / 秒 / 纳秒非零即非法）
  ['2026-12-08T24:00', '2026-12-08 16:00:00.000', '2026-12-08 16:00:59.999'],
  ['2026-12-08T24:00:00', '2026-12-08 16:00:00.000', '2026-12-08 16:00:00.999'],
  ['2026-12-08T24:00:00.000', '2026-12-08 16:00:00.000', '2026-12-08 16:00:00.000'],
  ['2026-12-08T24:00:00.000000001', null, null],
  ['2026-12-08T24:00:00.100000000', null, null],
  ['2026-12-08T24:00:00.5', null, null],
  ['2026-12-08T24:00:30', null, null],
  ['2026-12-08T24:30', null, null],
  ['2026-12-31T24:00', '2026-12-31 16:00:00.000', '2026-12-31 16:00:59.999'],
  ['2026-02-30T24:00', '2026-02-28 16:00:00.000', '2026-02-28 16:00:59.999'],
  // 带偏移的 ISO 时间：严格校验，按字面时刻；只认大写 Z / ±HH:MM（≤ 18 小时）
  ['2026-12-08T10:30:00Z', '2026-12-08 10:30:00.000', '2026-12-08 10:30:00.000'],
  ['2026-12-08T10:30:00+08:00', '2026-12-08 02:30:00.000', '2026-12-08 02:30:00.000'],
  ['2026-12-08T10:30:00-08:00', '2026-12-08 18:30:00.000', '2026-12-08 18:30:00.000'],
  ['2026-12-08T10:30:00-18:00', '2026-12-09 04:30:00.000', '2026-12-09 04:30:00.000'],
  ['2026-12-08T10:30:00+18:00', '2026-12-07 16:30:00.000', '2026-12-07 16:30:00.000'],
  ['2026-12-08T10:30:00+18:30', null, null],
  ['2026-12-08T10:30:00+25:00', null, null],
  ['2026-12-08T10:30:00-00:00', '2026-12-08 10:30:00.000', '2026-12-08 10:30:00.000'],
  ['2026-12-08T10:30:00+00:00', '2026-12-08 10:30:00.000', '2026-12-08 10:30:00.000'],
  ['2026-12-08T10:30+08:00', '2026-12-08 02:30:00.000', '2026-12-08 02:30:00.000'],
  ['2026-12-08T10:30:00.123456789Z', '2026-12-08 10:30:00.123', '2026-12-08 10:30:00.123'],
  ['2026-12-08T10:30:00.000000000Z', '2026-12-08 10:30:00.000', '2026-12-08 10:30:00.000'],
  ['2026-12-08T10:30:00.5Z', '2026-12-08 10:30:00.500', '2026-12-08 10:30:00.500'],
  ['2026-12-08T10:30:00.1234567890Z', null, null],
  ['2026-12-08T10:30:00+0800', null, null],
  ['2026-12-08T10:30:00+08', null, null],
  ['2026-12-08 10:30:00+08:00', null, null],
  ['2026-12-08t10:30:00Z', null, null],
  ['2026-12-08T10:30:00z', null, null],
  ['2026-12-08T25:00:00Z', null, null],
  ['2026-12-08T10:30:60Z', null, null],
  ['2026-12-08T10:30:60.5Z', null, null],
  ['2026-02-30T10:00:00Z', null, null],
  ['2026-02-29T10:00:00Z', null, null],
  ['2026-02-30T10:00:00+08:00', null, null],
  ['2026-12-08T24:00Z', null, null],
  ['2026-12-08T24:00:00Z', null, null],
  ['2026-12-08T24:00:00+08:00', null, null],
  ['2026-12-08T24:00:00.000Z', null, null],
  ['2026-12-08T24:00:00.5Z', null, null],
  ['2026-12-08T24:30Z', null, null],
  ['2026-12-08T10:30:00Z ', '2026-12-08 10:30:00.000', '2026-12-08 10:30:00.000'],
];

test('时间界解析与 Java TimeDisplay 逐条一致：UTC 字面量；空 / 非法 → null', () => {
  const sql = (ms) => (ms == null ? null : toUtcSql(ms));
  for (const [raw, start, end] of JAVA_PROBE) {
    assert.equal(sql(parseQueryBoundToInstant(raw, false, ZONE)), start, `start of ${JSON.stringify(raw)}`);
    assert.equal(sql(parseQueryBoundToInstant(raw, true, ZONE)), end, `end of ${JSON.stringify(raw)}`);
    assert.equal(parseQueryBoundToUtcSql(raw, false, ZONE), start, `sql start of ${JSON.stringify(raw)}`);
    assert.equal(parseQueryBoundToUtcSql(raw, true, ZONE), end, `sql end of ${JSON.stringify(raw)}`);
  }
  for (const empty of ['', '  ', null, undefined]) assert.equal(parseQueryBoundToInstant(empty, true, ZONE), null);
  // 显示时区可换：同一本地日期时间在别的时区是另一个时刻
  assert.equal(toUtcSql(parseQueryBoundToInstant('2026-12-08T10:30', false, 'UTC')), '2026-12-08 10:30:00.000');
  assert.equal(toUtcSql(parseQueryBoundToInstant('2026-12-08T10:30', false, 'America/New_York')), '2026-12-08 15:30:00.000');
  assert.equal(toUtcSql(parseQueryBoundToInstant('2026-12-08', false, 'America/New_York')), '2026-12-08 05:00:00.000');
});

test('limit 钳制到 [1, max]；监控各上限常量与 AF 同值', () => {
  assert.equal(capLimit(0, 500), 1);
  assert.equal(capLimit(-7, 500), 1);
  assert.equal(capLimit(50, 500), 50);
  assert.equal(capLimit(500, 500), 500);
  assert.equal(capLimit(99999, 500), 500);
  assert.equal(capLimit(999, 200), 200);
  assert.deepEqual([MESSAGE_PREVIEW_CHARS, MESSAGE_SCAN_LIMIT, QA_EXPORT_MAX_TURNS], [300, 1000, 5000]);
});

test('槽位归属 resolveBusinessSid：优先前缀（Channel 形态），否则后缀（规范形态），无冒号按整串', () => {
  const known = new Set(['sid-a', 'uid-b', 'plain']);
  assert.equal(resolveBusinessSid('sid-a:gw-1', known), 'sid-a');
  assert.equal(resolveBusinessSid('uid-b:sid-b', known), 'uid-b', '前缀已登记则取前缀（即使后缀未登记）');
  assert.equal(resolveBusinessSid('gw-x:sid-a', known), 'sid-a', '前缀未登记 → 后缀命中');
  assert.equal(resolveBusinessSid('uid-b:sid-a', known), 'uid-b', '两段都命中取前缀');
  assert.equal(resolveBusinessSid('plain', known), 'plain');
  assert.equal(resolveBusinessSid('gw-1', known), null);
  assert.equal(resolveBusinessSid('nobody:unknown', known), null, '两段都未登记');
  assert.equal(resolveBusinessSid('a:b:c', known), null);
  assert.equal(resolveBusinessSid('sid-a:gw:uid-b', known), 'sid-a');
  assert.equal(resolveBusinessSid('nobody:gw:uid-b', known), 'uid-b', '后缀取最后一个冒号之后');
  assert.equal(resolveBusinessSid('', known), null);
  assert.equal(resolveBusinessSid(null, known), null);
  assert.equal(resolveBusinessSid('  ', known), null);
});

test('Java 字符串口径：strip / stripLeading / isBlank 按 Unicode 空白（不换行空格不算）', () => {
  assert.equal(javaStrip('  \t多行\n文本\u3000'), '多行\n文本');
  assert.equal(javaStrip('\u00a0abc\u00a0'), '\u00a0abc\u00a0', 'U+00A0 不是 Java 空白');
  assert.equal(javaStripLeading(' \t\u3000x y '), 'x y ');
  assert.equal(javaStrip(null), 'null');
  assert.equal(javaIsBlank(' \t\n\u3000'), true);
  assert.equal(javaIsBlank(''), true);
  assert.equal(javaIsBlank(null), true);
  assert.equal(javaIsBlank(' x '), false);
  assert.equal(javaIsBlank('\u00a0'), false);
});

test('对话日志正文：折叠空白为单行；片段无关键词取前 300 字，有关键词取命中窗口并加省略号', () => {
  assert.equal(normalizeMessageText('  多行\n文本\t  保留  词  '), '多行 文本 保留 词');
  assert.equal(normalizeMessageText(null), '');
  const short = '端到端链路畅通';
  assert.equal(messageSnippet(short, null), short);
  const long = '甲'.repeat(MESSAGE_PREVIEW_CHARS + 1);
  assert.equal(messageSnippet(long, null), `${'甲'.repeat(MESSAGE_PREVIEW_CHARS)}…`);
  assert.equal(messageSnippet('甲'.repeat(MESSAGE_PREVIEW_CHARS), null), '甲'.repeat(MESSAGE_PREVIEW_CHARS));
  // 命中窗口：前 60 字、后 120 字（DebugApiController.messageSnippet）
  const text = `${'前'.repeat(100)}关键词${'后'.repeat(200)}`;
  const snippet = messageSnippet(text, '关键词');
  assert.ok(snippet.startsWith('…'));
  assert.ok(snippet.endsWith('…'));
  assert.equal(snippet.replace(/…/g, '').length, 60 + 3 + 120);
  const early = messageSnippet(`关键词${'后'.repeat(200)}`, '关键词');
  assert.equal(early.startsWith('…'), false, '命中靠前时不加前导省略号');
  assert.equal(messageSnippet(`关键词${'后'.repeat(10)}`, '关键词'), '关键词' + '后'.repeat(10), '尾部不超窗不加省略号');
  // 关键词大小写不敏感（Locale.ROOT）；未命中回落到前 N 字
  assert.equal(messageSnippet('Hello World', 'world'), 'Hello World');
  assert.equal(messageSnippet(`${'前'.repeat(400)}目标`, '不存在'), `${'前'.repeat(300)}…`);
});

test('QA 导出 CSV：RFC4180 单元格恒加引号、内部引号双写；公式前导字符前置单引号中和', () => {
  assert.equal(csvRow('用户', '会话ID'), '"用户","会话ID"\r\n');
  assert.equal(csvRow('a,b', 'line\nbreak', 'say "hi"', null), '"a,b","line\nbreak","say ""hi""",""\r\n');
  for (const formula of ['=1+1', '  +SUM(A1)', '-1', '@cmd', '＝1', '＋2', '－3', '＠x', '\t=1', '\r=1', '\n=1', '\u3000=1']) {
    assert.equal(needsCsvFormulaNeutralization(formula), true, JSON.stringify(formula));
  }
  for (const plain of ['', '普通文本', '   ', '\u00a0=1', '1-1', 'a@b']) {
    assert.equal(needsCsvFormulaNeutralization(plain), false, JSON.stringify(plain));
  }
  assert.equal(csvRow('=1+1'), '"\'=1+1"\r\n');
  assert.equal(csvRow('  -2'), '"\'  -2"\r\n', '单引号前置于整个单元格（含前导空白）');
  // 固定表头（MO2）+ 每轮一行
  assert.deepEqual(QA_CSV_HEADER, ['用户', '会话ID', '会话标题', '提问时间', '用户提问', '回答时间', '助手回答', 'trace_id']);
  const csv = qaCsv([{ userId: 'u1', sessionId: 'sid-1', title: '标题', questionTime: '2026-12-08T10:00:00+08:00', question: '[E2E:plain] 你好',
    answerTime: '2026-12-08T10:00:01+08:00', answer: '端到端链路畅通', traceId: '' }]);
  const [header, row] = csv.split('\r\n');
  assert.equal(header, '"用户","会话ID","会话标题","提问时间","用户提问","回答时间","助手回答","trace_id"');
  assert.equal(row, '"u1","sid-1","标题","2026-12-08T10:00:00+08:00","[E2E:plain] 你好","2026-12-08T10:00:01+08:00","端到端链路畅通",""');
  assert.equal(qaCsv([]), `"用户","会话ID","会话标题","提问时间","用户提问","回答时间","助手回答","trace_id"\r\n`);
  assert.equal(jsonEscaped('a"b\\c'), 'a\\"b\\\\c');
  assert.equal(jsonEscaped('普通'), '普通');
});

test('flushQaTurn：无提问跳过；关键词按「提问或回答包含」过滤；trace 取提问优先、否则回答；满 5000 轮返回 false', () => {
  const out = [];
  const turn = (over = {}) => ({ userId: 'u', sessionId: 's', title: 't', questionTime: 'qt', question: '问 ECHO', answerTime: 'at', answer: '答', questionTrace: '', answerTrace: 'a-trace', ...over });
  assert.equal(flushQaTurn(out, null, turn({ question: null })), true);
  assert.equal(flushQaTurn(out, null, turn({ question: '' })), true);
  assert.equal(out.length, 0);
  assert.equal(flushQaTurn(out, null, turn()), true);
  assert.deepEqual(out[0], { userId: 'u', sessionId: 's', title: 't', questionTime: 'qt', question: '问 ECHO', answerTime: 'at', answer: '答', traceId: 'a-trace' });
  assert.equal(flushQaTurn(out, null, turn({ questionTrace: 'q-trace' })), true);
  assert.equal(out[1].traceId, 'q-trace');
  // 关键词：不分大小写；命中提问或回答皆可
  assert.equal(flushQaTurn(out, 'echo', turn({ question: '问', answer: 'ECHO 结果' })), true);
  assert.equal(out.length, 3);
  assert.equal(flushQaTurn(out, 'echo', turn({ question: '问', answer: '答' })), true);
  assert.equal(out.length, 3, '未命中不落');
  // trace 两头皆空 → ""
  flushQaTurn(out, null, turn({ answerTrace: null }));
  assert.equal(out[3].traceId, '');
  // 上限
  const full = new Array(QA_EXPORT_MAX_TURNS).fill(null);
  assert.equal(flushQaTurn(full, null, turn()), false);
  assert.equal(full.length, QA_EXPORT_MAX_TURNS);
});

test('导出文件名时间戳：服务器本地时间 yyyyMMdd-HHmmss', () => {
  const local = new Date(2026, 11, 8, 9, 5, 7);
  assert.equal(qaExportStamp(local), '20261208-090507');
  assert.match(qaExportStamp(new Date()), /^\d{8}-\d{6}$/);
});
