/**
 * 错误信封契约单测——规范出处：AF `controller/GlobalExceptionHandler`。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HttpError,
  badRequest,
  bodyNotReadable,
  notFound,
  threadNotFound,
  conflict,
  requestRejected,
  internalError,
  toHttpError,
} from '@oaf/oaf-contract/errors';

test('信封键序固定为 error、message、附加字段', () => {
  const err = new HttpError(429, 'too_many_pending_files', '待消费文件数超限', { pending: 21 });
  assert.deepEqual(err.body(), { error: 'too_many_pending_files', message: '待消费文件数超限', pending: 21 });
  assert.deepEqual(Object.keys(err.body()), ['error', 'message', 'pending']);
  assert.equal(err.status, 429);
  assert.equal(err.name, 'HttpError');
});

test('400 bad_request：IllegalArgument（空白文案回落默认）与请求体不可读各有固定文案', () => {
  assert.deepEqual([badRequest().status, badRequest().body()], [400, { error: 'bad_request', message: '请求参数不合法' }]);
  assert.deepEqual(badRequest('  ').body(), { error: 'bad_request', message: '请求参数不合法' });
  assert.deepEqual(badRequest('fileId 必填').body(), { error: 'bad_request', message: 'fileId 必填' });
  assert.deepEqual(bodyNotReadable().body(), { error: 'bad_request', message: '请求体格式不合法，请检查 JSON 语法' });
});

test('404：未匹配路径 not_found；会话不归属 thread_not_found（不泄露存在性）', () => {
  assert.deepEqual(notFound('/nope').body(), { error: 'not_found', message: '请求的资源不存在: /nope' });
  assert.equal(notFound('/nope').status, 404);
  assert.deepEqual(threadNotFound('sess-1').body(), {
    error: 'thread_not_found', message: "Session 'sess-1' not found",
  });
});

test('409 conflict：IllegalState（空白文案回落默认）', () => {
  assert.deepEqual(conflict().body(), { error: 'conflict', message: '操作状态冲突，请稍后重试' });
  assert.deepEqual(conflict('重复确认').body(), { error: 'conflict', message: '重复确认' });
  assert.equal(conflict('x').status, 409);
});

test('ResponseStatusException → request_rejected，按自带状态码透传', () => {
  const err = requestRejected(404, "Session 'a' not found");
  assert.equal(err.status, 404);
  assert.deepEqual(err.body(), { error: 'request_rejected', message: "Session 'a' not found" });
  assert.deepEqual(requestRejected(503).body(), { error: 'request_rejected', message: '503' });
});

test('兜底：未知异常 → 500 internal_error，不回显内部文案；HttpError 原样透传', () => {
  const wrapped = toHttpError(new Error('secret stack detail'));
  assert.equal(wrapped.status, 500);
  assert.deepEqual(wrapped.body(), { error: 'internal_error', message: '服务器内部错误，请稍后重试' });
  const own = threadNotFound('s');
  assert.equal(toHttpError(own), own);
  assert.equal(internalError().status, 500);
});
