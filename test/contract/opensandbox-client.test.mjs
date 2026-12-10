/**
 * OpenSandbox 客户端契约——对接 e2e mock `sandbox-server.mjs`（上游 OpenSandbox HTTP 面同构）：
 * create 202 形态 / endpoints 发现 + /proxy/{port} 数据面前缀 / /command NDJSON 事件流
 * （stdout/stderr/execution_complete/error）/ files upload（multipart metadata+file）与
 * download?path= / info 多 path / renew-expiration / DELETE 404 / ping 探活。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import {
  createSandbox, deleteSandbox, execCommand, pingAlive, renewExpiration,
  resolveProxyBase, uploadFile, downloadFile, fileInfo, SandboxHttpError,
} from '../../packages/oaf-tools/lib/opensandbox-client.js';

/** 假 OpenSandbox：按 mock sandbox-server.mjs 的路由形状回包，记录请求。 */
function fakeSandbox({ sandboxRoot = {} } = {}) {
  const calls = [];
  let serverPort = 0;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      calls.push({ method: req.method, path: u.pathname, query: Object.fromEntries(u.searchParams), body });
      const p = u.pathname;
      if (p === '/v1/sandboxes' && req.method === 'POST') {
        res.writeHead(202, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ id: 'sbx-1', status: { state: 'Running', reason: 'CONTAINER_RUNNING' } }));
      }
      // 数据面：/v1/sandboxes/{id}/proxy/44772/*（录制件形态：server 代理路径，端口不变）
      const mProxy = /^\/v1\/sandboxes\/([^/]+)\/proxy\/44772(\/.*)$/.exec(p);
      if (mProxy) {
        const route = mProxy[2];
        if (route === '/ping') { res.writeHead(200); return res.end(); }
        if (route === '/command' && req.method === 'POST') {
          const cmd = String(JSON.parse(body).command ?? '');
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(`${JSON.stringify({ type: 'init', text: 'exec-1' })}\n`);
          res.write(`${JSON.stringify({ type: 'ping', text: 'pong' })}\n`);
          if (cmd.includes('fail-e2a')) {
            res.write(`${JSON.stringify({ type: 'stderr', text: 'ls: cannot access fail-e2a' })}\n`);
            res.write(`${JSON.stringify({ type: 'error', error: { ename: 'CommandExecError', evalue: '2', traceback: ['exit status 2'] } })}\n`);
          } else {
            res.write(`${JSON.stringify({ type: 'stdout', text: 'hello-e2a' })}\n`);
            res.write(`${JSON.stringify({ type: 'execution_complete', execution_time: 1 })}\n`);
          }
          return res.end();
        }
        if (route === '/files/upload' && req.method === 'POST') {
          // mock parseMultipart 同款：按 boundary 切 part，取 name 对应段
          const bm = /boundary=(?:"([^"]+)"|([^;]+))/.exec(req.headers['content-type'] ?? '');
          const boundary = `--${bm?.[1] ?? bm?.[2] ?? ''}`;
          const parts = body.split(boundary).filter((seg) => seg.includes('name="'));
          const partOf = (name) => {
            const seg = parts.find((s) => s.includes(`name="${name}"`));
            if (seg == null) return null;
            const headEnd = seg.indexOf('\r\n\r\n');
            let payload2 = seg.slice(headEnd + 4);
            if (payload2.endsWith('\r\n')) payload2 = payload2.slice(0, -2);
            return payload2;
          };
          sandboxRoot.uploadMeta = JSON.parse(partOf('metadata'));
          sandboxRoot.uploadBytes = partOf('file') ?? '';
          res.writeHead(200);
          return res.end();
        }
        if (route === '/files/download' && req.method === 'GET') {
          if (u.searchParams.get('path') === '/workspace/missing.txt') { res.writeHead(404); return res.end(); }
          res.writeHead(200, { 'content-type': 'application/octet-stream' });
          return res.end('file-bytes-e2a');
        }
        if (route === '/files/info' && req.method === 'GET') {
          const out = {};
          for (const rp of u.searchParams.getAll('path')) {
            if (rp === '/workspace/a.md') out[rp] = { path: rp, size: 3, type: 'file' };
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify(out));
        }
      }
      const mEp = /^\/v1\/sandboxes\/([^/]+)\/endpoints\/44772$/.exec(p);
      if (mEp) {
        // 对齐录制件形态：endpoint = host:port + 代理路径（无 scheme）
        return res.end(JSON.stringify({ endpoint: `127.0.0.1:${serverPort}/v1/sandboxes/${mEp[1]}/proxy/44772` }));
      }
      if (p === '/v1/sandboxes/sbx-1/renew-expiration' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ expiresAt: '2026-12-09T12:00:00Z' }));
      }
      if (p === '/v1/sandboxes/sbx-gone/renew-expiration' && req.method === 'POST') {
        res.writeHead(404); return res.end();
      }
      if (p === '/v1/sandboxes/sbx-1/' && req.method === 'DELETE') { res.writeHead(204); return res.end(); }
      res.writeHead(404); return res.end();
    });
  });
  beforeListen(server, (port) => { serverPort = port; });
  return { server, calls, url: () => `http://127.0.0.1:${serverPort}`, clientUrl: () => `http://127.0.0.1:${serverPort}` };
}

function beforeListen(server, onPort) {
  server.listen(0, '127.0.0.1', () => onPort(server.address().port));
}

const ready = (server) => new Promise((resolve) => {
  if (server.listening) return resolve();
  server.once('listening', resolve);
});

test('createSandbox：POST /v1/sandboxes 202 形态（id+status.state）；池耗尽 429 → SandboxHttpError', async () => {
  const { server, url } = fakeSandbox();
  await ready(server);
  try {
    const sb = await createSandbox({ baseUrl: url(), apiKey: 'e2e-placeholder', timeoutSec: 60, poolRef: 'pool-e2e', metadata: { session_id: 'sess-1' } });
    assert.equal(sb.id, 'sbx-1');
    assert.equal(sb.state, 'Running');
  } finally { server.close(); }
});

test('数据面走 endpoints 发现：resolveProxyBase → /v1/sandboxes/{id}/proxy/44772 前缀（无 scheme 补 http）', async () => {
  const { server, url } = fakeSandbox();
  await ready(server);
  try {
    const base = await resolveProxyBase({ baseUrl: url(), apiKey: '', sandboxId: 'sbx-1' });
    const port = new URL(url()).port;
    assert.equal(base, `http://127.0.0.1:${port}/v1/sandboxes/sbx-1/proxy/44772`);
  } finally { server.close(); }
});

test('execCommand：/command NDJSON 事件流 → stdout 收集 + execution_complete→exitCode 0；error 事件 → exitCode=evalue + traceback 入 stderr', async () => {
  const { server, url } = fakeSandbox();
  await ready(server);
  try {
    const ok = await execCommand({ baseUrl: url(), apiKey: '', sandboxId: 'sbx-1', command: 'echo hello-e2a' });
    assert.deepEqual([ok.exitCode, ok.stdout.trim()], [0, 'hello-e2a']);
    const bad = await execCommand({ baseUrl: url(), apiKey: '', sandboxId: 'sbx-1', command: 'ls fail-e2a' });
    assert.equal(bad.exitCode, 2);
    assert.ok(bad.stderr.includes('fail-e2a'));
  } finally { server.close(); }
});

test('files：upload multipart 携带 metadata{path}+字节；download?path= 404→null；info 多 path', async () => {
  const root = {};
  const { server, url } = fakeSandbox({ sandboxRoot: root });
  await ready(server);
  try {
    await uploadFile({ baseUrl: url(), apiKey: '', sandboxId: 'sbx-1', path: '/workspace/a.md', bytes: Buffer.from('abc') });
    assert.deepEqual(root.uploadMeta, { path: '/workspace/a.md' });
    assert.equal(root.uploadBytes, 'abc');
    const buf = await downloadFile({ baseUrl: url(), apiKey: '', sandboxId: 'sbx-1', path: '/workspace/a.md' });
    assert.equal(buf.toString(), 'file-bytes-e2a');
    assert.equal(await downloadFile({ baseUrl: url(), apiKey: '', sandboxId: 'sbx-1', path: '/workspace/missing.txt' }), null);
    const info = await fileInfo({ baseUrl: url(), apiKey: '', sandboxId: 'sbx-1', paths: ['/workspace/a.md', '/workspace/nope'] });
    assert.equal(info['/workspace/a.md'].size, 3);
    assert.ok(!('/workspace/nope' in info));
  } finally { server.close(); }
});

test('renewExpiration：200 回 expiresAt；404 回 null；DELETE 204→true 404→false；ping 探活经代理前缀', async () => {
  const { server, url } = fakeSandbox();
  await ready(server);
  try {
    assert.equal(await renewExpiration({ baseUrl: url(), apiKey: '', sandboxId: 'sbx-1', timeoutSec: 60 }), '2026-12-09T12:00:00Z');
    assert.equal(await renewExpiration({ baseUrl: url(), apiKey: '', sandboxId: 'sbx-gone', timeoutSec: 60 }), null);
    assert.equal(await deleteSandbox({ baseUrl: url(), apiKey: '', sandboxId: 'sbx-1' }), true);
    assert.equal(await deleteSandbox({ baseUrl: url(), apiKey: '', sandboxId: 'sbx-404' }), false);
    assert.equal(await pingAlive({ baseUrl: url(), apiKey: '', sandboxId: 'sbx-1' }), true);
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
  server.listen(0, '127.0.0.1');
  await ready(server);
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    await assert.rejects(
      createSandbox({ baseUrl: url, apiKey: '', poolRef: 'pool-e2e' }),
      (err) => err instanceof SandboxHttpError && err.status === 429 && /POOL_CAPACITY_EXHAUSTED/.test(err.message),
    );
  } finally { server.close(); }
});
