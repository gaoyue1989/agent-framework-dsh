/**
 * MCP 用户级 header / 参数双通道的纯函数——AF `mcp/` 包（UserHeaderRule / ChatRequestHeaders /
 * UserScopedMcpClientWrapper）的对位。config.yaml 的 userHeaders 节：
 *
 *   userHeaders:
 *     headers:   { X-User-Id: userId, Authorization: reqHeader:authorization }  # header 注入通道
 *     arguments: { taskId: reqHeader:taskid }                                   # 工具参数注入通道
 *     on-missing: deny | passthrough（缺省 deny；仅作用 headers 通道）
 *
 * 取值源：`userId`（服务端解析的会话归属）与 `reqHeader:<小写头名>`（chat 请求透传头）。
 *
 * @module oaf-loader/mcp-headers
 */

/** 平台 denylist（小写精确匹配）：永不捕获 / 透传（AF ChatRequestHeaders.DENIED_HEADERS）。 */
const DENIED_HEADERS = new Set([
  // hop-by-hop（RFC 9110 §7.6.1）
  'connection', 'keep-alive', 'te', 'trailer', 'transfer-encoding', 'upgrade',
  // 报文描述类头 + 无前缀零散项
  'host', 'expect', 'user-agent', 'referer', 'origin',
  // 平台自身会话凭据：转发即泄漏平台会话
  'cookie', 'set-cookie',
  // 框架自用约定头（X-Forwarded-Prefix 前缀契约）
  'x-forwarded-prefix',
]);

/** 前缀 deny：代理链信息、报文描述类族、浏览器 fetch metadata。 */
const DENIED_PREFIXES = ['x-forwarded-', 'sec-', 'proxy-', 'content-', 'accept-'];

const MAX_HEADERS = 32;
const MAX_VALUE_LENGTH = 4 * 1024;
const MAX_TOTAL_LENGTH = 32 * 1024;

/** 该头名（应小写）是否被平台 denylist 拒绝（解析期剔除与捕获期二道防线共用）。 */
export function isDeniedHeader(lowercaseName) {
  if (lowercaseName == null || String(lowercaseName).trim() === '') return true;
  const name = String(lowercaseName).toLowerCase();
  if (DENIED_HEADERS.has(name)) return true;
  return DENIED_PREFIXES.some((prefix) => name.startsWith(prefix));
}

const isJavaBlank = (v) => v == null || String(v).trim() === '';

/**
 * 解析 config.yaml 的 userHeaders 节（AF McpToolRegistrar.parseUserHeaderRule）。
 * 两节取值源同款（userId / reqHeader:<小写头名>，reqHeader 头名小写归一）；无有效映射返回 null。
 * @param {object|undefined} uh userHeaders 原始节
 * @returns {{headers: Record<string, string>, arguments: Record<string, string>, denyOnMissing: boolean}|null}
 */
export function parseUserHeaderRule(uh) {
  if (uh == null || typeof uh !== 'object') return null;
  const parseSection = (raw) => {
    if (raw == null || typeof raw !== 'object') return {};
    const out = {};
    for (const [target, source] of Object.entries(raw)) {
      if (typeof source !== 'string' || source.trim() === '') continue;
      if (source === 'userId') {
        out[target] = 'userId';
      } else if (source.startsWith('reqHeader:')) {
        const header = source.slice('reqHeader:'.length).trim().toLowerCase();
        if (header !== '' && !isDeniedHeader(header)) out[target] = `reqHeader:${header}`;
      }
      // 其余取值源（既非 userId 也非 reqHeader:）：非法，剔除
    }
    return out;
  };
  const headers = parseSection(uh.headers);
  const argumentsMap = parseSection(uh.arguments);
  if (Object.keys(headers).length === 0 && Object.keys(argumentsMap).length === 0) return null;
  const onMissing = String(uh['on-missing'] ?? uh.onMissing ?? 'deny').trim().toLowerCase();
  const rawRedact = Object.prototype.hasOwnProperty.call(uh, 'redact-trace-arguments')
    ? uh['redact-trace-arguments']
    : uh.redactTraceArguments;
  let redactTraceArguments = false;
  if (typeof rawRedact === 'boolean') {
    redactTraceArguments = rawRedact;
  } else if (rawRedact != null) {
    console.warn(`[mcp-headers] invalid userHeaders.redact-trace-arguments value (${String(rawRedact)}); expected boolean, falling back to false`);
  }
  return {
    headers,
    arguments: argumentsMap,
    denyOnMissing: onMissing !== 'passthrough',
    redactTraceArguments,
  };
}

/**
 * 按声明名单捕获 chat 请求头（AF ChatRequestHeaders.capture）：denylist 二道防线、多值按逗号
 * 合并、32 头（容量判断在「请求确实携带」之后）/ 4KB 单值 / 32KB 总量上限。请求未带的头不进捕获
 * （调用期 on-missing 语义兜底）。
 * @param {Record<string, string|string[]>|null} reqHeaders 请求头（小写键）
 * @param {Set<string>} forwardNames 捕获名单（全部 server 声明的 reqHeader:* 头名并集，小写）
 */
export function captureChatHeaders(reqHeaders, forwardNames) {
  if (reqHeaders == null || forwardNames == null || forwardNames.size === 0) return {};
  const captured = {};
  let total = 0;
  for (const name of forwardNames) {
    const lower = String(name).toLowerCase();
    if (isDeniedHeader(lower)) continue;
    const values = reqHeaders[lower];
    if (values == null || (Array.isArray(values) && values.length === 0) || String(values) === '') continue;
    if (Object.keys(captured).length >= MAX_HEADERS) break;
    const value = Array.isArray(values) ? values.join(', ') : String(values);
    if (value.length > MAX_VALUE_LENGTH) continue;
    if (total + value.length > MAX_TOTAL_LENGTH) break;
    total += value.length;
    captured[lower] = value;
  }
  return captured;
}

/** 判断值无法作为 HTTP header 的原因；合法返回 null（AF illegalHeaderValueReason）。 */
function illegalHeaderValueReason(value) {
  if (value.includes('\r') || value.includes('\n')) return 'contains a line break';
  const stripped = value.replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '');
  if (stripped !== value) return 'has leading or trailing whitespace';
  for (const ch of value) {
    const code = ch.codePointAt(0);
    if (code > 127) return 'contains non-ASCII characters';
    if (code < 0x20 && ch !== '\t') return 'contains control characters';
    if (code === 0x7f) return 'contains control characters';
  }
  return null;
}

/**
 * headers 通道解析（AF UserScopedMcpClientWrapper.resolve）：按映射从 meta 取值注入下游 HTTP
 * header。缺值：denyOnMissing 抛错（文案按取值源分叉，剥 reqHeader: 前缀回显头名）、passthrough
 * 跳过该头。值非法（换行 / 首尾空白 / 非 ASCII / 控制字符）一律抛错且不回显值。
 * @returns {Record<string, string>} 本次要注入的 header 集
 */
export function resolveInjectedHeaders(rule, meta, serverName = 'bench') {
  const resolved = {};
  const missing = [];
  for (const [headerName, metaKey] of Object.entries(rule.headers)) {
    const raw = meta != null ? meta[metaKey] : null;
    const text = raw != null ? String(raw) : '';
    if (isJavaBlank(text)) {
      if (rule.denyOnMissing) missing.push(metaKey);
      continue;
    }
    const reason = illegalHeaderValueReason(text);
    if (reason != null) {
      throw new Error(`MCP server '${serverName}': meta key '${metaKey}' ${reason}, so it cannot be sent as an HTTP header`);
    }
    resolved[headerName] = text;
  }
  if (missing.length > 0) {
    const forwardHeaders = [];
    const otherKeys = [];
    for (const metaKey of missing) {
      if (metaKey.startsWith('reqHeader:')) forwardHeaders.push(metaKey.slice('reqHeader:'.length));
      else otherKeys.push(metaKey);
    }
    const parts = [];
    if (forwardHeaders.length > 0) {
      parts.push(`requires the chat request to carry HTTP header(s) [${forwardHeaders.join(', ')}] (userHeaders on-missing: deny)`);
    }
    if (otherKeys.length > 0) {
      parts.push(`needs request-scoped value(s) [${otherKeys.join(', ')}]; provide them in McpMeta (RuntimeContext)`);
    }
    throw new Error(`MCP server '${serverName}' ${parts.join('; ')}`);
  }
  return resolved;
}

/**
 * arguments 通道注入（AF injectArguments）：schema 门控（properties 命中 → 接受；未命中但
 * additionalProperties 非 false → 接受；显式 false → 拒绝；schema 不可得 → best-effort 接受）+
 * header-win（有值强制覆盖模型显式参数）+ 缺值恒跳过（无 fail-closed）。值用捕获原串，不做
 * HTTP 合法性校验。
 * @returns {{outbound: object, injectedKeys: string[]}} 注入后的入参（无可注入项时原引用）与注入键集
 */
export function injectToolArguments(rule, args, meta, tool = null) {
  if (Object.keys(rule.arguments ?? {}).length === 0) {
    return { outbound: args, injectedKeys: [] };
  }
  const schema = tool?.inputSchema ?? null;
  const accepts = (argName) => {
    if (schema?.properties != null && argName in schema.properties) return true;
    const additional = schema?.additionalProperties;
    return additional == null || additional !== false;
  };
  let merged = null;
  const injectedKeys = [];
  for (const [argName, metaKey] of Object.entries(rule.arguments)) {
    const raw = meta != null ? meta[metaKey] : null;
    const text = raw != null ? String(raw) : '';
    if (isJavaBlank(text)) continue; // 参数通道无 fail-closed
    if (!accepts(argName)) continue;
    if (merged == null) merged = args != null ? { ...args } : {};
    merged[argName] = text;
    injectedKeys.push(argName);
  }
  return { outbound: merged != null ? merged : args, injectedKeys };
}

/**
 * _meta 出站剥离 `reqHeader:*`（AF stripForwardKeys）：透传值只走 HTTP header / arguments 单通道，
 * 不随 CallToolRequest._meta 下发到任何 server（McpMeta 是 per-turn 全 server 共享的——不剥离会让
 * A server 声明的透传值漏进 B server 的 _meta）。无透传键时原引用透传（零拷贝热路径）。
 */
export function outboundMeta(meta) {
  if (meta == null) return meta;
  const keys = Object.keys(meta);
  if (keys.length === 0 || !keys.some((k) => String(k).startsWith('reqHeader:'))) return meta;
  const filtered = {};
  for (const k of keys) {
    if (!String(k).startsWith('reqHeader:')) filtered[k] = meta[k];
  }
  return filtered;
}

/**
 * 脱敏追踪用工具入参（AF UserScopedMcpClientWrapper.redactArgumentsForTracing be85896e）：
 * 仅当 redactTraceArguments === true 且存在注入键时返回浅拷贝并将注入键替换为 '[REDACTED]'；
 * 否则原引用透传（零拷贝，不影响实际发送给下游 MCP server 的 outboundArguments）。
 */
export function redactArgumentsForTracing(outboundArguments, injectedKeys, redactTraceArguments) {
  if (!redactTraceArguments || outboundArguments == null || typeof outboundArguments !== 'object') {
    return outboundArguments;
  }
  const keys = injectedKeys instanceof Set ? [...injectedKeys] : (Array.isArray(injectedKeys) ? injectedKeys : []);
  if (keys.length === 0) return outboundArguments;
  let copy = null;
  for (const k of keys) {
    if (Object.prototype.hasOwnProperty.call(outboundArguments, k)) {
      if (copy == null) copy = { ...outboundArguments };
      copy[k] = '[REDACTED]';
    }
  }
  return copy != null ? copy : outboundArguments;
}
