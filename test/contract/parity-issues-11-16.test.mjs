/**
 * 回归契约单测：对齐 agent-framework 的 Issues #11 – #16
 * - #11: AGENT_WEB_SEARCH_ENABLED（默认 false）与 package deniedTools 在 /tools、LLM 工具可见集、toolGuard 生效
 * - #12: /debug-agui 独立受 AGENT_DEBUG_AGUI_ENABLED 门控（默认关闭 404），不随 AGENT_AGUI_ENABLED 暴露
 * - #13: AG-UI /agui/runs 的 tools 解析（[] 与 Tool schema 对象不截断业务工具）与 turn systemPrompt 透传
 * - #14: Agent Protocol GET /tasks/{unknownId} 返回 HTTP 200 { error: 'task not found: ...' }
 * - #15: endTurn 先完成 sandboxWorld.manager.flushOnTurnEnd 再关闭 SSE writer
 * - #16: MCP userHeaders.redact-trace-arguments 解析与 redactArgumentsForTracing 脱敏
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import OafServerService from '../../packages/oaf-server/lib/index.js';
import { resolveAguiTools } from '../../packages/oaf-server/lib/agui.js';
import { ProtocolTaskStore } from '../../packages/oaf-server/lib/agent-protocol.js';
import {
  injectToolArguments,
  parseUserHeaderRule,
  redactArgumentsForTracing,
} from '../../packages/oaf-loader/lib/mcp-headers.js';

function makeReqRes(url, { method = 'GET', headers = {}, body = null } = {}) {
  const raw = body == null ? '' : (typeof body === 'string' ? body : JSON.stringify(body));
  const req = Readable.from(raw ? [Buffer.from(raw)] : []);
  req.url = url;
  req.method = method;
  req.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  req.socket = { remoteAddress: '127.0.0.1' };
  const chunks = [];
  const resHeaders = {};
  const res = {
    statusCode: 0,
    headersSent: false,
    writableEnded: false,
    setHeader(k, v) { resHeaders[String(k).toLowerCase()] = v; },
    getHeader(k) { return resHeaders[String(k).toLowerCase()]; },
    writeHead(status, hdrs = {}) {
      this.statusCode = status;
      this.headersSent = true;
      for (const [k, v] of Object.entries(hdrs)) resHeaders[String(k).toLowerCase()] = v;
    },
    write(chunk) { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); },
    end(chunk) {
      if (chunk != null) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      this.headersSent = true;
      this.writableEnded = true;
    },
    destroy() {},
  };
  return {
    req,
    res,
    text: () => Buffer.concat(chunks).toString('utf8'),
    json: () => JSON.parse(Buffer.concat(chunks).toString('utf8')),
  };
}

// ---------- Issue #11 ----------

test('Issue #11: AGENT_WEB_SEARCH_ENABLED 默认 false 与 oafLoader.deniedTools 在 /tools、onLlmStream、toolGuard 全链路生效', async () => {
  const svc = Object.create(OafServerService.prototype);
  svc.harnessConfig = { webSearch: { enabled: false } };
  svc.projectedRequests = new WeakSet();
  svc.runtimes = new Map();
  svc.config = OafServerService.defaults();
  const toolSchemas = [
    { name: 'read_file', description: 'Read file' },
    { name: 'web_search', description: 'Web search' },
    { name: 'web_fetch', description: 'Web fetch' },
    { name: 'mcp__demo__ping', description: 'Ping' },
    { name: 'mcp__demo__secret', description: 'Secret' },
  ];
  svc.ctx = {
    oafLoader: {
      deniedTools: new Set(['web_fetch', 'secret']),
      mcpMeta: new Map([
        ['demo', { server: 'demo', uiMap: {}, appOnlyAll: false, appOnlySet: new Set(), activeMcp: null, directReturn: new Set() }],
      ]),
      frontmatter: { name: 'test-agent' },
    },
    tools: {
      getAll: () => toolSchemas,
      schemas: () => toolSchemas,
    },
  };

  // 1) effectiveDeniedTools 包含 web_search（默认禁用）与 package deniedTools
  const denied = svc.effectiveDeniedTools();
  assert.equal(denied.has('web_search'), true);
  assert.equal(denied.has('web_fetch'), true);
  assert.equal(denied.has('secret'), true);
  assert.equal(svc.isToolDenied('mcp__demo__secret'), true);
  assert.equal(svc.isToolDenied('mcp__demo__ping'), false);

  // 2) GET /tools?includeInternal=true 不暴露 web_search / web_fetch / mcp__demo__secret
  {
    const { req, res, json } = makeReqRes('/tools?includeInternal=true');
    svc.handleTools(req, res);
    assert.equal(res.statusCode, 200);
    const body = json();
    const sdkNames = body.sdkInternal.map((t) => t.name);
    const mcpNames = body.tools.map((t) => t.fullName ?? t.name);
    assert.equal(sdkNames.includes('read_file'), true);
    assert.equal(sdkNames.includes('web_search'), false);
    assert.equal(sdkNames.includes('web_fetch'), false);
    assert.equal(mcpNames.includes('mcp__demo__ping'), true);
    assert.equal(mcpNames.includes('mcp__demo__secret'), false);
  }

  // 3) toolGuard 拦截 web_search / web_fetch / mcp__demo__secret，放行 read_file / mcp__demo__ping
  svc.runtimes.set('s1', { sessionId: 's1', turnOpen: true, turnWhitelist: null });
  assert.equal(svc.toolGuard({ agent: { id: 's1' }, name: 'web_search', callId: 'c1' }), 'Tool not found: web_search');
  assert.equal(svc.toolGuard({ agent: { id: 's1' }, name: 'web_fetch', callId: 'c2' }), 'Tool not found: web_fetch');
  assert.equal(svc.toolGuard({ agent: { id: 's1' }, name: 'mcp__demo__secret', callId: 'c3' }), 'Tool not found: mcp__demo__secret');
  assert.equal(svc.toolGuard({ agent: { id: 's1' }, name: 'read_file', callId: 'c4' }), undefined);
  assert.equal(svc.toolGuard({ agent: { id: 's1' }, name: 'mcp__demo__ping', callId: 'c5' }), undefined);

  // 4) onLlmStream 过滤掉被禁用工具
  let capturedTools = null;
  svc.systemPromptFor = () => 'sys';
  svc.recordLlmCall = () => {};
  svc.loaderAgentName = () => 'test-agent';
  svc.dispatchProjected = (_opts, projected) => {
    capturedTools = projected.tools.map((t) => t.name);
    return 'ok';
  };
  svc.onLlmStream({ sessionId: 's1', messages: [], tools: toolSchemas }, () => 'next');
  assert.equal(capturedTools.includes('read_file'), true);
  assert.equal(capturedTools.includes('mcp__demo__ping'), true);
  assert.equal(capturedTools.includes('web_search'), false);
  assert.equal(capturedTools.includes('web_fetch'), false);
  assert.equal(capturedTools.includes('mcp__demo__secret'), false);

  // 5) 开启 AGENT_WEB_SEARCH_ENABLED 后，web_search 恢复可见且 toolGuard 放行
  svc.harnessConfig = { webSearch: { enabled: true } };
  assert.equal(svc.effectiveDeniedTools().has('web_search'), false);
  assert.equal(svc.toolGuard({ agent: { id: 's1' }, name: 'web_search', callId: 'c6' }), undefined);
  {
    const { req, res, json } = makeReqRes('/tools?includeInternal=true');
    svc.handleTools(req, res);
    const sdkNames = json().sdkInternal.map((t) => t.name);
    assert.equal(sdkNames.includes('web_search'), true);
  }
});

// ---------- Issue #12 ----------

test('Issue #12: /debug-agui 仅由 AGENT_DEBUG_AGUI_ENABLED 控制，与 AGENT_AGUI_ENABLED 解耦', () => {
  const prevAgui = process.env.AGENT_AGUI_ENABLED;
  const prevDebug = process.env.AGENT_DEBUG_AGUI_ENABLED;

  const mountAndCollect = (aguiVal, debugVal) => {
    if (aguiVal === undefined) delete process.env.AGENT_AGUI_ENABLED;
    else process.env.AGENT_AGUI_ENABLED = aguiVal;
    if (debugVal === undefined) delete process.env.AGENT_DEBUG_AGUI_ENABLED;
    else process.env.AGENT_DEBUG_AGUI_ENABLED = debugVal;

    const paths = new Set();
    const web = {
      register(r) { paths.add(`${r.kind}:${r.path}`); return () => {}; },
      registerFallback() { return () => {}; },
    };
    const svc = Object.create(OafServerService.prototype);
    svc.ctx = { effect: (fn) => fn() };
    svc.protocolConfig = { enabled: false };
    svc.a2aJobConfig = { enabled: false };
    svc.mountRoutes(web);
    return paths;
  };

  try {
    // 默认：AGENT_AGUI_ENABLED 未设（默认开），AGENT_DEBUG_AGUI_ENABLED 未设（默认关）
    const defaultPaths = mountAndCollect(undefined, undefined);
    assert.equal(defaultPaths.has('exact:/agui/runs'), true);
    assert.equal(defaultPaths.has('exact:/debug-agui'), false);
    assert.equal(defaultPaths.has('prefix:/debug-agui'), false);

    // 仅开启 AGENT_DEBUG_AGUI_ENABLED，关闭 AGENT_AGUI_ENABLED
    const debugOnlyPaths = mountAndCollect('false', 'true');
    assert.equal(debugOnlyPaths.has('exact:/agui/runs'), false);
    assert.equal(debugOnlyPaths.has('exact:/debug-agui'), true);
    assert.equal(debugOnlyPaths.has('prefix:/debug-agui'), true);
  } finally {
    if (prevAgui === undefined) delete process.env.AGENT_AGUI_ENABLED;
    else process.env.AGENT_AGUI_ENABLED = prevAgui;
    if (prevDebug === undefined) delete process.env.AGENT_DEBUG_AGUI_ENABLED;
    else process.env.AGENT_DEBUG_AGUI_ENABLED = prevDebug;
  }
});

// ---------- Issue #13 ----------

test('Issue #13: resolveAguiTools 仅把非空纯字符串数组或 forwardedProps.tools 视为白名单，空数组与 schema 对象返回 null', () => {
  // AG-UI 客户端默认传 tools: [] → null（不限制服务端工具）
  assert.equal(resolveAguiTools(undefined, []), null);
  assert.equal(resolveAguiTools({}, []), null);

  // AG-UI 客户端传 Tool schema 对象数组 → null（不把客户端工具名当服务端白名单）
  assert.equal(resolveAguiTools(undefined, [{ name: 'client_tool', description: 'x', parameters: {} }]), null);
  assert.equal(resolveAguiTools(undefined, ['valid_name', { name: 'mixed' }]), null);

  // 顶层非空纯字符串数组 → 作为工具白名单
  assert.deepEqual(resolveAguiTools(undefined, ['mcp__srv__a', 'b']), ['mcp__srv__a', 'b']);

  // forwardedProps.tools 显式存在时优先（允许 [] 清空或 null 不限）
  assert.deepEqual(resolveAguiTools({ tools: [] }, ['mcp__srv__a']), []);
  assert.deepEqual(resolveAguiTools({ tools: ['only_this'] }, []), ['only_this']);
  assert.equal(resolveAguiTools({ tools: null }, ['mcp__srv__a']), null);
});

test('Issue #13: handleAguiRuns 校验并透传 systemPrompt 与修正后的 tools 到 startTurn', async () => {
  const buildSvc = (turnSystemPromptEnabled) => {
    const svc = Object.create(OafServerService.prototype);
    svc.config = { ...OafServerService.defaults(), turnSystemPromptEnabled, heartbeatMs: 0 };
    svc.sandboxWorld = null;
    svc.modelCatalog = null;
    svc.store = {
      findProtocolBySession: async () => null,
      upsertSessionUser: async () => {},
      upsertModel: async () => {},
    };
    svc.ctx = { oafLoader: { forwardHeaderNames: () => new Set() } };
    svc.injectTurnSkills = async (text) => text;
    svc.generateTitle = async () => {};
    svc.runtimeOf = () => ({ writers: new Set() });
    svc.startedArgs = null;
    svc.startTurn = async (args) => { svc.startedArgs = args; };
    return svc;
  };

  // 1) turnSystemPromptEnabled=true + forwardedProps.systemPrompt + body.tools=[]
  {
    const svc = buildSvc(true);
    const { req, res } = makeReqRes('/agui/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: {
        messages: [{ role: 'user', content: 'hello' }],
        tools: [],
        forwardedProps: { systemPrompt: 'Always answer in JSON' },
      },
    });
    await svc.handleAguiRuns(req, res);
    assert.ok(svc.startedArgs, 'startTurn should be called');
    assert.equal(svc.startedArgs.tools, null, 'body.tools=[] should resolve to null');
    assert.equal(svc.startedArgs.systemPrompt, 'Always answer in JSON');
  }

  // 2) turnSystemPromptEnabled=false → systemPrompt 被忽略（传 null）
  {
    const svc = buildSvc(false);
    const { req, res } = makeReqRes('/agui/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: {
        messages: [{ role: 'user', content: 'hello' }],
        systemPrompt: 'Should be ignored',
      },
    });
    await svc.handleAguiRuns(req, res);
    assert.ok(svc.startedArgs);
    assert.equal(svc.startedArgs.systemPrompt, null);
  }

  // 3) turnSystemPromptEnabled=true 且超长（> 65536）→ 返回 RUN_ERROR 且不调 startTurn
  {
    const svc = buildSvc(true);
    const { req, res, text } = makeReqRes('/agui/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: {
        messages: [{ role: 'user', content: 'hello' }],
        systemPrompt: 'a'.repeat(65537),
      },
    });
    await svc.handleAguiRuns(req, res);
    assert.equal(svc.startedArgs, null);
    assert.match(text(), /"type":"RUN_ERROR"/);
  }
});

// ---------- Issue #14 ----------

test('Issue #14: GET /tasks/{unknownId} 返回 HTTP 200 及 { error: "task not found: <id>" }', async () => {
  const svc = Object.create(OafServerService.prototype);
  svc.protocolConfig = { enabled: true, authToken: 'tok-123' };
  svc.protocolTasks = new ProtocolTaskStore(null);

  const { req, res, json } = makeReqRes('/tasks/no-such-task-99', {
    method: 'GET',
    headers: { 'x-agent-protocol-token': 'tok-123' },
  });
  await svc.handleProtocolTasks(req, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(json(), { error: 'task not found: no-such-task-99' });
});

// ---------- Issue #15 ----------

test('Issue #15: endTurn 在关闭 SSE writer 之前完成 sandboxWorld.manager.flushOnTurnEnd', async () => {
  const order = [];
  const svc = Object.create(OafServerService.prototype);
  svc.audit = { flush: async () => {} };
  svc.eventStore = { finishTurn: async () => {} };
  svc.flushArchive = async () => {};
  svc.archive = { archiveTurnStopped: async () => {} };
  svc.stops = { consume: async () => {} };
  svc.intent = { clear: async () => {} };
  svc.lease = { release: async () => {} };
  svc.scheduleMemoryFlush = () => {};
  svc.missingToolGuard = null;
  svc.openVikingClient = null;
  svc.ctx = { sessionPersistence: { settle: async () => {} } };
  svc.sandboxWorld = {
    manager: {
      flushOnTurnEnd: async (sid) => {
        order.push(`flush:start:${sid}`);
        await new Promise((r) => setTimeout(r, 15));
        order.push(`flush:done:${sid}`);
      },
    },
  };

  const writer = {
    end() { order.push('writer:end'); },
  };
  const rt = {
    sessionId: 'sess-l4',
    userId: 'u1',
    turnId: 'turn-1',
    turnOpen: true,
    leaseToken: 'lease-1',
    writers: new Set([writer]),
    callNodes: new Map(),
    stopRequested: false,
    turnCancelled: false,
  };

  await svc.endTurn(rt);
  assert.deepEqual(order, ['flush:start:sess-l4', 'flush:done:sess-l4', 'writer:end']);
  assert.equal(rt.writers.size, 0);
});

// ---------- Issue #16 ----------

test('Issue #16: parseUserHeaderRule 解析 redact-trace-arguments 且 redactArgumentsForTracing 仅脱敏注入键', () => {
  // 默认 false
  const defRule = parseUserHeaderRule({ arguments: { token: 'reqHeader:x-api-token' } });
  assert.equal(defRule.redactTraceArguments, false);

  // kebab-case true
  const trueRule = parseUserHeaderRule({
    arguments: { token: 'reqHeader:x-api-token' },
    'redact-trace-arguments': true,
  });
  assert.equal(trueRule.redactTraceArguments, true);

  // camelCase fallback
  const camelRule = parseUserHeaderRule({
    arguments: { token: 'reqHeader:x-api-token' },
    redactTraceArguments: true,
  });
  assert.equal(camelRule.redactTraceArguments, true);

  // 非布尔值回退 false
  const badRule = parseUserHeaderRule({
    arguments: { token: 'reqHeader:x-api-token' },
    'redact-trace-arguments': 'yes',
  });
  assert.equal(badRule.redactTraceArguments, false);

  // 与 injectToolArguments 联调：outbound 保持真值发给下游，tracedArgs 仅替换 injectedKeys 为 [REDACTED]
  const { outbound, injectedKeys } = injectToolArguments(
    trueRule,
    { query: 'hello', token: 'model-guess' },
    { 'reqHeader:x-api-token': 'super-secret-value' },
    null,
  );
  assert.deepEqual(outbound, { query: 'hello', token: 'super-secret-value' });
  assert.deepEqual(injectedKeys, ['token']);

  const redacted = redactArgumentsForTracing(outbound, injectedKeys, trueRule.redactTraceArguments);
  assert.deepEqual(redacted, { query: 'hello', token: '[REDACTED]' });
  // 原 outbound 不被篡改
  assert.equal(outbound.token, 'super-secret-value');

  // redactTraceArguments=false 时原引用透传
  const untouched = redactArgumentsForTracing(outbound, injectedKeys, false);
  assert.equal(untouched, outbound);
});
