/**
 * Phase 2 & Phase 3 wiring tests for packages/oaf-server/lib/index.js:
 * - Table prefix proxy wiring (no-op when empty, prefixes query/execute/getConnection when set) + V21 migration
 * - Remote confirm bridge wiring in handleConfirmSync / handleConfirmStream + remoteTaskRegistry update
 * - Actuator server startup/shutdown, MANAGEMENT_SERVER_PORT=0 skip, EADDRINUSE fail-soft, and MetricsRegistry wiring
 * - Browser takeover routes (404 when disabled, full lifecycle + SSE release when enabled) + WS upgrade handler
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { Readable } from 'node:stream';
import OafServerService, { MIGRATIONS, wrapPoolWithTablePrefix } from '../lib/index.js';
import {
  RemoteConfirmBridge,
  RemoteTaskRegistryStore,
  STATUS_IN_FLIGHT,
  STATUS_TERMINAL,
} from '../lib/remote-task-registry.js';
import { MetricsRegistry } from '../lib/actuator-server.js';
import { BrowserTakeoverManager, parseBrowserConfig } from '../lib/browser-control.js';

function fakeReq({ method = 'GET', url = '/', headers = {}, body = null } = {}) {
  const buf = body == null
    ? Buffer.alloc(0)
    : (Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)));
  const stream = Readable.from(buf.length ? [buf] : []);
  stream.method = method;
  stream.url = url;
  stream.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return stream;
}

function fakeRes() {
  let statusCode = 200;
  const headers = {};
  const chunks = [];
  return {
    writeHead(code, hdrs = {}) {
      statusCode = code;
      for (const [k, v] of Object.entries(hdrs)) headers[k.toLowerCase()] = v;
    },
    write(chunk) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    },
    end(chunk) {
      if (chunk != null) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    },
    get status() { return statusCode; },
    get headers() { return headers; },
    get buffer() { return Buffer.concat(chunks); },
    get text() { return this.buffer.toString('utf8'); },
    json() { return JSON.parse(this.text); },
  };
}

function createMountedTestService({ browserEnv = {}, pool = undefined, webServerExtra = {} } = {}) {
  const exact = new Map();
  const prefixes = new Map();
  const web = {
    register(route) {
      (route.kind === 'exact' ? exact : prefixes).set(route.path, route);
      return () => {};
    },
    registerFallback() { return () => {}; },
    ...webServerExtra,
  };
  const svc = Object.create(OafServerService.prototype);
  svc.config = { ...OafServerService.defaults(), agentName: 'phase23-agent', version: '1.0.0' };
  svc.pool = pool;
  svc.runtimes = new Map();
  svc.metricsRegistry = new MetricsRegistry();
  svc.actuatorServer = null;
  svc.browserConfig = parseBrowserConfig(browserEnv);
  svc.browserManager = new BrowserTakeoverManager(svc.browserConfig);
  svc._browserUpgradeDetachers = [];
  svc.protocolConfig = { enabled: false };
  svc.a2aJobConfig = { enabled: false };
  svc.ctx = {
    effect: (fn) => fn(),
    webServer: web,
    oafLoader: { skills: [], mcpServers: [], mcpMeta: new Map() },
    tools: { schemas: () => [] },
    sessionPersistence: { async settle() {} },
  };
  svc.mountRoutes(web);

  const dispatch = async (req) => {
    const pathname = new URL(req.url, 'http://x').pathname;
    let route = exact.get(pathname);
    if (!route) {
      for (const [prefix, r] of prefixes) {
        if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
          if (!route || prefix.length > route.path.length) route = r;
        }
      }
    }
    assert.ok(route, `route not found for ${pathname}`);
    const res = fakeRes();
    await route.handler(req, res);
    return res;
  };

  return { svc, dispatch, web };
}

test('Phase 2: wrapPoolWithTablePrefix is strict no-op when empty and prefixes query/execute/getConnection when set', async () => {
  const seen = [];
  const rawConn = {
    async query(sql, params) {
      seen.push({ kind: 'conn.query', sql, params });
      return [[], []];
    },
    async execute(sql, params) {
      seen.push({ kind: 'conn.execute', sql, params });
      return [[], []];
    },
    release() {},
  };
  const rawPool = {
    async query(sql, params) {
      seen.push({ kind: 'pool.query', sql, params });
      return [[], []];
    },
    async execute(sql, params) {
      seen.push({ kind: 'pool.execute', sql, params });
      return [[], []];
    },
    async getConnection() {
      return rawConn;
    },
  };

  // Strict no-op when prefix is empty
  assert.equal(wrapPoolWithTablePrefix(rawPool, ''), rawPool);

  // Non-empty prefix rewrites known OAF tables without breaking string literals
  const wrapped = wrapPoolWithTablePrefix(rawPool, 'oaf_');
  assert.notEqual(wrapped, rawPool);

  await wrapped.query("SELECT * FROM session_user WHERE user_id = 'session_user'", ['u1']);
  await wrapped.execute('UPDATE confirm_context SET consumed = 1 WHERE session_id = ?', ['s1']);
  await wrapped.query({ sql: 'SELECT * FROM remote_task_registry WHERE session_id = ?', values: ['s1'] });
  const conn = await wrapped.getConnection();
  await conn.query('INSERT INTO llm_call (session_id) VALUES (?)', ['s1']);
  await conn.execute('DELETE FROM turn_lease WHERE session_id = ?', ['s1']);

  assert.equal(seen[0].sql, "SELECT * FROM oaf_session_user WHERE user_id = 'session_user'");
  assert.equal(seen[1].sql, 'UPDATE oaf_confirm_context SET consumed = 1 WHERE session_id = ?');
  assert.equal(seen[2].sql.sql, 'SELECT * FROM oaf_remote_task_registry WHERE session_id = ?');
  assert.equal(seen[3].sql, 'INSERT INTO oaf_llm_call (session_id) VALUES (?)');
  assert.equal(seen[4].sql, 'DELETE FROM oaf_turn_lease WHERE session_id = ?');
});

test('Phase 2: MIGRATIONS includes contiguous V21 for remote_task_registry', () => {
  assert.ok(MIGRATIONS.length >= 21);
  for (let i = 0; i < MIGRATIONS.length; i += 1) {
    assert.equal(MIGRATIONS[i].version, i + 1);
  }
  const v21 = MIGRATIONS[20];
  assert.equal(v21.name, 'oaf-server-remote-task-registry-v21');
  assert.ok(v21.sql.some((s) => s.includes('CREATE TABLE IF NOT EXISTS remote_task_registry')));
});

test('Phase 2: handleConfirmSync and handleConfirmStream forward remote confirms via RemoteConfirmBridge and update RemoteTaskRegistryStore', async () => {
  const dbState = {
    confirmRows: new Map(),
    registryStatus: new Map(),
  };

  const fakePool = {
    async query(sql, params = []) {
      if (sql.includes('FROM session_user WHERE user_id')) {
        return [[]];
      }
      if (sql.includes('FROM session_user')) {
        return [[{ user_id: 'alice' }]];
      }
      if (sql.includes('FROM confirm_context')) {
        const sid = params[0];
        const key = params[1];
        const row = key ? dbState.confirmRows.get(`${sid}:${key}`) : [...dbState.confirmRows.values()].find((r) => r.session_id === sid);
        return [row ? [row] : []];
      }
      if (sql.startsWith('UPDATE confirm_context SET consumed = 1')) {
        const sid = params[1];
        const key = params[2];
        const row = key ? dbState.confirmRows.get(`${sid}:${key}`) : [...dbState.confirmRows.values()].find((r) => r.session_id === sid);
        if (!row || row.consumed === 1) return [{ affectedRows: 0 }];
        row.consumed = 1;
        row.decision = params[0];
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('FROM `remote_task_registry`') && sql.includes('SELECT endpoint')) {
        const entry = dbState.registryStatus.get(`${params[0]}:${params[1]}`);
        return [entry ? [{ endpoint: entry.endpoint }] : []];
      }
      if (sql.includes('UPDATE `remote_task_registry`')) {
        const [status, sid, taskId] = params;
        const entry = dbState.registryStatus.get(`${sid}:${taskId}`);
        if (!entry) return [{ affectedRows: 0 }];
        entry.status = status;
        return [{ affectedRows: 1 }];
      }
      return [[], []];
    },
  };

  const fetchCalls = [];
  const fakeFetch = async (url, init) => {
    fetchCalls.push({ url, method: init.method, body: JSON.parse(init.body) });
    return {
      ok: true,
      status: 200,
      async text() { return JSON.stringify({ response: 'remote-resumed-ok' }); },
    };
  };

  const { svc, dispatch } = createMountedTestService({ pool: fakePool });
  svc.remoteTaskRegistry = new RemoteTaskRegistryStore(fakePool);
  svc.remoteConfirmBridge = new RemoteConfirmBridge({
    registryStore: svc.remoteTaskRegistry,
    fetchImpl: fakeFetch,
  });

  // Case 1: handleConfirmSync with confirm_key starting with "remote:" (endpoint resolved from registry)
  dbState.registryStatus.set('s-remote-1:task-42', {
    endpoint: 'http://sub-agent.internal:8080',
    status: STATUS_IN_FLIGHT,
  });
  dbState.confirmRows.set('s-remote-1:remote:task-42', {
    session_id: 's-remote-1',
    confirm_key: 'remote:task-42',
    tool_calls_json: JSON.stringify([{ tool_call_id: 'tc-1', name: 'deploy' }]),
    reply_id: 'r-1',
    system_prompt: null,
    remote_task: null,
    consumed: 0,
  });

  const syncRes = await dispatch(fakeReq({
    method: 'POST',
    url: '/threads/s-remote-1/confirm',
    headers: { 'x-user-id': 'alice' },
    body: { confirm_key: 'remote:task-42', results: [{ tool_call_id: 'tc-1', confirmed: true }] },
  }));
  assert.equal(syncRes.status, 200);
  const syncJson = syncRes.json();
  assert.equal(syncJson.remote, true);
  assert.equal(syncJson.task_id, 'task-42');
  assert.equal(syncJson.response, 'remote-resumed-ok');
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, 'http://sub-agent.internal:8080/tasks/task-42/resume');
  assert.equal(fetchCalls[0].body.decision, 'approved');
  assert.equal(dbState.registryStatus.get('s-remote-1:task-42').status, STATUS_TERMINAL);

  // Case 2: handleConfirmStream with remote_task JSON set on confirm_context
  dbState.registryStatus.set('s-remote-2:task-99', {
    endpoint: 'http://sub-agent-2.internal:8080',
    status: STATUS_IN_FLIGHT,
  });
  dbState.confirmRows.set('s-remote-2:task:task-99', {
    session_id: 's-remote-2',
    confirm_key: 'task:task-99',
    tool_calls_json: JSON.stringify([{ tool_call_id: 'tc-2', name: 'delete_db' }]),
    reply_id: 'r-2',
    system_prompt: null,
    remote_task: JSON.stringify({ taskId: 'task-99', endpoint: 'http://sub-agent-2.internal:8080' }),
    consumed: 0,
  });

  const streamRes = await dispatch(fakeReq({
    method: 'POST',
    url: '/threads/s-remote-2/confirm-stream',
    headers: { 'x-user-id': 'alice' },
    body: { confirm_key: 'task:task-99', results: [{ tool_call_id: 'tc-2', confirmed: false }] },
  }));
  assert.equal(streamRes.status, 200);
  assert.match(streamRes.headers['content-type'], /text\/event-stream/);
  assert.match(streamRes.text, /"type":"USER_CONFIRM_RESULT"/);
  assert.match(streamRes.text, /"task_id":"task-99"/);
  assert.match(streamRes.text, /"type":"done"/);
  assert.equal(fetchCalls.length, 2);
  assert.equal(fetchCalls[1].url, 'http://sub-agent-2.internal:8080/tasks/task-99/resume');
  assert.equal(fetchCalls[1].body.decision, 'denied');
  assert.equal(dbState.registryStatus.get('s-remote-2:task-99').status, STATUS_TERMINAL);
});

test('Phase 2: MetricsRegistry wiring (tool post-hook, recordLlmCall, active turns) & Actuator server lifecycle', async () => {
  const recordedQueries = [];
  const fakePool = { async query(sql, params) { recordedQueries.push({ sql, params }); return [[], []]; } };
  const { svc } = createMountedTestService({ pool: fakePool });
  svc.eventStore = { async finishTurn() {} };
  svc.archive = { async archiveTurnStopped() {} };
  svc.flushArchive = async () => {};
  svc.stops = { async consume() {} };
  svc.intent = { async clear() {} };
  svc.lease = { async release() {} };
  svc.scheduleMemoryFlush = () => {};

  // 1. Tool post-hook increments oaf_tool_calls_total
  svc.applyToolPostHooks({ name: 'read_file' }, { isError: false }, { kind: 'accept' });
  svc.applyToolPostHooks({ name: 'read_file' }, { isError: true }, { kind: 'accept' });

  // 2. recordLlmCall increments oaf_llm_calls_total
  const rt = { sessionId: 's-metrics', callIndex: 0, llmCallIds: [], turnOpen: true, writers: new Set(), callNodes: new Map() };
  svc.recordLlmCall(rt, { model: 'deepseek-chat', tools: [{ name: 'mcp__bench__bench_echo', description: 'echo' }], messages: [] });
  const insertCall = recordedQueries.find((q) => q.sql.includes('INSERT INTO llm_call'));
  assert.ok(insertCall);
  assert.deepEqual(JSON.parse(insertCall.params[3]).tools, ['mcp__bench__bench_echo']);

  // 3. Active turns gauge
  svc.metricsRegistry.incActiveTurns();
  assert.equal(svc.metricsRegistry.getActiveTurns(), 1);
  await svc.endTurn(rt);
  assert.equal(svc.metricsRegistry.getActiveTurns(), 0);

  // 4. MANAGEMENT_SERVER_PORT=0 skips starting actuator
  const skipped = await svc.startActuator({ env: { MANAGEMENT_SERVER_PORT: '0' } });
  assert.equal(skipped, null);
  assert.equal(svc.actuatorServer, null);

  // 5. Start actuator on ephemeral port and verify endpoints
  const started = await svc.startActuator({ port: 0, host: '127.0.0.1' });
  assert.ok(started && started.port > 0);

  try {
    const healthRes = await fetch(`http://127.0.0.1:${started.port}/actuator/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.status, 'UP');

    const promRes = await fetch(`http://127.0.0.1:${started.port}/actuator/prometheus`);
    assert.equal(promRes.status, 200);
    const promText = await promRes.text();
    assert.match(promText, /oaf_tool_calls_total\{tool="read_file",status="ok"\} 1/);
    assert.match(promText, /oaf_tool_calls_total\{tool="read_file",status="error"\} 1/);
    assert.match(promText, /oaf_llm_calls_total\{model="deepseek-chat",status="ok"\} 1/);
    assert.match(promText, /oaf_active_turns 0/);

    // 6. EADDRINUSE fail-soft on occupied port
    const { svc: svc2 } = createMountedTestService();
    const conflict = await svc2.startActuator({ port: started.port, host: '127.0.0.1' });
    assert.equal(conflict, null);
    assert.equal(svc2.actuatorServer, null);
  } finally {
    await svc.stop();
  }
  assert.equal(svc.actuatorServer, null);
});

test('Phase 3: Browser takeover routes return 404 when disabled', async () => {
  const { dispatch } = createMountedTestService({ browserEnv: { AGENT_BROWSER_ENABLED: 'false' } });

  const r1 = await dispatch(fakeReq({ method: 'GET', url: '/threads/s1/browser' }));
  assert.equal(r1.status, 404);

  const r2 = await dispatch(fakeReq({ method: 'POST', url: '/threads/s1/browser/takeover', body: {} }));
  assert.equal(r2.status, 404);

  const r3 = await dispatch(fakeReq({ method: 'POST', url: '/threads/s1/browser/release', body: {} }));
  assert.equal(r3.status, 404);

  const r4 = await dispatch(fakeReq({ method: 'POST', url: '/threads/s1/browser/vnc-ticket', body: {} }));
  assert.equal(r4.status, 404);
});

test('Phase 3: Browser takeover routes full lifecycle + SSE release + WS upgrade wiring when enabled', async () => {
  const httpServer = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const port = httpServer.address().port;

  const { svc, dispatch } = createMountedTestService({
    browserEnv: { AGENT_BROWSER_ENABLED: 'true', AGENT_BROWSER_TAKEOVER_TTL_MINUTES: '15' },
    webServerExtra: { server: httpServer },
  });

  try {
    // 1. Initial status
    const s0 = await dispatch(fakeReq({ method: 'GET', url: '/threads/s-br/browser' }));
    assert.equal(s0.status, 200);
    assert.equal(s0.json().active, false);

    // 2. Takeover
    const takeRes = await dispatch(fakeReq({
      method: 'POST',
      url: '/threads/s-br/browser/takeover',
      headers: { 'x-user-id': 'alice' },
      body: { sandboxHost: '127.0.0.1' },
    }));
    assert.equal(takeRes.status, 200);
    const takeJson = takeRes.json();
    assert.equal(takeJson.active, true);
    assert.equal(takeJson.owner, 'alice');
    assert.equal(takeJson.sandboxHost, '127.0.0.1');

    // 3. Status reflects active takeover
    const s1 = await dispatch(fakeReq({ method: 'GET', url: '/threads/s-br/browser' }));
    assert.equal(s1.status, 200);
    assert.equal(s1.json().active, true);

    // 4. VNC ticket
    const ticketRes = await dispatch(fakeReq({
      method: 'POST',
      url: '/threads/s-br/browser/vnc-ticket',
      headers: { 'x-user-id': 'alice' },
      body: {},
    }));
    assert.equal(ticketRes.status, 200);
    const ticketJson = ticketRes.json();
    assert.ok(ticketJson.ticket && ticketJson.ticket.length > 10);
    assert.equal(ticketJson.vncPath, '/threads/s-br/browser/vnc');

    // 5. Release by wrong owner -> 403
    const badRel = await dispatch(fakeReq({
      method: 'POST',
      url: '/threads/s-br/browser/release',
      headers: { 'x-user-id': 'bob' },
      body: {},
    }));
    assert.equal(badRel.status, 403);

    // 6. Release by owner with SSE Accept header -> SSE control frames
    const sseRel = await dispatch(fakeReq({
      method: 'POST',
      url: '/threads/s-br/browser/release',
      headers: { 'x-user-id': 'alice', accept: 'text/event-stream' },
      body: {},
    }));
    assert.equal(sseRel.status, 200);
    assert.match(sseRel.headers['content-type'], /text\/event-stream/);
    assert.match(sseRel.text, /"type":"browser_released"/);
    assert.match(sseRel.text, /"released":true/);
    assert.match(sseRel.text, /"type":"done"/);

    // 7. Verify WS upgrade handler was attached to httpServer (missing ticket -> 401)
    const rawUpgradeResponse = await new Promise((resolve, reject) => {
      const sock = net.connect({ host: '127.0.0.1', port }, () => {
        sock.write(
          'GET /threads/s-br/browser/vnc HTTP/1.1\r\n'
          + `Host: 127.0.0.1:${port}\r\n`
          + 'Upgrade: websocket\r\n'
          + 'Connection: Upgrade\r\n'
          + 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n'
          + 'Sec-WebSocket-Version: 13\r\n\r\n',
        );
      });
      let data = '';
      sock.on('data', (chunk) => { data += chunk.toString('utf8'); });
      sock.on('end', () => resolve(data));
      sock.on('error', reject);
    });
    assert.match(rawUpgradeResponse, /^HTTP\/1\.1 401 Unauthorized/);
    assert.match(rawUpgradeResponse, /missing_vnc_ticket/);
  } finally {
    await svc.stop();
    await new Promise((resolve) => httpServer.close(resolve));
  }
});
