import test from 'node:test';
import assert from 'node:assert/strict';
import * as rootExports from '../lib/index.js';
import { fileTooLargeError } from '../lib/errors.js';

test('fileTooLargeError distinguishes single-file limit vs request-total limit', () => {
  assert.equal(rootExports.fileTooLargeError, fileTooLargeError);

  const single = fileTooLargeError(50);
  assert.deepEqual(single, {
    error: 'file_too_large',
    message: '上传文件大小超过限制（单文件上限 50MB），请压缩后重试',
  });
  assert.deepEqual(Object.keys(single), ['error', 'message']);

  const explicitSingle = fileTooLargeError(20, { isRequestLimit: false });
  assert.deepEqual(explicitSingle, {
    error: 'file_too_large',
    message: '上传文件大小超过限制（单文件上限 20MB），请压缩后重试',
  });

  const requestLimit = fileTooLargeError(100, { isRequestLimit: true });
  assert.deepEqual(requestLimit, {
    error: 'file_too_large',
    message: '上传总大小超过限制（单次请求上限 100MB），请分批上传或压缩后重试',
  });
  assert.deepEqual(Object.keys(requestLimit), ['error', 'message']);
});
