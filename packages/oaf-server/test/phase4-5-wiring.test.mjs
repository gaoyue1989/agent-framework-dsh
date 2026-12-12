/**
 * Phase 4 & Phase 5 wiring tests for packages/oaf-server/lib/index.js:
 * - Default local/disabled mode is a strict no-op (0 regressions)
 * - AGENT_MEMORY_PROVIDER=openviking recalls external memory & commits session against a local mock HTTP server
 * - FILE_STORAGE_TYPE=s3 routes POST /files/upload & GET /files/{id} through S3StorageClient against a local mock S3 server
 * - SKILL_STORAGE_TYPE=s3 starts and stops SkillS3SyncService cleanly
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Readable } from 'node:stream';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import OafServerService from '../lib/index.js';
import { OpenVikingClient, parseOpenVikingConfig } from '../lib/openviking-client.js';
import {
  S3StorageClient,
  SkillS3SyncService,
  parseFileS3Config,
  parseSkillS3Config,
} from '../lib/s3-storage.js';

function fakeReq({ method = 'GET', url = '/', headers = {}, body = null } = {}) {
  const buf = body == null
    ? Buffer.alloc(0)
    : (Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)));
  const stream = Readable.from(buf.length ? [buf] : []);
  stream.method = method;
  stream.url = url;
  stream.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return stream;
}

function fakeRes() {
  let statusCode = 200;
  const headers = {};
  const chunks = [];
  let finished = false;
  let resolveDone;
  const done = new Promise((r) => { resolveDone = r; });
  return {
    get headersSent() { return finished; },
    writeHead(code, hdrs = {}) {
      statusCode = code;
      for (const [k, v] of Object.entries(hdrs)) headers[k.toLowerCase()] = v;
    },
    write(chunk) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return true;
    },
    end(chunk) {
      if (chunk != null) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      finished = true;
      resolveDone();
    },
    on() { return this; },
    once() { return this; },
    emit() { return false; },
    destroy() { finished = true; resolveDone(); },
    done,
    get status() { return statusCode; },
    get headers() { return headers; },
    get buffer() { return Buffer.concat(chunks); },
    get text() { return this.buffer.toString('utf8'); },
    json() { return JSON.parse(this.text); },
  };
}

function buildMultipart({ boundary = '----OafPhase5Boundary', fieldName = 'file', fileName = 'hello.txt', mime = 'text/plain', content = 'hello s3', userId = 'u1', sessionId = 's1' } = {}) {
  const parts = [
    `--${boundary}\r\nContent-Disposition: form-data; name="userId"\r\n\r\n${userId}\r\n`,
    `--${boundary}\r\nContent-Disposition: form-data; name="sessionId"\r\n\r\n${sessionId}\r\n`,
    `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${fileName}"\r\nContent-Type: ${mime}\r\n\r\n`,
  ];
  const head = Buffer.from(parts.join(''), 'utf8');
  const body = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    buffer: Buffer.concat([head, body, tail]),
  };
}

function createInMemoryFilePool() {
  const rows = new Map();
  return {
    rows,
    async query(sql, params = []) {
      const norm = String(sql).trim();
      if (/^INSERT INTO file_asset/i.test(norm)) {
        const [id, user_key, session_id, file_name, mime_type, size, storage_type, storage_key, status] = params;
        rows.set(id, { id, user_key, session_id, file_name, mime_type, size, storage_type, storage_key, external_url: null, status });
        return [{ affectedRows: 1 }, []];
      }
      if (/FROM file_asset WHERE id = \?/i.test(norm)) {
        const row = rows.get(params[0]);
        return [row ? [row] : [], []];
      }
      if (/FROM session_context/i.test(norm)) {
        return [[], []];
      }
      return [[], []];
    },
  };
}

function createMountedService({ ovkEnv = {}, fileS3Env = {}, skillS3Env = {}, pool = createInMemoryFilePool() } = {}) {
  const exact = new Map();
  const prefixes = new Map();
  const web = {
    register(route) {
      (route.kind === 'exact' ? exact : prefixes).set(route.path, route);
      return () => {};
    },
    registerFallback() { return () => {}; },
  };
  const svc = Object.create(OafServerService.prototype);
  svc.config = { ...OafServerService.defaults(), agentName: 'phase45-agent', version: '1.0.0' };
  svc.pool = pool;
  svc.runtimes = new Map();
  svc.store = { async findUserIdBySession() { return null; } };
  svc.openVikingConfig = parseOpenVikingConfig(ovkEnv);
  svc.openVikingClient = new OpenVikingClient(svc.openVikingConfig);
  svc.fileS3Config = parseFileS3Config(fileS3Env);
  svc.skillS3Config = parseSkillS3Config(skillS3Env);
  svc.fileS3Client = (svc.fileS3Config.type === 's3' && svc.fileS3Config.bucket)
    ? new S3StorageClient(svc.fileS3Config)
    : null;
  svc.skillS3Sync = (svc.skillS3Config.type === 's3' && svc.skillS3Config.bucket)
    ? new SkillS3SyncService({
      client: new S3StorageClient(svc.skillS3Config),
      stagingDir: svc.skillS3Config.stagingDir,
      prefix: svc.skillS3Config.prefix,
      syncIntervalMs: svc.skillS3Config.syncIntervalMs,
      upgradePolicy: svc.skillS3Config.upgradePolicy,
    })
    : null;
  svc._browserUpgradeDetachers = [];
  svc.actuatorServer = null;
  svc.protocolConfig = { enabled: false };
  svc.a2aJobConfig = { enabled: false };
  svc.ctx = {
    effect: (fn) => fn(),
    webServer: web,
    oafLoader: { skills: [], mcpServers: [], mcpMeta: new Map() },
    tools: { schemas: () => [] },
    sessionPersistence: { async settle() {} },
  };
  svc.mountRoutes(web);

  const dispatch = async (req) => {
    const pathname = new URL(req.url, 'http://x').pathname;
    let route = exact.get(pathname);
    if (!route) {
      for (const [prefix, r] of prefixes) {
        if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
          if (!route || prefix.length > route.path.length) route = r;
        }
      }
    }
    assert.ok(route, `route not found for ${pathname}`);
    const res = fakeRes();
    await route.handler(req, res);
    await res.done;
    return res;
  };

  return { svc, dispatch, pool };
}

async function startServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('Phase 4 & 5: default disabled/local mode is a strict no-op with 0 regressions', async () => {
  const tmpFilesDir = mkdtempSync(path.join(tmpdir(), 'oaf-local-files-'));
  const prevDir = process.env.FILE_STORAGE_LOCAL_DIR;
  process.env.FILE_STORAGE_LOCAL_DIR = tmpFilesDir;
  try {
    const { svc, dispatch, pool } = createMountedService();

    // OpenViking disabled by default
    assert.equal(svc.openVikingConfig.provider, 'local');
    assert.equal(svc.openVikingClient.isEnabled(), false);
    assert.deepEqual(await svc.recallExternalMemory('hello world', { userId: 'u1' }), []);
    assert.deepEqual(await svc.commitExternalMemory('s1', { userId: 'u1', messages: [{ role: 'user', content: 'hi' }] }), {
      ok: false,
      skipped: true,
    });

    // prepareTurnContext does not touch external memory when local
    const rt = { sessionId: 's1', userId: 'u1', lastUserText: 'hello world', contextEntries: [] };
    await svc.prepareTurnContext(rt, { query: 'hello world', userId: 'u1' });
    assert.deepEqual(rt.contextEntries, []);
    assert.equal(rt.externalMemoryItems, undefined);

    // S3 clients are null in local mode; startSkillS3Sync is no-op
    assert.equal(svc.fileS3Config.type, 'local');
    assert.equal(svc.skillS3Config.type, 'local');
    assert.equal(svc.fileS3Client, null);
    assert.equal(svc.skillS3Sync, null);
    assert.equal(await svc.startSkillS3Sync(), false);
    await svc.stop();

    // GET /debug/config/env exposes status without secrets
    const envRes = await dispatch(fakeReq({ method: 'GET', url: '/debug/config/env' }));
    assert.equal(envRes.status, 200);
    const envJson = envRes.json();
    assert.deepEqual(envJson.openViking, { provider: 'local', enabled: false });
    assert.equal(envJson.fileStorageType, 'local');
    assert.equal(envJson.skillStorageType, 'local');

    // Local disk upload & download still work identically
    const mp = buildMultipart({ fileName: 'local-note.txt', content: 'local-disk-content' });
    const upRes = await dispatch(fakeReq({
      method: 'POST',
      url: '/files/upload',
      headers: { 'content-type': mp.contentType },
      body: mp.buffer,
    }));
    assert.equal(upRes.status, 200);
    const { file_id } = upRes.json();
    assert.equal(pool.rows.get(file_id).storage_type, 'local');

    const dlRes = await dispatch(fakeReq({ method: 'GET', url: `/files/${file_id}` }));
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.text, 'local-disk-content');
  } finally {
    if (prevDir === undefined) delete process.env.FILE_STORAGE_LOCAL_DIR;
    else process.env.FILE_STORAGE_LOCAL_DIR = prevDir;
    rmSync(tmpFilesDir, { recursive: true, force: true });
  }
});

test('Phase 4: AGENT_MEMORY_PROVIDER=openviking recalls external memory, injects context, commits session, and masks secrets', async () => {
  const calls = [];
  const mockOvk = await startServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      calls.push({ url: req.url, apiKey: req.headers['x-api-key'], body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/api/v1/search/search') {
        res.end(JSON.stringify({ status: 'ok', result: { entries: [{ content: 'User prefers concise TypeScript answers' }] } }));
        return;
      }
      if (req.url === '/api/v1/search/shared') {
        res.end(JSON.stringify({ status: 'ok', result: { entries: [{ content: 'Team style guide: ESM only' }] } }));
        return;
      }
      if (req.url.startsWith('/api/v1/sessions/') && req.url.endsWith('/commit')) {
        res.end(JSON.stringify({ status: 'ok', committed: true }));
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
  });

  try {
    const { svc, dispatch } = createMountedService({
      ovkEnv: {
        AGENT_MEMORY_PROVIDER: 'openviking',
        OPENVIKING_URL: mockOvk.url,
        OPENVIKING_ACCOUNT: 'acme',
        OVK_ADMIN_KEY: 'super-secret-admin-key-xyz',
        OVK_USER_SEED: 'super-secret-user-seed-xyz',
        OVK_SESSION_COMMIT: 'true',
        OVK_MCP_SHARED_CONTEXT: 'true',
        OVK_INJECT_CACHE_TTL_SECONDS: '0',
      },
    });

    assert.equal(svc.openVikingClient.isEnabled(), true);

    // /debug/config/env exposes status and never leaks adminKey / userSeed
    const envRes = await dispatch(fakeReq({ method: 'GET', url: '/debug/config/env' }));
    assert.equal(envRes.status, 200);
    assert.deepEqual(envRes.json().openViking, { provider: 'openviking', enabled: true });
    assert.equal(envRes.text.includes('super-secret-admin-key-xyz'), false);
    assert.equal(envRes.text.includes('super-secret-user-seed-xyz'), false);

    // prepareTurnContext calls recallExternalMemory (search + shared) and injects into rt.contextEntries
    const rt = { sessionId: 'sess-ovk-1', userId: 'alice', lastUserText: 'how to format code?', contextEntries: [] };
    await svc.prepareTurnContext(rt, { query: 'how to format code?', userId: 'alice' });
    assert.equal(rt.externalMemoryItems.length, 2);
    assert.equal(rt.contextEntries.length, 1);
    assert.equal(rt.contextEntries[0].key, 'openviking_memory');
    assert.match(rt.contextEntries[0].content, /User prefers concise TypeScript answers/);
    assert.match(rt.contextEntries[0].content, /Team style guide: ESM only/);

    // commitExternalMemory posts messages to /api/v1/sessions/{sid}/commit
    const commitRes = await svc.commitExternalMemory('sess-ovk-1', {
      userId: 'alice',
      messages: [
        { role: 'user', content: 'how to format code?' },
        { role: 'assistant', content: 'Use ESM and concise TypeScript.' },
      ],
    });
    assert.equal(commitRes.ok, true);
    const commitCall = calls.find((c) => c.url === '/api/v1/sessions/sess-ovk-1/commit');
    assert.ok(commitCall, 'expected commit call to OpenViking');
    assert.equal(commitCall.body.user_id, 'alice');
    assert.equal(commitCall.body.messages.length, 2);
  } finally {
    await mockOvk.close();
  }
});

test('Phase 5: FILE_STORAGE_TYPE=s3 routes upload & download through S3StorageClient against mock S3 server', async () => {
  const objects = new Map();
  const seenOps = [];
  const mockS3 = await startServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const u = new URL(req.url, 'http://127.0.0.1');
      seenOps.push({ method: req.method, path: u.pathname, auth: req.headers.authorization ?? '' });
      if (req.method === 'PUT') {
        objects.set(u.pathname, {
          body,
          contentType: req.headers['content-type'] ?? 'application/octet-stream',
        });
        res.writeHead(200, { ETag: '"mock-etag-1"' });
        res.end();
        return;
      }
      if (req.method === 'GET') {
        const obj = objects.get(u.pathname);
        if (!obj) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, {
          'Content-Type': obj.contentType,
          'Content-Length': String(obj.body.length),
          ETag: '"mock-etag-1"',
        });
        res.end(obj.body);
        return;
      }
      res.writeHead(405);
      res.end();
    });
  });

  try {
    const { svc, dispatch, pool } = createMountedService({
      fileS3Env: {
        FILE_STORAGE_TYPE: 's3',
        FILE_STORAGE_S3_ENDPOINT: mockS3.url,
        FILE_STORAGE_S3_ACCESS_KEY: 'AKIA_TEST_KEY',
        FILE_STORAGE_S3_SECRET_KEY: 'SUPER_SECRET_S3_KEY',
        FILE_STORAGE_S3_BUCKET: 'test-files-bucket',
        FILE_STORAGE_S3_PREFIX: 'uploads',
        FILE_STORAGE_S3_REGION: 'us-east-1',
      },
    });

    assert.ok(svc.fileS3Client instanceof S3StorageClient);

    // /debug/config/env exposes fileStorageType without leaking S3 keys
    const envRes = await dispatch(fakeReq({ method: 'GET', url: '/debug/config/env' }));
    assert.equal(envRes.json().fileStorageType, 's3');
    assert.equal(envRes.text.includes('SUPER_SECRET_S3_KEY'), false);

    // POST /files/upload -> PUT to mock S3
    const mp = buildMultipart({ fileName: 'report.txt', mime: 'text/plain', content: 'hello-from-s3-bucket' });
    const upRes = await dispatch(fakeReq({
      method: 'POST',
      url: '/files/upload',
      headers: { 'content-type': mp.contentType },
      body: mp.buffer,
    }));
    assert.equal(upRes.status, 200);
    const { file_id } = upRes.json();
    const dbRow = pool.rows.get(file_id);
    assert.equal(dbRow.storage_type, 's3');
    assert.ok(seenOps.some((o) => o.method === 'PUT' && o.path.startsWith('/test-files-bucket/uploads/') && o.auth.startsWith('AWS4-HMAC-SHA256')));

    // GET /files/{id} -> GET from mock S3
    const dlRes = await dispatch(fakeReq({ method: 'GET', url: `/files/${file_id}` }));
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.text, 'hello-from-s3-bucket');
    assert.match(dlRes.headers['content-disposition'], /report\.txt/);

    // Single-byte Range request against S3-backed file
    const rangeRes = await dispatch(fakeReq({
      method: 'GET',
      url: `/files/${file_id}`,
      headers: { range: 'bytes=0-4' },
    }));
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.text, 'hello');
    assert.equal(rangeRes.headers['content-range'], 'bytes 0-4/20');
  } finally {
    await mockS3.close();
  }
});

test('Phase 5: SKILL_STORAGE_TYPE=s3 initializes, syncs, and stops SkillS3SyncService cleanly', async () => {
  const stagingDir = mkdtempSync(path.join(tmpdir(), 'oaf-s3-skills-'));
  const skillMarkdown = '---\nname: demo-skill\ndescription: synced from s3\n---\n# Demo\n';
  const mockS3 = await startServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && u.searchParams.get('list-type') === '2') {
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end(`<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult>
  <IsTruncated>false</IsTruncated>
  <Contents>
    <Key>skills-pkg/demo-skill/SKILL.md</Key>
    <Size>${Buffer.byteLength(skillMarkdown)}</Size>
    <ETag>"etag-skill-1"</ETag>
  </Contents>
</ListBucketResult>`);
      return;
    }
    if (req.method === 'GET' && u.pathname === '/skills-bucket/skills-pkg/demo-skill/SKILL.md') {
      res.writeHead(200, { 'Content-Type': 'text/markdown', ETag: '"etag-skill-1"' });
      res.end(skillMarkdown);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const { svc, dispatch } = createMountedService({
      skillS3Env: {
        SKILL_STORAGE_TYPE: 's3',
        SKILL_STORAGE_S3_ENDPOINT: mockS3.url,
        SKILL_STORAGE_S3_ACCESS_KEY: 'AKIA_SKILL_KEY',
        SKILL_STORAGE_S3_SECRET_KEY: 'SECRET_SKILL_KEY',
        SKILL_STORAGE_S3_BUCKET: 'skills-bucket',
        SKILL_STORAGE_S3_PREFIX: 'skills-pkg',
        SKILL_STAGING_DIR: stagingDir,
        SKILL_SYNC_INTERVAL_MS: '60000',
      },
    });

    assert.ok(svc.skillS3Sync instanceof SkillS3SyncService);
    const envRes = await dispatch(fakeReq({ method: 'GET', url: '/debug/config/env' }));
    assert.equal(envRes.json().skillStorageType, 's3');
    assert.equal(envRes.text.includes('SECRET_SKILL_KEY'), false);

    const started = await svc.startSkillS3Sync();
    assert.equal(started, true);
    const syncedFile = path.join(stagingDir, 'demo-skill', 'SKILL.md');
    assert.equal(readFileSync(syncedFile, 'utf8'), skillMarkdown);

    // Clean stop (and idempotent second stop)
    await svc.stop();
    await svc.stop();
  } finally {
    await mockS3.close();
    rmSync(stagingDir, { recursive: true, force: true });
  }
});
