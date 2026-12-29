/**
 * 1-to-1 Parity Gap tests for packages/oaf-server:
 * 1. Config & env defaults (/debug/config/env, /debug/sandbox, /debug/workspace, /debug/config/oaf, /, /metadata)
 * 2. GET /skills parity (required & dynamic flags)
 * 3. POST /files/upload 413 envelope, FILE_UPLOAD_MAX_MB, FILE_UPLOAD_ALLOWED_MIME & storage dir resolution
 * 4. Skills management endpoints (GET/PUT content, DELETE, GET download, POST upload, PUT /skills/users/{name}/toggle)
 * 5. Agent Protocol /tasks/{id} parity (404 on missing GET/cancel, POST /tasks/{id}/resume)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { buildZip } from '@oaf/oaf-contract/zip-writer';
import OafServerService, { resolveFileStorageDir, validateUpload } from '../lib/index.js';
import { ProtocolEventBus, ProtocolTaskStore } from '../lib/agent-protocol.js';
import { SkillStateStore, UserSkillStore } from '../lib/user-skills.js';

function withEnv(overrides, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(overrides)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = String(v);
  }
  const restore = () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  try {
    const res = fn();
    if (res && typeof res.then === 'function') {
      return res.finally(restore);
    }
    restore();
    return res;
  } catch (err) {
    restore();
    throw err;
  }
}

function makeReqRes(url, { method = 'GET', headers = {}, body = null } = {}) {
  const buf = body == null
    ? Buffer.alloc(0)
    : (Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8'));
  const req = Readable.from(buf.length ? [buf] : []);
  req.url = url;
  req.method = method;
  req.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const chunks = [];
  const resHeaders = {};
  const res = {
    statusCode: 0,
    headersSent: false,
    writableEnded: false,
    setHeader(k, v) { resHeaders[String(k).toLowerCase()] = v; },
    getHeader(k) { return resHeaders[String(k).toLowerCase()]; },
    writeHead(status, hdrs = {}) {
      this.statusCode = status;
      this.headersSent = true;
      for (const [k, v] of Object.entries(hdrs)) resHeaders[String(k).toLowerCase()] = v;
    },
    write(chunk) { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); },
    end(chunk) {
      if (chunk != null) this.write(chunk);
      this.writableEnded = true;
    },
  };
  return {
    req,
    res,
    headers: resHeaders,
    buffer: () => Buffer.concat(chunks),
    text: () => Buffer.concat(chunks).toString('utf8'),
    json: () => JSON.parse(Buffer.concat(chunks).toString('utf8')),
  };
}

function makeMultipart(boundary, parts) {
  const chunks = [];
  for (const part of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n`));
    if (part.fileName != null) {
      chunks.push(Buffer.from(
        `Content-Disposition: form-data; name="${part.name}"; filename="${part.fileName}"\r\n`
        + `Content-Type: ${part.contentType ?? 'application/octet-stream'}\r\n\r\n`,
      ));
    } else {
      chunks.push(Buffer.from(`Content-Disposition: form-data; name="${part.name}"\r\n\r\n`));
    }
    chunks.push(Buffer.isBuffer(part.data) ? part.data : Buffer.from(String(part.data)));
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return Buffer.concat(chunks);
}

function createFakeUserSkillPool() {
  const rows = new Map();
  const keyOf = (u, n) => `${u}\0${n}`;
  return {
    rows,
    async query(sql, params = []) {
      const s = String(sql);
      if (s.includes('INSERT INTO user_skill')) {
        const [userId, name, content] = params;
        const k = keyOf(userId, name);
        const prev = rows.get(k);
        rows.set(k, {
          user_id: userId,
          name,
          content,
          version: prev ? prev.version + 1 : 1,
          deleted: 0,
          disabled: prev?.disabled ?? 0,
        });
        return [{ affectedRows: 1 }];
      }
      if (s.includes('UPDATE user_skill SET disabled = ?')) {
        const [disabled, userId, name] = params;
        const row = rows.get(keyOf(userId, name));
        if (row && row.deleted === 0) row.disabled = disabled;
        return [{ affectedRows: row ? 1 : 0 }];
      }
      if (s.includes('FROM user_skill WHERE user_id = ? AND name = ?')) {
        const [userId, name] = params;
        const row = rows.get(keyOf(userId, name));
        return [row ? [row] : []];
      }
      if (s.includes('FROM user_skill WHERE user_id = ? AND deleted = 0')) {
        const [userId] = params;
        return [[...rows.values()].filter((r) => r.user_id === userId && r.deleted === 0)];
      }
      if (s.includes('FROM user_skill WHERE user_id = ? AND deleted = 1')) {
        const [userId] = params;
        return [[...rows.values()].filter((r) => r.user_id === userId && r.deleted === 1)];
      }
      if (s.includes('package_skill_state')) {
        return [[]];
      }
      return [[]];
    },
  };
}

// ── 1. Config & Env Defaults ──────────────────────────────────────────────────

test('1a. /debug/config/env defaults and env precedence', () => {
  withEnv({
    LLM_TEMPERATURE: undefined,
    LLM_MAX_TOKENS: undefined,
    SERVER_PORT: undefined,
    AGENT_DB_TABLE_PREFIX: undefined,
    CHECKPOINT_TABLE_PREFIX: undefined,
    FILE_STORAGE_LOCAL_DIR: undefined,
    OAF_FILES_DIR: undefined,
    AGENT_CONFIG_DIR: undefined,
  }, () => {
    const svc = Object.create(OafServerService.prototype);
    svc.config = {};
    svc.ctx = {};
    const { req, res, json } = makeReqRes('/debug/config/env');
    svc.handleDebugConfigEnv(req, res);
    assert.equal(res.statusCode, 200);
    const body = json();
    assert.equal(body.llm.temperature, 0.3);
    assert.equal(body.llm.max_tokens, 16384);
    assert.equal(body.server.port, 8100);
    assert.equal(body.checkpoint.table_prefix, '');
    assert.equal(body.storage_dir, '/data/files');
    assert.equal(body.config_dir, '/config');
  });

  withEnv({
    AGENT_DB_TABLE_PREFIX: 'custom_',
    CHECKPOINT_TABLE_PREFIX: 'legacy_',
    FILE_STORAGE_LOCAL_DIR: undefined,
    OAF_FILES_DIR: '/var/oaf-files',
    AGENT_CONFIG_DIR: '/opt/agent-cfg',
  }, () => {
    const svc = Object.create(OafServerService.prototype);
    svc.config = {};
    svc.ctx = {};
    const { req, res, json } = makeReqRes('/debug/config/env');
    svc.handleDebugConfigEnv(req, res);
    const body = json();
    assert.equal(body.checkpoint.table_prefix, 'custom_');
    assert.equal(body.storage_dir, '/var/oaf-files');
    assert.equal(body.config_dir, '/opt/agent-cfg');
  });
});

test('1b. /debug/sandbox defaults, image precedence, and config.sandbox.enabled fallback', () => {
  withEnv({
    SANDBOX_ENABLED: undefined,
    SANDBOX_IMAGE: undefined,
    OPENSANDBOX_IMAGE: 'registry.example/opensandbox:v2',
    SANDBOX_MEMORY_MB: undefined,
    SANDBOX_CPU_COUNT: undefined,
  }, () => {
    const svc = Object.create(OafServerService.prototype);
    svc.config = { sandbox: { enabled: true } };
    svc.ctx = {};
    const { req, res, json } = makeReqRes('/debug/sandbox');
    svc.handleDebugSandbox(req, res);
    const body = json();
    assert.equal(body.enabled, true);
    assert.equal(body.memory_mb, 1024);
    assert.equal(body.cpu_count, 1);
    assert.equal(body.image, 'registry.example/opensandbox:v2');
  });

  withEnv({
    SANDBOX_ENABLED: 'false',
    SANDBOX_IMAGE: 'registry.example/sandbox-primary:v3',
    OPENSANDBOX_IMAGE: 'registry.example/opensandbox:v2',
  }, () => {
    const svc = Object.create(OafServerService.prototype);
    svc.config = { sandbox: { enabled: true } };
    svc.ctx = {};
    const { req, res, json } = makeReqRes('/debug/sandbox');
    svc.handleDebugSandbox(req, res);
    const body = json();
    assert.equal(body.enabled, false);
    assert.equal(body.image, 'registry.example/sandbox-primary:v3');
  });
});

test('1c. /debug/workspace base dir precedence', () => {
  const tmpWs = mkdtempSync(path.join(tmpdir(), 'oaf-ws-test-'));
  try {
    const wsDir = path.join(tmpWs, '.agentscope', 'workspace');
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(path.join(wsDir, 'hello.txt'), 'hi', 'utf8');

    withEnv({ AGENT_WORKSPACE_DIR: tmpWs, WORKSPACE_BASE_DIR: '/nonexistent-ws' }, () => {
      const svc = Object.create(OafServerService.prototype);
      svc.config = {};
      svc.ctx = {};
      const { req, res, json } = makeReqRes('/debug/workspace');
      svc.handleDebugWorkspace(req, res);
      const body = json();
      assert.equal(body.exists, true);
      assert.equal(body.path, wsDir);
      assert.equal(body.files.length, 1);
      assert.equal(body.files[0].path, 'hello.txt');
    });
  } finally {
    rmSync(tmpWs, { recursive: true, force: true });
  }
});

test('1d. /debug/config/oaf, /, /metadata: fm.agents, fm.config.require_confirmation, string fm.model', () => {
  const svc = Object.create(OafServerService.prototype);
  svc.config = { name: 'demo', slug: 'demo', version: '1.0.0', description: 'desc', engine: 'dsh' };
  svc.ctx = {
    oafLoader: {
      frontmatter: {
        name: 'Demo Agent',
        agents: [{ agent: 'worker-1', role: 'helper', required: true }],
        config: { require_confirmation: true },
        model: 'deepseek-chat',
      },
      skills: [],
      mcpServers: [],
    },
  };

  {
    const { req, res, json } = makeReqRes('/debug/config/oaf');
    svc.handleDebugConfigOaf(req, res);
    const body = json();
    assert.equal(body.subAgents.length, 1);
    assert.equal(body.subAgents[0].agent, 'worker-1');
    assert.deepEqual(body.model, { provider: '', name: 'deepseek-chat' });
    assert.equal(body.runtimeConfig.requireConfirmation, true);
  }

  {
    const { req, res, json } = makeReqRes('/');
    svc.handleRoot(req, res);
    assert.equal(json().oaf.sub_agents, 1);
  }

  {
    const { req, res, json } = makeReqRes('/metadata?includeDetails=true');
    svc.handleMetadata(req, res);
    const body = json();
    assert.equal(body.subAgents.length, 1);
    assert.deepEqual(body.model, { provider: '', name: 'deepseek-chat', embedding: '' });
  }
});

// ── 2. GET /skills parity ─────────────────────────────────────────────────────

test('2. GET /skills includes required boolean and sets dynamic=true for local-dynamic', async () => {
  const svc = Object.create(OafServerService.prototype);
  svc.skillStateStore = new SkillStateStore(null);
  svc.ctx = {
    oafLoader: {
      skills: [
        { name: 'dyn-skill', source: 'local-dynamic', dynamic: false },
        { name: 'pkg-req', source: 'package', required: true },
      ],
    },
  };
  const { req, res, json } = makeReqRes('/skills');
  await svc.handleSkills(req, res);
  assert.equal(res.statusCode, 200);
  const items = json();
  assert.equal(items.length, 2);
  assert.equal(items[0].required, false);
  assert.equal(items[0].dynamic, true);
  assert.equal(items[1].required, true);
  assert.equal(items[1].dynamic, false);
});

// ── 3. POST /files/upload 413 envelope & storage dir ──────────────────────────

test('3. validateUpload honors FILE_UPLOAD_MAX_MB & FILE_UPLOAD_ALLOWED_MIME, and handleFileUpload returns 413 envelope', async () => {
  const tooBig = validateUpload('a.txt', 'text/plain', 2 * 1024 * 1024, { FILE_UPLOAD_MAX_MB: '1' });
  assert.equal(tooBig.status, 413);
  assert.equal(tooBig.error, 'file_too_large');
  assert.ok(typeof tooBig.message === 'string' && tooBig.message.includes('1MB'));

  const disallowed = validateUpload('a.pdf', 'application/pdf', 100, { FILE_UPLOAD_ALLOWED_MIME: 'text/*,image/png' });
  assert.equal(disallowed.status, 415);
  assert.equal(disallowed.error, 'unsupported_file_type');

  const allowed = validateUpload('a.txt', 'text/plain', 100, { FILE_UPLOAD_ALLOWED_MIME: 'text/*,image/png' });
  assert.equal(allowed, null);

  const tmpFiles = mkdtempSync(path.join(tmpdir(), 'oaf-files-test-'));
  try {
    assert.equal(resolveFileStorageDir({ FILE_STORAGE_LOCAL_DIR: tmpFiles }), tmpFiles);

    // Trigger 413 from readBody in handleFileUpload (request limit)
    await withEnv({ FILE_UPLOAD_REQUEST_MAX_MB: '0.0001', FILE_STORAGE_LOCAL_DIR: tmpFiles }, async () => {
      const svc = Object.create(OafServerService.prototype);
      svc.pool = { async query() { return [[]]; } };
      const boundary = '----TestBoundary123';
      const payload = makeMultipart(boundary, [
        { name: 'file', fileName: 'big.txt', contentType: 'text/plain', data: Buffer.alloc(1024, 'a') },
      ]);
      const { req, res, json } = makeReqRes('/files/upload', {
        method: 'POST',
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
        body: payload,
      });
      await svc.handleFileUpload(req, res);
      assert.equal(res.statusCode, 413);
      const body = json();
      assert.equal(body.error, 'file_too_large');
      assert.ok(typeof body.message === 'string' && body.message.length > 0);
    });
  } finally {
    rmSync(tmpFiles, { recursive: true, force: true });
  }
});

// ── 4. Skills management endpoints ────────────────────────────────────────────

test('4. Skills management endpoints: content GET/PUT, download, upload, delete, and user toggle', async () => {
  const tmpCfg = mkdtempSync(path.join(tmpdir(), 'oaf-skill-mgmt-'));
  try {
    const dynDir = path.join(tmpCfg, 'skills', 'dyn-one');
    const pkgDir = path.join(tmpCfg, 'skills', 'pkg-ro');
    mkdirSync(dynDir, { recursive: true });
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(path.join(dynDir, 'SKILL.md'), '---\nname: dyn-one\n---\n# Original\n', 'utf8');
    writeFileSync(path.join(dynDir, 'helper.txt'), 'helper-content', 'utf8');
    writeFileSync(path.join(pkgDir, 'SKILL.md'), '---\nname: pkg-ro\n---\n# ReadOnly\n', 'utf8');

    const userPool = createFakeUserSkillPool();
    const svc = Object.create(OafServerService.prototype);
    svc.skillStateStore = new SkillStateStore(null, { getConfigDir: () => tmpCfg });
    svc.userSkillStore = new UserSkillStore(userPool);
    svc.ctx = {
      oafLoader: {
        config: { configDir: tmpCfg },
        configDir: tmpCfg,
        skills: [
          { name: 'dyn-one', source: 'local-dynamic', dynamic: true },
          { name: 'pkg-ro', source: 'package', readOnly: true },
        ],
      },
    };

    // GET /skills/{name}/content
    {
      const { req, res, json } = makeReqRes('/skills/dyn-one/content');
      await svc.handleSkills(req, res);
      assert.equal(res.statusCode, 200);
      assert.equal(json().name, 'dyn-one');
      assert.ok(json().content.includes('# Original'));
    }
    {
      const { req, res } = makeReqRes('/skills/no-such-skill/content');
      await svc.handleSkills(req, res);
      assert.equal(res.statusCode, 404);
    }

    // PUT /skills/{name}/content (dynamic succeeds, read-only rejected 403, missing 404)
    {
      const { req, res } = makeReqRes('/skills/dyn-one/content', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: { content: '---\nname: dyn-one\n---\n# Updated\n' },
      });
      await svc.handleSkills(req, res);
      assert.equal(res.statusCode, 200);
      assert.ok(readFileSync(path.join(dynDir, 'SKILL.md'), 'utf8').includes('# Updated'));
    }
    {
      const { req, res } = makeReqRes('/skills/pkg-ro/content', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: { content: 'hack' },
      });
      await svc.handleSkills(req, res);
      assert.equal(res.statusCode, 403);
    }
    {
      const { req, res } = makeReqRes('/skills/missing-skill/content', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: { content: 'hello' },
      });
      await svc.handleSkills(req, res);
      assert.equal(res.statusCode, 404);
    }

    // GET /skills/{name}/download
    {
      const { req, res, headers, buffer } = makeReqRes('/skills/dyn-one/download');
      await svc.handleSkills(req, res);
      assert.equal(res.statusCode, 200);
      assert.equal(headers['content-type'], 'application/zip');
      assert.ok(String(headers['content-disposition']).includes('attachment'));
      const zip = buffer();
      // PK zip magic header
      assert.equal(zip[0], 0x50);
      assert.equal(zip[1], 0x4b);
    }

    // POST /skills/upload (single-file zip)
    {
      const zipBuf = buildZip([
        { name: 'uploaded-skill/SKILL.md', data: Buffer.from('---\nname: uploaded-skill\n---\n# Uploaded\n', 'utf8') },
      ]);
      const boundary = '----SkillUploadBoundary';
      const mp = makeMultipart(boundary, [
        { name: 'file', fileName: 'uploaded-skill.zip', contentType: 'application/zip', data: zipBuf },
      ]);
      const { req, res, json } = makeReqRes('/skills/upload', {
        method: 'POST',
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
        body: mp,
      });
      await svc.handleSkills(req, res);
      assert.equal(res.statusCode, 200);
      assert.equal(json().name, 'uploaded-skill');
      assert.ok(existsSync(path.join(tmpCfg, 'skills', 'uploaded-skill', 'SKILL.md')));
    }

    // DELETE /skills/{name} (read-only rejected 403, dynamic deleted 200)
    {
      const { req, res } = makeReqRes('/skills/pkg-ro', { method: 'DELETE' });
      await svc.handleSkills(req, res);
      assert.equal(res.statusCode, 403);
      assert.ok(existsSync(pkgDir));
    }
    {
      const { req, res, json } = makeReqRes('/skills/dyn-one', { method: 'DELETE' });
      await svc.handleSkills(req, res);
      assert.equal(res.statusCode, 200);
      assert.equal(json().deleted, true);
      assert.equal(existsSync(dynDir), false);
    }

    // PUT /skills/users/{name}/toggle
    await svc.userSkillStore.writeSkill('alice', 'my-skill', '---\nname: my-skill\n---\n# Alice\n');
    {
      const { req, res, json } = makeReqRes('/skills/users/my-skill/toggle', {
        method: 'PUT',
        headers: { 'x-user-id': 'alice' },
      });
      await svc.handleSkills(req, res);
      assert.equal(res.statusCode, 200);
      assert.equal(json().enabled, false);
    }
    {
      const { req, res, json } = makeReqRes('/skills/users/my-skill/toggle', {
        method: 'PUT',
        headers: { 'x-user-id': 'alice' },
      });
      await svc.handleSkills(req, res);
      assert.equal(res.statusCode, 200);
      assert.equal(json().enabled, true);
    }
    {
      const { req, res } = makeReqRes('/skills/users/unknown-skill/toggle', {
        method: 'PUT',
        headers: { 'x-user-id': 'alice' },
      });
      await svc.handleSkills(req, res);
      assert.equal(res.statusCode, 404);
    }
  } finally {
    rmSync(tmpCfg, { recursive: true, force: true });
  }
});

// ── 5. Agent Protocol /tasks/{id} parity ──────────────────────────────────────

test('5. Agent Protocol /tasks/{id}: 404 on missing GET/cancel and POST /tasks/{id}/resume', async () => {
  const svc = Object.create(OafServerService.prototype);
  svc.protocolConfig = { enabled: true, authToken: 'secret-token' };
  svc.protocolTasks = new ProtocolTaskStore(null);
  svc.protocolBus = new ProtocolEventBus({ mode: 'memory' });
  svc.askPending = new Map();

  const authHeaders = { 'x-agent-protocol-token': 'secret-token' };

  // Missing GET /tasks/{id} -> 200 { error: 'task not found: ...' } (Agent Protocol SDK contract)
  {
    const { req, res, json } = makeReqRes('/tasks/missing-id', { headers: authHeaders });
    await svc.handleProtocolTasks(req, res);
    assert.equal(res.statusCode, 200);
    assert.equal(json().error, 'task not found: missing-id');
  }

  // Missing POST /tasks/{id}/cancel -> 404
  {
    const { req, res, json } = makeReqRes('/tasks/missing-id/cancel', { method: 'POST', headers: authHeaders });
    await svc.handleProtocolTasks(req, res);
    assert.equal(res.statusCode, 404);
    assert.equal(json().error, 'not_found');
  }

  // Missing POST /tasks/{id}/resume -> 404
  {
    const { req, res, json } = makeReqRes('/tasks/missing-id/resume', {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: { decision: 'approve' },
    });
    await svc.handleProtocolTasks(req, res);
    assert.equal(res.statusCode, 404);
    assert.equal(json().error, 'not_found');
  }

  // Existing waiting task -> POST /tasks/{id}/resume transitions to running & resolves askPending
  await svc.protocolTasks.create({ task_id: 'task-1', status: 'awaiting_confirm', input: 'deploy' });
  let resolvedDecision = null;
  svc.askPending.set('call-1', {
    sessionId: 'proto-task-1',
    resolve: (d) => { resolvedDecision = d; },
  });
  {
    const { req, res, json } = makeReqRes('/tasks/task-1/resume', {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: { decision: 'approve', note: 'looks good' },
    });
    await svc.handleProtocolTasks(req, res);
    assert.equal(res.statusCode, 200);
    const body = json();
    assert.equal(body.status, 'running');
    assert.equal(body.metadata.resume.decision, 'approve');
    assert.equal(resolvedDecision, 'approved');
  }

  // Cancel then resume -> 409 conflict
  {
    const { req, res, json } = makeReqRes('/tasks/task-1/cancel', { method: 'POST', headers: authHeaders });
    await svc.handleProtocolTasks(req, res);
    assert.equal(res.statusCode, 200);
    assert.equal(json().status, 'cancelled');
  }
  {
    const { req, res, json } = makeReqRes('/tasks/task-1/resume', {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: { decision: 'approve' },
    });
    await svc.handleProtocolTasks(req, res);
    assert.equal(res.statusCode, 409);
    assert.equal(json().error, 'conflict');
  }
});
