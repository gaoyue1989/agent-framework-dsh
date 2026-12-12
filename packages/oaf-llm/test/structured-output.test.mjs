import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { systemRouteFromEnv, managedRouteFromConfig } from '../lib/index.js';
import { buildChatRequest } from '../lib/openai-wire.js';
import { AfOpenAiAdapter } from '../lib/adapter.js';

const SCHEMA = {
  type: 'object',
  properties: { answer: { type: 'string' } },
  required: ['answer'],
  additionalProperties: false,
};

const TOOLS = [
  {
    name: 'echo',
    description: 'Echo text',
    parameters: { type: 'object', properties: { text: { type: 'string' } } },
  },
];

const USER_MSG = {
  role: 'user',
  content: [{ type: 'text', text: 'hello' }],
  source: { kind: 'user' },
};

async function serveOk() {
  const seen = [];
  const server = createServer((req, res) => {
    const parts = [];
    req.on('data', (c) => parts.push(c));
    req.on('end', () => {
      const body = Buffer.concat(parts).toString('utf8');
      seen.push(body ? JSON.parse(body) : null);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"{\\"answer\\":\\"ok\\"}"},"finish_reason":null}]}\n\n'
        + 'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n'
        + 'data: [DONE]\n\n',
      );
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, seen, port: server.address().port };
}

async function drain(iterable) {
  const out = [];
  for await (const item of iterable) out.push(item);
  return out;
}

test('systemRouteFromEnv normalizes LLM_STRUCTURED_OUTPUT_MODE', () => {
  const base = { LLM_BASE_URL: 'http://127.0.0.1:8080/v1', LLM_MODEL_ID: 'm' };
  assert.equal(systemRouteFromEnv('sys', base).structuredOutputMode, 'without_tools');
  assert.equal(systemRouteFromEnv('sys', { ...base, LLM_STRUCTURED_OUTPUT_MODE: 'ALWAYS' }).structuredOutputMode, 'always');
  assert.equal(systemRouteFromEnv('sys', { ...base, LLM_STRUCTURED_OUTPUT_MODE: ' off ' }).structuredOutputMode, 'off');
  assert.equal(systemRouteFromEnv('sys', { ...base, LLM_STRUCTURED_OUTPUT_MODE: 'without_tools' }).structuredOutputMode, 'without_tools');
  assert.equal(systemRouteFromEnv('sys', { ...base, LLM_STRUCTURED_OUTPUT_MODE: 'bogus' }).structuredOutputMode, 'without_tools');
});

test('managedRouteFromConfig normalizes cfg.structuredOutputMode', () => {
  const base = { name: 'm1', baseUrl: 'http://127.0.0.1:8080/v1', modelId: 'm' };
  assert.equal(managedRouteFromConfig('managed:1', base).structuredOutputMode, 'without_tools');
  assert.equal(managedRouteFromConfig('managed:1', { ...base, structuredOutputMode: 'always' }).structuredOutputMode, 'always');
  assert.equal(managedRouteFromConfig('managed:1', { ...base, structuredOutputMode: ' OFF ' }).structuredOutputMode, 'off');
  assert.equal(managedRouteFromConfig('managed:1', { ...base, structuredOutputMode: 'bad' }).structuredOutputMode, 'without_tools');
});

test('buildChatRequest serializes response_format before applying extra', () => {
  const rf = { type: 'json_schema', json_schema: { name: 'structured_output', schema: SCHEMA, strict: true } };

  const viaOpts = buildChatRequest(
    { model: 'm', messages: [{ role: 'user', content: 'hi' }] },
    { responseFormat: rf, extra: { custom_param: 1 } },
  );
  assert.deepEqual(viaOpts.response_format, rf);
  assert.equal(viaOpts.custom_param, 1);
  assert.ok(Object.keys(viaOpts).indexOf('response_format') < Object.keys(viaOpts).indexOf('custom_param'));

  const viaRequest = buildChatRequest(
    { model: 'm', messages: [{ role: 'user', content: 'hi' }], responseFormat: rf },
    { extra: { custom_param: 2 } },
  );
  assert.deepEqual(viaRequest.response_format, rf);

  const overridden = buildChatRequest(
    { model: 'm', messages: [{ role: 'user', content: 'hi' }] },
    { responseFormat: rf, extra: { response_format: { type: 'json_object' } } },
  );
  assert.deepEqual(overridden.response_format, { type: 'json_object' });

  const omitted = buildChatRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal('response_format' in omitted, false);
});

test('AfOpenAiAdapter.stream applies structuredOutputMode matrix', async () => {
  const { server, seen, port } = await serveOk();
  try {
    const expectedRf = {
      type: 'json_schema',
      json_schema: { name: 'structured_output', schema: SCHEMA, strict: true },
    };

    const cases = [
      { mode: 'always', tools: undefined, outputSchema: SCHEMA, expectRf: true },
      { mode: 'always', tools: TOOLS, outputSchema: SCHEMA, expectRf: true },
      { mode: 'without_tools', tools: undefined, outputSchema: SCHEMA, expectRf: true },
      { mode: 'without_tools', tools: [], outputSchema: SCHEMA, expectRf: true },
      { mode: 'without_tools', tools: TOOLS, outputSchema: SCHEMA, expectRf: false },
      { mode: 'off', tools: undefined, outputSchema: SCHEMA, expectRf: false },
      { mode: 'off', tools: TOOLS, outputSchema: SCHEMA, expectRf: false },
      { mode: 'always', tools: undefined, outputSchema: undefined, expectRf: false },
    ];

    for (const c of cases) {
      seen.length = 0;
      const route = {
        provider: 'p',
        displayName: 'p',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: '',
        models: ['m'],
        dialect: 'openai',
        structuredOutputMode: c.mode,
        extra: {},
      };
      const adapter = new AfOpenAiAdapter({ routes: () => new Map([['p', route]]) });
      await drain(adapter.stream({
        provider: 'p',
        model: 'm',
        messages: [USER_MSG],
        tools: c.tools,
        outputSchema: c.outputSchema,
      }));
      assert.equal(seen.length, 1);
      if (c.expectRf) {
        assert.deepEqual(seen[0].response_format, expectedRf, `expected response_format for mode=${c.mode} tools=${Boolean(c.tools?.length)}`);
      } else {
        assert.equal('response_format' in seen[0], false, `expected no response_format for mode=${c.mode} tools=${Boolean(c.tools?.length)}`);
      }
    }
  } finally {
    server.close();
  }
});
