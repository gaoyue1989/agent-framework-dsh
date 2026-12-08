/**
 * AF 模型侧 wire 适配器（@oaf/oaf-llm）的契约单测：请求体形态、消息转换、SSE → dsh chunk。
 *
 * 依据（契约权威顺序：上游 e2e > AF 源码 > 录制）：
 * - AF 侧录制件 e2e/af/golden/llm-wire-raw.json（钉版 a98771a3 经录制代理落盘的原始请求体 + 请求头）；
 * - AgentScope Java 2.0.4 的 OpenAIChatModel / OpenAIMessageConverter / OpenAIResponseParser / OpenAIClient
 *   （AF 的模型客户端即它，dsh 侧逐条对位）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  AF_USER_AGENT, OpenAiChunkAssembler, buildChatRequest, buildChatUrl, contentAsString,
  convertMessages, failureForResponse, mapUsage, sanitizeName, textOf, toolResultText,
} from '../../packages/oaf-llm/lib/openai-wire.js';

const RAW = JSON.parse(readFileSync(new URL('../../e2e/af/golden/llm-wire-raw.json', import.meta.url), 'utf8'));

/** 键序无关的规范 JSON（AF 工具 schema 的键序来自 JVM HashMap，逐次启动不同，不作为契约）。 */
const canonical = (v) => (Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object'
  ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])]))
  : v);
const eq = (a, b, msg) => assert.equal(JSON.stringify(canonical(a)), JSON.stringify(canonical(b)), msg);

const isAgent = (r) => r.body.messages.some((m) => m.role === 'system' && String(m.content).includes('## AgentStateStore Context'));
const NAMES = { system: 'system', user: 'wire-user', assistant: 'E2E Test Agent' };

/** OpenAI 线上消息 → dsh 消息形状（convertMessages 的逆映射；录制件里的形态都在此覆盖）。 */
function dshFromRaw(messages) {
  return messages.map((m, i) => {
    const id = `m${i}`;
    if (m.role === 'system') return { id, role: 'system', content: [{ type: 'text', text: m.content }], source: { kind: 'system-prompt' } };
    if (m.role === 'user') {
      const content = typeof m.content === 'string'
        ? [{ type: 'text', text: m.content }]
        : m.content.map((p) => (p.type === 'text' ? { type: 'text', text: p.text } : { type: 'image', url: p.image_url.url }));
      return { id, role: 'user', content, source: { kind: 'user' } };
    }
    if (m.role === 'assistant') {
      const content = [];
      if (m.reasoning_content) content.push({ type: 'reasoning', text: m.reasoning_content });
      if (m.content) content.push({ type: 'text', text: m.content });
      for (const t of m.tool_calls ?? []) content.push({ type: 'tool-call', id: t.id, name: t.function.name, arguments: t.function.arguments });
      if (!content.length) content.push({ type: 'text', text: '' });
      return { id, role: 'assistant', content, source: { kind: 'model', provider: 'p', model: 'm' } };
    }
    const content = typeof m.content === 'string'
      ? (m.content === '' ? [] : [{ type: 'text', text: m.content }])
      : m.content.map((p) => (p.type === 'text' ? { type: 'text', text: p.text } : { type: 'image', url: p.image_url.url }));
    return { id, role: 'tool', toolCallId: m.tool_call_id, content, source: { kind: 'tool', callId: m.tool_call_id } };
  });
}

// ── URL / 请求头口径（AgentScope OpenAIClient.buildApiUrl / buildHeaders）────────────────────────

test('buildChatUrl：base 带版本段时不重复加 /v1，不带时补 /v1', () => {
  assert.equal(buildChatUrl('http://127.0.0.1:18089/v1'), 'http://127.0.0.1:18089/v1/chat/completions');
  assert.equal(buildChatUrl('http://127.0.0.1:18089/v1/'), 'http://127.0.0.1:18089/v1/chat/completions');
  assert.equal(buildChatUrl('https://api.openai.com'), 'https://api.openai.com/v1/chat/completions');
  assert.equal(buildChatUrl('https://gw.example.com/openai/v4'), 'https://gw.example.com/openai/v4/chat/completions');
  assert.equal(buildChatUrl('https://gw.example.com/api'), 'https://gw.example.com/api/v1/chat/completions');
});

test('AF 请求头：录制件的 User-Agent 即适配器缺省值（Content-Type + Bearer）', () => {
  const r = RAW.requests.find((x) => isAgent(x));
  assert.equal(r.headers['user-agent'], AF_USER_AGENT);
  assert.equal(r.headers['content-type'], 'application/json');
  assert.match(r.headers.authorization, /^Bearer <\d+ chars>$/);
  assert.equal(r.url, '/v1/chat/completions');
});

test('sanitizeName：非 [A-Za-z0-9_-] 换 _，截 64，空值兜底 agent', () => {
  assert.equal(sanitizeName('E2E Test Agent'), 'E2E_Test_Agent');
  assert.equal(sanitizeName('wire-user'), 'wire-user');
  assert.equal(sanitizeName('张三/1'), '___1');
  assert.equal(sanitizeName(''), 'agent');
  assert.equal(sanitizeName('x'.repeat(80)).length, 64);
});

// ── 文本提取 / 工具结果文本（AbstractBaseFormatter）────────────────────────────────────────────────

test('textOf：文本块以换行拼接，reasoning 块不下发；toolResultText：单块原样、多块加 "- " 前缀', () => {
  assert.equal(textOf([{ type: 'text', text: 'a' }, { type: 'reasoning', text: 'think' }, { type: 'text', text: 'b' }]), 'a\nb');
  assert.equal(toolResultText([{ type: 'text', text: '"ok"' }]), '"ok"');
  assert.equal(toolResultText([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]), '- a\n- b');
  assert.equal(toolResultText([]), '');
});

test('contentAsString：字符串原样，分块数组只取文本', () => {
  assert.equal(contentAsString('x'), 'x');
  assert.equal(contentAsString([{ type: 'text', text: 'a' }, { type: 'image_url', image_url: { url: 'u' } }, { type: 'text', text: 'b' }]), 'ab');
  assert.equal(contentAsString(null), '');
});

// ── 消息转换（OpenAIMessageConverter）──────────────────────────────────────────────────────────────

test('convertMessages：单文本块 user 走字符串快路径并带 name；多文本块走分块数组', () => {
  const [single, multi] = convertMessages([
    { role: 'user', content: [{ type: 'text', text: 'q' }] },
    { role: 'user', content: [{ type: 'text', text: 'q' }, { type: 'text', text: '\n\n---\n## Uploaded Files\n' }] },
  ], { names: NAMES });
  assert.deepEqual(single, { role: 'user', content: 'q', name: 'wire-user' });
  assert.deepEqual(multi, { role: 'user', content: [{ type: 'text', text: 'q' }, { type: 'text', text: '\n\n---\n## Uploaded Files\n' }], name: 'wire-user' });
});

test('convertMessages：assistant 文本缺省补空串，tool_calls 为 OpenAI 包装；reasoning 回传 reasoning_content；tool 结果带 tool_call_id 无 name', () => {
  const [sys, a1, tool, a2] = convertMessages([
    { role: 'system', content: [{ type: 'text', text: 'S' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'get_current_time', arguments: '{"timezone": "Asia/Shanghai"}' }] },
    { role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: '"2026-12-08T13:53:51.163111129"' }] },
    { role: 'assistant', content: [{ type: 'reasoning', text: 'hmm' }, { type: 'text', text: '先看文件：' }, { type: 'tool-call', id: 'call_2', name: 'execute', arguments: '{"command":"ls"}' }] },
  ], { names: NAMES });
  assert.deepEqual(sys, { role: 'system', content: 'S', name: 'system' });
  assert.deepEqual(a1, {
    role: 'assistant', content: '', name: 'E2E_Test_Agent',
    tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_current_time', arguments: '{"timezone": "Asia/Shanghai"}' } }],
  });
  assert.deepEqual(tool, { role: 'tool', tool_call_id: 'call_1', content: '"2026-12-08T13:53:51.163111129"' });
  assert.deepEqual(a2, {
    role: 'assistant', content: '先看文件：', name: 'E2E_Test_Agent', reasoning_content: 'hmm',
    tool_calls: [{ id: 'call_2', type: 'function', function: { name: 'execute', arguments: '{"command":"ls"}' } }],
  });
});

test('convertMessages：无 names（标题 / 记忆抽取等辅助调用）时任何消息都不带 name', () => {
  const out = convertMessages(dshFromRaw([
    { role: 'system', content: '标题助手' },
    { role: 'user', content: '[E2E:plain]' },
  ]));
  assert.deepEqual(out, [{ role: 'system', content: '标题助手' }, { role: 'user', content: '[E2E:plain]' }]);
});

test('convertMessages：一次性调用的 options.system（标题 / 记忆抽取）作为首条 system 消息，不带 name', () => {
  const out = convertMessages([{ role: 'user', content: [{ type: 'text', text: '[E2E:plain]' }] }], { system: '你是一个会话标题生成助手。' });
  assert.deepEqual(out, [{ role: 'system', content: '你是一个会话标题生成助手。' }, { role: 'user', content: '[E2E:plain]' }]);
  // AF 录制件里的标题调用（plain#0）：system + user 两条、无 name、max_tokens 512
  const raw = RAW.requests.find((r) => r.scenario === 'plain' && r.seq === 0).body;
  const titled = convertMessages([{ role: 'user', content: [{ type: 'text', text: raw.messages[1].content }] }], { system: raw.messages[0].content });
  eq(buildChatRequest({ model: raw.model, messages: titled, temperature: 0.3, maxTokens: 512 }), raw);
});

test('convertMessages：user 图片块 → image_url（data URL / http URL 均原样）', () => {
  const [msg] = convertMessages([
    { role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image', attachment: { attachmentId: 'a1' } }] },
  ], { names: NAMES, imageUrls: new Map([['a1', 'data:image/png;base64,AAAA']]) });
  assert.deepEqual(msg, {
    role: 'user', name: 'wire-user',
    content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }],
  });
});

test('convertMessages：assistant 含图片块（直返收尾消息）走多模态分块——文本 text 分块、图片 image_url', () => {
  const [msg] = convertMessages([
    { role: 'assistant', content: [{ type: 'text', text: '图如下' }, { type: 'image', attachment: { attachmentId: 'a1' } }] },
  ], { names: NAMES, imageUrls: new Map([['a1', 'data:image/png;base64,AAAA']]) });
  assert.deepEqual(msg, {
    role: 'assistant', name: 'E2E_Test_Agent',
    content: [{ type: 'text', text: '图如下' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }],
  });
});

// ── 请求体（OpenAIChatModel.doStream0 + OpenAIChatFormatter.applyOptions）──────────────────────────

test('buildChatRequest：字段序与缺省——stream + stream_options 恒在，tools 空则不下发，采样项只在给定下发', () => {
  const body = buildChatRequest({ model: 'm', messages: [{ role: 'user', content: 'q' }], temperature: 0.3, maxTokens: 512 });
  assert.deepEqual(Object.keys(body), ['model', 'messages', 'stream', 'stream_options', 'temperature', 'max_tokens']);
  assert.deepEqual(body.stream_options, { include_usage: true });
  assert.equal(body.stream, true);

  const full = buildChatRequest({
    model: 'm', messages: [], tools: [{ name: 'echo', description: 'd', parameters: { type: 'object', properties: {} } }],
    temperature: 0.3, maxTokens: 16384, frequencyPenalty: 0.5, reasoningEffort: 'high', stop: ['END'],
  }, { extra: { chat_template_kwargs: { enable_thinking: false } } });
  assert.deepEqual(Object.keys(full), ['model', 'messages', 'stream', 'stream_options', 'temperature', 'max_tokens', 'frequency_penalty', 'stop', 'tools', 'reasoning_effort', 'chat_template_kwargs']);
  assert.deepEqual(full.tools, [{ type: 'function', function: { name: 'echo', description: 'd', parameters: { type: 'object', properties: {} } } }]);
  assert.deepEqual(full.stop, ['END']);
});

test('buildChatRequest：AF 录制件全量回放——63 条请求的原始请求体逐字段一致（工具 schema 键序不计）', () => {
  const agent = [];
  for (const r of RAW.requests) {
    const b = r.body;
    const names = isAgent(r) ? NAMES : {};
    const body = buildChatRequest({
      model: b.model,
      messages: convertMessages(dshFromRaw(b.messages), { names }),
      tools: (b.tools ?? []).map((t) => ({ name: t.function.name, description: t.function.description, parameters: t.function.parameters })),
      temperature: b.temperature,
      maxTokens: b.max_tokens,
      frequencyPenalty: b.frequency_penalty,
      reasoningEffort: b.reasoning_effort,
      stop: b.stop,
    }, { extra: Object.fromEntries(Object.entries(b).filter(([k]) => !['model', 'messages', 'stream', 'stream_options', 'temperature', 'max_tokens', 'frequency_penalty', 'reasoning_effort', 'stop', 'tools'].includes(k))) });
    eq(body, b, `${r.scenario}#${r.seq}`);
    if (isAgent(r)) agent.push(r);
  }
  assert.equal(RAW.requests.length, 63);
  assert.equal(agent.length, 33);
  // 契约锚点：AF 采样口径（agent 调用 0.3 / 16384；标题 0.3 / 512；记忆抽取 0.3 / 16384）
  assert.deepEqual(pick(RAW, 'plain', 1), { temperature: 0.3, max_tokens: 16384 });
  assert.deepEqual(pick(RAW, 'plain', 0), { temperature: 0.3, max_tokens: 512 });
  assert.deepEqual(pick(RAW, 'plain', 2), { temperature: 0.3, max_tokens: 16384 });
});
const pick = (raw, scenario, seq) => {
  const b = raw.requests.find((r) => r.scenario === scenario && r.seq === seq).body;
  return { temperature: b.temperature, max_tokens: b.max_tokens };
};

// ── 响应解析（OpenAIResponseParser.parseChunkResponse → dsh StreamChunk）──────────────────────────

const chunk = (delta, finish = null, extra = {}) => JSON.parse(JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }], ...extra }));

test('文本流：block-start → text-delta×n → block-end → usage → finish(stop)', () => {
  const asm = new OpenAiChunkAssembler('e2e-mock-model');
  assert.deepEqual(asm.push(chunk({ role: 'assistant' })), []);
  assert.deepEqual(asm.push(chunk({ content: '端到' })), [{ type: 'block-start', index: 0, blockType: 'text' }, { type: 'text-delta', index: 0, text: '端到' }]);
  assert.deepEqual(asm.push(chunk({ content: '端畅通' })), [{ type: 'text-delta', index: 0, text: '端畅通' }]);
  assert.deepEqual(asm.push(chunk({}, 'stop')), []);
  assert.deepEqual(asm.close(), [
    { type: 'block-end', index: 0, block: { type: 'text', text: '端到端畅通' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]);
});

test('工具调用流：首块带 id + name，后续只带 arguments 增量；finish_reason=tool_calls', () => {
  const asm = new OpenAiChunkAssembler('e2e-mock-model');
  assert.deepEqual(asm.push(chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_abc', type: 'function', function: { name: 'echo', arguments: '' } }] })), [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: 'call_abc', name: 'echo', argumentsDelta: '' },
  ]);
  assert.deepEqual(asm.push(chunk({ tool_calls: [{ index: 0, function: { arguments: '{"text":' } }] })), [
    { type: 'tool-call-delta', index: 0, id: 'call_abc', argumentsDelta: '{"text":' },
  ]);
  assert.deepEqual(asm.push(chunk({ tool_calls: [{ index: 0, function: { arguments: '"wire-echo"}' } }] })), [
    { type: 'tool-call-delta', index: 0, id: 'call_abc', argumentsDelta: '"wire-echo"}' },
  ]);
  assert.deepEqual(asm.push(chunk({}, 'tool_calls')), []);
  assert.deepEqual(asm.close(), [
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_abc', name: 'echo', arguments: '{"text":"wire-echo"}' } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]);
});

test('usage 块（choices 为空）→ usage chunk：prompt/completion/total + 缓存命中', () => {
  assert.deepEqual(mapUsage({ prompt_tokens: 200, completion_tokens: 50, total_tokens: 250 }), { inputTokens: 200, outputTokens: 50, totalTokens: 250 });
  // prompt_tokens 含缓存命中：dsh 口径 inputTokens 只算未命中部分（14 - 4），命中单列；total 取 provider 的总数
  assert.deepEqual(mapUsage({ prompt_tokens: 14, completion_tokens: 5, total_tokens: 19, prompt_tokens_details: { cached_tokens: 4 }, completion_tokens_details: { reasoning_tokens: 3 } }),
    { inputTokens: 10, outputTokens: 5, totalTokens: 19, cacheReadTokens: 4, reasoningTokens: 3 });
  assert.deepEqual(mapUsage({ prompt_tokens: 12, completion_tokens: 3, prompt_cache_hit_tokens: 7 }), { inputTokens: 5, outputTokens: 3, totalTokens: 15, cacheReadTokens: 7 });
  const asm = new OpenAiChunkAssembler('e2e-mock-model');
  asm.push(chunk({ content: 'x' }));
  assert.deepEqual(asm.push({ id: 'c', object: 'chat.completion.chunk', choices: [], usage: { prompt_tokens: 200, completion_tokens: 50, total_tokens: 250 } }), []);
  const tail = asm.close();
  assert.deepEqual(tail[1], { type: 'usage', usage: { inputTokens: 200, outputTokens: 50, totalTokens: 250 } });
  assert.deepEqual(tail[2], { type: 'finish', reason: { kind: 'stop' } });
});

test('混合流：文本 + 多个工具调用各占一个块索引，reasoning_content 单独成块，按首次出现顺序编号', () => {
  const asm = new OpenAiChunkAssembler('e2e-mock-model');
  const flat = [
    ...asm.push(chunk({ reasoning_content: '先想' })),
    ...asm.push(chunk({ content: '我来' })),
    ...asm.push(chunk({ tool_calls: [{ index: 0, id: 'c0', type: 'function', function: { name: 'read_file', arguments: '' } }] })),
    ...asm.push(chunk({ tool_calls: [{ index: 1, id: 'c1', type: 'function', function: { name: 'list_files', arguments: '' } }, { index: 0, function: { arguments: '{}' } }] })),
    ...asm.push(chunk({}, 'tool_calls')),
  ];
  assert.deepEqual(flat.map((c) => `${c.type}:${c.index ?? ''}`), ['block-start:0', 'reasoning-delta:0', 'block-start:1', 'text-delta:1', 'block-start:2', 'tool-call-delta:2', 'block-start:3', 'tool-call-delta:3', 'tool-call-delta:2']);
  const tail = asm.close();
  assert.deepEqual(tail.map((c) => c.type), ['block-end', 'block-end', 'block-end', 'block-end', 'finish']);
  assert.deepEqual(tail[0].block, { type: 'reasoning', text: '先想' });
  assert.deepEqual(tail[1].block, { type: 'text', text: '我来' });
  assert.deepEqual(tail[2].block, { type: 'tool-call', id: 'c0', name: 'read_file', arguments: '{}' });
  assert.deepEqual(tail[3].block, { type: 'tool-call', id: 'c1', name: 'list_files', arguments: '' });
});

test('流收尾：无 finish_reason 按 stop；空回复 → EMPTY_RESPONSE 错误；length → max-tokens；无 id 的工具调用补 streaming_<毫秒>', () => {
  const plain = new OpenAiChunkAssembler('e2e-mock-model');
  assert.deepEqual(plain.close(), [{ type: 'finish', reason: { kind: 'error', failure: { message: 'model "e2e-mock-model" returned a completed response with no content', code: 'EMPTY_RESPONSE' } } }]);
  const cut = new OpenAiChunkAssembler('e2e-mock-model');
  cut.push(chunk({ content: '截' }, 'length'));
  assert.equal(cut.close().at(-1).reason.kind, 'max-tokens');
  const anon = new OpenAiChunkAssembler('e2e-mock-model');
  const [start, delta] = anon.push(chunk({ tool_calls: [{ index: 0, function: { name: 'echo', arguments: '{}' } }] }));
  assert.equal(start.blockType, 'tool-call');
  assert.match(delta.id, /^streaming_\d+$/);
  assert.equal(delta.name, 'echo');
});

// ── 失败映射（OpenAIClient 错误口径 → dsh 失败码；AF 可重试面 = 429 / 5xx / 超时 / 网络）──────────

test('failureForResponse：状态码 → 稳定失败码与文案', () => {
  assert.deepEqual(failureForResponse(401, '{"error":{"message":"bad key"}}'), { message: 'OpenAI API request failed with status 401 | {"error":{"message":"bad key"}}', code: 'AUTH', status: 401 });
  assert.equal(failureForResponse(403, '').code, 'AUTH');
  assert.equal(failureForResponse(429, 'slow down').code, 'RATE_LIMIT');
  assert.equal(failureForResponse(429, 'You exceeded your current quota').code, 'QUOTA');
  assert.equal(failureForResponse(400, 'nope').code, 'INVALID_REQUEST');
  assert.equal(failureForResponse(500, 'boom').code, 'SERVER');
  assert.equal(failureForResponse(503, 'boom').code, 'SERVER');
});
