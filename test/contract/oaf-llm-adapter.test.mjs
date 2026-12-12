/**
 * @oaf/oaf-llm 适配器的传输层契约：发出去的请求（地址 / 头 / 体）、收回来的流（SSE → dsh chunk）、
 * 失败与超时映射、路由能力声明。请求体形态的逐字段对位见 openai-wire.test.mjs（回放 AF 录制件）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { AfOpenAiAdapter, AF_RETRY_POLICY } from '../../packages/oaf-llm/lib/adapter.js';
import { dialectFromEnv, systemRouteFromEnv } from '../../packages/oaf-llm/lib/index.js';

const route = (extra = {}) => ({
  provider: 'oaf-system', displayName: 'oaf-system', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'sk-test-1234',
  models: ['e2e-mock-model'], temperature: 0.3, maxTokens: 16384, dialect: 'openai', extra: {}, ...extra,
});
const adapterFor = (r) => new AfOpenAiAdapter({ routes: () => new Map([['oaf-system', r]]) });
const sse = (payloads) => payloads.map((p) => `data: ${typeof p === 'string' ? p : JSON.stringify(p)}\n\n`).join('');
const chunk = (delta, finish_reason = null) => ({ id: 'chatcmpl-x', object: 'chat.completion.chunk', model: 'e2e-mock-model', choices: [{ index: 0, delta, finish_reason }] });
const USAGE = { prompt_tokens: 200, completion_tokens: 50, total_tokens: 250 };

/** 起一个记录请求并回放给定响应的本地服务。 */
async function serve(handler) {
  const seen = [];
  const server = createServer((req, res) => {
    const parts = [];
    req.on('data', (c) => parts.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(parts).toString('utf8');
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: body ? JSON.parse(body) : null });
      handler(req, res, body);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, seen, port: server.address().port };
}
const collect = async (iterable) => {
  const out = [];
  for await (const item of iterable) out.push(item);
  return out;
};

const userMsg = { role: 'user', content: [{ type: 'text', text: '[E2E:tool:echo](wire-echo)' }], source: { kind: 'user' } };

test('能力声明：AF 的重试策略（3 次尝试 / 2s 起步 / 30s 封顶；空回复不重试）、图片输入、模型目录', async () => {
  const adapter = adapterFor(route());
  assert.deepEqual(adapter.providerRetryPolicy('oaf-system'), { ...AF_RETRY_POLICY, maxRetries: 2 });
  assert.deepEqual(AF_RETRY_POLICY.retryableCodes, ['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT']);
  assert.deepEqual(adapter.providerInfo('oaf-system'), { id: 'oaf-system', name: 'oaf-system' });
  assert.deepEqual(await adapter.listModels('oaf-system'), [{ provider: 'oaf-system', id: 'e2e-mock-model', name: 'e2e-mock-model', inputModalities: ['text', 'image'] }]);
  assert.equal(adapter.resolveModel('oaf-system', 'e2e-mock-model').context.contextWindow, 128_000);
  assert.equal(adapterFor(route({ contextWindow: 32000 })).resolveModel('oaf-system', 'm').context.contextWindow, 32000);
  assert.throws(() => adapter.resolveModel('nope', 'm'), /no route "nope"/);
});

test('请求：POST <base>/chat/completions，AF 请求头，消息 name 与工具调用回放形态', async () => {
  const { server, seen, port } = await serve((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(sse([chunk({ role: 'assistant' }), chunk({ content: '端到端链路畅通' }), chunk({}, 'stop'), { ...chunk({}), choices: [], usage: USAGE }, '[DONE]']));
  });
  try {
    const adapter = adapterFor(route({ baseUrl: `http://127.0.0.1:${port}/v1` }));
    const chunks = await collect(adapter.stream({
      provider: 'oaf-system', model: 'e2e-mock-model', temperature: 0.3, maxTokens: 16384,
      oafNames: { system: 'system', user: 'wire-user', assistant: 'E2E Test Agent' },
      messages: [
        { role: 'system', content: [{ type: 'text', text: '# E2E 测试助手' }] },
        userMsg,
        { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'echo', arguments: '{"text":"wire-echo"}' }] },
        { role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: '"echo: 端到端回显内容"' }] },
      ],
      tools: [{ name: 'echo', description: 'Echo back the input text.', parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }],
    }));
    assert.equal(seen.length, 1);
    const req = seen[0];
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/chat/completions');
    assert.equal(req.headers['content-type'], 'application/json');
    assert.equal(req.headers['user-agent'], 'agentscope-java/2.0.4; java/21.0.12.1; platform/Linux');
    assert.equal(req.headers.authorization, 'Bearer sk-test-1234');
    // 除 node:http 自带的 host / connection / content-length 外，只有 AF 的三个头（fetch 会多出 accept / accept-encoding 等）
    assert.deepEqual(Object.keys(req.headers).filter((k) => !['host', 'connection', 'content-length'].includes(k)).sort(), ['authorization', 'content-type', 'user-agent']);
    assert.deepEqual(req.body, {
      model: 'e2e-mock-model',
      messages: [
        { role: 'system', content: '# E2E 测试助手', name: 'system' },
        { role: 'user', content: '[E2E:tool:echo](wire-echo)', name: 'wire-user' },
        { role: 'assistant', content: '', name: 'E2E_Test_Agent', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'echo', arguments: '{"text":"wire-echo"}' } }] },
        { role: 'tool', content: '"echo: 端到端回显内容"', tool_call_id: 'call_1' },
      ],
      stream: true,
      stream_options: { include_usage: true },
      temperature: 0.3,
      max_tokens: 16384,
      tools: [{ type: 'function', function: { name: 'echo', description: 'Echo back the input text.', parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } } }],
    });
    assert.deepEqual(chunks, [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: '端到端链路畅通' },
      { type: 'block-end', index: 0, block: { type: 'text', text: '端到端链路畅通' } },
      { type: 'usage', usage: { inputTokens: 200, outputTokens: 50, totalTokens: 250 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]);
  } finally {
    server.close();
  }
});

test('工具调用流 → dsh chunk 序列；采样缺省回落到路由配置；空密钥不带 Authorization', async () => {
  const { server, seen, port } = await serve((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(sse([
      { id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_f1ac', type: 'function', function: { name: 'get_current_time', arguments: '' } }] }, finish_reason: null }] },
      chunk({ tool_calls: [{ index: 0, function: { arguments: '{"timezone": "Asia/Shanghai"}' } }] }),
      chunk({}, 'tool_calls'),
      '[DONE]',
    ]));
  });
  try {
    const adapter = adapterFor(route({ baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: '' }));
    const chunks = await collect(adapter.stream({ provider: 'oaf-system', model: 'e2e-mock-model', messages: [userMsg] }));
    assert.equal(seen[0].headers.authorization, undefined);
    assert.deepEqual([seen[0].body.temperature, seen[0].body.max_tokens, seen[0].body.tools], [0.3, 16384, undefined]);
    assert.deepEqual(chunks, [
      { type: 'block-start', index: 0, blockType: 'tool-call' },
      { type: 'tool-call-delta', index: 0, id: 'call_f1ac', name: 'get_current_time', argumentsDelta: '' },
      { type: 'tool-call-delta', index: 0, id: 'call_f1ac', argumentsDelta: '{"timezone": "Asia/Shanghai"}' },
      { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_f1ac', name: 'get_current_time', arguments: '{"timezone": "Asia/Shanghai"}' } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ]);
  } finally {
    server.close();
  }
});

test('失败映射：401 → AUTH、429 → RATE_LIMIT、500 → SERVER（均带 status）；流内 error 事件按码解析', async () => {
  for (const [status, code] of [[401, 'AUTH'], [429, 'RATE_LIMIT'], [500, 'SERVER']]) {
    const { server, port } = await serve((_req, res) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end('{"error":{"message":"boom"}}'); });
    try {
      await assert.rejects(collect(adapterFor(route({ baseUrl: `http://127.0.0.1:${port}/v1` })).stream({ provider: 'oaf-system', model: 'm', messages: [userMsg] })),
        (err) => err.code === code && err.failure?.status === status && err.message.startsWith(`OpenAI API request failed with status ${status} |`));
    } finally { server.close(); }
  }
  const { server, port } = await serve((_req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end('data: {"error":{"message":"rate limited","code":"rate_limit_exceeded"}}\n\n'); });
  try {
    await assert.rejects(collect(adapterFor(route({ baseUrl: `http://127.0.0.1:${port}/v1` })).stream({ provider: 'oaf-system', model: 'm', messages: [userMsg] })),
      (err) => err.code === 'RATE_LIMIT' && err.message === 'OpenAI API error in streaming response: rate limited');
  } finally { server.close(); }
});

test('空闲超时：流停顿超过 LLM_TIMEOUT → TIMEOUT；调用方中止 → ABORTED', async () => {
  const { server, port } = await serve((_req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(sse([chunk({ content: 'a' })])); /* 不收尾 */ });
  try {
    const adapter = adapterFor(route({ baseUrl: `http://127.0.0.1:${port}/v1`, timeouts: { headersMs: 5000, idleMs: 60 } }));
    const chunks = [];
    const failing = async () => {
      for await (const c of adapter.stream({ provider: 'oaf-system', model: 'm', messages: [userMsg] })) chunks.push(c);
    };
    await assert.rejects(failing, (err) => err.code === 'TIMEOUT' && /timed out/.test(err.message));
    assert.deepEqual(chunks, [{ type: 'block-start', index: 0, blockType: 'text' }, { type: 'text-delta', index: 0, text: 'a' }]);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    await assert.rejects(collect(adapterFor(route({ baseUrl: `http://127.0.0.1:${port}/v1`, timeouts: { headersMs: 5000, idleMs: 5000 } }))
      .stream({ provider: 'oaf-system', model: 'm', messages: [userMsg], signal: controller.signal })), (err) => err.code === 'ABORTED');
  } finally { server.close(); }
});

test('端点无视 stream 回整包 JSON：按单块解析；密钥含非法字符拒绝（INVALID_CREDENTIAL）', async () => {
  const { server, port } = await serve((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'c', object: 'chat.completion', model: 'e2e-mock-model', choices: [{ index: 0, message: { role: 'assistant', content: '整包' }, finish_reason: 'stop' }], usage: USAGE }));
  });
  try {
    const chunks = await collect(adapterFor(route({ baseUrl: `http://127.0.0.1:${port}/v1` })).stream({ provider: 'oaf-system', model: 'e2e-mock-model', messages: [userMsg] }));
    assert.deepEqual(chunks.map((c) => c.type), ['block-start', 'text-delta', 'block-end', 'usage', 'finish']);
    assert.deepEqual(chunks[2].block, { type: 'text', text: '整包' });
    await assert.rejects(collect(adapterFor(route({ apiKey: 'bad key\n' })).stream({ provider: 'oaf-system', model: 'm', messages: [userMsg] })), (err) => err.code === 'INVALID_CREDENTIAL');
  } finally { server.close(); }
});

test('LLM_* 契约：系统模型路由与方言映射（ChatModelFactory.applyDialect）', () => {
  const base = { LLM_BASE_URL: 'http://127.0.0.1:18081/v1', LLM_API_KEY: 'k', LLM_MODEL_ID: 'e2e-mock-model' };
  assert.deepEqual(systemRouteFromEnv('oaf-system', base), {
    provider: 'oaf-system', displayName: 'oaf-system', baseUrl: 'http://127.0.0.1:18081/v1', apiKey: 'k', models: ['e2e-mock-model'],
    contextWindow: undefined, temperature: 0.3, maxTokens: 16384, dialect: 'openai', extra: {},
    structuredOutputMode: 'without_tools',
    timeouts: { headersMs: 180_000, idleMs: 120_000 },
  });
  assert.equal(systemRouteFromEnv('oaf-system', { ...base, LLM_CONTEXT_LENGTH: '64000', LLM_TIMEOUT: '30' }).contextWindow, 64000);
  assert.equal(systemRouteFromEnv('oaf-system', { ...base, LLM_TIMEOUT: '30' }).timeouts.idleMs, 30_000);
  // openai / 未知：effort 走顶层；deepseek：不下发；vllm/sglang：chat_template_kwargs；glm：thinking.type=disabled
  assert.deepEqual(dialectFromEnv({ LLM_REASONING_EFFORT: 'high' }), { extra: {}, reasoningEffort: 'high' });
  assert.deepEqual(dialectFromEnv({ LLM_PROVIDER: 'VLLM', LLM_REASONING_EFFORT: 'high' }), { extra: { chat_template_kwargs: { enable_thinking: false, reasoning_effort: 'high' } } });
  assert.deepEqual(dialectFromEnv({ LLM_PROVIDER: 'sglang', LLM_ENABLE_THINKING: 'true' }), { extra: {} });
  assert.deepEqual(dialectFromEnv({ LLM_PROVIDER: 'glm' }), { extra: { thinking: { type: 'disabled' } } });
  assert.deepEqual(dialectFromEnv({ LLM_PROVIDER: 'glm', LLM_REASONING_EFFORT: 'medium' }), { extra: { thinking: { type: 'disabled' } }, reasoningEffort: 'medium' });
  assert.deepEqual(dialectFromEnv({ LLM_PROVIDER: 'deepseek', LLM_REASONING_EFFORT: 'high' }), { extra: {} });
  assert.deepEqual(dialectFromEnv({ LLM_FREQUENCY_PENALTY: '0.5' }), { extra: {}, frequencyPenalty: 0.5 });
});
