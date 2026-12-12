import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  OpenVikingClient,
  deriveVikingUserKey,
  parseOpenVikingConfig,
} from '../lib/openviking-client.js';

function startMockServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try {
        json = rawBody ? JSON.parse(rawBody) : null;
      } catch {
        json = null;
      }
      await handler(req, res, json, rawBody);
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise(r => server.close(() => r())),
      });
    });
  });
}

test('parseOpenVikingConfig: defaults match AgentScope application.yml', () => {
  const cfg = parseOpenVikingConfig({});
  assert.equal(cfg.provider, 'local');
  assert.equal(cfg.url, '');
  assert.equal(cfg.account, '');
  assert.equal(cfg.adminKey, '');
  assert.equal(cfg.userSeed, '');
  assert.equal(cfg.sessionCommit, false);
  assert.equal(cfg.mcpSharedContext, false);
  assert.equal(cfg.searchTimeoutMs, 2000);
  assert.equal(cfg.injectCacheTtlSeconds, 300);
});

test('parseOpenVikingConfig: parses all env overrides and trims trailing slash', () => {
  const cfg = parseOpenVikingConfig({
    AGENT_MEMORY_PROVIDER: 'openviking',
    OPENVIKING_URL: 'http://ovk.internal:8080///',
    OPENVIKING_ACCOUNT: 'tenant-a',
    OVK_ADMIN_KEY: 'adm-secret',
    OVK_USER_SEED: 'seed-123',
    OVK_SESSION_COMMIT: 'true',
    OVK_MCP_SHARED_CONTEXT: '1',
    OVK_SEARCH_TIMEOUT_MS: '1500',
    OVK_INJECT_CACHE_TTL_SECONDS: '120',
  });
  assert.equal(cfg.provider, 'openviking');
  assert.equal(cfg.url, 'http://ovk.internal:8080');
  assert.equal(cfg.account, 'tenant-a');
  assert.equal(cfg.adminKey, 'adm-secret');
  assert.equal(cfg.userSeed, 'seed-123');
  assert.equal(cfg.sessionCommit, true);
  assert.equal(cfg.mcpSharedContext, true);
  assert.equal(cfg.searchTimeoutMs, 1500);
  assert.equal(cfg.injectCacheTtlSeconds, 120);
});

test('OpenVikingClient.isEnabled: requires provider=openviking and non-empty url', () => {
  assert.equal(new OpenVikingClient(parseOpenVikingConfig({})).isEnabled(), false);
  assert.equal(new OpenVikingClient(parseOpenVikingConfig({ AGENT_MEMORY_PROVIDER: 'openviking' })).isEnabled(), false);
  assert.equal(new OpenVikingClient(parseOpenVikingConfig({
    AGENT_MEMORY_PROVIDER: 'local',
    OPENVIKING_URL: 'http://127.0.0.1:9999',
  })).isEnabled(), false);
  assert.equal(new OpenVikingClient(parseOpenVikingConfig({
    AGENT_MEMORY_PROVIDER: 'openviking',
    OPENVIKING_URL: 'http://127.0.0.1:9999',
  })).isEnabled(), true);
});

test('deriveVikingUserKey: deterministic 3-segment base64url key', () => {
  const key = deriveVikingUserKey('acct1', 'alice', 'seed1');
  const parts = key.split('.');
  assert.equal(parts.length, 3);
  assert.equal(Buffer.from(parts[0], 'base64url').toString('utf8'), 'acct1');
  assert.equal(Buffer.from(parts[1], 'base64url').toString('utf8'), 'alice');
  assert.equal(Buffer.from(parts[2], 'base64url').toString('utf8').length, 64);
  assert.equal(key, deriveVikingUserKey('acct1', 'alice', 'seed1'));
});

test('OpenVikingClient.search: returns results, caches per user/query with TTL, and respects expiry', async () => {
  let calls = 0;
  let lastHeaders = null;
  const srv = await startMockServer((req, res, body) => {
    calls += 1;
    lastHeaders = req.headers;
    assert.equal(req.url, '/api/v1/search/search');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status: 'ok',
      result: {
        entries: [{ id: `m-${calls}`, text: `hit for ${body.query}` }],
      },
    }));
  });

  try {
    let clock = 1000;
    const cfg = parseOpenVikingConfig({
      AGENT_MEMORY_PROVIDER: 'openviking',
      OPENVIKING_URL: srv.url,
      OPENVIKING_ACCOUNT: 'acct',
      OVK_USER_SEED: 'seed',
      OVK_INJECT_CACHE_TTL_SECONDS: '60',
    });
    const client = new OpenVikingClient(cfg, { now: () => clock });

    const r1 = await client.search('project alpha', { userId: 'u1', limit: 3 });
    assert.equal(r1.length, 1);
    assert.equal(r1[0].id, 'm-1');
    assert.equal(lastHeaders['x-api-key'], deriveVikingUserKey('acct', 'u1', 'seed'));
    assert.equal(calls, 1);

    // Same user & query within TTL -> cache hit
    clock += 30_000;
    const r2 = await client.search('project alpha', { userId: 'u1', limit: 3 });
    assert.equal(r2[0].id, 'm-1');
    assert.equal(calls, 1);

    // Different user -> cache miss
    const r3 = await client.search('project alpha', { userId: 'u2', limit: 3 });
    assert.equal(r3[0].id, 'm-2');
    assert.equal(calls, 2);

    // After TTL expires -> cache miss
    clock += 40_000;
    const r4 = await client.search('project alpha', { userId: 'u1', limit: 3 });
    assert.equal(r4[0].id, 'm-3');
    assert.equal(calls, 3);
  } finally {
    await srv.close();
  }
});

test('OpenVikingClient.search: fail-soft on timeout, HTTP 500, and stats.retrieval_error', async () => {
  let mode = 'slow';
  const srv = await startMockServer(async (_req, res) => {
    if (mode === 'slow') {
      await new Promise(r => setTimeout(r, 300));
      if (!res.writableEnded) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', result: { entries: [{ id: 'late' }] } }));
      }
      return;
    }
    if (mode === 'error') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'boom' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status: 'ok',
      result: { entries: [], stats: { retrieval_error: 'embedding 429' } },
    }));
  });

  try {
    const cfg = parseOpenVikingConfig({
      AGENT_MEMORY_PROVIDER: 'openviking',
      OPENVIKING_URL: srv.url,
      OVK_SEARCH_TIMEOUT_MS: '60',
      OVK_INJECT_CACHE_TTL_SECONDS: '300',
    });
    const client = new OpenVikingClient(cfg);

    // Timeout -> returns []
    assert.deepEqual(await client.search('slow-q', { userId: 'u1' }), []);

    // HTTP 500 -> returns []
    mode = 'error';
    assert.deepEqual(await client.search('err-q', { userId: 'u1' }), []);

    // stats.retrieval_error -> returns []
    mode = 'retrieval_error';
    assert.deepEqual(await client.search('reterr-q', { userId: 'u1' }), []);
  } finally {
    await srv.close();
  }
});

test('OpenVikingClient.commitSession & getSharedContext: gated by flags and fail-soft', async () => {
  const requests = [];
  const srv = await startMockServer((req, res, body) => {
    requests.push({ url: req.url, body });
    if (req.url === '/api/v1/sessions/sess-1/commit') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', committed: body.messages.length }));
      return;
    }
    if (req.url === '/api/v1/search/shared') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        status: 'ok',
        result: { contexts: [{ source: 'mcp', content: 'shared rule 1' }] },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    // Disabled flags -> skipped without HTTP calls
    const disabledClient = new OpenVikingClient(parseOpenVikingConfig({
      AGENT_MEMORY_PROVIDER: 'openviking',
      OPENVIKING_URL: srv.url,
      OVK_SESSION_COMMIT: 'false',
      OVK_MCP_SHARED_CONTEXT: 'false',
    }));
    const skipCommit = await disabledClient.commitSession('sess-1', {
      userId: 'u1',
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(skipCommit.skipped, true);
    assert.deepEqual(await disabledClient.getSharedContext('rules', { userId: 'u1' }), []);
    assert.equal(requests.length, 0);

    // Enabled flags -> performs HTTP calls
    const enabledClient = new OpenVikingClient(parseOpenVikingConfig({
      AGENT_MEMORY_PROVIDER: 'openviking',
      OPENVIKING_URL: srv.url,
      OVK_ADMIN_KEY: 'adm-k',
      OVK_SESSION_COMMIT: 'true',
      OVK_MCP_SHARED_CONTEXT: 'true',
    }));
    const commitRes = await enabledClient.commitSession('sess-1', {
      userId: 'u1',
      messages: [
        { role: 'user', content: 'remember my timezone is UTC+8' },
        { role: 'assistant', content: 'Noted.' },
      ],
    });
    assert.equal(commitRes.ok, true);
    assert.equal(commitRes.data.committed, 2);

    const shared = await enabledClient.getSharedContext('deploy rules', { userId: 'u1' });
    assert.equal(shared.length, 1);
    assert.equal(shared[0].content, 'shared rule 1');
    assert.equal(requests.length, 2);
  } finally {
    await srv.close();
  }
});
