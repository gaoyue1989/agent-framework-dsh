/**
 * Bug #6 回归测试：streamableHttp MCP 启动连接（兼容省略 id 的 server/discover -32601 回包）
 * 与启动超时保护（mcpStartupTimeoutMs）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import OafLoaderService from '../lib/index.js';
import { normalizeDiscoverErrorResponse } from '../lib/mcp-fetch-compat.js';

/** 启动与 e2e/mock-mcp-server.py 行为一致的本地 Mock MCP Server（streamableHttp）。 */
async function startMockMcpServer({ serverName, toolName, paramName = 'params', omitErrorId = true }) {
  const calls = [];
  const server = createServer((req, res) => {
    if (req.method === 'GET') {
      if (req.url === '/health') {
        const body = JSON.stringify({ ok: true, server: serverName });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
        res.end(body);
        return;
      }
      const sse = 'data: {"jsonrpc":"2.0","result":{},"id":null}\n\n';
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Content-Length': Buffer.byteLength(sse),
      });
      res.end(sse);
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const send = (obj, status = 200) => {
        const body = JSON.stringify(obj);
        res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
        res.end(body);
      };
      let msg;
      try {
        msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        send({ jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' } });
        return;
      }
      const { method, id: mid, params = {} } = msg;
      if (method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id: mid,
          result: {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: serverName, version: '0.1.0' },
          },
        });
      } else if (method === 'notifications/initialized') {
        send({});
      } else if (method === 'ping') {
        send({ jsonrpc: '2.0', id: mid, result: {} });
      } else if (method === 'tools/list') {
        send({
          jsonrpc: '2.0',
          id: mid,
          result: {
            tools: [{
              name: toolName,
              description: `Mock tool ${serverName}/${toolName}`,
              inputSchema: {
                type: 'object',
                properties: { [paramName]: { type: 'string' } },
              },
            }],
          },
        });
      } else if (method === 'tools/call') {
        const name = String(params?.name ?? '');
        const args = params?.arguments ?? {};
        if (name !== toolName) {
          send({ jsonrpc: '2.0', id: mid, error: { code: -32602, message: `Unknown tool: ${name}` } });
          return;
        }
        calls.push(args);
        send({
          jsonrpc: '2.0',
          id: mid,
          result: {
            content: [{ type: 'text', text: `${toolName}@${serverName} executed with ${JSON.stringify(args)}` }],
            isError: false,
          },
        });
      } else {
        // 复现 mock-mcp-server.py：对未知方法（如 server/discover）返回 -32601 且省略 id
        const errResp = { jsonrpc: '2.0', error: { code: -32601, message: 'Method not found' } };
        if (!omitErrorId) errResp.id = mid;
        send(errResp);
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function createCordisCtx() {
  const ctx = new Context();
  const tools = new Map();
  const sections = [];
  const logs = { info: [], warn: [], error: [] };

  ctx.provide('tools', {
    register(def) {
      if (tools.has(def.name)) throw new Error(`duplicate tool: ${def.name}`);
      tools.set(def.name, def);
      return () => { tools.delete(def.name); };
    },
    schemas() {
      return [...tools.values()].map((t) => ({ name: t.name, parameters: t.parameters ?? {} }));
    },
    async execute(call) {
      const def = tools.get(call.name);
      if (!def) throw new Error(`unknown tool: ${call.name}`);
      return def.execute(call.arguments ?? {}, { signal: call.signal ?? new AbortController().signal });
    },
  });
  ctx.provide('systemPrompt', {
    getSectionOrder() { return 10; },
    section(spec) {
      sections.push(spec);
      return () => {
        const idx = sections.indexOf(spec);
        if (idx >= 0) sections.splice(idx, 1);
      };
    },
  });
  if (ctx.logger) {
    ctx.logger.info = (m) => logs.info.push(String(m));
    ctx.logger.warn = (m) => logs.warn.push(String(m));
    ctx.logger.error = (m) => logs.error.push(String(m));
  }
  return { ctx, tools, logs };
}

test('normalizeDiscoverErrorResponse：补齐缺失或 null 的 id，保留正常响应与 SSE 流', async () => {
  const missingId = new Response(JSON.stringify({ jsonrpc: '2.0', error: { code: -32601, message: 'Method not found' } }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
  const fixed1 = await normalizeDiscoverErrorResponse(missingId, 'server-discover-probe-1');
  assert.deepEqual(await fixed1.json(), {
    jsonrpc: '2.0',
    id: 'server-discover-probe-1',
    error: { code: -32601, message: 'Method not found' },
  });

  const nullId = new Response(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32601, message: 'Method not found' } }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
  const fixed2 = await normalizeDiscoverErrorResponse(nullId, 'server-discover-probe-2');
  assert.equal((await fixed2.json()).id, 'server-discover-probe-2');

  const okResp = new Response(JSON.stringify({ jsonrpc: '2.0', id: 'server-discover-probe-3', result: { supportedVersions: ['2026-07-28'] } }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
  const fixed3 = await normalizeDiscoverErrorResponse(okResp, 'server-discover-probe-3');
  assert.deepEqual((await fixed3.json()).result, { supportedVersions: ['2026-07-28'] });

  const sseResp = new Response('data: {}\n\n', {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
  const untouched = await normalizeDiscoverErrorResponse(sseResp, 'server-discover-probe-4');
  assert.equal(untouched, sseResp);
});

test('OafLoaderService streamableHttp：连接省略 id 的 mock MCP（tools-a / tools-b）快速发现并执行工具', async () => {
  const mockA = await startMockMcpServer({ serverName: 'tools-a', toolName: 'query', paramName: 'params', omitErrorId: true });
  const mockB = await startMockMcpServer({ serverName: 'tools-b', toolName: 'search', paramName: 'keyword', omitErrorId: true });
  const dir = mkdtempSync(join(tmpdir(), 'oaf-streamable-http-'));

  try {
    mkdirSync(join(dir, 'mcp-configs', 'tools-a'), { recursive: true });
    mkdirSync(join(dir, 'mcp-configs', 'tools-b'), { recursive: true });
    writeFileSync(join(dir, 'AGENTS.md'), [
      '---',
      'name: "Session Tools Test"',
      'slug: "e2e/session-tools"',
      'mcpServers:',
      '  - vendor: local',
      '    server: tools-a',
      '    version: "1.0.0"',
      '    configDir: mcp-configs/tools-a',
      '  - vendor: local',
      '    server: tools-b',
      '    version: "1.0.0"',
      '    configDir: mcp-configs/tools-b',
      '---',
      'Test agent prompt.',
    ].join('\n'), 'utf8');
    writeFileSync(join(dir, 'mcp-configs', 'tools-a', 'config.yaml'), [
      'vendor: "local"',
      'server: "tools-a"',
      'version: "1.0.0"',
      'connection:',
      '  type: "streamableHttp"',
      `  url: "${mockA.url}"`,
    ].join('\n'), 'utf8');
    writeFileSync(join(dir, 'mcp-configs', 'tools-b', 'config.yaml'), [
      'vendor: "local"',
      'server: "tools-b"',
      'version: "1.0.0"',
      'connection:',
      '  type: "streamableHttp"',
      `  url: "${mockB.url}"`,
    ].join('\n'), 'utf8');

    const { ctx, tools } = createCordisCtx();
    const svc = new OafLoaderService(ctx, { configDir: dir, mcpRequired: false, mcpStartupTimeoutMs: 5000 });

    const t0 = Date.now();
    await svc.initForTest();
    const elapsedMs = Date.now() - t0;

    assert.ok(elapsedMs < 3000, `expected fast startup (<3000ms), got ${elapsedMs}ms`);
    assert.deepEqual(svc.mcpServers, ['tools-a', 'tools-b']);
    assert.ok(tools.has('mcp__tools-a__query'), 'mcp__tools-a__query should be registered');
    assert.ok(tools.has('mcp__tools-b__search'), 'mcp__tools-b__search should be registered');

    const aliasStats = svc.registerRawAliases();
    assert.equal(aliasStats.registered, 2);
    assert.ok(tools.has('query'));
    assert.ok(tools.has('search'));

    const queryResult = await tools.get('mcp__tools-a__query').execute(
      { params: 'ping-123' },
      { signal: new AbortController().signal },
    );
    assert.match(queryResult.content[0].text, /query@tools-a executed with \{"params":"ping-123"\}/);
    assert.equal(mockA.calls.length, 1);

    const searchResult = await tools.get('mcp__tools-b__search').execute(
      { keyword: 'hello' },
      { signal: new AbortController().signal },
    );
    assert.match(searchResult.content[0].text, /search@tools-b executed with \{"keyword":"hello"\}/);
    assert.equal(mockB.calls.length, 1);

    await svc._disposeMcpServer('tools-a');
    await svc._disposeMcpServer('tools-b');
  } finally {
    await mockA.close();
    await mockB.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('OafLoaderService 启动超时保护：挂起的远端 MCP 触发 fail-soft 跳过，不阻塞服务启动', async () => {
  const openSockets = new Set();
  const hungServer = createServer((_req, _res) => {
    // 故意永不回包，模拟黑洞/卡死的远端 MCP
  });
  hungServer.on('connection', (sock) => {
    openSockets.add(sock);
    sock.on('close', () => openSockets.delete(sock));
  });
  await new Promise((resolve) => hungServer.listen(0, '127.0.0.1', resolve));
  const { port } = hungServer.address();
  const dir = mkdtempSync(join(tmpdir(), 'oaf-mcp-timeout-'));

  try {
    mkdirSync(join(dir, 'mcp-configs', 'hung'), { recursive: true });
    writeFileSync(join(dir, 'AGENTS.md'), [
      '---',
      'name: "Timeout Test"',
      'mcpServers:',
      '  - vendor: local',
      '    server: hung',
      '    version: "1.0.0"',
      '    configDir: mcp-configs/hung',
      '---',
      'Prompt.',
    ].join('\n'), 'utf8');
    writeFileSync(join(dir, 'mcp-configs', 'hung', 'config.yaml'), [
      'vendor: "local"',
      'server: "hung"',
      'connection:',
      '  type: "streamableHttp"',
      `  url: "http://127.0.0.1:${port}"`,
    ].join('\n'), 'utf8');

    const { ctx, logs } = createCordisCtx();
    const svc = new OafLoaderService(ctx, { configDir: dir, mcpRequired: false, mcpStartupTimeoutMs: 250 });

    const t0 = Date.now();
    await svc.initForTest();
    const elapsedMs = Date.now() - t0;

    assert.ok(elapsedMs < 2000, `expected timeout safeguard (<2000ms), got ${elapsedMs}ms`);
    assert.deepEqual(svc.mcpServers, []);
    assert.ok(logs.warn.some((w) => w.includes('启动连接超时')), `expected timeout warning, got: ${JSON.stringify(logs.warn)}`);
  } finally {
    for (const sock of openSockets) sock.destroy();
    await new Promise((resolve) => hungServer.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
