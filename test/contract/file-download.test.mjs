/**
 * 文件下载契约纯函数——AF `controller/FileController` 的对位：
 * 单段 Range 裁决（evaluateSingleByteRange）、inline 可预览集合（isInlinePreviewable）、
 * 可执行文档的 CSP 隔离（needsCspSandbox）与 `filename*=UTF-8''` 的 Java URLEncoder 同款编码。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateSingleByteRange, isInlinePreviewable, needsCspSandbox, javaUrlEncode } from '@oaf/oaf-contract/file-download';

test('evaluateSingleByteRange：单段 bytes= 裁决——VALID / UNSATISFIABLE / IGNORE（AF FileController 同矩阵）', () => {
  const T = 10;
  // VALID
  assert.deepEqual(evaluateSingleByteRange('bytes=0-3', T), { status: 'VALID', start: 0, end: 3 });
  assert.deepEqual(evaluateSingleByteRange('bytes=5-', T), { status: 'VALID', start: 5, end: 9 });
  assert.deepEqual(evaluateSingleByteRange('bytes=-3', T), { status: 'VALID', start: 7, end: 9 });
  assert.deepEqual(evaluateSingleByteRange(' bytes=2-8 ', T), { status: 'VALID', start: 2, end: 8 }, '两端空白不计');
  assert.deepEqual(evaluateSingleByteRange('bytes=  -3', T), { status: 'VALID', start: 7, end: 9 }, 'start 段空白裁掉后是后缀形态');
  assert.deepEqual(evaluateSingleByteRange('BYTES=0-0', T), { status: 'VALID', start: 0, end: 0 }, '单位前缀不分大小写');
  assert.deepEqual(evaluateSingleByteRange('bytes=8-99', T), { status: 'VALID', start: 8, end: 9 }, 'end 越界钳到末尾');
  // UNSATISFIABLE（语法合法但越界）
  assert.deepEqual(evaluateSingleByteRange('bytes=10-', T), { status: 'UNSATISFIABLE', start: 0, end: 0 }, 'start >= total');
  assert.deepEqual(evaluateSingleByteRange('bytes=-0', T), { status: 'UNSATISFIABLE', start: 0, end: 0 }, '后缀 <= 0');
  assert.deepEqual(evaluateSingleByteRange('bytes=0-', 0), { status: 'UNSATISFIABLE', start: 0, end: 0 }, '空对象');
  // IGNORE（回落全量 200）
  for (const bad of [null, '', '  ', 'bytes=0-1,3-4', 'items=0-3', 'bytes', 'bytes=-', 'bytes=a-b', 'bytes=-  ', 'bytes=- -',
    'bytes=1-2-3', 'bytes=5-2', 'bytes=+1-3', 'bytes=1.5-3', 'bytes=1-3.5', 'bytes=99999999999999999999-']) {
    assert.deepEqual(evaluateSingleByteRange(bad, T), { status: 'IGNORE', start: 0, end: 0 }, JSON.stringify(bad));
  }
  assert.deepEqual(evaluateSingleByteRange('bytes=0-', -1), { status: 'UNSATISFIABLE', start: 0, end: 0 }, 'total <= 0 一律 UNSATISFIABLE');
  // Java Long.parseLong 的取值范围：数字段越界抛 NumberFormatException → IGNORE（Java harness 实测）
  assert.deepEqual(evaluateSingleByteRange('bytes=99999999999999999999-', T), { status: 'IGNORE', start: 0, end: 0 }, '超过 Long.MAX');
  assert.deepEqual(evaluateSingleByteRange('bytes=9223372036854775807-', T), { status: 'UNSATISFIABLE', start: 0, end: 0 }, 'Long.MAX 合法解析后越界');
  assert.deepEqual(evaluateSingleByteRange('bytes=0-9223372036854775807', T), { status: 'VALID', start: 0, end: 9 }, 'end 为 Long.MAX 钳到末尾');
  assert.deepEqual(evaluateSingleByteRange('bytes=-9223372036854775808', T), { status: 'IGNORE', start: 0, end: 0 }, 'Long.MIN 不能被 parseLong 解析');
});

test('isInlinePreviewable / needsCspSandbox：AF 的 mime 集合（不分大小写）', () => {
  for (const mime of ['image/png', 'IMAGE/JPEG', 'text/plain', 'text/markdown', 'application/pdf', 'application/json', 'application/xml']) {
    assert.equal(isInlinePreviewable(mime), true, mime);
  }
  for (const mime of ['application/zip', 'application/octet-stream', 'video/mp4', '', null, 'imagecalc/xx']) {
    assert.equal(isInlinePreviewable(mime), false, mime);
  }
  for (const mime of ['text/html', 'text/html; charset=utf-8', 'image/svg+xml', 'image/svg', 'text/xml', 'application/xml', 'multipart/related', 'application/x-mimearchive', 'TEXT/HTML']) {
    assert.equal(needsCspSandbox(mime), true, mime);
  }
  for (const mime of ['application/pdf', 'image/png', 'application/json', 'application/zip', '', null]) {
    assert.equal(needsCspSandbox(mime), false, mime);
  }
});

test('javaUrlEncode：URLEncoder 同款——空格 %20、保留 A-Za-z0-9.-_*、!~\'() 也编码、非 ASCII 按 UTF-8 大写十六进制', () => {
  assert.equal(javaUrlEncode('a b'), 'a%20b');
  assert.equal(javaUrlEncode('报告.pdf'), '%E6%8A%A5%E5%91%8A.pdf');
  assert.equal(javaUrlEncode('plain-name_1.file*'), 'plain-name_1.file*');
  assert.equal(javaUrlEncode('say "hi"!'), 'say%20%22hi%22%21');
  assert.equal(javaUrlEncode('a~b+c'), 'a%7Eb%2Bc');
  assert.equal(javaUrlEncode('a&b=c/d'), 'a%26b%3Dc%2Fd');
  assert.equal(javaUrlEncode(''), '');
});
