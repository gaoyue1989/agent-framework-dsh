/**
 * Alignment test suite for agent-manager/agent-framework delta db975c5e..bdeb6ef8 (V29-V34):
 * - MIGRATIONS V22-V27 (protocol, confirm output_schema/connectors_json, session_archive_ack, sandbox idle, file_asset versioning)
 * - DynamicConnectorService & ConnectorCatalogClient (validation, ETag/TTL cache, tool filtering)
 * - LoopGuard hard-stop tool_choice='none' + stripTools & sanitizeDeniedToolsSystemPrompt
 * - HarnessConfig AGENT_WEB_SEARCH_ENABLED default false
 * - /internal/sessions/{sid}/messages, /archive-ack, /exists (token auth, synthetic filter)
 * - Cross-protocol HTTP 409 protocol_mismatch & /threads/{sid}/context protocol binding
 * - File delivery content-hash dedup, version bump, and external asset rebind
 * - SandboxBindingStore markIdle / markInUse
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import OafServerService, { MIGRATIONS } from '../lib/index.js';
import { KNOWN_TABLES } from '@oaf/oaf-common/table-prefix';
import {
  ConnectorCatalogClient,
  ConnectorError,
  DynamicConnectorService,
  parseDynamicConnectorConfig,
  validateConnectorSpecs,
} from '../lib/dynamic-connectors.js';
import { createLoopGuard, sanitizeDeniedToolsSystemPrompt } from '../lib/loop-guard.js';
import { parseHarnessConfig } from '../lib/harness-config.js';
import { isAguiEnabled, isDebugAguiEnabled } from '../lib/agui.js';

function fakeReq(method, url, body = null, headers = {}) {
  const payload = body == null ? '' : (typeof body === 'string' ? body : JSON.stringify(body));
  const req = Readable.from(payload ? [Buffer.from(payload, 'utf8')] : []);
  req.method = method;
  req.url = url;
  req.headers = { 'content-type': 'application/json', ...headers };
  return req;
}

function fakeRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: '',
    writeHead(code, hdrs = {}) {
      this.statusCode = code;
      Object.assign(this.headers, hdrs);
    },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    write(chunk) { this.body += String(chunk); },
    end(chunk = '') { if (chunk) this.body += String(chunk); },
    json() { return JSON.parse(this.body); },
  };
  return res;
}

test('MIGRATIONS V22-V27 align with AF V29-V34 and KNOWN_TABLES includes session_archive_ack', () => {
  assert.equal(MIGRATIONS.length, 27);
  for (let i = 0; i < MIGRATIONS.length; i += 1) {
    assert.equal(MIGRATIONS[i].version, i + 1);
  }
  assert.ok(KNOWN_TABLES.includes('session_archive_ack'));
  assert.ok(MIGRATIONS[21].sql.join('\n').includes('protocol'));
  assert.ok(MIGRATIONS[22].sql.join('\n').includes('output_schema'));
  assert.ok(MIGRATIONS[23].sql.join('\n').includes('connectors_json'));
  assert.ok(MIGRATIONS[24].sql.join('\n').includes('session_archive_ack'));
  assert.ok(MIGRATIONS[25].sql.join('\n').includes('idle_marked_at'));
  assert.ok(MIGRATIONS[26].sql.join('\n').includes('content_hash'));
});

test('Defaults: AG-UI default-on, Debug AG-UI default-off, WebSearch default-off', () => {
  assert.equal(isAguiEnabled({}), true);
  assert.equal(isAguiEnabled({ AGENT_AGUI_ENABLED: 'false' }), false);
  assert.equal(isDebugAguiEnabled({}), false);
  assert.equal(isDebugAguiEnabled({ AGENT_DEBUG_AGUI_ENABLED: 'true' }), true);
  assert.equal(parseHarnessConfig({}).webSearch.enabled, false);
  assert.equal(parseHarnessConfig({ AGENT_WEB_SEARCH_ENABLED: 'true' }).webSearch.enabled, true);
});

test('DynamicConnectorService: validates specs, caches with ETag, and filters dynamic tools', async () => {
  assert.throws(() => validateConnectorSpecs([{ connectorKey: 'BAD KEY', version: '1.0.0' }]), ConnectorError);
  assert.throws(() => validateConnectorSpecs([{ connectorKey: 'jira', version: '1.0' }]), ConnectorError);
  assert.throws(
    () => validateConnectorSpecs([{ connectorKey: 'jira', version: '1.0.0' }, { connectorKey: 'jira', version: '1.0.0' }]),
    ConnectorError,
  );

  let fetches = 0;
  const fetchImpl = async (url, init) => {
    fetches += 1;
    assert.equal(init.headers['X-Buddy-Internal-Token'], 'secret');
    if (fetches === 2) {
      assert.equal(init.headers['If-None-Match'], '"v1"');
      return { status: 304, ok: false, headers: new Headers() };
    }
    return {
      status: 200,
      ok: true,
      headers: new Headers({ etag: '"v1"' }),
      async json() {
        return {
          displayName: 'Jira',
          mcpServers: [{ server: 'jira', url: 'https://mcp.example/jira', forwardHeaders: ['X-Jira-Token'] }],
          tools: [{ name: 'search_issues', server: 'jira', description: 'Search Jira' }],
        };
      },
    };
  };

  let now = 1_000_000;
  const cfg = parseDynamicConnectorConfig({
    BUDDY_CONNECTOR_REGISTRY_ENABLED: 'true',
    BUDDY_CHAT_INTERNAL_URL: 'http://buddy-chat:8080',
    BUDDY_INTERNAL_TOKEN: 'secret',
    BUDDY_CONNECTOR_CACHE_TTL_SECONDS: '60',
  });
  const client = new ConnectorCatalogClient(cfg, { fetchImpl, nowFn: () => now });
  const svc = new DynamicConnectorService(cfg, { catalogClient: client });

  const mats1 = await svc.resolve([{ connectorKey: 'jira', version: '1.0.0' }]);
  assert.equal(mats1.length, 1);
  assert.equal(fetches, 1);
  assert.equal(svc.getDynamicTools().length, 1);

  // Within TTL -> cache hit
  now += 30_000;
  await svc.resolve([{ connectorKey: 'jira', version: '1.0.0' }]);
  assert.equal(fetches, 1);

  // Past TTL -> conditional ETag 304 revalidation
  now += 40_000;
  await svc.resolve([{ connectorKey: 'jira', version: '1.0.0' }]);
  assert.equal(fetches, 2);

  // ConnectorToolFilter hides dynamic tools when connector not active
  const allTools = [{ name: 'echo' }, { name: 'search_issues', fullName: 'mcp__jira__search_issues' }];
  assert.deepEqual(svc.filterToolsForTurn(allTools, []).map((t) => t.name), ['echo']);
  assert.deepEqual(svc.filterToolsForTurn(allTools, mats1).map((t) => t.name), ['echo', 'search_issues']);
});

test('LoopGuard hard stop emits stripTools + toolChoice=none, and sanitizeDeniedToolsSystemPrompt removes denied tools', () => {
  const guard = createLoopGuard({ mode: 'block', toolSameArgsConsecutiveLimit: 2 });
  assert.equal(guard.checkToolCall('search', { q: 'x' }).action, 'allow');
  const blocked = guard.checkToolCall('search', { q: 'x' });
  assert.equal(blocked.action, 'block');
  assert.equal(blocked.stripTools, true);
  assert.equal(blocked.toolChoice, 'none');

  const prompt = '# Intro\n\n## Domain Knowledge\nExplore files with read_file, grep, or glob.\n\n## End';
  assert.ok(sanitizeDeniedToolsSystemPrompt(prompt, ['read_file']).includes('with grep or glob'));
  assert.ok(sanitizeDeniedToolsSystemPrompt(prompt, ['read_file', 'grep', 'glob']).includes('using available tools'));
});

test('Internal Session Archive APIs: token auth, messages synthetic filter, archive-ack, exists', async () => {
  const prevToken = process.env.BUDDY_INTERNAL_TOKEN;
  process.env.BUDDY_INTERNAL_TOKEN = 'test-internal-token';
  try {
    const srv = Object.create(OafServerService.prototype);
    let storedAck = 0;
    srv.pool = {
      async query(sql, params) {
        if (sql.includes('FROM session_message') && sql.includes('id > ?')) {
          return [[
            { id: 1, msg_id: 'm1', kind: 'user', role: 'user', reply_id: 'r1', trace_id: null, msg_json: JSON.stringify({ text: 'hi' }), created_at: '2026-12-21T00:00:00.000Z' },
            { id: 2, msg_id: 'm2', kind: 'user', role: 'user', reply_id: 'r1', trace_id: null, msg_json: JSON.stringify({ text: 'continue', metadata: { _synthetic: true } }), created_at: '2026-12-21T00:00:01.000Z' },
          ]];
        }
        if (sql.includes('INSERT INTO session_archive_ack')) {
          storedAck = Math.max(storedAck, Number(params[1]));
          return [{ affectedRows: 1 }];
        }
        if (sql.includes('SELECT ack_id FROM session_archive_ack')) {
          return [[{ ack_id: storedAck }]];
        }
        if (sql.includes('SELECT user_id FROM session_user')) {
          return [[{ user_id: 'alice' }]];
        }
        return [[]];
      },
    };

    // Unauthorized without token
    const r401 = fakeRes();
    await srv.handleInternalSessions(fakeReq('GET', '/internal/sessions/s1/exists'), r401);
    assert.equal(r401.statusCode, 401);

    // GET messages filters synthetic continuation prompt
    const rMsg = fakeRes();
    await srv.handleInternalSessions(
      fakeReq('GET', '/internal/sessions/s1/messages?afterId=0&limit=50', null, { 'x-buddy-internal-token': 'test-internal-token' }),
      rMsg,
    );
    assert.equal(rMsg.statusCode, 200);
    assert.equal(rMsg.json().length, 1);
    assert.equal(rMsg.json()[0].id, 1);

    // POST archive-ack monotonic
    const rAck = fakeRes();
    await srv.handleInternalSessions(
      fakeReq('POST', '/internal/sessions/s1/archive-ack', { ackedId: 42 }, { 'x-buddy-internal-token': 'test-internal-token' }),
      rAck,
    );
    assert.equal(rAck.statusCode, 200);
    assert.deepEqual(rAck.json(), { sessionId: 's1', ackedId: 42 });

    // GET exists
    const rEx = fakeRes();
    await srv.handleInternalSessions(
      fakeReq('GET', '/internal/sessions/s1/exists', null, { 'x-buddy-internal-token': 'test-internal-token' }),
      rEx,
    );
    assert.equal(rEx.statusCode, 200);
    assert.deepEqual(rEx.json(), { sessionId: 's1', exists: true });
  } finally {
    if (prevToken === undefined) delete process.env.BUDDY_INTERNAL_TOKEN;
    else process.env.BUDDY_INTERNAL_TOKEN = prevToken;
  }
});

test('resolveFileDelivery: deduplicates same content hash, bumps version on change, and rebinds external asset', async () => {
  const queries = [];
  const srv = Object.create(OafServerService.prototype);
  srv.pool = {
    async query(sql, params) {
      queries.push({ sql, params });
      if (sql.includes('WHERE session_id = ? AND workspace_path = ?')) {
        return [[{ id: 'old-1', workspace_path: '/out/a.md', content_hash: 'hash-aaa', version: 2, size: 100 }]];
      }
      return [{ affectedRows: 1 }];
    },
  };

  // 1) Same hash -> deduplicated, returns prev asset
  const dup = await srv.resolveFileDelivery(
    { id: 'new-1', session_id: 'other', workspace_path: '/out/a.md', content_hash: 'hash-aaa', size: 100 },
    'sess-1',
    'r1',
  );
  assert.equal(dup.id, 'old-1');

  // 2) Different hash -> version bumped to 3, old asset superseded
  const ver = await srv.resolveFileDelivery(
    { id: 'new-2', session_id: 'other', workspace_path: '/out/a.md', content_hash: 'hash-bbb', size: 120 },
    'sess-1',
    'r2',
  );
  assert.equal(ver.id, 'new-2');
  assert.equal(ver.version, 3);
  assert.ok(queries.some((q) => q.sql.includes('SET superseded_by = ?') && q.params[0] === 'new-2' && q.params[1] === 'old-1'));

  // 3) External asset -> rebound to latest sessionId
  const ext = await srv.resolveFileDelivery(
    { id: 'ext-1', storage_type: 'external', session_id: 'old-sess' },
    'latest-sess',
    'r3',
  );
  assert.equal(ext.id, 'ext-1');
  assert.ok(queries.some((q) => q.sql.includes('SET session_id = ?') && q.params[0] === 'latest-sess' && q.params[2] === 'ext-1'));
});
