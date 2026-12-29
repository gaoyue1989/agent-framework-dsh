/**
 * Debug Console / Monitor UI / Debug AG-UI 静态资源路由与 /debug/* 后端 API 契约测试（Stage S4）：
 * - GET /monitor 302 重定向（safeLocationPrefix）与 /monitor/* 静态资源 + 路径穿越拒绝
 * - GET /debug-agui 与 /debug-agui/* 静态资源（受 AGENT_AGUI_ENABLED=true 门控，含 safeLocationPrefix 与路径穿越拒绝）
 * - GET /debug/config/env、/debug/config/oaf、/debug/database/status、/debug/memory、
 *   /debug/sandbox、/debug/workspace、/debug/logs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import OafServerService from '../../packages/oaf-server/lib/index.js';

function createMountedServer({ aguiEnabled = false, debugAguiEnabled = false, pool = null, sandboxWorld = null, workspaceDir = null } = {}) {
  const prevAgui = process.env.AGENT_AGUI_ENABLED;
  const prevDebugAgui = process.env.AGENT_DEBUG_AGUI_ENABLED;
  if (aguiEnabled) process.env.AGENT_AGUI_ENABLED = 'true';
  else process.env.AGENT_AGUI_ENABLED = 'false';
  if (debugAguiEnabled) process.env.AGENT_DEBUG_AGUI_ENABLED = 'true';
  else process.env.AGENT_DEBUG_AGUI_ENABLED = 'false';

  const exact = new Map();
  const prefixes = new Map();
  let fallback = null;
  const web = {
    register(route) {
      const table = route.kind === 'exact' ? exact : prefixes;
      table.set(route.path, route);
      return () => table.delete(route.path);
    },
    registerFallback(fn) {
      fallback = typeof fn === 'function' ? fn : fn.handler;
      return () => { fallback = null; };
    },
  };
  const svc = Object.create(OafServerService.prototype);
  svc.config = {
    ...OafServerService.defaults(),
    name: 'e2e-agent',
    slug: 'e2e-agent',
    version: '1.0.0',
    description: 'E2E agent',
    engine: 'dsh',
  };
  svc.pool = pool;
  svc.sandboxWorld = sandboxWorld;
  svc.ctx = {
    effect: (fn) => fn(),
    oafLoader: {
      frontmatter: {
        name: 'e2e-agent',
        vendorKey: 'test-vendor',
        agentKey: 'e2e-agent',
        version: '1.0.0',
        slug: 'e2e-agent',
        description: 'E2E agent',
        author: 'tester',
        license: 'MIT',
        tags: ['e2e'],
        tools: ['read_file'],
        deniedTools: [],
        skills: ['demo-skill'],
        mcpServers: [{ vendor: 'v', server: 's', version: '1.0', required: true }],
        subAgents: [],
      },
      slug: 'e2e-agent',
      mcpServers: [{ vendor: 'v', server: 's', version: '1.0', required: true }],
      skills: [{ name: 'demo-skill', description: 'demo' }],
      configDir: workspaceDir ?? '/tmp/oaf-config',
      workspaceDir: workspaceDir ?? undefined,
    },
    tools: { schemas: () => [] },
    webServer: web,
  };
  svc.protocolConfig = { enabled: false };
  svc.a2aJobConfig = { enabled: false };
  svc.mountRoutes(web);

  if (prevAgui === undefined) delete process.env.AGENT_AGUI_ENABLED;
  else process.env.AGENT_AGUI_ENABLED = prevAgui;
  if (prevDebugAgui === undefined) delete process.env.AGENT_DEBUG_AGUI_ENABLED;
  else process.env.AGENT_DEBUG_AGUI_ENABLED = prevDebugAgui;

  const match = (pathname) => {
    if (exact.has(pathname)) return exact.get(pathname);
    let best;
    for (const [prefix, route] of prefixes) {
      if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) continue;
      if (!best || prefix.length > best.path.length) best = route;
    }
    return best;
  };

  const invoke = async (url, { method = 'GET', headers = {} } = {}) => {
    const pathname = new URL(url, 'http://x').pathname;
    const route = match(pathname);
    const lowerHeaders = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    const req = { url, method, headers: lowerHeaders };
    const chunks = [];
    const resHeaders = {};
    const res = {
      statusCode: 0,
      headersSent: false,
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
      },
      destroy() {},
    };
    if (route) {
      if (route.methods && !route.methods.includes(method) && !(method === 'HEAD' && route.methods.includes('GET'))) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'internal_error' }));
      } else {
        await route.handler(req, res);
      }
    } else if (fallback) {
      await fallback(req, res);
    } else {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
    }
    const body = Buffer.concat(chunks);
    return { status: res.statusCode, headers: resHeaders, body, text: body.toString('utf8') };
  };

  return { invoke, svc };
}

test('GET /monitor 与 /monitor/*：重定向校验 safeLocationPrefix，静态资源 200 且拒绝路径穿越', async () => {
  const { invoke } = createMountedServer();

  const withPrefix = await invoke('/monitor', { headers: { 'X-Forwarded-Prefix': '/agent/e2e-x' } });
  assert.equal(withPrefix.status, 302);
  assert.equal(withPrefix.headers.location, '/agent/e2e-x/monitor/');

  const direct = await invoke('/monitor');
  assert.equal(direct.status, 302);
  assert.equal(direct.headers.location, '/monitor/');

  const bad = await invoke('/monitor', { headers: { 'X-Forwarded-Prefix': '//evil.com' } });
  assert.equal(bad.status, 302);
  assert.equal(bad.headers.location, '/monitor/');

  const index = await invoke('/monitor/');
  assert.equal(index.status, 200);
  assert.match(String(index.headers['content-type'] ?? ''), /^text\/html/i);
  assert.match(index.text, /<html/i);

  const appJs = await invoke('/monitor/app.js');
  assert.equal(appJs.status, 200);
  assert.match(String(appJs.headers['content-type'] ?? ''), /javascript/i);

  const trav = await invoke('/monitor/../package.json');
  assert.equal(trav.status, 404);
});

test('GET /debug-agui 与 /debug-agui/*：独立受 AGENT_DEBUG_AGUI_ENABLED=true 门控，启用后提供入口页与 assets', async () => {
  // 即使 AG-UI 开启，AGENT_DEBUG_AGUI_ENABLED 默认关闭 → 404（Issue #12）
  const aguiOnly = createMountedServer({ aguiEnabled: true, debugAguiEnabled: false });
  assert.equal((await aguiOnly.invoke('/debug-agui')).status, 404);
  assert.equal((await aguiOnly.invoke('/debug-agui/')).status, 404);

  // 启用 AGENT_DEBUG_AGUI_ENABLED → 302 + 200 HTML + assets
  const { invoke } = createMountedServer({ aguiEnabled: true, debugAguiEnabled: true });

  const withPrefix = await invoke('/debug-agui', { headers: { 'X-Forwarded-Prefix': '/agent/e2e-x' } });
  assert.equal(withPrefix.status, 302);
  assert.equal(withPrefix.headers.location, '/agent/e2e-x/debug-agui/');

  const bad = await invoke('/debug-agui', { headers: { 'X-Forwarded-Prefix': 'https://evil.com' } });
  assert.equal(bad.status, 302);
  assert.equal(bad.headers.location, '/debug-agui/');

  const index = await invoke('/debug-agui/');
  assert.equal(index.status, 200);
  assert.match(String(index.headers['content-type'] ?? ''), /^text\/html/i);
  assert.match(index.text, /AG-UI Debug/);

  const jsMatch = index.text.match(/assets\/index-[^"']+\.js/);
  const cssMatch = index.text.match(/assets\/index-[^"']+\.css/);
  assert.ok(jsMatch, 'index.html should reference entry JS');
  assert.ok(cssMatch, 'index.html should reference entry CSS');

  const jsRes = await invoke(`/debug-agui/${jsMatch[0]}`);
  assert.equal(jsRes.status, 200);
  assert.match(String(jsRes.headers['content-type'] ?? ''), /javascript/i);

  const cssRes = await invoke(`/debug-agui/${cssMatch[0]}`);
  assert.equal(cssRes.status, 200);
  assert.match(String(cssRes.headers['content-type'] ?? ''), /^text\/css/i);

  assert.equal((await invoke('/debug-agui/%2e%2e/package.json')).status, 404);
});

test('GET /debug/config/env 与 /debug/config/oaf 返回脱敏环境配置与 OAF 元数据', async () => {
  const prevKey = process.env.LLM_API_KEY;
  const prevPass = process.env.CHECKPOINT_PASSWORD;
  process.env.LLM_API_KEY = 'sk-secret-1234567890';
  process.env.CHECKPOINT_PASSWORD = 'super-secret-password';
  try {
    const { invoke } = createMountedServer();
    const envRes = await invoke('/debug/config/env');
    assert.equal(envRes.status, 200);
    const envBody = JSON.parse(envRes.text);
    assert.ok(envBody.llm);
    assert.notEqual(envBody.llm.api_key, 'sk-secret-1234567890');
    assert.ok(envBody.server);
    assert.ok(envBody.checkpoint);
    assert.notEqual(envBody.checkpoint.password, 'super-secret-password');
    assert.equal(typeof envBody.config_dir, 'string');
    assert.equal(typeof envBody.storage_dir, 'string');

    const oafRes = await invoke('/debug/config/oaf');
    assert.equal(oafRes.status, 200);
    const oafBody = JSON.parse(oafRes.text);
    assert.equal(oafBody.name, 'e2e-agent');
    assert.equal(oafBody.version, '1.0.0');
    assert.ok(Array.isArray(oafBody.skills));
    assert.ok(Array.isArray(oafBody.mcpServers));
    assert.ok(Array.isArray(oafBody.tools));
  } finally {
    if (prevKey === undefined) delete process.env.LLM_API_KEY;
    else process.env.LLM_API_KEY = prevKey;
    if (prevPass === undefined) delete process.env.CHECKPOINT_PASSWORD;
    else process.env.CHECKPOINT_PASSWORD = prevPass;
  }
});

test('GET /debug/database/status 与 /debug/memory 正常响应且在无库时 fail-soft', async () => {
  const fakePool = {
    async query(sql) {
      if (sql.includes('COUNT(*)')) return [[{ cnt: 3 }]];
      if (sql.includes('agent_fs')) {
        return [[{
          namespace_path: 'alice\x1fmemory',
          item_key: '/MEMORY.md',
          value_json: JSON.stringify({ content: 'hello memory' }),
          updated_at: Date.now(),
        }]];
      }
      return [[]];
    },
  };
  const { invoke } = createMountedServer({ pool: fakePool });

  const dbRes = await invoke('/debug/database/status');
  assert.equal(dbRes.status, 200);
  const dbBody = JSON.parse(dbRes.text);
  assert.equal(dbBody.connected, true);
  assert.ok(dbBody.tables);
  assert.equal(dbBody.tables.agent_state.rows, 3);

  const memRes = await invoke('/debug/memory');
  assert.equal(memRes.status, 200);
  const memBody = JSON.parse(memRes.text);
  assert.ok(memBody.users);
  assert.equal(memBody.users.alice.memory_md, 'hello memory');
  assert.equal(memBody.users.alice.files.length, 1);

  // 无 pool 时 fail-soft
  const noDb = createMountedServer({ pool: null });
  const dbDown = await noDb.invoke('/debug/database/status');
  assert.equal(dbDown.status, 200);
  assert.equal(JSON.parse(dbDown.text).connected, false);
  const memDown = await noDb.invoke('/debug/memory');
  assert.equal(memDown.status, 200);
  assert.deepEqual(JSON.parse(memDown.text).users, {});
});

test('GET /debug/sandbox、/debug/workspace、/debug/logs 返回约定字段', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oaf-ws-test-'));
  const wsRoot = path.join(tmpDir, '.agentscope', 'workspace');
  fs.mkdirSync(wsRoot, { recursive: true });
  fs.writeFileSync(path.join(wsRoot, 'hello.txt'), 'world');

  const prevWs = process.env.WORKSPACE_BASE_DIR;
  process.env.WORKSPACE_BASE_DIR = tmpDir;
  try {
    const { invoke } = createMountedServer({ workspaceDir: tmpDir });

    const sbRes = await invoke('/debug/sandbox');
    assert.equal(sbRes.status, 200);
    const sbBody = JSON.parse(sbRes.text);
    assert.equal(typeof sbBody.enabled, 'boolean');
    assert.equal(typeof sbBody.api_key_configured, 'boolean');

    const wsRes = await invoke('/debug/workspace');
    assert.equal(wsRes.status, 200);
    const wsBody = JSON.parse(wsRes.text);
    assert.equal(wsBody.exists, true);
    assert.equal(wsBody.truncated, false);
    assert.ok(wsBody.files.some((f) => f.path === 'hello.txt'));

    const logsRes = await invoke('/debug/logs?level=all&limit=50');
    assert.equal(logsRes.status, 200);
    const logsBody = JSON.parse(logsRes.text);
    assert.ok(Array.isArray(logsBody.logs));
    assert.equal(logsBody.level, 'all');
    assert.equal(logsBody.total, logsBody.logs.length);
  } finally {
    if (prevWs === undefined) delete process.env.WORKSPACE_BASE_DIR;
    else process.env.WORKSPACE_BASE_DIR = prevWs;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
