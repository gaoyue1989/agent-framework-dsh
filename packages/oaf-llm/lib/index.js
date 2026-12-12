/**
 * AF 的模型出口（@oaf/oaf-llm）：把 AF 的 LLM_* 环境变量契约接到 dsh 的 llm 服务上——按 provider 路由
 * 注册自建的 OpenAI 兼容适配器（adapter.js），替掉 dsh 自带的 pi-ai 路由。
 *
 * 环境变量（AF application.yml `agent.manager.llm` 段，逐项对位）：
 *   LLM_BASE_URL / LLM_API_KEY / LLM_MODEL_ID     网关、密钥、模型
 *   LLM_PROVIDER                                  推理参数方言：openai（缺省）/ vllm|sglang / glm / deepseek
 *   LLM_TEMPERATURE / LLM_MAX_TOKENS              模型级采样缺省（调用方显式给的优先）
 *   LLM_FREQUENCY_PENALTY / LLM_REASONING_EFFORT / LLM_ENABLE_THINKING / LLM_CONTEXT_LENGTH
 *   LLM_STRUCTURED_OUTPUT_MODE                    结构化输出模式：always / without_tools（缺省）/ off
 *   LLM_TIMEOUT                                   流内空闲超时（秒）
 *   AGENT_HTTP_READ_TIMEOUT_SECONDS               等响应头的超时（秒）
 *
 * @module @oaf/oaf-llm
 */
import { Service } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import { resolveStructuredOutputMode } from '@oaf/oaf-contract/structured-output';
import { AfOpenAiAdapter } from './adapter.js';

export const name = 'oaf-llm';
export const inject = ['llm'];

const truthy = (value, fallback) => {
  const raw = String(value ?? '').trim().toLowerCase();
  if (raw === '') return fallback;
  return !['false', '0', 'no', 'off'].includes(raw);
};
const positiveInt = (value, fallback) => {
  const n = Number(String(value ?? '').trim());
  return Number.isInteger(n) && n > 0 ? n : fallback;
};
const finiteNumber = (value, fallback) => {
  const raw = String(value ?? '').trim();
  return raw !== '' && Number.isFinite(Number(raw)) ? Number(raw) : fallback;
};

/**
 * AF ChatModelFactory.buildOptions / applyDialect：频率惩罚是顶层标准字段；思考开关与推理强度的
 * 序列化位置按 provider 方言收口（env 路径的 provider 归一化大小写）。
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ reasoningEffort?: string, frequencyPenalty?: number, extra: Record<string, unknown> }}
 */
export function dialectFromEnv(env = process.env) {
  return dialectOf(
    String(env.LLM_PROVIDER ?? '').trim().toLowerCase() || 'openai',
    {
      effort: String(env.LLM_REASONING_EFFORT ?? '').trim(),
      enableThinking: truthy(env.LLM_ENABLE_THINKING, false),
      penalty: finiteNumber(env.LLM_FREQUENCY_PENALTY, NaN),
    },
  );
}

/**
 * 方言展开（sampling-params-design 的 provider 分支）：同源输入
 * { effort, enableThinking, penalty } → { extra, frequencyPenalty, reasoningEffort }。
 * 系统模型（LLM_* env）与托管模型（model_config 行）共用同一分支。
 */
export function dialectOf(provider, { effort = '', enableThinking = false, penalty = NaN } = {}) {
  const out = { extra: {} };
  if (!Number.isNaN(penalty)) out.frequencyPenalty = penalty;
  switch (provider) {
    case 'vllm':
    case 'sglang': {
      // 内网自托管：合并进同一个 chat_template_kwargs
      const kwargs = {};
      if (!enableThinking) kwargs.enable_thinking = false;
      if (effort) kwargs.reasoning_effort = effort;
      if (Object.keys(kwargs).length > 0) out.extra.chat_template_kwargs = kwargs;
      break;
    }
    case 'glm':
      if (!enableThinking) out.extra.thinking = { type: 'disabled' };
      if (effort) out.reasoningEffort = effort;
      break;
    case 'deepseek':
      break; // 官方 API 无思考开关与 effort 参数：均不下发
    default:
      if (effort) out.reasoningEffort = effort;
  }
  return out;
}

/**
 * 托管模型路由（model_config 行 → AfRoute；方言按 cfg.provider 展开，MOD6 矩阵的落点）。
 * @param {string} routeName dsh 路由名（如 `managed:${id}`）
 * @param {object} cfg 托管配置（ModelConfigStore 行的驼峰形状）
 */
export function managedRouteFromConfig(routeName, cfg) {
  const provider = String(cfg.provider ?? '').trim().toLowerCase() || 'openai';
  return {
    provider: routeName,
    displayName: cfg.name ?? routeName,
    baseUrl: String(cfg.baseUrl ?? '').trim(),
    apiKey: String(cfg.apiKey ?? ''),
    models: [cfg.modelId],
    contextWindow: Number(cfg.contextLength) > 0 ? Number(cfg.contextLength) : undefined,
    temperature: Number.isFinite(Number(cfg.temperature)) ? Number(cfg.temperature) : 0.3,
    maxTokens: Number(cfg.maxTokens) > 0 ? Number(cfg.maxTokens) : 16384,
    dialect: provider,
    structuredOutputMode: resolveStructuredOutputMode(cfg.structuredOutputMode),
    ...dialectOf(provider, {
      effort: String(cfg.reasoningEffort ?? '').trim(),
      enableThinking: cfg.enableThinking === true,
      penalty: Number.isFinite(Number(cfg.frequencyPenalty)) ? Number(cfg.frequencyPenalty) : NaN,
    }),
    timeouts: {
      headersMs: positiveInt(cfg.timeoutSeconds, 120) * 1000,
      idleMs: positiveInt(cfg.timeoutSeconds, 120) * 1000,
    },
  };
}

/**
 * 系统模型路由（LLM_* 契约；application.yml 的缺省值：temperature 0.3、max-tokens 16384、timeout 120s）。
 * @param {string} provider dsh 路由名
 * @param {NodeJS.ProcessEnv} [env]
 */
export function systemRouteFromEnv(provider, env = process.env) {
  const modelId = String(env.LLM_MODEL_ID ?? '').trim();
  return {
    provider,
    displayName: provider,
    baseUrl: String(env.LLM_BASE_URL ?? '').trim(),
    apiKey: String(env.LLM_API_KEY ?? ''),
    models: modelId === '' ? [] : [modelId],
    // LLM_CONTEXT_LENGTH：> 0 才生效，未配置保持框架缺省
    contextWindow: positiveInt(env.LLM_CONTEXT_LENGTH, 0) || undefined,
    temperature: finiteNumber(env.LLM_TEMPERATURE, 0.3),
    maxTokens: positiveInt(env.LLM_MAX_TOKENS, 16384),
    dialect: String(env.LLM_PROVIDER ?? '').trim().toLowerCase() || 'openai',
    structuredOutputMode: resolveStructuredOutputMode(env.LLM_STRUCTURED_OUTPUT_MODE),
    ...dialectFromEnv(env),
    timeouts: {
      headersMs: positiveInt(env.AGENT_HTTP_READ_TIMEOUT_SECONDS, 180) * 1000,
      idleMs: positiveInt(env.LLM_TIMEOUT, 120) * 1000,
    },
  };
}

class OafLlmService extends Service {
  static inject = ['llm'];
  static Config = z.object({
    /** 系统模型在 dsh 里的路由名（oaf-server / agent-default-model 按此名引用） */
    provider: z.string().default('oaf-system'),
  });

  constructor(ctx, config) {
    super(ctx, 'oafLlm');
    this.config = { provider: 'oaf-system', ...(config ?? {}) };
    /** 路由名 → 路由配置；换表不换适配器实例（在途调用持有的是调用开始时的路由） */
    this.routes = new Map();
    this.adapter = new AfOpenAiAdapter({
      routes: () => this.routes,
      attachments: () => this.ctx.get('attachments'),
    });
  }

  async [Service.init]() {
    this.routes.set(this.config.provider, systemRouteFromEnv(this.config.provider));
    /**
     * 动态挂载 / 覆盖一条路由（托管模型接入：oaf-server 每轮解析会话生效模型后调用）。
     * 新 provider 名顺带注册到 adapter（同一适配器实例）。
     */
    this.upsertRoute = (route) => {
      this.routes.set(route.provider, route);
      this.ctx.llm.registerAdapter([route.provider], this.adapter);
    };
    // 注册随本服务的 fiber 释放
    this.ctx.llm.registerAdapter([...this.routes.keys()], this.adapter);

  }
}

/** Cordis 插件入口：注册服务（路由装配在服务激活期完成）。 */
export function apply(ctx, config) {
  new OafLlmService(ctx, config ?? {});
}

export { OafLlmService as default };
