/**
 * 结构化输出模式与 outputSchema 校验契约（无 IO）。
 * 对齐 agent-manager 上游 db975c5e（Structured Output Mode）。
 *
 * @module @oaf/oaf-contract/structured-output
 */

export const STRUCTURED_OUTPUT_MODES = Object.freeze(['always', 'without_tools', 'off']);
export const DEFAULT_STRUCTURED_OUTPUT_MODE = 'without_tools';
export const MAX_OUTPUT_SCHEMA_BYTES = 32 * 1024;

const INVALID_OUTPUT_SCHEMA_ERROR = 'invalid_output_schema: outputSchema must be a non-empty JSON Schema object';
const OUTPUT_SCHEMA_TOO_LARGE_ERROR = `output_schema_too_large: outputSchema exceeds max size ${MAX_OUTPUT_SCHEMA_BYTES} bytes`;

/**
 * 严格解析 structuredOutputMode：去首尾空白并转小写，非法或空白返回 null。
 * @param {unknown} raw
 * @returns {'always' | 'without_tools' | 'off' | null}
 */
export function parseStructuredOutputModeStrict(raw) {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized === '') return null;
  return STRUCTURED_OUTPUT_MODES.includes(normalized) ? normalized : null;
}

/**
 * 解析 structuredOutputMode，缺失或非法时回落到 DEFAULT_STRUCTURED_OUTPUT_MODE（'without_tools'）；
 * 若提供了非空非法值且传入 warn 回调，则调用 warn 告警。
 * @param {unknown} raw
 * @param {{ warn?: (message: string) => void }} [opts]
 * @returns {'always' | 'without_tools' | 'off'}
 */
export function resolveStructuredOutputMode(raw, { warn } = {}) {
  if (raw == null) return DEFAULT_STRUCTURED_OUTPUT_MODE;
  if (typeof raw === 'string' && raw.trim() === '') return DEFAULT_STRUCTURED_OUTPUT_MODE;
  const parsed = parseStructuredOutputModeStrict(raw);
  if (parsed !== null) return parsed;
  if (typeof warn === 'function') {
    warn(`Invalid structuredOutputMode "${String(raw)}", falling back to "${DEFAULT_STRUCTURED_OUTPUT_MODE}"`);
  }
  return DEFAULT_STRUCTURED_OUTPUT_MODE;
}

/**
 * 将 structuredOutputMode 映射为原生结构化输出能力开关。
 * @param {unknown} mode
 * @returns {{ nativeStructuredOutput: boolean, nativeStructuredOutputWithTools: boolean }}
 */
export function structuredOutputFlags(mode) {
  const resolved = resolveStructuredOutputMode(mode);
  if (resolved === 'always') {
    return { nativeStructuredOutput: true, nativeStructuredOutputWithTools: true };
  }
  if (resolved === 'off') {
    return { nativeStructuredOutput: false, nativeStructuredOutputWithTools: false };
  }
  return { nativeStructuredOutput: true, nativeStructuredOutputWithTools: false };
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * 校验 outputSchema：必须为非空纯 JSON 对象，且 UTF-8 序列化字节数不超过 MAX_OUTPUT_SCHEMA_BYTES（32768）。
 * 合法返回 null，非法返回精确的 AF 错误字符串。
 * @param {unknown} schema
 * @returns {string | null}
 */
export function validateOutputSchema(schema) {
  if (!isPlainObject(schema) || Object.keys(schema).length === 0) {
    return INVALID_OUTPUT_SCHEMA_ERROR;
  }
  let serialized;
  try {
    serialized = JSON.stringify(schema);
  } catch {
    return INVALID_OUTPUT_SCHEMA_ERROR;
  }
  if (typeof serialized !== 'string') {
    return INVALID_OUTPUT_SCHEMA_ERROR;
  }
  if (Buffer.byteLength(serialized, 'utf8') > MAX_OUTPUT_SCHEMA_BYTES) {
    return OUTPUT_SCHEMA_TOO_LARGE_ERROR;
  }
  return null;
}
