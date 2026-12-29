/**
 * AF 模型侧 wire 适配器（dsh `LlmAdapter` 实现）：以 OpenAI 兼容 chat.completions 协议直连模型网关，
 * 请求体 / 请求头 / 响应解析逐条对位 AF 的模型客户端（AgentScope Java 2.0.4 的 OpenAIChatModel），
 * 纯函数部分见 openai-wire.js。本文件只做传输：HTTP、SSE、超时与失败码。
 *
 * 之所以自建而不走 dsh 自带的 pi-ai：pi-ai 的请求体形态（store / max_completion_tokens、
 * 消息与工具的包装）与 AF 不同且不可配置到逐字段一致；平台与网关看到的模型出口要做到与 AF 无差别。
 *
 * @module @oaf/oaf-llm/adapter
 */
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { LlmAdapter, LlmError, resolveRetryPolicy } from '@deepseek-ai/dsh-llm';

/** Validate that a non-empty API key is safe to embed in an HTTP Authorization header. */
function assertUsableApiKey(raw, scope, label) {
  const key = String(raw ?? '').trim();
  if (!key || /[^\x21-\x7e]/.test(key)) {
    throw new LlmError(`${scope}: invalid ${label} (must contain only printable ASCII characters)`, 'INVALID_CREDENTIAL');
  }
  return key;
}
import { structuredOutputFlags } from '@oaf/oaf-contract/structured-output';
import { AF_USER_AGENT, OpenAiChunkAssembler, buildChatRequest, buildChatUrl, convertMessages, failureForResponse, sseDataEvents } from './openai-wire.js';

/**
 * AF 的模型执行配置（AgentScope ExecutionConfig.MODEL_DEFAULTS）：最多 3 次尝试、初始退避 2s、封顶 30s；
 * 可重试 = HTTP 429 / 5xx / 超时 / 网络错误（空回复不在此列——AF 侧由 EmptyCompletionRecoveryHook 接管）。
 */

export const AF_RETRY_POLICY = Object.freeze(resolveRetryPolicy({
  mode: 'normal',
  maxRetries: 2,
  retryableCodes: ['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'],
  backoff: { initialDelayMs: 2000, maxDelayMs: 30000, jitterRatio: 0.5 },
}, 'llm: provider "af" retryPolicy'));

/** 推理强度的能力声明：AF 不做值域校验（原样下发），这里登记常见取值让 dsh 的能力校验放行。 */
const REASONING_EFFORTS = Object.freeze(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

/** AF 的超时缺省（application.yml）：AGENT_HTTP_READ_TIMEOUT_SECONDS 等 headers 180s、LLM_TIMEOUT 流内空闲 120s。 */
const DEFAULT_TIMEOUTS = Object.freeze({ headersMs: 180_000, idleMs: 120_000 });

/**
 * @typedef {object} AfRoute 一条 provider 路由（AF 的一个 LLM 配置）
 * @property {string} provider dsh 路由名
 * @property {string} [displayName]
 * @property {string} baseUrl
 * @property {string} [apiKey] 明文密钥（空 = 不带 Authorization）
 * @property {string[]} models 模型 id
 * @property {number} [contextWindow]
 * @property {number} [temperature] 模型级缺省采样（LLM_TEMPERATURE）；调用方给了则以调用方为准
 * @property {number} [maxTokens] 模型级缺省采样（LLM_MAX_TOKENS）
 * @property {number} [frequencyPenalty] 模型级频率惩罚（LLM_FREQUENCY_PENALTY）
 * @property {string} [reasoningEffort] 模型级推理强度（LLM_REASONING_EFFORT，方言映射后落顶层）
 * @property {Record<string, unknown>} [extra] 顶层附加参数（方言：frequency_penalty / chat_template_kwargs / thinking…）
 * @property {Record<string, string>} [headers] 附加请求头
 * @property {Partial<typeof DEFAULT_TIMEOUTS>} [timeouts]
 */

export class AfOpenAiAdapter extends LlmAdapter {
  /**
   * @param {{
   *   routes: () => Map<string, AfRoute>, get?: (provider: string) => AfRoute | undefined,
   *   attachments?: object | (() => object), userAgent?: string,
   * }} config routes 为当前路由表的快照取法（配置热更新后换表不换适配器实例）
   */
  constructor(config) {
    super();
    this.config = config;
    this.get = config.get ?? ((provider) => config.routes().get(provider));
  }

  providerInfo(provider) {
    const route = this.routeOf(provider);
    return { id: provider, name: route.displayName ?? provider };
  }

  providerRetryPolicy(_provider) {
    return AF_RETRY_POLICY;
  }

  listModels(provider) {
    return Promise.resolve(this.routeOf(provider).models.map((id) => ({ provider, id, name: id, inputModalities: ['text', 'image'] })));
  }

  resolveModel(provider, model) {
    this.routeOf(provider);
    return {
      provider,
      id: model,
      name: model,
      inputModalities: ['text', 'image'],
      context: { contextWindow: this.routeOf(provider).contextWindow ?? 128_000 },
      reasoning: { efforts: REASONING_EFFORTS.map((id) => ({ id, name: id })) },
    };
  }

  prepareCall(provider, model) {
    const info = this.resolveModel(provider, model);
    return Promise.resolve({ model: info, stream: (options) => this.stream(options) });
  }

  routeOf(provider) {
    const route = this.get(String(provider ?? ''));
    if (!route) throw new LlmError(`no route "${provider}" configured for the AF OpenAI adapter`, 'NO_ADAPTER');
    return route;
  }

  /** 解析密钥：AF 的 LLM_API_KEY 口径——空值不带 Authorization；非空但无法进 HTTP 头则拒绝。 */
  apiKeyOf(route) {
    const raw = String(route.apiKey ?? '');
    if (raw === '') return '';
    return assertUsableApiKey(raw, '@oaf/oaf-llm', `${route.provider} apiKey`);
  }

  /** 图片块 → image_url（AF：Base64Source 原样成 data URL）；读不到的图片降级为文字占位。 */
  async imageUrlsOf(messages, signal) {
    const blocks = [];
    for (const message of messages ?? []) {
      if (!Array.isArray(message.content)) continue;
      for (const block of message.content) {
        if (block?.type === 'image' && block.offloaded !== true) blocks.push(block);
      }
    }
    if (blocks.length === 0) return null;
    const attachments = typeof this.config.attachments === 'function' ? this.config.attachments() : this.config.attachments;
    const urls = new Map();
    await Promise.all(blocks.map(async (block) => {
      const ref = block.attachment;
      const id = ref?.attachmentId;
      if (id == null || urls.has(id)) return;
      try {
        if (!attachments) throw new Error('attachment service unavailable');
        const image = await attachments.readImageRequest(ref, { width: ref.width, height: ref.height, maxImageBytes: Number.MAX_SAFE_INTEGER, imageTargetBytes: Number.MAX_SAFE_INTEGER }, signal);
        urls.set(id, `data:${image.mediaType};base64,${Buffer.from(image.data).toString('base64')}`);
      } catch (err) {
        if (signal?.aborted) throw err;
        urls.set(id, null);
      }
    }));
    return urls;
  }

  async *stream(options) {
    const route = this.routeOf(options.provider);
    const signal = options.signal;
    const consumer = new AbortController();
    const upstream = signal ? AbortSignal.any([signal, consumer.signal]) : consumer.signal;
    const timeouts = { ...DEFAULT_TIMEOUTS, ...route.timeouts };
    let timer;
    let stage = 'headers';
    const arm = (ms) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        stage = 'timeout';
        consumer.abort(new Error('LLM request timed out'));
      }, ms);
    };
    try {
      const apiKey = this.apiKeyOf(route);
      const imageUrls = await this.imageUrlsOf(options.messages, signal);
      // glm 兼容层（GLMFormatter）剥离 frequency/presence_penalty（MOD6 方言矩阵）
      const isGlm = route.dialect === 'glm';
      let responseFormat;
      if (options.outputSchema != null) {
        const { nativeStructuredOutput, nativeStructuredOutputWithTools } = structuredOutputFlags(route.structuredOutputMode);
        const hasTools = Array.isArray(options.tools) && options.tools.length > 0;
        if (nativeStructuredOutput && (nativeStructuredOutputWithTools || !hasTools)) {
          responseFormat = {
            type: 'json_schema',
            json_schema: {
              name: 'structured_output',
              schema: options.outputSchema,
              strict: true,
            },
          };
        }
      }
      const body = buildChatRequest({
        model: options.model,
        messages: convertMessages(options.messages ?? [], { names: options.oafNames, imageUrls, system: options.system }),
        tools: options.tools,
        // GenerateOptions.mergeOptions：调用方给的采样项优先，缺省回落到模型配置（LLM_* 契约）
        temperature: options.temperature ?? route.temperature,
        maxTokens: options.maxTokens ?? route.maxTokens,
        frequencyPenalty: isGlm ? undefined : route.frequencyPenalty,
        reasoningEffort: options.reasoningEffort ?? route.reasoningEffort,
        stop: options.stop,
      }, { extra: route.extra, responseFormat });
      const headers = {
        'Content-Type': 'application/json',
        'User-Agent': this.config.userAgent ?? AF_USER_AGENT,
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        ...route.headers,
      };
      stage = 'request';
      arm(timeouts.headersMs);
      // 用 node:http 而不是 fetch：fetch 会自带 accept / accept-encoding / accept-language / sec-fetch-*，
      // AF 的请求头只有 Content-Type、User-Agent、Authorization
      const response = await post(buildChatUrl(route.baseUrl), headers, JSON.stringify(body), upstream);
      stage = 'stream';
      if (response.status < 200 || response.status >= 300) {
        const text = await readAll(response.body, () => arm(timeouts.idleMs));
        const failure = failureForResponse(response.status, text);
        throw new LlmError(failure.message, failure.code, { status: failure.status });
      }
      const assembler = new OpenAiChunkAssembler(options.model);
      const contentType = String(response.headers['content-type'] ?? '');
      if (!contentType.includes('text/event-stream')) {
        // 端点无视 stream 回了整包 JSON
        arm(timeouts.idleMs);
        const text = await readAll(response.body, () => arm(timeouts.idleMs));
        let parsed;
        try { parsed = JSON.parse(text); } catch (err) { throw new LlmError(`Failed to parse OpenAI response: ${err.message}. Response body: ${text.slice(0, 500)}`, 'TRANSPORT', { cause: err }); }
        if (parsed?.error) throw streamError(parsed.error);
        yield* assembler.push(parsed);
        yield* assembler.close();
        return;
      }
      for await (const data of sseDataEvents(response.body, () => arm(timeouts.idleMs))) {
        if (data === '[DONE]') break;
        let parsed;
        try { parsed = JSON.parse(data); } catch { continue; } // 畸形 chunk：AF 侧静默跳过
        if (parsed?.error) throw streamError(parsed.error);
        yield* assembler.push(parsed);
      }
      yield* assembler.close();
    } catch (err) {
      if (err instanceof LlmError) throw err;
      if (stage === 'timeout') throw new LlmError(`OpenAI API request timed out (${timeouts.idleMs}ms without data)`, 'TIMEOUT', { cause: err });
      if (signal?.aborted) throw new LlmError('LLM request aborted by caller', 'ABORTED', { cause: err });
      throw new LlmError(`HTTP transport error during streaming: ${err?.message ?? err}`, 'TRANSPORT', { cause: err });
    } finally {
      clearTimeout(timer);
      consumer.abort();
    }
  }
}

/** 发一个 POST，拿到响应头即返回（响应体留给调用方流式读；signal 中止时销毁请求）。 */
function post(urlString, headers, body, signal) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlString);
    const transport = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = transport({
      method: 'POST',
      hostname: url.hostname,
      port: url.port === '' ? undefined : Number(url.port),
      path: `${url.pathname}${url.search}`,
      headers,
    }, res => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: res }));
    req.on('error', reject);
    const abort = () => req.destroy(new Error('request aborted'));
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
    req.end(body);
  });
}

async function readAll(body, onActivity) {
  const parts = [];
  for await (const part of body) {
    onActivity();
    parts.push(part);
  }
  return Buffer.concat(parts).toString('utf8');
}

/** 流内错误事件（HTTP 200 + body 带 error）：OpenAIClient.resolveErrorStatusCode 的口径。 */
function streamError(error) {
  const message = error?.message ?? 'Unknown error in streaming response';
  const code = error?.code;
  let status = 400;
  if (/\b429\b/.test(String(code)) || String(code).toLowerCase() === 'rate_limit_exceeded') status = 429;
  else if (/^\d{3}$/.test(String(code)) && Number(code) >= 400 && Number(code) <= 599) status = Number(code);
  const failure = failureForResponse(status, JSON.stringify(error));
  return new LlmError(`OpenAI API error in streaming response: ${message}`, failure.code, { status: failure.status });
}
