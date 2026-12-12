/**
 * AgentScope 1-to-1 parity unit tests for @oaf/oaf-loader:
 * - ui.csp snake_case & camelCase
 * - connection.type 'http' alias
 * - auth.token & connection.headers ${ENV_VAR} interpolation
 * - permissions.tools 3-state (allow | ask | deny) + config flags (permissionMode, requireConfirmation, sandboxEnabled, deniedTools)
 * - scanSkills required & local-dynamic / dynamic semantics
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import OafLoaderService, {
  interpolateEnv,
  resolveMcpStaticHeaders,
  toMcpClientConfig,
  summarizeMcpServer,
  parsePermissionTools,
  parseOafConfigFlags,
  scanSkills,
  loadPackageSnapshot,
} from '../lib/index.js';

test('ui.csp: accepts both snake_case and camelCase domains', () => {
  const snake = summarizeMcpServer({
    server: 's-snake',
    ui: {
      csp: {
        connect_domains: ['https://api.example.com'],
        resource_domains: ['https://cdn.example.com'],
      },
    },
  });
  assert.deepEqual(snake.uiCsp, {
    connectDomains: ['https://api.example.com'],
    resourceDomains: ['https://cdn.example.com'],
  });

  const camel = summarizeMcpServer({
    server: 's-camel',
    ui: {
      csp: {
        connectDomains: ['https://connect.test'],
        resourceDomains: ['https://res.test'],
      },
    },
  });
  assert.deepEqual(camel.uiCsp, {
    connectDomains: ['https://connect.test'],
    resourceDomains: ['https://res.test'],
  });
});

test('connection.type: accepts http alias alongside streamableHttp / streamable_http / sse', () => {
  for (const type of ['http', 'HTTP', 'streamableHttp', 'streamable_http', 'streamable-http', 'sse']) {
    const cfg = toMcpClientConfig('demo', {
      server: 'demo',
      connection: { type, url: 'http://127.0.0.1:8080/mcp' },
    });
    assert.equal(cfg.transport, 'streamable-http');
    assert.equal(cfg.url, 'http://127.0.0.1:8080/mcp');
  }
  assert.throws(
    () => toMcpClientConfig('bad', { connection: { type: 'stdio', url: '' } }),
    /暂不支持的 MCP connection\.type/,
  );
});

test('auth.token & connection.headers: ${ENV_VAR} interpolation and Bearer injection', () => {
  const env = { MCP_TOKEN: 'sec_tok_123', API_KEY: 'ak_999', TENANT: 't1' };
  assert.equal(interpolateEnv('prefix-${TENANT}-suffix', env), 'prefix-t1-suffix');
  assert.equal(interpolateEnv('${MISSING:-def}', env), 'def');
  assert.equal(interpolateEnv('${MISSING}', env), '');

  const cfg1 = toMcpClientConfig(
    'srv',
    {
      server: 'srv',
      connection: {
        type: 'http',
        url: 'http://127.0.0.1:9000/mcp',
        headers: { 'X-Api-Key': '${API_KEY}', 'X-Tenant': 'tenant:${TENANT}' },
      },
      auth: { token: '${MCP_TOKEN}' },
    },
    { env },
  );
  assert.deepEqual(cfg1.headers, {
    'X-Api-Key': 'ak_999',
    'X-Tenant': 'tenant:t1',
    Authorization: 'Bearer sec_tok_123',
  });

  // Does not overwrite existing Authorization header (case-insensitive)
  const headersKeepAuth = resolveMcpStaticHeaders(
    {
      connection: { headers: { authorization: 'Custom ${API_KEY}' } },
      auth: { token: '${MCP_TOKEN}' },
    },
    env,
  );
  assert.deepEqual(headersKeepAuth, { authorization: 'Custom ak_999' });

  // Unset auth.token does not inject blank Bearer header
  const headersMissing = resolveMcpStaticHeaders({ auth: { token: '${UNSET_TOK}' } }, env);
  assert.deepEqual(headersMissing, {});

  // summarizeMcpServer exposes the same interpolated staticHeaders
  const meta = summarizeMcpServer(
    {
      server: 'srv',
      connection: { type: 'http', url: 'http://127.0.0.1:9000/mcp', headers: { 'X-Key': '${API_KEY}' } },
      auth: { token: '${MCP_TOKEN}' },
    },
    { env },
  );
  assert.deepEqual(meta.staticHeaders, { 'X-Key': 'ak_999', Authorization: 'Bearer sec_tok_123' });
});

test('permissions.tools 3-state (allow | ask | deny) and config flags', () => {
  const frontmatter = {
    deniedTools: ['shell_exec'],
    config: {
      permission: {
        mode: 'strict',
        tools: {
          read_file: 'allow',
          write_file: 'ask',
          delete_file: 'deny',
          override_me: 'allow',
        },
      },
      require_confirmation: true,
      sandbox: { enabled: true },
    },
  };
  const mcpConfigs = [
    {
      permissions: {
        tools: {
          override_me: 'deny',
          mcp_ask: 'ask',
          mcp_allow: 'allow',
        },
      },
    },
  ];

  const perm = parsePermissionTools(frontmatter, mcpConfigs);
  assert.deepEqual([...perm.allow].sort(), ['mcp_allow', 'read_file']);
  assert.deepEqual([...perm.ask].sort(), ['mcp_ask', 'write_file']);
  assert.deepEqual([...perm.deny].sort(), ['delete_file', 'override_me', 'shell_exec']);

  const flags = parseOafConfigFlags(frontmatter, perm);
  assert.equal(flags.permissionMode, 'strict');
  assert.equal(flags.requireConfirmation, true);
  assert.equal(flags.sandboxEnabled, true);
  assert.deepEqual([...flags.deniedTools].sort(), ['delete_file', 'override_me', 'shell_exec']);
});

test('scanSkills & loadPackageSnapshot: required flag, local-dynamic semantics, and OafLoaderService fields', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oaf-parity-test-'));
  try {
    mkdirSync(join(dir, 'skills', 'core-skill'), { recursive: true });
    mkdirSync(join(dir, 'skills', 'optional-skill'), { recursive: true });
    mkdirSync(join(dir, 'skills', 'dynamic-skill'), { recursive: true });

    writeFileSync(
      join(dir, 'skills', 'core-skill', 'SKILL.md'),
      '---\nname: core-skill\ndisplayName: 核心技能\ndescription: core\nversion: 1.0.0\n---\nbody\n',
      'utf8',
    );
    writeFileSync(
      join(dir, 'skills', 'optional-skill', 'SKILL.md'),
      '---\nname: optional-skill\ndescription: opt\nversion: 1.0.0\n---\nbody\n',
      'utf8',
    );
    writeFileSync(
      join(dir, 'skills', 'dynamic-skill', 'SKILL.md'),
      '---\nname: dynamic-skill\ndescription: dyn\nversion: 1.0.0\n---\nbody\n',
      'utf8',
    );

    writeFileSync(
      join(dir, 'AGENTS.md'),
      [
        '---',
        'name: "Parity Agent"',
        'slug: "test/parity"',
        'deniedTools:',
        '  - dangerous_tool',
        'config:',
        '  require_confirmation: true',
        '  sandbox:',
        '    enabled: true',
        '  permission:',
        '    mode: ask',
        '    tools:',
        '      safe_tool: allow',
        '      review_tool: ask',
        '      blocked_tool: deny',
        'skills:',
        '  - name: core-skill',
        '    required: true',
        '  - name: optional-skill',
        '---',
        'System prompt body.',
      ].join('\n'),
      'utf8',
    );

    const snapshot = loadPackageSnapshot(dir);
    assert.equal(snapshot.permissionMode, 'ask');
    assert.equal(snapshot.requireConfirmation, true);
    assert.equal(snapshot.sandboxEnabled, true);
    assert.deepEqual([...snapshot.deniedTools].sort(), ['blocked_tool', 'dangerous_tool']);
    assert.deepEqual([...snapshot.permission.allow], ['safe_tool']);
    assert.deepEqual([...snapshot.permission.ask], ['review_tool']);
    assert.deepEqual([...snapshot.permission.deny].sort(), ['blocked_tool', 'dangerous_tool']);

    const byName = new Map(snapshot.skills.map((s) => [s.name, s]));
    assert.equal(byName.get('core-skill').required, true);
    assert.equal(byName.get('core-skill').dynamic, false);
    assert.equal(byName.get('optional-skill').required, false);
    assert.equal(byName.get('optional-skill').dynamic, false);
    assert.equal(byName.get('dynamic-skill').required, false);
    assert.equal(byName.get('dynamic-skill').source, 'local-dynamic');
    assert.equal(byName.get('dynamic-skill').dynamic, true);

    // Calling scanSkills(dir) without declaredSkills marks all discovered skills as local-dynamic
    const rawSkills = scanSkills(dir);
    assert.equal(rawSkills.length, 3);
    for (const s of rawSkills) {
      assert.equal(s.source, 'local-dynamic');
      assert.equal(s.dynamic, true);
      assert.equal(s.required, false);
    }

    // OafLoaderService exposes all config fields after init
    const ctx = new Context();
    ctx.provide('tools', { register: () => () => {}, schemas: () => [], execute: async () => ({}) });
    ctx.provide('systemPrompt', { section: () => () => {} });
    const svc = new OafLoaderService(ctx, { configDir: dir });
    await svc.initForTest();
    assert.equal(svc.permissionMode, 'ask');
    assert.equal(svc.requireConfirmation, true);
    assert.equal(svc.sandboxEnabled, true);
    assert.deepEqual([...svc.deniedTools].sort(), ['blocked_tool', 'dangerous_tool']);
    assert.equal(svc.skills.find((s) => s.name === 'core-skill').required, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
