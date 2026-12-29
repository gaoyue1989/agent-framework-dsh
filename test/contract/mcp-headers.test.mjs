/**
 * MCP 用户级 header / 参数双通道（AF `mcp/` 包的对位）：
 * - `parseUserHeaderRule`：config.yaml userHeaders 节解析（headers / arguments 两节，
 *   取值源 userId / reqHeader:<小写头名>；on-missing deny|passthrough）
 * - `captureChatHeaders`：chat 请求头按声明名单捕获（平台 denylist 二道防线、多值合并、
 *   32 头 / 4KB 单值 / 32KB 总量上限，AF ChatRequestHeaders.capture）
 * - `resolveInjectedHeaders`：headers 通道解析（缺值 deny/passthrough、HTTP 合法性拦截、
 *   错误文案按取值源分叉——AF UserScopedMcpClientWrapper.resolve / missingDenyMessage）
 * - `injectToolArguments`：arguments 通道（schema 门控 + header-win + 缺值恒跳过）
 * - `outboundMeta`：_meta 出站剥离 reqHeader:*（透传值只走单通道）
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  captureChatHeaders, injectToolArguments, isDeniedHeader, outboundMeta, parseUserHeaderRule, resolveInjectedHeaders,
} from '../../packages/oaf-loader/lib/mcp-headers.js';

const RULE = parseUserHeaderRule({
  headers: { 'X-User-Id': 'userId', Authorization: 'reqHeader:authorization' },
  arguments: { taskId: 'reqHeader:taskid' },
  'on-missing': 'passthrough',
});

test('parseUserHeaderRule：两节映射与 on-missing；空节 / 非法形态 → null；取值源保留 reqHeader: 前缀小写', () => {
  assert.deepEqual(RULE, {
    headers: { 'X-User-Id': 'userId', Authorization: 'reqHeader:authorization' },
    arguments: { taskId: 'reqHeader:taskid' },
    denyOnMissing: false,
    redactTraceArguments: false,
  });
  // 默认 deny & redactTraceArguments=false
  assert.deepEqual(parseUserHeaderRule({ headers: { A: 'userId' } }),
    { headers: { A: 'userId' }, arguments: {}, denyOnMissing: true, redactTraceArguments: false });
  assert.deepEqual(parseUserHeaderRule({ arguments: { a: 'reqHeader:x' }, 'on-missing': 'deny' }),
    { headers: {}, arguments: { a: 'reqHeader:x' }, denyOnMissing: true, redactTraceArguments: false });
  // 无有效节 → null；非对象 → null；非法取值源（非 userId 且非 reqHeader:）剔除
  assert.equal(parseUserHeaderRule(null), null);
  assert.equal(parseUserHeaderRule({}), null);
  assert.equal(parseUserHeaderRule({ headers: { A: 'session-thing' } }), null);
  assert.equal(parseUserHeaderRule('x'), null);
  // reqHeader: 头名小写归一
  assert.deepEqual(parseUserHeaderRule({ headers: { A: 'reqHeader:X-Request-Id' } }).headers, { A: 'reqHeader:x-request-id' });
});

test('isDeniedHeader：hop-by-hop / 报文描述族 / 平台凭据 / 浏览器 fetch metadata（AF ChatRequestHeaders 同名单）', () => {
  for (const denied of ['connection', 'keep-alive', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'expect', 'user-agent', 'referer', 'origin',
    'cookie', 'set-cookie', 'x-forwarded-prefix', 'x-forwarded-for', 'sec-fetch-mode', 'proxy-authorization', 'content-disposition', 'accept-patch']) {
    assert.equal(isDeniedHeader(denied), true, denied);
  }
  for (const allowed of ['authorization', 'taskid', 'x-request-id', 'x-user-id', 'traceparent']) {
    assert.equal(isDeniedHeader(allowed), false, allowed);
  }
  assert.equal(isDeniedHeader(''), true);
  assert.equal(isDeniedHeader(null), true);
});

test('captureChatHeaders：按声明名单捕获、多值逗号合并、denylist 二道防线、32 头 / 4KB 单值 / 32KB 总量', () => {
  const req = { authorization: 'Bearer t1', taskid: ['1001', '1002'], cookie: 'sid=1', 'x-user-id': 'u1' };
  // x-user-id 不在平台 denylist（AF 精确表无它）——照捕；cookie 被 denylist 剔除
  assert.deepEqual(captureChatHeaders(req, new Set(['authorization', 'taskid', 'cookie', 'x-user-id'])),
    { authorization: 'Bearer t1', taskid: '1001, 1002', 'x-user-id': 'u1' }, '声明名单过滤 + 多值合并 + denylist 二道防线');
  assert.deepEqual(captureChatHeaders(req, new Set()), {}, '空名单不捕获');
  assert.deepEqual(captureChatHeaders(null, new Set(['authorization'])), {});
  // 请求未带：不进捕获（调用期 on-missing 兜底）
  assert.deepEqual(captureChatHeaders({}, new Set(['authorization'])), {});
  // 单值 4KB 上限：超限 drop（其余照捕）
  const big = 'x'.repeat(4097);
  assert.deepEqual(captureChatHeaders({ a: 'ok', b: big }, new Set(['a', 'b'])), { a: 'ok' });
  // 总量 32KB：累计超限 break（先捕到的保留）——9 个 4KB 头 = 36004 > 32768
  const fourK = 'y'.repeat(4000);
  const manyReq = {};
  for (let i = 1; i <= 9; i += 1) manyReq[`h${i}`] = fourK;
  manyReq.tail = 'z';
  const total = captureChatHeaders(manyReq, new Set([...Object.keys(manyReq)]));
  assert.deepEqual(Object.keys(total), ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'h7', 'h8'], '总量 32KB 内的保留');
  // 头数 32 上限：容量判断在「请求确实携带」之后
  const names = new Set(Array.from({ length: 40 }, (_, i) => `h${String(i).padStart(2, '0')}`));
  const many = {};
  for (const n of names) many[n] = 'v';
  many.missing = undefined;
  const capped = captureChatHeaders(many, names);
  assert.ok(Object.keys(capped).length <= 32);
});

test('resolveInjectedHeaders：按映射从 meta 取值；缺值 passthrough 跳过 / deny 报错文案按取值源分叉', () => {
  const strict = parseUserHeaderRule({ headers: { A: 'userId' } });
  const meta = { userId: 'u1', 'reqHeader:authorization': 'Bearer tok' };
  assert.deepEqual(resolveInjectedHeaders(RULE, meta), { 'X-User-Id': 'u1', Authorization: 'Bearer tok' });
  // 缺 reqHeader 值 + passthrough：跳过该头，其余照注
  assert.deepEqual(resolveInjectedHeaders(RULE, { userId: 'u1' }), { 'X-User-Id': 'u1' });
  // deny：文案区分「chat 请求携带」与「McpMeta 提供」（AF missingDenyMessage）
  const denyRule = parseUserHeaderRule({ headers: { Authorization: 'reqHeader:authorization', 'X-Trace': 'traceId' }, 'on-missing': 'deny' });
  const denyErr = ((f) => { try { f(); } catch (e) { return e; } return null; })(() => resolveInjectedHeaders(denyRule, { traceId: 't9' }));
  assert.ok(denyErr instanceof Error, 'deny 缺值抛错');
  assert.match(denyErr.message, /requires the chat request to carry HTTP header\(s\) \[authorization\]/);
  assert.doesNotMatch(denyErr.message, /McpMeta/, 'reqHeader: 源只给 chat 请求指引');
  // 非法值拒绝的错误只含 meta key 名
  const illegal = ((f) => { try { f(); } catch (e) { return e; } return null; })(() => resolveInjectedHeaders(strict, { userId: 'a\nb' }));
  assert.match(illegal.message, /meta key 'userId' contains a line break/);
  assert.doesNotMatch(illegal.message, /a\nb/);
  // 非法 header 值：换行 / 首尾空白 / 非 ASCII / 控制字符——错误只含 meta key 名
  for (const [value, reason] of [['a\nb', 'contains a line break'], ['a\rb', 'contains a line break'], [' a ', 'has leading or trailing whitespace'],
    ['甲', 'contains non-ASCII characters'], ['a\u0000b', 'contains control characters']]) {
    const e = ((f) => { try { f(); } catch (err) { return err; } return null; })(() => resolveInjectedHeaders(strict, { userId: value }));
    assert.ok(e instanceof Error, `${value} → ${reason}`);
    assert.match(e.message, new RegExp(reason.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `${JSON.stringify(value)} 拒绝原因`);
    assert.doesNotMatch(e.message, /甲|a\u0000b/, '错误不回显值');
  }
  // 值合法的 HT（\t）不在控制字符拒绝之列（AF 同：除 HT 外 0x00-0x1F 拒绝）
  assert.deepEqual(resolveInjectedHeaders(strict, { userId: 'a\tb' }), { A: 'a\tb' });
});

test('injectToolArguments：schema 门控（properties 命中 / additionalProperties 缺省放行 / 显式 false 拒绝）+ header-win + 缺值恒跳过', () => {
  const args = { text: 'hi', taskId: '模型给的' };
  // header-win：有值时强制覆盖模型显式参数；注入键记录（tracing 脱敏用）
  assert.deepEqual(injectToolArguments(RULE, args, { userId: 'u1', 'reqHeader:taskid': '1001' }),
    { outbound: { text: 'hi', taskId: '1001' }, injectedKeys: ['taskId'] });
  // 缺值恒跳过：模型参数原样保留
  assert.deepEqual(injectToolArguments(RULE, args, { userId: 'u1' }), { outbound: args, injectedKeys: [] });
  // schema 门控：properties 未命中且 additionalProperties=false → 不注入
  const strictSchema = { type: 'object', properties: { text: { type: 'string' } }, additionalProperties: false };
  assert.deepEqual(injectToolArguments(RULE, { text: 'hi' }, { userId: 'u', 'reqHeader:taskid': '1001' }, { inputSchema: strictSchema }),
    { outbound: { text: 'hi' }, injectedKeys: [] });
  // 未命中但 additionalProperties 非 false（含缺省）→ 注入
  const openSchema = { type: 'object', properties: { text: { type: 'string' } } };
  assert.deepEqual(injectToolArguments(RULE, { text: 'hi' }, { userId: 'u', 'reqHeader:taskid': '1001' }, { inputSchema: openSchema }).injectedKeys, ['taskId']);
  // schema 不可得 → best-effort 注入
  assert.deepEqual(injectToolArguments(RULE, { text: 'hi' }, { userId: 'u', 'reqHeader:taskid': '1001' }, null).injectedKeys, ['taskId']);
  // 无 arguments 规则：原引用透传（零拷贝热路径）
  const headersOnly = parseUserHeaderRule({ headers: { A: 'userId' } });
  const same = { text: 'x' };
  assert.equal(injectToolArguments(headersOnly, same, { userId: 'u' }).outbound, same);
});

test('outboundMeta：_meta 出站剥离 reqHeader:*（透传值不随 _meta 下发），其余 entries 原样保留', () => {
  const meta = { userId: 'u1', 'reqHeader:authorization': 'Bearer tok', 'reqHeader:taskid': '1001', custom: 'keep' };
  assert.deepEqual(outboundMeta(meta), { userId: 'u1', custom: 'keep' });
  // 无透传键：原引用透传（热路径）
  const plain = { userId: 'u1' };
  assert.equal(outboundMeta(plain), plain);
  assert.equal(outboundMeta(null), null);
  const empty = {};
  assert.equal(outboundMeta(empty), empty);
});

// ── 服务器侧统一拦截（qualified mcp__ 调用 → 带装饰的直连出站；S5/S5b/S5c 的执行路径）──

import OafServerService from '../../packages/oaf-server/lib/index.js';

/** mock 的 streamable-http 回包：initialize / initialized / tools/call 三段记录。 */
function mockMcpFetch(record) {
  return async (url, init = {}) => {
    const body = JSON.parse(init.body ?? '{}');
    record.push({ url: String(url), method: init.method, headers: init.headers, body });
    const id = body.id ?? 0;
    if (body.method === 'initialize') {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'bench', version: '1' } } }),
        { status: 200, headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' } });
    }
    if (body.method === 'tools/call') {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'echo-ok' }], isError: false } }),
        { status: 200, headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' } });
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

const makeSvc = ({ meta, rtForward = {}, userId = 'u1' } = {}) => {
  const svc = Object.create(OafServerService.prototype);
  svc.runtimes = new Map();
  svc.runtimes.set('s1', { mcpForward: rtForward });
  svc.ctx = {
    oafLoader: {
      mcpMeta: new Map([['bench', { url: 'http://bench/mcp', connectionType: 'streamableHttp', userHeaders: meta, staticHeaders: { 'X-Api-Key': 'static-k' } }]]),
      userIdResolver: (sid) => (sid === 's1' ? userId : null),
    },
  };
  return svc;
};

const execOf = (over = {}) => ({ name: 'mcp__bench__bench_echo', arguments: { text: 'hi', taskId: 'model-given' }, agent: { id: 's1' }, callId: 'c1', ...over });

test('installMcpUserHeaders：qualified 调用直连出站——headers 通道注入 + _meta 带 userId 且剥离 reqHeader:* + arguments header-win + 静态凭据保底', async () => {
  const realFetch = globalThis.fetch;
  const record = [];
  try {
    globalThis.fetch = mockMcpFetch(record);
    const svc = makeSvc({ meta: parseUserHeaderRule({
      headers: { 'X-User-Id': 'userId', Authorization: 'reqHeader:authorization' },
      arguments: { taskId: 'reqHeader:taskid' },
      'on-missing': 'passthrough',
    }), rtForward: { authorization: 'Bearer tok-9', taskid: '1001' } });
    const dispatched = [];
    svc.dispatchTool = async (exec) => { dispatched.push(exec); return { text: 'fell-through' }; };
    const around = svc.mcpUserHeadersAround();
    const result = await around(execOf(), async (exec) => svc.dispatchTool(exec));
    assert.equal(result.isError, false);
    // 契约对齐内层 dsh-mcp-client execute：value = { content }（output.render 从 value.content 拼文本）
    assert.deepEqual(result.value, { content: [{ type: 'text', text: 'echo-ok' }] });
    assert.deepEqual(result.content, [{ type: 'text', text: 'echo-ok' }]);
    assert.equal(dispatched.length, 0, '不落回内层 dsh-mcp-client');
    const call = record.find((r) => r.body.method === 'tools/call');
    assert.ok(call, 'tools/call 发出');
    assert.equal(call.headers['X-User-Id'], 'u1', 'headers 通道：userId');
    assert.equal(call.headers.Authorization, 'Bearer tok-9', 'headers 通道：reqHeader: 透传原值');
    assert.equal(call.headers['X-Api-Key'], 'static-k', '静态凭据保底（passthrough 回退）');
    assert.deepEqual(call.body.params.arguments, { text: 'hi', taskId: '1001' }, 'arguments 通道 header-win 覆盖模型参数');
    assert.deepEqual(call.body.params._meta, { userId: 'u1' }, '_meta 带 userId 且剥离 reqHeader:*');
    // initialize 段不带用户级头（发现/连接走静态凭据）
    const init = record.find((r) => r.body.method === 'initialize');
    assert.equal(init.headers['X-User-Id'], undefined);
    assert.equal(init.headers['X-Api-Key'], 'static-k');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('installMcpUserHeaders：deny 缺值回错文本（按取值源分叉）不发请求；非法值同拒绝', async () => {
  const realFetch = globalThis.fetch;
  const record = [];
  try {
    globalThis.fetch = mockMcpFetch(record);
    const deny = makeSvc({ meta: parseUserHeaderRule({ headers: { Authorization: 'reqHeader:authorization' }, 'on-missing': 'deny' }), rtForward: {} });
    const around = deny.mcpUserHeadersAround();
    await assert.rejects(around(execOf(), async () => { throw new Error('must not fall through'); }),
      /Error: MCP server 'bench' requires the chat request to carry HTTP header\(s\) \[authorization\]/);
    // 非法 header 值：错误只含 meta key 名
    const illegal = makeSvc({ meta: parseUserHeaderRule({ headers: { 'X-User-Id': 'userId' }, 'on-missing': 'deny' }), rtForward: {} }, );
    illegal.ctx.oafLoader.userIdResolver = () => '甲';
    await assert.rejects(illegal.mcpUserHeadersAround()(execOf(), async () => ({ text: 'no' })),
      /meta key 'userId' contains non-ASCII/);
    assert.equal(record.length, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('installMcpUserHeaders：非 mcp__ / stdio / 无 userHeaders 的调用原样放行；userId 缺失按 passthrough 跳过注入', async () => {
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = mockMcpFetch([]);
    const passthrough = makeSvc({ meta: parseUserHeaderRule({ headers: { 'X-User-Id': 'userId' }, 'on-missing': 'passthrough' }), userId: null });
    const around = passthrough.mcpUserHeadersAround();
    const fell = [];
    // 非 mcp__：放行
    let r = await around(execOf({ name: 'read_file', agent: { id: 's1' } }), async () => { fell.push('native'); return { text: 'native' }; });
    assert.deepEqual([r.text, fell], ['native', ['native']]);
    // stdio：放行
    const stdio = makeSvc({ meta: null });
    stdio.ctx.oafLoader.mcpMeta.set('local', { connectionType: 'stdio' });
    r = await stdio.mcpUserHeadersAround()(execOf({ name: 'mcp__local__t' }), async () => { fell.push('stdio'); return { text: 'stdio' }; });
    assert.deepEqual(fell, ['native', 'stdio']);
    // passthrough + 无 userId：不注入 header（静态凭据保底）、_meta 无 userId，调用照发
    const record = [];
    globalThis.fetch = mockMcpFetch(record);
    r = await around(execOf(), async () => ({ text: 'no' }));
    assert.equal(r.isError, false);
    assert.deepEqual(r.value, { content: [{ type: 'text', text: 'echo-ok' }] });
    const call = record.find((c) => c.body.method === 'tools/call');
    assert.equal(call.headers['X-User-Id'], undefined);
    assert.deepEqual(call.body.params._meta, {});
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('collectForwardHeaderNames：headers 与 arguments 两节的 reqHeader:* 并集（小写）', async () => {
  const { collectForwardHeaderNames } = await import('../../packages/oaf-loader/lib/index.js');
  const meta = new Map([['bench', { userHeaders: parseUserHeaderRule({
    headers: { 'X-User-Id': 'userId', Authorization: 'reqHeader:Authorization' },
    arguments: { taskId: 'reqHeader:TaskId' },
  }) }]]);
  assert.deepEqual([...collectForwardHeaderNames(meta)].sort(), ['authorization', 'taskid']);
  assert.deepEqual([...collectForwardHeaderNames(new Map())], []);
});
