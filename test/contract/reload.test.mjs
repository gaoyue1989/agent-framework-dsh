/**
 * 热重载（/admin/reload + AGENTS.md 自动变更检测）契约单测。
 * 规范出处：AF AdminReloadController.java / OafReloadService.java / api-reload.spec.ts (RL1-RL3)。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import OafLoaderService, {
  scanConfigFingerprint,
  detectConfigChanges,
  loadPackageSnapshot,
  parseReloadRequest,
  formatReloadResult,
  formatReloadStatus,
} from '../../packages/oaf-loader/lib/index.js';

function createFixtureDir() {
  const dir = mkdtempSync(join(tmpdir(), 'oaf-reload-'));
  mkdirSync(join(dir, 'mcp-configs', 'bench'), { recursive: true });
  mkdirSync(join(dir, 'skills', 'demo-skill'), { recursive: true });
  writeFileSync(join(dir, 'AGENTS.md'), [
    '---',
    'name: "Test Agent"',
    'slug: "acme/test-agent"',
    'version: "1.0.0"',
    'description: "Initial description"',
    'mcpServers:',
    '  - vendor: "bench"',
    '    server: "bench"',
    '    version: "1.0.0"',
    '    configDir: "mcp-configs/bench"',
    '---',
    '',
    'Initial system prompt body.',
  ].join('\n'), 'utf8');
  writeFileSync(join(dir, 'mcp-configs', 'bench', 'config.yaml'), [
    'server: bench',
    'vendor: bench',
    'version: "1.0.0"',
    'connection:',
    '  type: streamableHttp',
    '  url: http://127.0.0.1:18082/mcp',
    'permissions:',
    '  tools:',
    '    bench_echo: allow',
  ].join('\n'), 'utf8');
  writeFileSync(join(dir, 'skills', 'demo-skill', 'SKILL.md'), [
    '---',
    'name: demo-skill',
    'description: Initial skill',
    'version: "1.0.0"',
    '---',
    'Skill content',
  ].join('\n'), 'utf8');
  return dir;
}

function createFakeCtx({ failServers = new Set() } = {}) {
  const sections = new Map();
  const registeredTools = new Map();
  const mountedFibers = [];
  const effects = [];

  const ctx = {
    logger: { warn() {}, info() {}, error() {} },
    reflect: { provide() {} },
    effect(cb) {
      effects.push(cb);
    },
    systemPrompt: {
      section(spec) {
        sections.set(spec.name, spec);
        return () => {
          if (sections.get(spec.name) === spec) sections.delete(spec.name);
        };
      },
    },
    tools: {
      schemas() {
        return [...registeredTools.values()].map((t) => ({ name: t.name, parameters: t.parameters ?? {} }));
      },
      register(def) {
        if (registeredTools.has(def.name)) throw new Error(`duplicate tool: ${def.name}`);
        registeredTools.set(def.name, def);
        return () => { registeredTools.delete(def.name); };
      },
      async execute() { return {}; },
    },
    plugin(_plugin, config) {
      const server = config.serverName;
      const toolName = `mcp__${server}__${server}_echo`;
      const fiberState = { server, config, disposed: false };
      const promise = (async () => {
        if (failServers.has(server)) {
          throw new Error(`connect failed: ${server}`);
        }
        registeredTools.set(toolName, { name: toolName, parameters: {} });
        mountedFibers.push(fiberState);
      })();
      const fiber = {
        then: promise.then.bind(promise),
        catch: promise.catch.bind(promise),
        finally: promise.finally.bind(promise),
        async dispose() {
          fiberState.disposed = true;
          registeredTools.delete(toolName);
        },
      };
      return fiber;
    },
    _sections: sections,
    _registeredTools: registeredTools,
    _mountedFibers: mountedFibers,
  };
  ctx.root = ctx;
  return ctx;
}

test('parseReloadRequest：默认 scope=auto，支持 mcp/agent/auto 与 server，非法 scope 返回 400', () => {
  assert.deepEqual(parseReloadRequest('/admin/reload'), { ok: true, scope: 'auto', server: null });
  assert.deepEqual(parseReloadRequest('/admin/reload?scope=mcp&server=bench'), { ok: true, scope: 'mcp', server: 'bench' });
  assert.deepEqual(parseReloadRequest('/admin/reload?scope=agent'), { ok: true, scope: 'agent', server: null });
  assert.deepEqual(parseReloadRequest('/admin/reload?scope=mcp&server=  '), { ok: true, scope: 'mcp', server: null });
  const bad = parseReloadRequest('/admin/reload?scope=unknown');
  assert.equal(bad.ok, false);
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error, 'invalid scope: unknown (expected auto|mcp|agent)');
});

test('formatReloadStatus / formatReloadResult：响应结构与 AF AdminReloadController 1:1 对齐', () => {
  const status = formatReloadStatus([{ server: 'bench', connected: true, tool_count: 2 }]);
  assert.deepEqual(status, {
    scope: 'status',
    registeredServers: [{ server: 'bench', connected: true, tool_count: 2 }],
  });

  const ok = formatReloadResult({
    scope: 'mcp',
    fingerprintChanged: true,
    agentRebuilt: false,
    mcpServers: [{ server: 'bench', action: 'reloaded', ok: true, tool_count: 2 }],
    error: null,
  });
  assert.deepEqual(ok, {
    scope: 'mcp',
    fingerprint_changed: true,
    agent_rebuilt: false,
    mcp_servers: [{ server: 'bench', action: 'reloaded', ok: true, tool_count: 2 }],
  });
  assert.equal('error' in ok, false);

  const noop = formatReloadResult({
    scope: 'noop',
    fingerprintChanged: false,
    agentRebuilt: false,
    mcpServers: [],
    error: 'fingerprint unchanged',
  });
  assert.deepEqual(noop, {
    scope: 'noop',
    fingerprint_changed: false,
    agent_rebuilt: false,
    mcp_servers: [],
    error: 'fingerprint unchanged',
  });
});

test('scanConfigFingerprint / detectConfigChanges：区分 AGENTS.md、mcp-configs 变更，忽略 skills 目录', () => {
  const dir = createFixtureDir();
  try {
    const fp0 = scanConfigFingerprint(dir);
    const fpSame = scanConfigFingerprint(dir);
    assert.deepEqual(detectConfigChanges(fp0, fpSame), { changed: false, agentsMdChanged: false, mcpChanged: false });

    // 修改 skills 目录不应触发配置指纹变更
    writeFileSync(join(dir, 'skills', 'demo-skill', 'SKILL.md'), '---\nname: demo-skill\ndescription: Updated\n---\nnew\n', 'utf8');
    const fpSkill = scanConfigFingerprint(dir);
    assert.deepEqual(detectConfigChanges(fp0, fpSkill), { changed: false, agentsMdChanged: false, mcpChanged: false });

    // 修改 mcp-configs/bench/config.yaml → 仅 mcpChanged
    writeFileSync(join(dir, 'mcp-configs', 'bench', 'config.yaml'), 'server: bench\nvendor: bench\nversion: "1.0.1"\nconnection:\n  type: streamableHttp\n  url: http://127.0.0.1:18082/mcp\n# marker\n', 'utf8');
    const fpMcp = scanConfigFingerprint(dir);
    assert.deepEqual(detectConfigChanges(fp0, fpMcp), { changed: true, agentsMdChanged: false, mcpChanged: true });

    // 修改 AGENTS.md → agentsMdChanged
    writeFileSync(join(dir, 'AGENTS.md'), '---\nname: "Updated"\n---\nNew body\n', 'utf8');
    const fpAgents = scanConfigFingerprint(dir);
    assert.equal(detectConfigChanges(fpMcp, fpAgents).agentsMdChanged, true);
    assert.equal(detectConfigChanges(fpMcp, fpAgents).changed, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadPackageSnapshot：非法 YAML frontmatter 或缺失 AGENTS.md 抛出异常', () => {
  const dir = createFixtureDir();
  try {
    const snap = loadPackageSnapshot(dir);
    assert.equal(snap.agentName, 'Test Agent');
    assert.equal(snap.slug, 'acme/test-agent');
    assert.equal(snap.skills.length, 1);
    assert.equal(snap.mcpEntries.length, 1);

    writeFileSync(join(dir, 'AGENTS.md'), '---\nname: [broken\n---\nbody\n', 'utf8');
    assert.throws(() => loadPackageSnapshot(dir));

    rmSync(join(dir, 'AGENTS.md'));
    assert.throws(() => loadPackageSnapshot(dir), /AGENTS\.md not found/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('OafLoaderService 热重载：状态查询、单 MCP 原地重载、auto 分流、整包重建、非法配置回滚与自动刷新', async () => {
  const dir = createFixtureDir();
  const ctx = createFakeCtx();
  try {
    const loader = new OafLoaderService(ctx, { configDir: dir, mcpRequired: false });
    await loader.initForTest();

    // RL1: 状态查询
    const status = loader.registeredServerStatus();
    assert.equal(status.length, 1);
    assert.deepEqual(status[0], { server: 'bench', connected: true, tool_count: 1 });

    // RL1: 单 server 原地重载
    const mcpRes = await loader.reloadMcpServer('bench');
    assert.equal(mcpRes.scope, 'mcp');
    assert.equal(mcpRes.fingerprintChanged, true);
    assert.equal(mcpRes.agentRebuilt, false);
    assert.deepEqual(mcpRes.mcpServers, [{ server: 'bench', action: 'reloaded', ok: true, tool_count: 1 }]);
    assert.equal(ctx._mountedFibers[0].disposed, true, '旧 MCP fiber 必须被释放');
    assert.equal(ctx._mountedFibers.length, 2, '新 MCP fiber 已挂载');

    // 未声明 server 返回 not-declared
    const notDecl = await loader.reloadMcpServer('unknown-srv');
    assert.equal(notDecl.mcpServers[0].action, 'not-declared');
    assert.equal(notDecl.mcpServers[0].ok, false);
    assert.match(notDecl.error, /not declared/);

    // 无变更时 auto 返回 noop
    const noopRes = await loader.reloadDebounced();
    assert.equal(noopRes.scope, 'noop');
    assert.equal(noopRes.fingerprintChanged, false);

    // RL2: 仅 MCP 配置变更 → auto 分流到 mcp
    writeFileSync(join(dir, 'mcp-configs', 'bench', 'config.yaml'), [
      'server: bench',
      'vendor: bench',
      'version: "1.0.0"',
      'connection:',
      '  type: streamableHttp',
      '  url: http://127.0.0.1:18082/mcp',
      '# RL2_MARKER',
    ].join('\n'), 'utf8');
    const autoMcp = await loader.reloadDebounced();
    assert.equal(autoMcp.scope, 'mcp');
    assert.equal(autoMcp.fingerprintChanged, true);
    assert.equal(autoMcp.agentRebuilt, false);
    assert.equal(autoMcp.mcpServers.some((s) => s.server === 'bench' && s.ok === true), true);

    // RL3: AGENTS.md + skills 变更 → auto 分流到 agent 整包重建
    writeFileSync(join(dir, 'AGENTS.md'), [
      '---',
      'name: "Reloaded Agent"',
      'slug: "acme/test-agent"',
      'version: "2.0.0"',
      'description: "Reloaded desc MARKER_1"',
      'mcpServers:',
      '  - vendor: "bench"',
      '    server: "bench"',
      '    version: "1.0.0"',
      '    configDir: "mcp-configs/bench"',
      '---',
      '',
      'Updated prompt MARKER_1',
    ].join('\n'), 'utf8');
    writeFileSync(join(dir, 'skills', 'demo-skill', 'SKILL.md'), '---\nname: demo-skill\ndescription: Updated skill\n---\nNew\n', 'utf8');

    const autoAgent = await loader.reloadDebounced();
    assert.equal(autoAgent.scope, 'agent');
    assert.equal(autoAgent.fingerprintChanged, true);
    assert.equal(autoAgent.agentRebuilt, true);
    assert.equal(loader.agentName, 'Reloaded Agent');
    assert.equal(loader.frontmatter.description, 'Reloaded desc MARKER_1');
    assert.equal(loader.promptText, 'Updated prompt MARKER_1');
    assert.equal(ctx._sections.get('oaf-agent-prompt')?.text, 'Updated prompt MARKER_1');
    assert.equal(loader.skills[0].description, 'Updated skill');

    // RL3: 非法配置 → 抛错且旧配置完整保留
    writeFileSync(join(dir, 'AGENTS.md'), '---\nname: [broken\n---\nbody\n', 'utf8');
    await assert.rejects(() => loader.reloadAgent());
    assert.equal(loader.agentName, 'Reloaded Agent');
    assert.equal(loader.promptText, 'Updated prompt MARKER_1');
    assert.equal(ctx._sections.get('oaf-agent-prompt')?.text, 'Updated prompt MARKER_1');

    // AGENTS.md 自动变更检测（checkAutoRefresh）
    writeFileSync(join(dir, 'AGENTS.md'), [
      '---',
      'name: "AutoRefreshed Agent"',
      'slug: "acme/test-agent"',
      'description: "Auto refreshed"',
      'mcpServers:',
      '  - vendor: "bench"',
      '    server: "bench"',
      '    version: "1.0.0"',
      '    configDir: "mcp-configs/bench"',
      '---',
      '',
      'Auto-refreshed prompt body',
    ].join('\n'), 'utf8');
    const autoRefreshed = await loader.checkAutoRefresh();
    assert.equal(autoRefreshed.scope, 'agent');
    assert.equal(autoRefreshed.agentRebuilt, true);
    assert.equal(loader.agentName, 'AutoRefreshed Agent');
    assert.equal(loader.promptText, 'Auto-refreshed prompt body');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('OafLoaderService 并发防抖与 HTTP /admin/reload 响应契约（400/500/200）', async () => {
  const dir = createFixtureDir();
  const ctx = createFakeCtx();
  try {
    const loader = new OafLoaderService(ctx, { configDir: dir, mcpRequired: false });
    await loader.initForTest();

    // 并发防抖：_reloading 为 true 时直接返回 noop("reload in progress")
    loader._reloading = true;
    const busy = await loader.reloadDebounced();
    loader._reloading = false;
    assert.equal(busy.scope, 'noop');
    assert.equal(busy.fingerprintChanged, false);
    assert.equal(busy.error, 'reload in progress');

    // 验证 OafServerService.handleAdminReload 的 HTTP 状态码与错误信封
    const { default: OafServerService } = await import('../../packages/oaf-server/lib/index.js');
    const fakeServer = Object.create(OafServerService.prototype);
    fakeServer.ctx = { oafLoader: loader, oafTools: { memoryAgentName: 'old' } };
    fakeServer.config = { agentName: 'fallback' };
    const callHandler = async (method, url) => {
      const res = { code: null, headers: null, body: null };
      res.writeHead = (c, h) => { res.code = c; res.headers = h; };
      res.end = (b) => { res.body = b; };
      await fakeServer.handleAdminReload({ method, url }, res);
      return { status: res.code, json: JSON.parse(res.body) };
    };

    const st = await callHandler('GET', '/admin/reload');
    assert.equal(st.status, 200);
    assert.equal(st.json.scope, 'status');
    assert.equal(st.json.registeredServers[0].server, 'bench');

    const bad = await callHandler('POST', '/admin/reload?scope=unknown');
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /invalid scope/);

    writeFileSync(join(dir, 'AGENTS.md'), '---\nname: [broken\n---\nbody\n', 'utf8');
    const origErr = console.error;
    console.error = () => {};
    let failRes;
    try {
      failRes = await callHandler('POST', '/admin/reload?scope=agent');
    } finally {
      console.error = origErr;
    }
    assert.equal(failRes.status, 500);
    assert.equal(failRes.json.scope, 'agent');
    assert.ok(failRes.json.error);
    assert.equal(failRes.json.note, 'old configuration remains active');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
