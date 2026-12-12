/**
 * Integration & contract tests for upstream delta wiring (db975c5e, ceb59ad4, 1950a9fb)
 * into packages/oaf-server.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import {
  ModelCatalog,
  ModelConfigStore,
  buildLlmConfig,
  systemLlmFromEnv,
  validateStructuredOutputMode,
} from '../lib/model-catalog.js';
import {
  createTurnSerializer,
  parseStructuredOutputJson,
  structuredOutputFrame,
} from '../lib/frames.js';
import { projectRequest } from '../lib/model-wire.js';
import OafServerService, { MIGRATIONS } from '../lib/index.js';

function fakeReq({ method = 'GET', url = '/', headers = {}, body = null } = {}) {
  const buf = body == null ? Buffer.alloc(0) : (Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)));
  const stream = Readable.from(buf.length ? [buf] : []);
  stream.method = method;
  stream.url = url;
  stream.headers = headers;
  return stream;
}

function fakeRes() {
  let statusCode = 200;
  let headers = {};
  const chunks = [];
  return {
    writeHead(code, hdrs = {}) {
      statusCode = code;
      headers = { ...hdrs };
    },
    write(chunk) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    },
    end(chunk) {
      if (chunk != null) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    },
    get status() { return statusCode; },
    get headers() { return headers; },
    get text() { return Buffer.concat(chunks).toString('utf8'); },
    json() { return JSON.parse(this.text); },
  };
}

function mockModelPool() {
  const rows = new Map();
  return {
    rows,
    async query(sql, params = []) {
      const s = sql.trim();
      if (s.startsWith('INSERT INTO model_config')) {
        const [
          id, name, provider, model_id, base_url, api_key, temperature, max_tokens, timeout_seconds,
          enable_thinking, reasoning_effort, frequency_penalty, context_length, structured_output_mode,
          enabled, is_default, is_fallback,
        ] = params;
        rows.set(id, {
          id, name, provider, model_id, base_url, api_key, temperature, max_tokens, timeout_seconds,
          enable_thinking, reasoning_effort, frequency_penalty, context_length, structured_output_mode,
          enabled, is_default, is_fallback, created_at: '2026-12-12 00:00:00', updated_at: '2026-12-12 00:00:00',
        });
        return [{ affectedRows: 1 }];
      }
      if (s.startsWith('UPDATE model_config SET name = ?')) {
        const [
          name, provider, model_id, base_url, api_key, temperature, max_tokens, timeout_seconds,
          enable_thinking, reasoning_effort, frequency_penalty, context_length, structured_output_mode,
          enabled, is_default, is_fallback, id,
        ] = params;
        const prev = rows.get(id) ?? {};
        rows.set(id, {
          ...prev,
          id, name, provider, model_id, base_url, api_key, temperature, max_tokens, timeout_seconds,
          enable_thinking, reasoning_effort, frequency_penalty, context_length, structured_output_mode,
          enabled, is_default, is_fallback,
        });
        return [{ affectedRows: 1 }];
      }
      if (s.includes('FROM model_config WHERE id = ?')) {
        const r = rows.get(params[0]);
        return [r ? [r] : []];
      }
      if (s.includes('FROM model_config WHERE name = ?')) {
        const found = [...rows.values()].find((r) => r.name === params[0]);
        return [found ? [found] : []];
      }
      if (s.includes('FROM model_config WHERE is_default = 1')) {
        const found = [...rows.values()].find((r) => r.is_default === 1);
        return [found ? [{ id: found.id }] : []];
      }
      if (s.includes('FROM model_config WHERE is_fallback = 1')) {
        const found = [...rows.values()].find((r) => r.is_fallback === 1);
        return [found ? [{ id: found.id }] : []];
      }
      if (s.includes('FROM model_config WHERE enabled = 1')) {
        return [[...rows.values()].filter((r) => r.enabled === 1)];
      }
      if (s.includes('FROM model_config')) {
        return [[...rows.values()]];
      }
      return [[]];
    },
  };
}

test('model-catalog: structuredOutputMode validation, CRUD, buildLlmConfig, and systemLlmFromEnv', async () => {
  assert.equal(validateStructuredOutputMode(undefined), null);
  assert.equal(validateStructuredOutputMode(null), null);
  assert.equal(validateStructuredOutputMode('always'), null);
  assert.equal(validateStructuredOutputMode('without_tools'), null);
  assert.equal(validateStructuredOutputMode('off'), null);
  assert.equal(validateStructuredOutputMode(' ALWAYS '), null);
  assert.equal(
    validateStructuredOutputMode('bogus'),
    'structuredOutputMode must be one of [always, without_tools, off]: bogus',
  );

  const sysDefault = systemLlmFromEnv({});
  assert.equal(sysDefault.structuredOutputMode, 'without_tools');
  const sysAlways = systemLlmFromEnv({ LLM_STRUCTURED_OUTPUT_MODE: 'always' });
  assert.equal(sysAlways.structuredOutputMode, 'always');
  const sysInvalid = systemLlmFromEnv({ LLM_STRUCTURED_OUTPUT_MODE: 'invalid' });
  assert.equal(sysInvalid.structuredOutputMode, 'without_tools');

  const pool = mockModelPool();
  const store = new ModelConfigStore(pool);
  await store.insert({
    id: 'm1',
    name: 'Model One',
    provider: 'openai',
    modelId: 'gpt-4o',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-1234567890',
    temperature: 0.3,
    maxTokens: 4096,
    timeoutSeconds: 60,
    enableThinking: false,
    reasoningEffort: null,
    frequencyPenalty: null,
    contextLength: 128000,
    structuredOutputMode: 'always',
    enabled: true,
    isDefault: false,
    isFallback: false,
  });

  const loaded = await store.findById('m1');
  assert.equal(loaded.structuredOutputMode, 'always');

  const llmCfg = buildLlmConfig(loaded, sysDefault);
  assert.equal(llmCfg.structuredOutputMode, 'always');

  await store.update({ ...loaded, structuredOutputMode: 'off' });
  const updated = await store.findById('m1');
  assert.equal(updated.structuredOutputMode, 'off');

  const catalog = new ModelCatalog(store, sysAlways);
  const opts = await catalog.options(true);
  assert.equal(opts[0].toJSON().structured_output_mode, 'always');
  assert.equal(opts[1].toJSON().structured_output_mode, 'off');
});

test('handleModels: POST/PATCH validate structuredOutputMode (HTTP 400) and GET returns structured_output_mode', async () => {
  const pool = mockModelPool();
  const store = new ModelConfigStore(pool);
  const catalog = new ModelCatalog(store, systemLlmFromEnv({ LLM_MODEL_ID: 'sys-m', LLM_STRUCTURED_OUTPUT_MODE: 'always' }));
  const svc = Object.create(OafServerService.prototype);
  svc.modelCatalog = catalog;
  svc.defaultModelIdCache = 'system';
  svc.json = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };

  // POST invalid structuredOutputMode -> 400
  const badRes = fakeRes();
  await svc.handleModels(fakeReq({
    method: 'POST',
    url: '/models',
    body: { name: 'bad', modelId: 'm', baseUrl: 'http://x/v1', structuredOutputMode: 'nope' },
  }), badRes);
  assert.equal(badRes.status, 400);
  assert.equal(badRes.json().message, 'structuredOutputMode must be one of [always, without_tools, off]: nope');

  // POST valid structuredOutputMode -> 200
  const okRes = fakeRes();
  await svc.handleModels(fakeReq({
    method: 'POST',
    url: '/models',
    body: { name: 'good', modelId: 'm', baseUrl: 'http://x/v1', structuredOutputMode: 'off' },
  }), okRes);
  assert.equal(okRes.status, 200);
  const created = okRes.json();
  assert.equal(created.structured_output_mode, 'off');

  // PATCH invalid -> 400
  const badPatch = fakeRes();
  await svc.handleModels(fakeReq({
    method: 'PATCH',
    url: `/models/${created.id}`,
    body: { structuredOutputMode: 'wrong' },
  }), badPatch);
  assert.equal(badPatch.status, 400);
  assert.equal(badPatch.json().message, 'structuredOutputMode must be one of [always, without_tools, off]: wrong');

  // PATCH valid -> 200
  const okPatch = fakeRes();
  await svc.handleModels(fakeReq({
    method: 'PATCH',
    url: `/models/${created.id}`,
    body: { structuredOutputMode: 'always' },
  }), okPatch);
  assert.equal(okPatch.status, 200);
  assert.equal(okPatch.json().structured_output_mode, 'always');

  // GET /models/system -> structured_output_mode
  const sysRes = fakeRes();
  await svc.handleModels(fakeReq({ method: 'GET', url: '/models/system' }), sysRes);
  assert.equal(sysRes.status, 200);
  assert.equal(sysRes.json().structured_output_mode, 'always');
});

test('outputSchema validation, presetTurn conflict, projectRequest, and structured_output SSE frame', async () => {
  // parseStructuredOutputJson handles plain JSON and fenced JSON
  assert.deepEqual(parseStructuredOutputJson('{"answer":"ok"}'), { ok: true, data: { answer: 'ok' } });
  assert.deepEqual(parseStructuredOutputJson('```json\n{"a":1}\n```'), { ok: true, data: { a: 1 } });
  assert.deepEqual(parseStructuredOutputJson('not json'), { ok: false, data: null });

  const s = createTurnSerializer({ sessionId: 'sess-1', turnId: 'turn-1' });
  const frame = structuredOutputFrame(s, { answer: 'ok' });
  assert.equal(frame.type, 'structured_output');
  assert.equal(frame.session_id, 'sess-1');
  assert.deepEqual(frame.data, { answer: 'ok' });

  // projectRequest forwards outputSchema when set
  const schema = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] };
  const projected = projectRequest({ messages: [] }, { tools: [], outputSchema: schema });
  assert.deepEqual(projected.outputSchema, schema);
  const projectedNoSchema = projectRequest({ messages: [] }, { tools: [] });
  assert.equal('outputSchema' in projectedNoSchema, false);

  // handleChat: presetTurn + outputSchema conflict & invalid outputSchema
  const svc = Object.create(OafServerService.prototype);
  svc.config = { turnSystemPromptEnabled: false };
  const errors = [];
  svc.chatError = (_res, sid, msg) => { errors.push({ sid, msg }); };

  await svc.handleChat(fakeReq({
    method: 'POST',
    url: '/threads/chat',
    body: {
      sessionId: 's-conflict',
      presetTurn: { question: 'q', answer: 'a' },
      outputSchema: schema,
    },
  }), fakeRes());
  assert.equal(errors.length, 1);
  assert.equal(errors[0].msg, 'preset_turn_conflict: presetTurn cannot be combined with message, fileIds, or outputSchema');

  await svc.handleChat(fakeReq({
    method: 'POST',
    url: '/threads/chat',
    body: {
      sessionId: 's-invalid',
      message: 'hi',
      outputSchema: {},
    },
  }), fakeRes());
  assert.equal(errors.length, 2);
  assert.match(errors[1].msg, /^invalid_output_schema:/);
});

test('/debug/monitor/guard and /debug/api/monitor/guard forward query params to monitor.guard', async () => {
  const calls = [];
  const svc = Object.create(OafServerService.prototype);
  svc.monitor = {
    async guard(params) {
      calls.push(params);
      return { connected: true, items: [], summary: { total: 0 } };
    },
  };

  const res1 = fakeRes();
  await svc.handleDebugMonitor(fakeReq({
    method: 'GET',
    url: '/debug/monitor/guard?from=2026-12-01&to=2026-12-12&model=Kev-4b&mode=shadow&verdict=MISSING_TOOL_CALL&sessionId=s1&userId=u1&beforeId=99&limit=25&includeSummary=false&includeRequest=true',
  }), res1);
  assert.equal(res1.status, 200);
  assert.deepEqual(calls[0], {
    from: '2026-12-01',
    to: '2026-12-12',
    model: 'Kev-4b',
    mode: 'shadow',
    verdict: 'MISSING_TOOL_CALL',
    sessionId: 's1',
    userId: 'u1',
    beforeId: 99,
    limit: 25,
    includeSummary: false,
    includeRequest: true,
  });

  const res2 = fakeRes();
  await svc.handleDebugMonitor(fakeReq({
    method: 'GET',
    url: '/debug/api/monitor/guard?limit=10',
  }), res2);
  assert.equal(res2.status, 200);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].limit, 10);
  assert.equal(calls[1].includeSummary, true);
  assert.equal(calls[1].includeRequest, false);
});

test('handleDebugConfigEnv includes llm.structured_output_mode', () => {
  const svc = Object.create(OafServerService.prototype);
  svc.config = {};
  svc.ctx = {};
  const prev = process.env.LLM_STRUCTURED_OUTPUT_MODE;
  process.env.LLM_STRUCTURED_OUTPUT_MODE = 'always';
  try {
    const res = fakeRes();
    svc.handleDebugConfigEnv(fakeReq({ url: '/debug/config/env' }), res);
    assert.equal(res.status, 200);
    assert.equal(res.json().llm.structured_output_mode, 'always');
  } finally {
    if (prev === undefined) delete process.env.LLM_STRUCTURED_OUTPUT_MODE;
    else process.env.LLM_STRUCTURED_OUTPUT_MODE = prev;
  }
});

test('MIGRATIONS includes V18 (model_config.structured_output_mode) and V19 (guard_judge_log)', () => {
  const v18 = MIGRATIONS.find((m) => m.version === 18);
  assert.ok(v18, 'V18 migration must exist');
  assert.ok(v18.sql.some((s) => s.includes('structured_output_mode') && s.includes('INFORMATION_SCHEMA.COLUMNS')));

  const v19 = MIGRATIONS.find((m) => m.version === 19);
  assert.ok(v19, 'V19 migration must exist');
  assert.ok(v19.sql.some((s) => s.includes('CREATE TABLE IF NOT EXISTS guard_judge_log')));

  // Ensure versions are strictly 1..19 without gaps
  assert.deepEqual(MIGRATIONS.map((m) => m.version), Array.from({ length: MIGRATIONS.length }, (_, i) => i + 1));
});
