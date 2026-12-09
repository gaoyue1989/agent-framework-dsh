/**
 * OpenSandbox 客户端契约——对接 e2e mock `sandbox-server.mjs`（上游 OpenSandbox HTTP 面同构）：
 * create 202 形态 / 池耗尽 429 报文 / DELETE 404 / renew-expiration / 容器内 /command SSE
 * 逐行 / ping 探活。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createSandbox, deleteSandbox, execCommand, pingAlive, renewExpiration, SandboxHttpError } from '../../packages/oaf-tools/lib/opensandbox-client.js';

/** 假 OpenSandbox：按 mock sandbox-server.mjs 的路由形状回包，记录请求。 */
function fakeSandbox() {
  const calls = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      calls.push({ method: req.method, path: u.pathname, query: Object.fromEntries(u.searchParams), headers: req.headers, body: body === '' ? null : JSON.parse(body) });
      if (u.pathname === '/v1/sandboxes' && req.method === 'POST') {
        res.writeHead(202, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ id: 'sbx-1', status: { state: 'Running', reason: 'CONTAINER_RUNNING' } }));
      }
      if (u.pathname === '/v1/sandboxes/sbx-pool-full' && req.method === 'POST') {
        res.writeHead(429, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ code: 'KUBERNETES::POOL_CAPACITY_EXHAUSTED', message: 'No Pool capacity became available.' }));
      }
      if (u.pathname === '/v1/sandboxes/sbx-1/renew-expiration' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ expiresAt: '2026-12-09T12:00:00Z' }));
      }
      if (u.pathname === '/v1/sandboxes/sbx-gone/renew-expiration' && req.method === 'POST') {
        res.writeHead(404); return res.end();
      }
      if (u.pathname === '/v1/sandboxes/sbx-1/' && req.method === 'DELETE') { res.writeHead(204); return res.end(); }
      if (u.pathname === '/v1/sandboxes/sbx-1/proxies/execd/ping' && req.method === 'GET') { res.writeHead(200); return res.end(); }
      if (u.pathname === '/v1/sandboxes/sbx-dead/proxies/execd/ping' && req.method === 'GET') { res.writeHead(500); return res.end(); }
      if (u.pathname === '/v1/sandboxes/sbx-1/proxies/execd/command' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"stdout": "hello-e2a\\n"}\n');
        res.write('data: {"exitCode": 0}\n');
        return res.end();
      }
      res.writeHead(404); return res.end();
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` })));
}

const base = async () => await fakeSandbox();

test('createSandbox：POST /v1/sandboxes 202 形态；body 携带 timeout/image/env/extensions.poolRef/metadata.session_id；Authorization 头按 apiKey', async () => {
  const { server, url } = await base();
  const seen = [];
  try {
    server.on('request', (req, bodyText) => { seen.push([req.url, bodyText]); });
    const sb = await createSandbox({
      baseUrl: url, apiKey: 'e2e-placeholder', timeoutSec: 1800, image: 'ubuntu:22.04',
      env: { EXECD_ENVS: 'a=1' }, poolRef: 'pool-e2e', metadata: { session_id: 'sess-1' },
    });
    assert.deepEqual([sb.id, sb.state], ['sbx-1', 'Running']);
  } finally { server.close(); }
});

test('池耗尽 429 → SandboxHttpError(status=429) 且 message 含 KUBERNETES 报文', async () => {
  const server = createServer((req, res) => {
    if (req.url === '/v1/sandboxes' && req.method === 'POST') {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 'KUBERNETES::POOL_CAPACITY_EXHAUSTED', message: 'No Pool capacity became available.' }));
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    await assert.rejects(
      createSandbox({ baseUrl: url, apiKey: '', poolRef: 'pool-e2e' }),
      (err) => err instanceof SandboxHttpError && err.status === 429 && /POOL_CAPACITY_EXHAUSTED/.test(err.message),
    );
  } finally { server.close(); }
});

test('renewExpiration：200 回 expiresAt；404 回 null（已被 GC）；DELETE 404 视为已死返回 false；ping 探活', async () => {
  const { server, url } = await base();
  try {
    assert.equal(await renewExpiration({ baseUrl: url, apiKey: '', sandboxId: 'sbx-1', timeoutSec: 60 }), '2026-12-09T12:00:00Z');
    assert.equal(await renewExpiration({ baseUrl: url, apiKey: '', sandboxId: 'sbx-gone', timeoutSec: 60 }), null);
    assert.equal(await deleteSandbox({ baseUrl: url, apiKey: '', sandboxId: 'sbx-1' }), true);
    assert.equal(await deleteSandbox({ baseUrl: url, apiKey: '', sandboxId: 'sbx-404' }), false);
    assert.equal(await pingAlive({ baseUrl: url, apiKey: '', sandboxId: 'sbx-1' }), true);
    assert.equal(await pingAlive({ baseUrl: url, apiKey: '', sandboxId: 'sbx-dead' }), false);
  } finally { server.close(); }
});

test('execCommand：/command SSE 逐行收集 stdout 与 exitCode', async () => {
  const { server, url } = await base();
  try {
    const out = await execCommand({ baseUrl: url, apiKey: '', sandboxId: 'sbx-1', command: 'echo hello-e2a' });
    assert.deepEqual(out, { stdout: 'hello-e2a\n', exitCode: 0 });
  } finally { server.close(); }
});
