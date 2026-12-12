/**
 * HTTP 错误——AF `controller/GlobalExceptionHandler` 的 `{error, message}` 信封。
 *
 * 端点抛出 HttpError，由路由层的统一出口写成 JSON（键序：error、message、其余附加字段）。
 * 各工厂的文案与状态码逐条对应 AF 的 @ExceptionHandler 映射。
 */

export class HttpError extends Error {
  /**
   * @param status  HTTP 状态码
   * @param error   信封里的机器码（`error` 字段）
   * @param message 人读文案（`message` 字段）
   * @param extra   附加字段（追加在 message 之后）
   */
  constructor(status, error, message, extra) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.error = error;
    this.extra = extra;
  }

  /** 信封体（{error, message, ...extra}） */
  body() {
    return { error: this.error, message: this.message, ...(this.extra ?? {}) };
  }
}

/** IllegalArgumentException → 400 bad_request（message 空白时回落默认文案） */
export function badRequest(message) {
  const msg = message != null && String(message).trim() !== '' ? String(message) : '请求参数不合法';
  return new HttpError(400, 'bad_request', msg);
}

/** 请求体不是合法 JSON → 400 bad_request */
export function bodyNotReadable() {
  return new HttpError(400, 'bad_request', '请求体格式不合法，请检查 JSON 语法');
}

/** 未匹配路径/静态资源缺失 → 404 not_found */
export function notFound(resourcePath) {
  return new HttpError(404, 'not_found', `请求的资源不存在: ${resourcePath}`);
}

/** 会话不存在或不属于请求者（不泄露存在性）→ 404 thread_not_found */
export function threadNotFound(sessionId) {
  return new HttpError(404, 'thread_not_found', `Session '${sessionId}' not found`);
}

/** IllegalStateException → 409 conflict */
export function conflict(message) {
  const msg = message != null && String(message).trim() !== '' ? String(message) : '操作状态冲突，请稍后重试';
  return new HttpError(409, 'conflict', msg);
}

/**
 * ResponseStatusException → 按自带状态码透传，信封固定 `request_rejected`
 * （SSE 端点 subscribe / confirm-stream 的归属 404 走这条路径）。
 */
export function requestRejected(status, reason) {
  return new HttpError(status, 'request_rejected', reason ?? String(status));
}

/** 兜底 → 500 internal_error（不回显内部异常文案） */
export function internalError() {
  return new HttpError(500, 'internal_error', '服务器内部错误，请稍后重试');
}

/** 未知异常 → 500 internal_error；HttpError 原样返回。 */
export function toHttpError(err) {
  return err instanceof HttpError ? err : internalError();
}

/**
 * 上传大小超限错误信封（对齐 agent-manager 上游 1950a9fb）：
 * 区分单文件大小超限与单次请求总大小超限。
 * @param {number | string} limitMb 上限（MB）
 * @param {{ isRequestLimit?: boolean }} [opts]
 * @returns {{ error: 'file_too_large', message: string }}
 */
export function fileTooLargeError(limitMb, { isRequestLimit = false } = {}) {
  return {
    error: 'file_too_large',
    message: isRequestLimit
      ? `上传总大小超过限制（单次请求上限 ${limitMb}MB），请分批上传或压缩后重试`
      : `上传文件大小超过限制（单文件上限 ${limitMb}MB），请压缩后重试`,
  };
}
