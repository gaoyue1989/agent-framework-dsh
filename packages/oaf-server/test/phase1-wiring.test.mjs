/**
 * Phase 1 wiring tests for packages/oaf-server/lib/index.js:
 * - skill-bundle routes: /internal/skills/{version,bundle}, /skills/users/{upload,validate,{name}/download,{name}/sync-from-package}
 * - GET /debug/config/oaf full skill objects + model/runtimeConfig alignment
 * - LoopGuardSession + HarnessConfig / evictToolOutput wiring in OafServerService
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import OafServerService from '../lib/index.js';
import { buildPathZip, readZipEntries } from '../lib/skill-bundle.js';
import { createLoopGuard, parseLoopGuardConfig } from '../lib/loop-guard.js';
import { parseHarnessConfig } from '../lib/harness-config.js';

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
  return {
    writeHead(code, hdrs = {}) {
      statusCode = code;
      for (const [k, v] of Object.entries(hdrs)) headers[k.toLowerCase()] = v;
    },
    write(chunk) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    },
    end(chunk) {
      if (chunk != null) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    },
    get status() { return statusCode; },
    get headers() { return headers; },
    get buffer() { return Buffer.concat(chunks); },
    get text() { return this.buffer.toString('utf8'); },
    json() { return JSON.parse(this.text); },
  };
}

function buildMultipart(fieldName, fileName, fileBytes, boundary = '----Phase1TestBoundary') {
  const head = Buffer.from(
    `--${boundary}\r\n`
    + `Content-Disposition: form-data; name="${fieldName}"; filename="${fileName}"\r\n`
    + `Content-Type: application/zip\r\n\r\n`,
    'utf8',
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat([head, fileBytes, tail]),
  };
}

function createMemoryUserSkillStore() {
  const map = new Map(); // `${userId}:${name}` -> row
  return {
    map,
    async listSkills(userId) {
      const out = [];
      for (const row of map.values()) {
        if (row.userId === userId && row.deleted === 0) {
          out.push({ name: row.name, files: ['SKILL.md'], content: row.content, version: row.version, adminOverride: true, enabled: !row.disabled });
        }
      }
      return out.sort((a, b) => a.name.localeCompare(b.name));
    },
    async listTombstones(userId) {
      const out = [];
      for (const row of map.values()) {
        if (row.userId === userId && row.deleted === 1) out.push({ name: row.name, clearHint: '' });
      }
      return out;
    },
    async findRow(userId, name) {
      return map.get(`${userId}:${name}`) ?? null;
    },
    async writeSkill(userId, name, content) {
      const key = `${userId}:${name}`;
      const prev = map.get(key);
      map.set(key, {
        userId,
        name,
        content,
        version: (prev?.version ?? 0) + 1,
        deleted: 0,
        disabled: prev?.disabled ?? 0,
      });
    },
    async softDelete(userId, name) {
      const key = `${userId}:${name}`;
      const prev = map.get(key);
      map.set(key, { userId, name, content: prev?.content ?? null, version: prev?.version ?? 1, deleted: 1, disabled: 0 });
    },
  };
}

function createSkillFixtureDir() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oaf-phase1-'));
  const skillsDir = path.join(tmpDir, 'skills');
  const pkgDir = path.join(skillsDir, 'pkg-alpha');
  fs.mkdirSync(path.join(pkgDir, 'refs'), { recursive: true });
  fs.writeFileSync(
    path.join(pkgDir, 'SKILL.md'),
    '---\nname: pkg-alpha\ndescription: Package alpha skill\ndisplayName: Alpha\nversion: 1.0.0\n---\n# Alpha\n',
    'utf8',
  );
  fs.writeFileSync(path.join(pkgDir, 'refs', 'guide.md'), 'Guide content\n', 'utf8');
  fs.writeFileSync(path.join(pkgDir, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0xff]));
  return { tmpDir, skillsDir };
}

function createMountedTestService({ configDir, frontmatter = {}, loaderSkills = [], disabledSkills = [] } = {}) {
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
  svc.config = { ...OafServerService.defaults(), name: 'phase1-agent', version: '1.0.0' };
  svc.runtimes = new Map();
  svc.userSkillStore = createMemoryUserSkillStore();
  svc.skillStateStore = { async disabledSet() { return new Set(disabledSkills); } };
  svc.loopGuardConfig = parseLoopGuardConfig({});
  svc.harnessConfig = parseHarnessConfig({});
  svc.protocolConfig = { enabled: false };
  svc.a2aJobConfig = { enabled: false };
  svc.ctx = {
    effect: (fn) => fn(),
    oafLoader: {
      configDir,
      config: { configDir },
      frontmatter,
      skills: loaderSkills,
      mcpServers: [],
    },
    tools: { schemas: () => [] },
    webServer: web,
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
    return res;
  };

  return { svc, dispatch };
}

test('GET /internal/skills/version and /internal/skills/bundle: 200 ZIP, 304 ETag, 404 version mismatch, 503 on error', async () => {
  const { tmpDir } = createSkillFixtureDir();
  try {
    const { svc, dispatch } = createMountedTestService({ configDir: tmpDir });

    const verRes = await dispatch(fakeReq({ url: '/internal/skills/version' }));
    assert.equal(verRes.status, 200);
    const verBody = verRes.json();
    assert.match(verBody.version, /^[a-f0-9]{64}$/);
    assert.equal(verBody.skillCount, 1);
    assert.equal(verBody.fileCount, 3);
    assert.ok(verBody.sizeBytes > 0);
    assert.equal(verBody.serverProtocol, 'v1');

    // Bundle 200 with matching ?version=
    const bundleRes = await dispatch(fakeReq({ url: `/internal/skills/bundle?version=${verBody.version}` }));
    assert.equal(bundleRes.status, 200);
    assert.equal(bundleRes.headers['content-type'], 'application/zip');
    assert.match(String(bundleRes.headers['x-bundle-sha256']), /^[a-f0-9]{64}$/);
    assert.equal(Number(bundleRes.headers['content-length']), bundleRes.buffer.length);
    const entries = readZipEntries(bundleRes.buffer);
    assert.ok(entries.some((e) => e.path === 'pkg-alpha/SKILL.md'));

    // 304 on matching If-None-Match
    const notModRes = await dispatch(fakeReq({
      url: '/internal/skills/bundle',
      headers: { 'If-None-Match': `"${verBody.version}"` },
    }));
    assert.equal(notModRes.status, 304);

    // 404 on ?version= mismatch
    const mismatchRes = await dispatch(fakeReq({ url: '/internal/skills/bundle?version=deadbeef' }));
    assert.equal(mismatchRes.status, 404);
    assert.equal(mismatchRes.json().error, 'version_mismatch');

    // 503 if skillsDirsFor throws
    svc.skillsDirsFor = () => { throw new Error('disk failure'); };
    const errRes = await dispatch(fakeReq({ url: '/internal/skills/version' }));
    assert.equal(errRes.status, 503);
    assert.equal(errRes.json().error, 'skills_bundle_unavailable');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('POST /skills/users/upload, /validate, GET /download, POST /sync-from-package', async () => {
  const { tmpDir } = createSkillFixtureDir();
  try {
    const { svc, dispatch } = createMountedTestService({
      configDir: tmpDir,
      loaderSkills: [{ name: 'pkg-alpha', description: 'Package alpha skill', source: 'local' }],
    });

    const userZip = buildPathZip([
      { path: 'my-skill/SKILL.md', data: '---\nname: my-skill\ndescription: Custom user skill\n---\n# My Skill\n' },
      { path: 'my-skill/notes.md', data: 'Some notes\n' },
      { path: 'my-skill/raw.bin', data: Buffer.from([0x00, 0xff, 0xfe, 0x80]) },
    ]);

    // 1. Validate (always HTTP 200) -> create + binary warning
    const mpVal = buildMultipart('file', 'my-skill.zip', userZip);
    const valRes = await dispatch(fakeReq({
      method: 'POST',
      url: '/skills/users/validate',
      headers: { 'X-User-Id': 'alice', 'Content-Type': mpVal.contentType },
      body: mpVal.body,
    }));
    assert.equal(valRes.status, 200);
    const valBody = valRes.json();
    assert.equal(valBody.userId, 'alice');
    assert.equal(valBody.valid, true);
    assert.equal(valBody.name, 'my-skill');
    assert.equal(valBody.action, 'create');
    assert.equal(valBody.skillRoot, 'my-skill');
    assert.deepEqual(valBody.files, ['SKILL.md', 'notes.md']);
    assert.deepEqual(valBody.skipped, ['raw.bin']);
    assert.equal(valBody.warnings.length, 1);
    assert.equal(valBody.errors.length, 0);
    assert.equal(valBody.summary.fileCount, 2);

    // 2. Upload valid user skill -> 200 + stored in UserSkillStore
    const mpUp = buildMultipart('file', 'my-skill.zip', userZip);
    const upRes = await dispatch(fakeReq({
      method: 'POST',
      url: '/skills/users/upload',
      headers: { 'X-User-Id': 'alice', 'Content-Type': mpUp.contentType },
      body: mpUp.body,
    }));
    assert.equal(upRes.status, 200);
    const upBody = upRes.json();
    assert.equal(upBody.userId, 'alice');
    assert.equal(upBody.name, 'my-skill');
    assert.deepEqual(upBody.files, ['SKILL.md', 'notes.md']);
    assert.deepEqual(upBody.skipped, ['raw.bin']);
    assert.ok(await svc.userSkillStore.findRow('alice', 'my-skill'));

    // 3. Download user skill -> 200 application/zip + RFC5987 Content-Disposition + nosniff
    const dlRes = await dispatch(fakeReq({
      method: 'GET',
      url: '/skills/users/my-skill/download',
      headers: { 'X-User-Id': 'alice' },
    }));
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.headers['content-type'], 'application/zip');
    assert.match(String(dlRes.headers['content-disposition']), /^attachment; filename\*=UTF-8''my-skill\.zip$/);
    assert.equal(dlRes.headers['x-content-type-options'], 'nosniff');
    const dlEntries = readZipEntries(dlRes.buffer);
    assert.equal(dlEntries.length, 1);
    assert.equal(dlEntries[0].path, 'SKILL.md');

    // Download missing user skill -> 404
    const dlMissing = await dispatch(fakeReq({
      method: 'GET',
      url: '/skills/users/nonexistent/download',
      headers: { 'X-User-Id': 'alice' },
    }));
    assert.equal(dlMissing.status, 404);

    // 4. Upload colliding with L2 package skill on new create -> 409 name_conflicts_with_package
    const conflictZip = buildPathZip([
      { path: 'SKILL.md', data: '---\nname: pkg-alpha\ndescription: Colliding\n---\n# Conflict\n' },
    ]);
    const mpConflict = buildMultipart('file', 'pkg-alpha.zip', conflictZip);
    const conflictRes = await dispatch(fakeReq({
      method: 'POST',
      url: '/skills/users/upload',
      headers: { 'X-User-Id': 'alice', 'Content-Type': mpConflict.contentType },
      body: mpConflict.body,
    }));
    assert.equal(conflictRes.status, 409);
    assert.equal(conflictRes.json().error, 'name_conflicts_with_package');

    // 5. Upload >10MB -> 413 file_too_large
    const oversized = Buffer.alloc(10 * 1024 * 1024 + 1024, 0x41);
    const mpBig = buildMultipart('file', 'big.zip', oversized);
    const bigRes = await dispatch(fakeReq({
      method: 'POST',
      url: '/skills/users/upload',
      headers: { 'X-User-Id': 'alice', 'Content-Type': mpBig.contentType },
      body: mpBig.body,
    }));
    assert.equal(bigRes.status, 413);
    assert.equal(bigRes.json().error, 'file_too_large');

    // 6. Validate invalid zip -> still HTTP 200 with valid=false
    const mpBad = buildMultipart('file', 'bad.zip', Buffer.from('not-a-zip'));
    const badVal = await dispatch(fakeReq({
      method: 'POST',
      url: '/skills/users/validate',
      headers: { 'X-User-Id': 'alice', 'Content-Type': mpBad.contentType },
      body: mpBad.body,
    }));
    assert.equal(badVal.status, 200);
    assert.equal(badVal.json().valid, false);
    assert.ok(badVal.json().errors.length > 0);

    // 7. POST /skills/users/{name}/sync-from-package -> copies L2 to L4
    const syncRes = await dispatch(fakeReq({
      method: 'POST',
      url: '/skills/users/pkg-alpha/sync-from-package',
      headers: { 'X-User-Id': 'alice' },
    }));
    assert.equal(syncRes.status, 200);
    const syncBody = syncRes.json();
    assert.equal(syncBody.userId, 'alice');
    assert.equal(syncBody.name, 'pkg-alpha');
    assert.deepEqual(syncBody.files, ['SKILL.md', 'refs/guide.md']);
    assert.deepEqual(syncBody.skipped, ['bin.dat']);
    const syncedRow = await svc.userSkillStore.findRow('alice', 'pkg-alpha');
    assert.ok(syncedRow && syncedRow.content.includes('Package alpha skill'));

    // Sync nonexistent package skill -> 404
    const syncMissing = await dispatch(fakeReq({
      method: 'POST',
      url: '/skills/users/no-such-pkg/sync-from-package',
      headers: { 'X-User-Id': 'alice' },
    }));
    assert.equal(syncMissing.status, 404);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('GET /debug/config/oaf returns full skill objects and aligns model/runtimeConfig with AgentScope', async () => {
  // Unset model / runtimeConfig -> null, full skill objects with disabled state
  const { dispatch } = createMountedTestService({
    frontmatter: { name: 'agent-a', version: '2.0.0' },
    loaderSkills: [
      { name: 'skill-a', description: 'Desc A', displayName: 'Skill A', version: '1.2', source: 'local', required: true, dynamic: false, declaredButMissing: false },
      { name: 'skill-b', description: 'Desc B', source: 'local-dynamic', dynamic: true },
    ],
    disabledSkills: ['skill-b'],
  });
  const res1 = await dispatch(fakeReq({ url: '/debug/config/oaf' }));
  assert.equal(res1.status, 200);
  const body1 = res1.json();
  assert.equal(body1.model, null);
  assert.equal(body1.runtimeConfig, null);
  assert.deepEqual(body1.skills, [
    {
      name: 'skill-a',
      description: 'Desc A',
      displayName: 'Skill A',
      version: '1.2',
      source: 'local',
      required: true,
      dynamic: false,
      declaredButMissing: false,
      enabled: true,
    },
    {
      name: 'skill-b',
      description: 'Desc B',
      displayName: '',
      version: '',
      source: 'local-dynamic',
      required: false,
      dynamic: true,
      declaredButMissing: false,
      enabled: false,
    },
  ]);

  // Set model / runtimeConfig -> structured objects
  const { dispatch: dispatch2 } = createMountedTestService({
    frontmatter: {
      name: 'agent-b',
      model: { provider: 'openai', name: 'gpt-4o' },
      runtimeConfig: { temperature: 0.2, maxTokens: 4096, requireConfirmation: true },
    },
    loaderSkills: [],
  });
  const res2 = await dispatch2(fakeReq({ url: '/debug/config/oaf' }));
  assert.equal(res2.status, 200);
  const body2 = res2.json();
  assert.deepEqual(body2.model, { provider: 'openai', name: 'gpt-4o' });
  assert.deepEqual(body2.runtimeConfig, { temperature: 0.2, maxTokens: 4096, requireConfirmation: true });
});

test('OafServerService wires loopGuardConfig, harnessConfig, toolGuard loop checks, and post-execute eviction', () => {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'oaf-evict-ws-'));
  try {
    const svc = Object.create(OafServerService.prototype);
    svc.ctx = { oafLoader: { frontmatter: {}, mcpMeta: new Map() } };
    svc.runtimes = new Map();
    svc.loopGuardConfig = parseLoopGuardConfig({
      AGENT_GUARD_LOOP_ENABLED: 'true',
      AGENT_GUARD_LOOP_MODE: 'enforce',
      AGENT_GUARD_LOOP_TOOL_SAME_ARGS_CONSECUTIVE_LIMIT: '2',
      AGENT_GUARD_LOOP_EXEMPT_TOOLS: 'browser_snapshot,*_status',
    });
    svc.harnessConfig = parseHarnessConfig({
      AGENT_TOOL_EVICTION_ENABLED: 'true',
      AGENT_TOOL_EVICTION_MAX_CHARS: '100',
      AGENT_TOOL_EVICTION_PREVIEW_CHARS: '40',
    });

    const rt = {
      sessionId: 'sess-loop',
      workspace: tmpWs,
      turnWhitelist: null,
      loopGuard: createLoopGuard(svc.loopGuardConfig),
    };
    svc.runtimes.set('sess-loop', rt);

    // 1st call allowed, 2nd identical call intercepted by LoopGuard
    assert.equal(svc.toolGuard({ agent: { id: 'sess-loop' }, name: 'read_file', input: { path: 'a.txt' } }), undefined);
    const blockedMsg = svc.toolGuard({ agent: { id: 'sess-loop' }, name: 'read_file', input: { path: 'a.txt' } });
    assert.ok(typeof blockedMsg === 'string' && blockedMsg.includes('[Guard]'));

    // Exempt tool is never intercepted even on repeated calls
    assert.equal(svc.toolGuard({ agent: { id: 'sess-loop' }, name: 'mcp__srv__get_job_status', input: { id: 1 } }), undefined);
    assert.equal(svc.toolGuard({ agent: { id: 'sess-loop' }, name: 'mcp__srv__get_job_status', input: { id: 1 } }), undefined);

    // Post-execute eviction truncates text > maxChars and writes full output to workspace
    const bigText = 'X'.repeat(250);
    const decision = svc.applyToolPostHooks(
      { agent: { id: 'sess-loop' }, name: 'read_file', callId: 'call-99' },
      { isError: false, content: [{ type: 'text', text: bigText }] },
      { kind: 'accept' },
    );
    assert.equal(decision.kind, 'accept');
    assert.ok(Array.isArray(decision.content));
    assert.ok(decision.content[0].text.startsWith('X'.repeat(40)));
    assert.match(decision.content[0].text, /Tool output truncated: 250 chars exceeds limit of 100 chars/);
    const evictedPath = path.join(tmpWs, '.evicted-tool-outputs', 'call-99.txt');
    assert.equal(fs.readFileSync(evictedPath, 'utf8'), bigText);

    // Short text is untouched
    const shortDecision = svc.applyToolPostHooks(
      { agent: { id: 'sess-loop' }, name: 'read_file', callId: 'call-100' },
      { isError: false, content: [{ type: 'text', text: 'short output' }] },
      { kind: 'accept' },
    );
    assert.equal(shortDecision.content, undefined);
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});
