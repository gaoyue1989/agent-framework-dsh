/**
 * Session Skills & A2A Whitelist Parity unit tests (Bugs #2, #3, #4, #5):
 * - Bug #2: ?skills= whitelist filtering on GET /skills, /skills/available, /skills/parse-refs
 * - Bug #3: /Skill slash-command expansion whitelist enforcement (skills: [...], [], null/undefined)
 * - Bug #4: .skill-states.json disabled state on PVC (SkillStateStore + /skills + model <available_skills>)
 * - Bug #5: A2A message/send & message/stream metadata.skills & metadata.tools + issue #294
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import OafServerService from '../lib/index.js';
import {
  SkillStateStore,
  filterSkillNamesByWhitelist,
  normalizeSkillWhitelist,
  parseSkillsQueryParam,
  readDisabledSkillsFile,
} from '../lib/user-skills.js';

const THREE_SKILLS = [
  { name: 'support-only', displayName: '客服技能', description: '客服专用技能', version: '1.0.0' },
  { name: 'ops-only', displayName: '运维技能', description: '运维专用技能', version: '1.0.0' },
  { name: 'common-format', displayName: '共享技能', description: '共享技能', version: '1.0.0' },
];

function createTempConfigDir() {
  const dir = mkdtempSync(path.join(tmpdir(), 'oaf-skills-test-'));
  for (const [name, marker] of [
    ['support-only', 'SUPPORT_ONLY_BODY_7f3a'],
    ['ops-only', 'OPS_ONLY_BODY_9d2c'],
    ['common-format', 'COMMON_FORMAT_BODY_4e8b'],
  ]) {
    const sdir = path.join(dir, 'skills', name);
    mkdirSync(sdir, { recursive: true });
    writeFileSync(
      path.join(sdir, 'SKILL.md'),
      `---\nname: ${name}\ndescription: ${name} desc\nversion: 1.0.0\n---\n\n# ${name}\n\nBody marker: ${marker}\n`,
      'utf8',
    );
  }
  return dir;
}

function createFakePool(dbDisabled = []) {
  return {
    async query(sql) {
      if (String(sql).includes('package_skill_state')) {
        return [dbDisabled.map((name) => ({ name }))];
      }
      if (String(sql).includes('session_context')) {
        return [[]];
      }
      return [[]];
    },
  };
}

function createFakeUserSkillStore(rowsByUser = {}) {
  return {
    async listSkills(userId) {
      return rowsByUser[userId] ?? [];
    },
    async listTombstones() {
      return [];
    },
    async findRow() {
      return null;
    },
  };
}

function createTestServer({ configDir, dbDisabled = [], userSkills = {}, tools = [] } = {}) {
  const svc = Object.create(OafServerService.prototype);
  svc.config = { name: 'session-skills', slug: 'e2e/session-skills', version: '1.0.0', description: 'E2E', engine: 'dsh' };
  svc.pool = createFakePool(dbDisabled);
  svc.userSkillStore = createFakeUserSkillStore(userSkills);
  svc.skillStateStore = new SkillStateStore(svc.pool, {
    getConfigDir: () => svc.ctx.oafLoader?.config?.configDir ?? null,
  });
  svc.ctx = {
    oafLoader: {
      config: { configDir },
      frontmatter: { name: 'Session Skills E2E', version: '1.0.0', description: 'E2E' },
      promptText: '# Session Skills E2E Agent\n\nAnswer briefly.\n',
      skills: THREE_SKILLS.map((s) => ({ ...s })),
      mcpServers: [],
    },
    tools: {
      schemas: () => tools.map((name) => ({ name })),
    },
  };
  svc.stageProgressEnabled = () => false;
  return svc;
}

function makeReqRes(url, { method = 'GET', headers = {}, body = null } = {}) {
  const payload = body == null ? '' : (typeof body === 'string' ? body : JSON.stringify(body));
  const req = Readable.from(payload ? [Buffer.from(payload, 'utf8')] : []);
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
    flushHeaders() {},
  };
  return {
    req,
    res,
    json: () => JSON.parse(Buffer.concat(chunks).toString('utf8')),
    text: () => Buffer.concat(chunks).toString('utf8'),
  };
}

// ── Pure helpers ──────────────────────────────────────────────────────────────

test('pure helpers: parseSkillsQueryParam / normalizeSkillWhitelist / filterSkillNamesByWhitelist', () => {
  assert.equal(parseSkillsQueryParam(null), null);
  assert.equal(parseSkillsQueryParam(undefined), null);
  assert.equal(parseSkillsQueryParam(''), null);
  assert.equal(parseSkillsQueryParam('   '), null);
  assert.deepEqual([...parseSkillsQueryParam('support-only, ghost , support-only')], ['support-only', 'ghost']);

  assert.equal(normalizeSkillWhitelist(null), null);
  assert.equal(normalizeSkillWhitelist(undefined), null);
  assert.deepEqual([...normalizeSkillWhitelist([])], []);
  assert.deepEqual([...normalizeSkillWhitelist(['ops-only', ''])], ['ops-only']);
  assert.deepEqual([...normalizeSkillWhitelist('a,b')], ['a', 'b']);

  const all = new Set(['support-only', 'ops-only', 'common-format']);
  assert.deepEqual([...filterSkillNamesByWhitelist(all, null)], ['support-only', 'ops-only', 'common-format']);
  assert.deepEqual([...filterSkillNamesByWhitelist(all, [])], []);
  assert.deepEqual([...filterSkillNamesByWhitelist(all, ['support-only', 'ghost'])], ['support-only']);
});

// ── Bug #2: handleSkills ?skills= filtering ───────────────────────────────────

test('Bug #2: GET /skills, /skills/available, /skills/parse-refs honor ?skills= whitelist and ignore unknown names', async () => {
  const configDir = createTempConfigDir();
  try {
    const svc = createTestServer({
      configDir,
      userSkills: {
        alice: [{ name: 'my-l4', content: '---\ndisplayName: L4 Skill\ndescription: personal\n---\nbody' }],
      },
    });

    // 1.1 GET /skills without ?skills= -> all 3
    {
      const { req, res, json } = makeReqRes('/skills');
      await svc.handleSkills(req, res);
      assert.equal(res.statusCode, 200);
      assert.equal(json().length, 3);
    }

    // 1.2 & 1.3 GET /skills?skills=support-only -> 1
    {
      const { req, res, json } = makeReqRes('/skills?skills=support-only');
      await svc.handleSkills(req, res);
      assert.equal(res.statusCode, 200);
      assert.deepEqual(json().map((s) => s.name), ['support-only']);
    }

    // 1.4 GET /skills?skills=support-only,ghost -> ignores ghost
    {
      const { req, res, json } = makeReqRes('/skills?skills=support-only,ghost');
      await svc.handleSkills(req, res);
      assert.equal(res.statusCode, 200);
      assert.deepEqual(json().map((s) => s.name), ['support-only']);
    }

    // Empty ?skills= -> unrestricted
    {
      const { req, res, json } = makeReqRes('/skills?skills=');
      await svc.handleSkills(req, res);
      assert.equal(res.statusCode, 200);
      assert.equal(json().length, 3);
    }

    // 1.5 & 1.6 GET /skills/available?skills=support-only -> excludes ops-only
    {
      const { req, res, json } = makeReqRes('/skills/available?skills=support-only');
      await svc.handleSkills(req, res);
      assert.equal(res.statusCode, 200);
      assert.deepEqual(json().map((s) => s.name), ['support-only']);
    }

    // GET /skills/available with userId + ?skills= filters merged L4 too
    {
      const { req, res, json } = makeReqRes('/skills/available?userId=alice&skills=my-l4');
      await svc.handleSkills(req, res);
      assert.equal(res.statusCode, 200);
      assert.deepEqual(json().map((s) => s.name), ['my-l4']);
    }

    // 1.7 GET /skills/parse-refs?message=/support-only /ops-only&skills=support-only -> only support-only
    {
      const { req, res, json } = makeReqRes(
        '/skills/parse-refs?message=%2Fsupport-only%20%2Fops-only&skills=support-only',
      );
      await svc.handleSkills(req, res);
      assert.equal(res.statusCode, 200);
      assert.deepEqual(json(), { skills: ['support-only'], count: 1 });
    }

    // parse-refs without ?skills= -> both
    {
      const { req, res, json } = makeReqRes('/skills/parse-refs?message=%2Fsupport-only%20%2Fops-only');
      await svc.handleSkills(req, res);
      assert.equal(res.statusCode, 200);
      assert.deepEqual(json(), { skills: ['support-only', 'ops-only'], count: 2 });
    }
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
});

// ── Bug #3: /Skill slash-command whitelist enforcement ────────────────────────

test('Bug #3: /Skill expansion enforces turn skills whitelist ([...], [], null/undefined)', async () => {
  const configDir = createTempConfigDir();
  try {
    const svc = createTestServer({ configDir });

    // 5.1 /ops-only NOT in whitelist ["support-only"] -> stays raw text
    const blocked = await svc.injectTurnSkills('/ops-only 这个技能的内容是什么', {
      userId: 'debug-user',
      skills: ['support-only'],
    });
    assert.equal(blocked, '/ops-only 这个技能的内容是什么');
    assert.ok(!blocked.includes('OPS_ONLY_BODY_9d2c'));

    // 5.2 /ops-only IN whitelist ["ops-only"] -> expanded
    const allowed = await svc.injectTurnSkills('/ops-only 这个技能的内容是什么', {
      userId: 'debug-user',
      skills: ['ops-only'],
    });
    assert.ok(allowed.includes('[/Skill:ops-only]'));
    assert.ok(allowed.includes('OPS_ONLY_BODY_9d2c'));

    // skills: [] -> NO skills allowed, all remain raw text
    const empty = await svc.injectTurnSkills('/ops-only /support-only', {
      userId: 'debug-user',
      skills: [],
    });
    assert.equal(empty, '/ops-only /support-only');

    // skills: null / undefined -> unrestricted
    const unrestrictedNull = await svc.injectTurnSkills('/ops-only hello', {
      userId: 'debug-user',
      skills: null,
    });
    assert.ok(unrestrictedNull.includes('OPS_ONLY_BODY_9d2c'));

    const unrestrictedUndef = await svc.injectTurnSkills('/support-only hello', {
      userId: 'debug-user',
    });
    assert.ok(unrestrictedUndef.includes('SUPPORT_ONLY_BODY_7f3a'));
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
});

// ── Bug #4: .skill-states.json on PVC + DB union ──────────────────────────────

test('Bug #4: .skill-states.json disables skills across /skills view, /Skill injection, and model <available_skills>', async () => {
  const configDir = createTempConfigDir();
  const statesPath = path.join(configDir, 'skills', '.skill-states.json');
  try {
    const svc = createTestServer({ configDir, dbDisabled: [] });

    // Write ["ops-only"] directly to {configDir}/skills/.skill-states.json (PVC write)
    writeFileSync(statesPath, JSON.stringify(['ops-only']), 'utf8');

    // 6.2 GET /skills?skills=ops-only -> [] (length 0)
    {
      const { req, res, json } = makeReqRes('/skills?skills=ops-only');
      await svc.handleSkills(req, res);
      assert.equal(res.statusCode, 200);
      assert.equal(json().length, 0);
    }

    // GET /skills -> only 2 enabled skills
    {
      const { req, res, json } = makeReqRes('/skills');
      await svc.handleSkills(req, res);
      assert.equal(res.statusCode, 200);
      assert.deepEqual(json().map((s) => s.name), ['support-only', 'common-format']);
    }

    // GET /skills/manage -> still lists all 3 with enabled flag
    {
      const { req, res, json } = makeReqRes('/skills/manage');
      await svc.handleSkills(req, res);
      assert.equal(res.statusCode, 200);
      assert.deepEqual(json(), [
        { name: 'support-only', enabled: true },
        { name: 'ops-only', enabled: false },
        { name: 'common-format', enabled: true },
      ]);
    }

    // 6.3 Model-side <available_skills>: even when skills: ["ops-only"] is requested, disabled skill is excluded
    const rt = { sessionId: 's-disabled', threadId: 't-1', workspace: '/tmp/ws' };
    await svc.prepareTurnContext(rt, { skills: ['ops-only'] });
    assert.deepEqual(rt.turnSkills, []);
    const sysPrompt = svc.systemPromptFor(rt, []);
    assert.ok(!sysPrompt.includes('ops-only'));

    // Also excluded when skills is null (unrestricted)
    await svc.prepareTurnContext(rt, { skills: null });
    assert.deepEqual(rt.turnSkills.map((s) => s.name), ['support-only', 'common-format']);
    const sysPromptAll = svc.systemPromptFor(rt, []);
    assert.ok(sysPromptAll.includes('support-only'));
    assert.ok(!sysPromptAll.includes('ops-only'));

    // /Skill injection also excludes disabled ops-only even if listed in skills
    const injected = await svc.injectTurnSkills('/ops-only check', { userId: 'debug-user', skills: ['ops-only'] });
    assert.equal(injected, '/ops-only check');

    // Clear .skill-states.json back to [] -> immediately re-enabled without restart
    writeFileSync(statesPath, '[]', 'utf8');
    await svc.prepareTurnContext(rt, { skills: ['ops-only'] });
    assert.deepEqual(rt.turnSkills.map((s) => s.name), ['ops-only']);

    // DB + file union & malformed JSON fail-soft
    const svcUnion = createTestServer({ configDir, dbDisabled: ['common-format'] });
    writeFileSync(statesPath, JSON.stringify(['ops-only']), 'utf8');
    const merged = await svcUnion.skillStateStore.disabledSet();
    assert.deepEqual([...merged].sort(), ['common-format', 'ops-only']);

    writeFileSync(statesPath, '{not valid json', 'utf8');
    assert.deepEqual([...readDisabledSkillsFile(statesPath)], []);
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
});

// ── Bug #5: A2A metadata.skills & metadata.tools + issue #294 ─────────────────

test('Bug #5: A2A parseA2aMessage & handleA2A (message/send & message/stream) forward metadata.skills & metadata.tools + issue #294', async () => {
  const configDir = createTempConfigDir();
  try {
    const svc = createTestServer({
      configDir,
      tools: ['mcp__tools-a__query', 'mcp__tools-b__search', 'read_file'],
    });

    // Capture startTurn arguments while running prepareTurnContext for real
    const captured = [];
    svc.startTurn = async (opts) => {
      const rt = {
        sessionId: opts.sessionId,
        threadId: opts.sessionId,
        workspace: '/tmp/ws',
        turnOpen: false,
        lastAssistantText: 'ok',
      };
      await svc.prepareTurnContext(rt, { tools: opts.tools ?? null, skills: opts.skills ?? null });
      captured.push({ opts, rt });
      if (opts.writer) {
        opts.writer.event(1, { type: 'AGENT_START' });
        opts.writer.event(2, { type: 'AGENT_END' });
      }
      return { ok: true, rt };
    };

    // 7.1 & 7.2: message/send with metadata.skills & metadata.tools
    {
      const { req, res, json } = makeReqRes('/', {
        method: 'POST',
        body: {
          jsonrpc: '2.0',
          id: 1,
          method: 'message/send',
          params: {
            message: {
              role: 'user',
              kind: 'message',
              messageId: 'e2e-sk-1',
              parts: [{ kind: 'text', text: '/ops-only 你好' }],
              metadata: {
                userId: 'debug-user',
                sessionId: 'e2e-sk-a2a-1',
                skills: ['support-only'],
                tools: ['query'],
              },
            },
            configuration: { blocking: true },
          },
        },
      });
      await svc.handleA2A(req, res);
      assert.equal(res.statusCode, 200);
      assert.equal(json().result.contextId, 'e2e-sk-a2a-1');

      const last = captured.at(-1);
      assert.equal(last.opts.sessionId, 'e2e-sk-a2a-1');
      assert.deepEqual(last.opts.skills, ['support-only']);
      assert.deepEqual(last.opts.tools, ['query']);
      // /ops-only was NOT expanded because skills=['support-only']
      assert.equal(last.opts.text, '/ops-only 你好');
      // Model-side turnSkills has only support-only (not ops-only)
      assert.deepEqual(last.rt.turnSkills.map((s) => s.name), ['support-only']);
      const sysPrompt = svc.systemPromptFor(last.rt, []);
      assert.ok(sysPrompt.includes('support-only'));
      assert.ok(!sysPrompt.includes('ops-only'));
      // Model-side tool whitelist resolved query (mcp__tools-a__query), excluding search
      assert.ok(last.rt.turnWhitelist instanceof Set);
      assert.ok(last.rt.turnWhitelist.has('mcp__tools-a__query'));
      assert.ok(!last.rt.turnWhitelist.has('mcp__tools-b__search'));
    }

    // 7B (issue #294): messageId === "sessionId" must NOT clobber metadata.sessionId
    {
      const { req, res, json } = makeReqRes('/', {
        method: 'POST',
        body: {
          jsonrpc: '2.0',
          id: 2,
          method: 'message/send',
          params: {
            message: {
              role: 'user',
              kind: 'message',
              messageId: 'sessionId',
              parts: [{ kind: 'text', text: '你好，简要回答' }],
              metadata: {
                userId: 'debug-user',
                sessionId: 'e2e-sk-a2a-clash-294',
                skills: ['support-only'],
                tools: ['query'],
              },
            },
            configuration: { blocking: true },
          },
        },
      });
      await svc.handleA2A(req, res);
      assert.equal(res.statusCode, 200);
      assert.equal(json().result.contextId, 'e2e-sk-a2a-clash-294');

      const last = captured.at(-1);
      assert.equal(last.opts.sessionId, 'e2e-sk-a2a-clash-294');
      assert.deepEqual(last.rt.turnSkills.map((s) => s.name), ['support-only']);
      assert.ok(last.rt.turnWhitelist.has('mcp__tools-a__query'));
      assert.ok(!last.rt.turnWhitelist.has('mcp__tools-b__search'));
    }

    // message/stream also forwards metadata.skills (including empty []) and metadata.tools
    {
      const { req, res, text } = makeReqRes('/', {
        method: 'POST',
        body: {
          jsonrpc: '2.0',
          id: 3,
          method: 'message/stream',
          params: {
            message: {
              role: 'user',
              kind: 'message',
              messageId: 'sessionId',
              parts: [{ kind: 'text', text: 'stream test' }],
              metadata: {
                userId: 'debug-user',
                sessionId: 'e2e-sk-a2a-stream-1',
                skills: [],
                tools: [],
              },
            },
          },
        },
      });
      await svc.handleA2A(req, res);
      assert.ok(text().includes('"state":"completed"'));
      const last = captured.at(-1);
      assert.equal(last.opts.sessionId, 'e2e-sk-a2a-stream-1');
      assert.deepEqual(last.opts.skills, []);
      assert.deepEqual(last.opts.tools, []);
      assert.deepEqual(last.rt.turnSkills, []);
      assert.equal(last.rt.turnWhitelist.size, 0);
    }
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
});
