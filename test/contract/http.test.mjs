/**
 * HTTP 公共件契约单测——规范出处：AF `controller/GlobalExceptionHandler`、`util/PathSafe`、
 * Spring Boot 默认错误体（钉版基线；金标准 e2e/af/golden/af/*.json 同款）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import {
  sendJson, sendHttpError, sendNotFound, sendSpringNotFound, requestPath, pathSessionId,
  headerUserId, requesterOf, readJson, readBody,
} from '@oaf/oaf-server/http';
import { HttpError, threadNotFound, requestRejected } from '@oaf/oaf-contract/errors';

const VARY = 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers';

function fakeRes() {
  const res = { code: null, headers: null, body: null, ended: false };
  res.writeHead = (code, headers) => { res.code = code; res.headers = headers; };
  res.end = (body) => { res.body = body; res.ended = true; };
  return res;
}

const reqOf = (text, headers = {}) => Object.assign(Readable.from(text === null ? [] : [Buffer.from(text)]), { headers });

test('JSON 响应：Content-Type 恒为 application/json（不带 charset）；附加头原样合并', () => {
  const res = fakeRes();
  sendJson(res, 201, { a: 1 }, { Location: '/x' });
  assert.equal(res.code, 201);
  assert.deepEqual(res.headers, { 'Content-Type': 'application/json', Location: '/x' });
  assert.equal(res.body, '{"a":1}');
  assert.equal(res.ended, true);
});

test('未匹配路径 404 not_found：文案带去前导斜杠的资源路径，附 Spring CORS 留下的 Vary', () => {
  const res = fakeRes();
  sendNotFound(res, '/nope');
  assert.equal(res.code, 404);
  assert.deepEqual(JSON.parse(res.body), { error: 'not_found', message: '请求的资源不存在: nope' });
  assert.deepEqual(Object.keys(JSON.parse(res.body)), ['error', 'message']);
  assert.equal(res.headers.Vary, VARY);
});

test('Spring Boot 默认错误体（URI 含 `;` 被防火墙拒绝）：timestamp/status/error/path，无 Vary', () => {
  const res = fakeRes();
  sendSpringNotFound(res, '/threads/a;b/status');
  const body = JSON.parse(res.body);
  assert.deepEqual(Object.keys(body), ['timestamp', 'status', 'error', 'path']);
  assert.deepEqual([body.status, body.error, body.path], [404, 'Not Found', '/threads/a;b/status']);
  assert.match(body.timestamp, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}\+00:00$/);
  assert.equal(res.headers.Vary, undefined);
});

test('统一错误出口：HttpError → 信封 + 状态码；not_found 附 Vary，其余不附', () => {
  const notOwned = fakeRes();
  sendHttpError(notOwned, threadNotFound('s1'));
  assert.equal(notOwned.code, 404);
  assert.deepEqual(JSON.parse(notOwned.body), { error: 'thread_not_found', message: "Session 's1' not found" });
  assert.equal(notOwned.headers.Vary, undefined);

  const rejected = fakeRes();
  sendHttpError(rejected, requestRejected(404, "Session 's1' not found"));
  assert.deepEqual([rejected.code, JSON.parse(rejected.body)], [404, { error: 'request_rejected', message: "Session 's1' not found" }]);

  const missing = fakeRes();
  sendHttpError(missing, new HttpError(404, 'not_found', '请求的资源不存在: nope'));
  assert.equal(missing.headers.Vary, VARY);
});

test('未预期异常 → 500 internal_error：不回显内部文案', () => {
  const original = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args);
  try {
    const res = fakeRes();
    sendHttpError(res, new TypeError('secret internal detail'));
    assert.equal(res.code, 500);
    assert.deepEqual(JSON.parse(res.body), { error: 'internal_error', message: '服务器内部错误，请稍后重试' });
    assert.equal(logged.length, 1, '500 必须留服务端日志');
  } finally {
    console.error = original;
  }
});

test('requestPath：去掉查询串；缺 url 视为根路径', () => {
  assert.equal(requestPath({ url: '/threads/s1/status?replyId=x' }), '/threads/s1/status');
  assert.equal(requestPath({ url: '/' }), '/');
  assert.equal(requestPath({}), '/');
});

test('pathSessionId：先解码再 pathSafe（AF `PathSafe.sanitize(sessionId)`）', () => {
  assert.equal(pathSessionId('s-1'), 's-1');
  assert.equal(pathSessionId('a%20b'), 'a b');
  assert.equal(pathSessionId('bad:id'), 'bad_id', 'Windows 非法字符 → 下划线');
  assert.equal(pathSessionId('a%3Ab'), 'a_b', '先解码再替换');
  // 含 ; 的 URI 在更早一层被拒（Spring 防火墙 → 404 Spring 错误体），PathSafe 本身不动它
  assert.equal(pathSessionId('bad;id'), 'bad;id');
  // 非法转义解码失败 → 原样进入 pathSafe（% 属 Windows 非法字符 → 下划线）
  assert.equal(pathSessionId('%E0%A4%A'), '_E0_A4_A');
  assert.equal(pathSessionId(''), 'unknown');
});

test('身份头：X-User-Id 原值（缺失/空为 null）；requesterOf 归一（缺失/空白 → debug-user）', () => {
  assert.equal(headerUserId({ headers: { 'x-user-id': 'u-123' } }), 'u-123');
  assert.equal(headerUserId({ headers: { 'x-user-id': '' } }), null);
  assert.equal(headerUserId({ headers: {} }), null);
  assert.equal(requesterOf({ headers: { 'x-user-id': 'u-123' } }), 'u-123');
  assert.equal(requesterOf({ headers: { 'x-user-id': '   ' } }), 'debug-user');
  assert.equal(requesterOf({ headers: {} }), 'debug-user');
});

test('readJson：空体与非法 JSON → 400 bad_request 固定文案（AF @RequestBody 语义）', async () => {
  const cases = ['', '   ', '{', 'not json', '[]]', '{"a":1,}'];
  for (const text of cases) {
    await assert.rejects(readJson(reqOf(text)), (err) => err instanceof HttpError
      && err.status === 400
      && err.error === 'bad_request'
      && err.message === '请求体格式不合法，请检查 JSON 语法', JSON.stringify(text));
  }
});

test('readJson：合法对象原样返回；非对象 JSON（数字/数组/字符串/null）按 record 反序列化视为空对象', async () => {
  assert.deepEqual(await readJson(reqOf('{"message":"hi","fileIds":["f1"]}')), { message: 'hi', fileIds: ['f1'] });
  for (const text of ['42', '[1,2]', '"x"', 'null', 'true']) {
    assert.deepEqual(await readJson(reqOf(text)), {}, text);
  }
});

test('readBody：超限抛 413；缺省上限 32 MiB', async () => {
  await assert.rejects(readBody(reqOf('abcdef'), 5), (err) => err.statusCode === 413);
  assert.equal((await readBody(reqOf('abcdef'), 6)).toString(), 'abcdef');
  await assert.rejects(readJson(reqOf('{"a":"' + 'x'.repeat(2048) + '"}'), 1024), (err) => err.statusCode === 413);
});
