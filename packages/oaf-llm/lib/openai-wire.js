/**
 * AF 模型侧 wire 的纯函数部分（无 dsh / 无网络依赖）：OpenAI 兼容 chat.completions 的
 * 请求体装配、消息转换与流式响应解析。逐条对位 AF 的模型客户端——AgentScope Java 2.0.4 的
 * OpenAIChatModel / OpenAIMessageConverter / OpenAIResponseParser / OpenAIClient（AF 的
 * ChatModelFactory 只是在其上叠了采样参数与方言）。线上口径以钉版 AF 的录制件为准
 * （e2e/af/golden/llm-wire-raw.json）。
 *
 * @module openai-wire
 */

export const CHAT_COMPLETIONS_ENDPOINT = '/v1/chat/completions';
/**
 * AF 请求头的 User-Agent（AgentScope Java `Version.getUserAgent()`）。dsh 是 Node 实现，但平台 /
 * 网关看到的模型出口应与 AF 无差别，故缺省取钉版 AF 镜像的运行时口径；OAF_LLM_USER_AGENT 可覆盖。
 */
export const AF_USER_AGENT = 'agentscope-java/2.0.4; java/21.0.12.1; platform/Linux';
export const DEFAULT_BASE_URL = 'https://api.openai.com/v1';

const VERSION_PATTERN = /^.*\/v\d+$/;

/** OpenAIClient.normalizeBaseUrl：去掉结尾的一个 /。 */
const normalizeBaseUrl = (url) => (url.endsWith('/') ? url.slice(0, -1) : url);

/** OpenAIClient.joinPaths。 */
function joinPaths(path1, path2) {
  if (path2 == null || path2 === '') return path1 ?? '';
  if (path1 == null || path1 === '') return path2.startsWith('/') ? path2 : `/${path2}`;
  const p1 = path1.endsWith('/') ? path1.slice(0, -1) : path1;
  const p2 = path2.startsWith('/') ? path2.slice(1) : path2;
  return p1 === '' ? `/${p2}` : `${p1}/${p2}`;
}

/**
 * 请求地址（OpenAIClient.buildApiUrl）：base 已带版本段（/v1、/v4…）时端点不再叠加 /v1。
 * @param {string} baseUrl 模型网关地址（空 = OpenAI 官方）
 * @param {string} [endpointPath] 端点路径
 */
export function buildChatUrl(baseUrl, endpointPath = CHAT_COMPLETIONS_ENDPOINT) {
  const raw = String(baseUrl ?? '').trim();
  const effective = raw === '' ? DEFAULT_BASE_URL : normalizeBaseUrl(raw);
  let adjusted = endpointPath;
  try {
    const base = new URL(effective);
    if (VERSION_PATTERN.test(base.pathname.replace(/\/$/, ''))) {
      adjusted = endpointPath.startsWith('/v1/') ? endpointPath.slice(3) : (endpointPath === '/v1' ? '' : endpointPath);
    }
    const out = new URL(effective);
    out.pathname = joinPaths(base.pathname, adjusted);
    return out.toString();
  } catch {
    // URI 解析失败的兜底（OpenAIClient.buildApiUrlFallback）：去掉 base 的版本段后直接拼接
    const normalizedBase = VERSION_PATTERN.test(effective) ? effective.replace(/\/v\d+$/, '') : effective;
    const normalizedEndpoint = endpointPath.startsWith('/v1/') ? endpointPath.slice(3) : endpointPath;
    const separator = normalizedBase.endsWith('/') ? '' : '/';
    return normalizedBase + separator + (normalizedEndpoint.startsWith('/') ? normalizedEndpoint.slice(1) : normalizedEndpoint);
  }
}

/** OpenAIMessageConverter.sanitizeName：name 只许 [A-Za-z0-9_-]，最长 64，空值兜底 agent。 */
export function sanitizeName(name) {
  let out = String(name ?? '').replaceAll(/[^a-zA-Z0-9_-]/g, '_');
  if (out.length > 64) out = out.slice(0, 64);
  return out === '' ? 'agent' : out;
}

/** 消息的 content 块（字符串 content 等价于单个文本块）。 */
function blocksOf(message) {
  const { content } = message ?? {};
  if (Array.isArray(content)) return content;
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return [];
}

/** AbstractBaseFormatter.extractTextContent：文本块以换行拼接；reasoning 块不下发；tool 角色取结果里的文本块。 */
export function textOf(blocks) {
  const parts = [];
  for (const block of blocks ?? []) {
    if (block?.type === 'text') parts.push(String(block.text ?? ''));
    else if (block?.type === 'tool-result') parts.push(toolResultText(block.output));
  }
  return parts.join('\n');
}

/** AbstractBaseFormatter.convertToolResultToString：单块原样，多块各加 "- " 前缀后换行拼接。 */
export function toolResultText(blocks) {
  const textual = (blocks ?? []).map((b) => (b?.type === 'text' ? String(b.text ?? '') : mediaTextReference(b)));
  if (textual.length === 1) return textual[0];
  return textual.map((s) => `- ${s}`).join('\n');
}

/** 媒体块的文本引用（convertMediaBlockToTextReference）：图片以 data URL 回传时没有可读地址，给占位。 */
function mediaTextReference(block) {
  if (block?.url) return `[Image URL: ${block.url}]`;
  return '[image]';
}

/** OpenAIMessage.getContentAsString：字符串原样；分块数组只取文本部分的拼接。 */
export function contentAsString(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((part) => (part?.type === 'text' ? String(part.text ?? '') : '')).join('');
  return '';
}

const hasMedia = (blocks) => (blocks ?? []).some((b) => b?.type === 'image');

/**
 * dsh 消息 → OpenAI 消息（OpenAIMessageConverter.convertToMessage）。
 * @param {Array<object>} messages dsh 会话消息（role + content 块）
 * @param {object} [opts]
 * @param {{ system?: string, user?: string, assistant?: string }} [opts.names] 各角色的消息 name
 *   （AF 的 Msg.name：system 提示词 = "system"、用户消息 = userId、助手消息 = agent 名）；辅助调用不传
 * @param {Map<string, string>} [opts.imageUrls] 附件 id → image_url（data URL / http URL）
 * @param {string|null} [opts.system] dsh 一次性调用的 `options.system`（标题 / 记忆抽取等）：作为首条 system 消息下发
 */
export function convertMessages(messages, { names = {}, imageUrls = null, system = null } = {}) {
  const out = [];
  if (system != null) {
    const msg = { role: 'system', content: String(system) };
    if (names.system != null) msg.name = sanitizeName(names.system);
    out.push(msg);
  }
  for (const message of messages ?? []) {
    const blocks = blocksOf(message);
    if (message.role === 'system') {
      const msg = { role: 'system', content: textOf(blocks) };
      if (names.system != null) msg.name = sanitizeName(names.system);
      out.push(msg);
    } else if (message.role === 'user') {
      out.push(userMessage(blocks, names.user, imageUrls));
    } else if (message.role === 'assistant') {
      out.push(assistantMessage(blocks, names.assistant, imageUrls));
    } else if (message.role === 'tool') {
      const toolCallId = String(message.toolCallId ?? message.source?.callId ?? '');
      const tool = { role: 'tool' };
      if (hasMedia(blocks)) {
        // 结果含媒体：与用户消息同一套分块转换
        tool.content = contentParts(blocks, imageUrls);
      } else {
        tool.content = blocks.length === 0 ? textOf(blocks) : toolResultText(blocks);
      }
      tool.tool_call_id = toolCallId;
      out.push(tool);
    }
    // developer（工具变更通告）等其他角色：AF 没有对应物，不下发
  }
  return out;
}

function userMessage(blocks, userName, imageUrls) {
  const msg = { role: 'user' };
  const hasMediaContent = hasMedia(blocks);
  // 纯文本快路径：单文本块直接给字符串
  if (!hasMediaContent && blocks.length === 1 && blocks[0].type === 'text') msg.content = String(blocks[0].text ?? '');
  else {
    const parts = contentParts(blocks, imageUrls);
    // 不给 OpenAI 发 null content
    msg.content = parts.length > 0 ? parts : '';
  }
  if (userName != null) msg.name = sanitizeName(userName);
  return msg;
}

/** OpenAIMessageConverter.convertContentBlocks：文本 → text 分块，图片 → image_url；其余块跳过。 */
function contentParts(blocks, imageUrls) {
  const parts = [];
  for (const block of blocks) {
    if (block?.type === 'text') parts.push({ type: 'text', text: String(block.text ?? '') });
    else if (block?.type === 'image') {
      const url = block.url ?? (imageUrls?.get(block.attachment?.attachmentId) ?? null);
      if (url == null) parts.push({ type: 'text', text: '[Image - processing failed: image source unavailable]' });
      else parts.push({ type: 'image_url', image_url: { url } });
    }
  }
  return parts;
}

function assistantMessage(blocks, agentName, imageUrls) {
  const content = blocks.filter((b) => b?.type !== 'tool-call');
  const text = textOf(content);
  // 含图片（直返收尾消息）走多模态分块；无文本时给空串（严格端点拒绝缺字段的 content）
  // 键序同 AF 线上请求：role, content, name, tool_calls, reasoning_content（思维内容是格式化器最后补的）
  const msg = { role: 'assistant', content: hasMedia(content) ? contentParts(content, imageUrls) : text };
  if (agentName != null) msg.name = sanitizeName(agentName);
  const toolCalls = blocks.filter((b) => b?.type === 'tool-call');
  if (toolCalls.length > 0) {
    msg.tool_calls = toolCalls.map((call) => ({
      id: String(call.id ?? ''),
      type: 'function',
      function: { name: String(call.name ?? ''), arguments: String(call.arguments ?? '') },
    }));
  }
  // 本轮之内的思维内容回传（历史轮次的已在请求投影里剥离，见 oaf-server model-wire）
  const thinking = blocks.find((b) => b?.type === 'reasoning');
  if (thinking && String(thinking.text ?? '') !== '') msg.reasoning_content = String(thinking.text);
  return msg;
}

/**
 * 请求体（OpenAIChatModel.doStream0 + OpenAIChatFormatter.applyOptions / applyTools）：
 * 字段按 OpenAIRequest 的声明序；只序列化非空字段。tools 为空不下发；tool_choice 只在显式指定时下发。
 * @param {{ model: string, messages: object[], tools?: Array<{name: string, description: string, parameters: object}>,
 *   temperature?: number, maxTokens?: number, frequencyPenalty?: number, reasoningEffort?: string, stop?: string[],
 *   responseFormat?: Record<string, unknown> }} request
 * @param {{ extra?: Record<string, unknown>, responseFormat?: Record<string, unknown> }} [opts] 顶层附加参数（AF 方言：frequency_penalty / chat_template_kwargs / thinking…）与 response_format
 */
export function buildChatRequest(request, { extra = null, responseFormat = null } = {}) {
  const { model, messages, tools, temperature, maxTokens, frequencyPenalty, reasoningEffort, stop } = request;
  const body = { model, messages, stream: true, stream_options: { include_usage: true } };
  if (temperature != null) body.temperature = temperature;
  if (maxTokens != null) body.max_tokens = maxTokens;
  if (frequencyPenalty != null) body.frequency_penalty = frequencyPenalty;
  if (Array.isArray(stop) && stop.length > 0) body.stop = [...stop];
  if (Array.isArray(tools) && tools.length > 0) {
    body.tools = tools.map((tool) => ({
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.parameters ?? { type: 'object', properties: {} } },
    }));
  }
  if (reasoningEffort != null && reasoningEffort !== '') body.reasoning_effort = reasoningEffort;
  const effectiveResponseFormat = responseFormat ?? request.responseFormat;
  if (effectiveResponseFormat != null) body.response_format = effectiveResponseFormat;
  // additionalBodyParams 必须最后应用（允许覆盖前面的标准字段）
  for (const [key, value] of Object.entries(extra ?? {})) {
    if (value === undefined) continue;
    if (key === 'stop') { if (Array.isArray(value)) body.stop = value; } else body[key] = value;
  }
  return body;
}

/**
 * OpenAIResponseParser.parseUsage → dsh TokenUsage。口径换算：OpenAI 的 prompt_tokens 含缓存命中，
 * dsh 要求三个输入计数互斥（inputTokens 只算未命中部分，命中 / 写入单列），这里把命中部分减出去；
 * 缓存 / 推理计数仅在非零时出现。
 */
export function mapUsage(usage) {
  if (usage == null) return undefined;
  const n = (v) => (Number.isFinite(v) ? v : 0);
  const cached = n(usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens);
  const cacheWrite = n(usage.prompt_tokens_details?.cache_write_tokens);
  const reasoning = n(usage.completion_tokens_details?.reasoning_tokens);
  const promptTokens = n(usage.prompt_tokens);
  const outputTokens = n(usage.completion_tokens);
  const inputTokens = Math.max(0, promptTokens - cached - cacheWrite);
  return {
    inputTokens,
    outputTokens,
    totalTokens: n(usage.total_tokens) || promptTokens + outputTokens,
    ...(cached > 0 ? { cacheReadTokens: cached } : {}),
    ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
    ...(reasoning > 0 ? { reasoningTokens: reasoning } : {}),
  };
}

/** finish_reason → dsh FinishReason（AF 只区分 tool_use / length，其余按正常收尾）。 */
function mapFinish(finishReason) {
  switch (finishReason) {
    case 'tool_calls':
    case 'function_call': return { kind: 'tool-calls' };
    case 'length': return { kind: 'max-tokens' };
    case 'content_filter': return { kind: 'error', failure: { message: 'response filtered by provider content filter', code: 'CONTENT_FILTER' } };
    default: return { kind: 'stop' };
  }
}

/**
 * 流式响应装配（OpenAIResponseParser.parseChunkResponse → dsh StreamChunk）：
 * 把 chat.completion.chunk 逐个喂进 push，得到可直接 yield 的 dsh chunk 序列；close 收尾
 * （各块的 block-end → usage → finish）。块索引按首次出现顺序分配：reasoning、text 各占一块，
 * 每个 tool_call（按其 index）各占一块。
 */
export class OpenAiChunkAssembler {
  /**
   * @param {string} [modelName] 模型名（错误文案用）
   */
  constructor(modelName = 'model') {
    this.model = modelName;
    this.blocks = [];
    this.byToolIndex = new Map();
    this.usage = undefined;
    this.finish = undefined;
  }

  allocate(kind) {
    const block = { kind, index: this.blocks.length, text: '', id: '', name: '', args: '', named: false };
    this.blocks.push(block);
    return block;
  }

  /** 喂一个响应对象（chunk 或非流式 completion）；返回新增的 dsh chunk。 */
  push(chunk) {
    const out = [];
    if (chunk?.usage != null) this.usage = mapUsage(chunk.usage);
    const choice = Array.isArray(chunk?.choices) && chunk.choices.length > 0 ? chunk.choices[0] : null;
    // 非流式回包（端点无视 stream）：message 即完整内容，按 chunk 的 delta 处理
    const delta = choice ? (choice.delta ?? (choice.message != null && chunk.object !== 'chat.completion.chunk' ? choice.message : null)) : null;
    if (choice?.finish_reason != null) this.finish = mapFinish(choice.finish_reason);
    if (!delta) return out;
    // 1) 思考（reasoning_content 优先，reasoning_details 的 text / summary 次之）
    const details = Array.isArray(delta.reasoning_details) ? delta.reasoning_details : [];
    const reasoning = [delta.reasoning_content, ...details.filter((d) => d?.type === 'reasoning.text' || d?.type === 'reasoning.summary').map((d) => d.text)]
      .filter((t) => typeof t === 'string' && t !== '').join('');
    if (reasoning !== '') {
      this.reasoning ??= this.allocate('reasoning');
      if (!this.reasoning.started) {
        this.reasoning.started = true;
        out.push({ type: 'block-start', index: this.reasoning.index, blockType: 'reasoning' });
      }
      this.reasoning.text += reasoning;
      out.push({ type: 'reasoning-delta', index: this.reasoning.index, text: reasoning });
    }
    // 2) 文本
    const text = contentAsString(delta.content);
    if (text !== '') {
      this.text ??= this.allocate('text');
      if (!this.text.started) {
        this.text.started = true;
        out.push({ type: 'block-start', index: this.text.index, blockType: 'text' });
      }
      this.text.text += text;
      out.push({ type: 'text-delta', index: this.text.index, text });
    }
    // 3) 工具调用（增量：首块带 id + name，后续只有 arguments 片段）
    const toolCalls = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
    toolCalls.forEach((call, position) => {
      if (!call || (call.function == null && call.id == null)) return;
      const key = Number.isInteger(call.index) ? call.index : position;
      let block = this.byToolIndex.get(key);
      if (!block) {
        block = this.allocate('tool-call');
        this.byToolIndex.set(key, block);
        out.push({ type: 'block-start', index: block.index, blockType: 'tool-call' });
      }
      // 无 id 时按 AF 口径补 streaming_<毫秒>
      if (!block.id) block.id = String(call.id ?? `streaming_${Date.now()}`);
      const name = call.function?.name;
      if (name) block.name = String(name);
      const argumentsDelta = String(call.function?.arguments ?? '');
      block.args += argumentsDelta;
      out.push({
        type: 'tool-call-delta',
        index: block.index,
        id: block.id,
        ...(block.name !== '' && !block.named ? { name: block.name } : {}),
        argumentsDelta,
      });
      if (block.name !== '') block.named = true;
    });
    return out;
  }

  /** 流结束：闭合所有块 → usage → finish。空回复按 EMPTY_RESPONSE 失败（AF 侧由 EmptyCompletionRecoveryHook 接管）。 */
  close() {
    const out = this.blocks.map((b) => ({ type: 'block-end', index: b.index, block: blockOf(b) }));
    if (this.usage !== undefined) out.push({ type: 'usage', usage: this.usage });
    const empty = this.blocks.every((b) => b.kind !== 'text' && b.kind !== 'tool-call');
    if (empty && (this.finish === undefined || this.finish.kind === 'stop')) {
      out.push({ type: 'finish', reason: { kind: 'error', failure: { message: `model "${this.model}" returned a completed response with no content`, code: 'EMPTY_RESPONSE' } } });
      return out;
    }
    out.push({ type: 'finish', reason: this.finish ?? { kind: 'stop' } });
    return out;
  }
}

function normalizeToolArgs(raw) {
  const s = String(raw ?? '');
  if (s === '') return s;
  try {
    JSON.parse(s);
    return s;
  } catch {
    // 兼容重复/累积型 tool_call arguments 分片（与 Jackson 忽略尾随 token 的默认行为对齐）
    if (!s.trimStart().startsWith('{')) return s;
    let depth = 0;
    let inStr = false;
    let escaped = false;
    const start = s.indexOf('{');
    for (let i = start; i < s.length; i++) {
      const ch = s[i];
      if (inStr) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inStr = false;
      } else if (ch === '"') {
        inStr = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          const candidate = s.slice(start, i + 1);
          try { JSON.parse(candidate); return candidate; } catch { return s; }
        }
      }
    }
    return s;
  }
}

function blockOf(block) {
  if (block.kind === 'reasoning') return { type: 'reasoning', text: block.text };
  if (block.kind === 'text') return { type: 'text', text: block.text };
  return { type: 'tool-call', id: block.id, name: block.name, arguments: normalizeToolArgs(block.args) };
}

/**
 * text/event-stream 解析（JdkHttpTransport.stream 的 data 事件语义）：逐事件产出 data 内容
 * （多行 data 以换行拼接；注释 / event / id 行忽略；[DONE] 原样交调用方判定）。
 * @param {AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>} body 响应体
 * @param {() => void} [onActivity] 每读到一段字节时的回调（调用方据此续上空闲计时）
 */
export async function* sseDataEvents(body, onActivity = null) {
  const decoder = new TextDecoder();
  let buffer = '';
  const dataOf = (event) => event.split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).replace(/^ /, ''))
    .join('\n');
  const eventsOf = (text) => {
    buffer += text.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
    const out = [];
    let at;
    while ((at = buffer.indexOf('\n\n')) >= 0) {
      const data = dataOf(buffer.slice(0, at));
      buffer = buffer.slice(at + 2);
      if (data !== '') out.push(data);
    }
    return out;
  };
  try {
    for await (const value of body) {
      onActivity();
      yield* eventsOf(decoder.decode(value, { stream: true }));
    }
    onActivity();
    yield* eventsOf(decoder.decode());
    // 末尾没有空行收尾的事件
    const last = dataOf(buffer);
    if (last !== '') yield last;
  } finally {
    // 调用方提前退出（[DONE] 后 break）时释放剩余响应体（连接随之回收）
    if (typeof body.getReader === 'function') {
      try { await body.getReader().cancel(); } catch { /* 连接已关闭 */ }
    } else if (typeof body.destroy === 'function') {
      body.destroy();
    }
  }
}

/**
 * HTTP 失败 → 稳定失败码（dsh 重试中间件按码判断；AF 的可重试面 = 429 / 5xx / 超时 / 网络）。
 * 文案取 OpenAIClient：`OpenAI API request failed with status <code> | <body>`。
 */
export function failureForResponse(status, bodyText) {
  const message = `OpenAI API request failed with status ${status} | ${String(bodyText ?? '').slice(0, 2000)}`;
  const text = String(bodyText ?? '');
  if (status === 401 || status === 403) return { message, code: 'AUTH', status };
  if (status === 429) {
    return { message, code: /quota|insufficient_quota|billing/i.test(text) ? 'QUOTA' : 'RATE_LIMIT', status };
  }
  if (status >= 500) return { message, code: 'SERVER', status };
  return { message, code: 'INVALID_REQUEST', status };
}
