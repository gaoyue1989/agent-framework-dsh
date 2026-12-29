/**
 * 子路径路由（api-router RT 组）与 Debug Console 入口/静态资源的契约测试：
 * - GET /debug 302 重定向（带 X-Forwarded-Prefix 时拼接前缀，无头或非法前缀回落 /debug/，防开放重定向）
 * - GET /debug/ 与 /debug/css/base.css 等静态资源（200 + 正确 Content-Type，路径穿越拒绝）
 * - GET / 与 GET /.well-known/agent-card.json 经代理头生成外部基址与前缀化 endpoints
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import OafServerService from '../../packages/oaf-server/lib/index.js';

function createMountedServer() {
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
  svc.config = { name: 'e2e-agent', slug: 'e2e-agent', version: '1.0.0', description: 'E2E agent', engine: 'dsh' };
  svc.ctx = {
    effect: (fn) => fn(),
    oafLoader: {
      frontmatter: { name: 'e2e-agent', version: '1.0.0', description: 'E2E agent', tools: [], skills: [] },
      slug: 'e2e-agent',
      mcpServers: [],
      skills: [],
    },
    tools: { schemas: () => [] },
    webServer: web,
  };
  svc.protocolConfig = { enabled: false };
  svc.a2aJobConfig = { enabled: false };
  svc.mountRoutes(web);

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
    if (route) await route.handler(req, res);
    else if (fallback) await fallback(req, res);
    const body = Buffer.concat(chunks);
    return { status: res.statusCode, headers: resHeaders, body, text: body.toString('utf8') };
  };

  return { invoke, svc };
}

test('GET /debug：有合法 X-Forwarded-Prefix 时 302 带前缀；无头或非法前缀回落 /debug/（防开放重定向）', async () => {
  const { invoke } = createMountedServer();

  const withPrefix = await invoke('/debug', { headers: { 'X-Forwarded-Prefix': '/agent/e2e-x' } });
  assert.equal(withPrefix.status, 302);
  assert.equal(withPrefix.headers.location, '/agent/e2e-x/debug/');

  const withTrailing = await invoke('/debug', { headers: { 'X-Forwarded-Prefix': '/agent/e2e-x/' } });
  assert.equal(withTrailing.status, 302);
  assert.equal(withTrailing.headers.location, '/agent/e2e-x/debug/');

  const direct = await invoke('/debug');
  assert.equal(direct.status, 302);
  assert.equal(direct.headers.location, '/debug/');

  for (const bad of ['//evil.com', 'https://evil.com', '/agent/x\\y', '/agent/x\r\nX-Inject: 1', '/agent/x y']) {
    const res = await invoke('/debug', { headers: { 'X-Forwarded-Prefix': bad } });
    assert.equal(res.status, 302, bad);
    assert.equal(res.headers.location, '/debug/', `unsafe prefix ${JSON.stringify(bad)} must not be echoed`);
  }

  const post = await invoke('/debug', { method: 'POST' });
  assert.equal(post.status, 500);
});

test('GET /debug/ 与 /debug/*：静态资源 200 + 正确 MIME；缺失与路径穿越返回 404', async () => {
  const { invoke } = createMountedServer();

  const index = await invoke('/debug/');
  assert.equal(index.status, 200);
  assert.match(String(index.headers['content-type'] ?? ''), /^text\/html/i);
  assert.match(index.text, /<html/i);

  const css = await invoke('/debug/css/base.css');
  assert.equal(css.status, 200);
  assert.match(String(css.headers['content-type'] ?? ''), /^text\/css/i);
  assert.ok(css.body.length > 0);

  const js = await invoke('/debug/js/app.js');
  assert.equal(js.status, 200);
  assert.match(String(js.headers['content-type'] ?? ''), /javascript/i);

  const missing = await invoke('/debug/css/does-not-exist.css');
  assert.equal(missing.status, 404);

  for (const traversal of ['/debug/../package.json', '/debug/%2e%2e/package.json', '/debug/css/../../package.json']) {
    const res = await invoke(traversal);
    assert.equal(res.status, 404, traversal);
  }
});

test('GET / 与 /.well-known/agent-card.json：经代理头生成外部基址与前缀化 endpoints', async () => {
  const { invoke } = createMountedServer();
  const headers = {
    'X-Forwarded-Proto': 'http',
    'X-Forwarded-Host': '127.0.0.1:8101',
    'X-Forwarded-Prefix': '/agent/e2e-x',
  };

  const rootRes = await invoke('/', { headers });
  assert.equal(rootRes.status, 200);
  const root = JSON.parse(rootRes.text);
  assert.equal(root.endpoints.agent_card, '/agent/e2e-x/.well-known/agent-card.json');
  assert.equal(root.endpoints.threads, '/agent/e2e-x/threads');
  assert.equal(root.endpoints.debug, '/agent/e2e-x/debug');
  assert.equal(root.base_url, 'http://127.0.0.1:8101/agent/e2e-x');

  const cardRes = await invoke('/.well-known/agent-card.json', { headers });
  assert.equal(cardRes.status, 200);
  const card = JSON.parse(cardRes.text);
  assert.equal(card.url, 'http://127.0.0.1:8101/agent/e2e-x/');
});
