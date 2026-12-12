/**
 * Missing-Tool Guard 配置与编排——AF `config/GuardConfig.MissingToolGuardConfig` +
 * `guard/MissingToolCallGuardMiddleware` 核心判别与日志入队逻辑的对位。
 *
 * @module missing-tool-guard
 */
import { JevMissingToolJudgeClient, isMissingToolCallResult } from './guard-judge-client.js';

export const PROMISE_CUE_PATTERN = /(我来帮你|正在查询|正在为您|让我先|接下来我将|马上执行|稍等|正在调用|先帮您查|我现在去查|我来查一下|let me check|i will run|i'll check|i'm going to|let me search|calling the tool)/i;

export const PSEUDO_TOOL_TAG_PATTERN = /<tool_call>|<function_calls>|<invoke\s+name=/i;

const boolFromEnv = (env, key, dflt) => {
  const raw = env?.[key];
  if (raw == null || String(raw).trim() === '') return dflt;
  const s = String(raw).trim().toLowerCase();
  if (s === 'true' || s === '1' || s === 'yes') return true;
  if (s === 'false' || s === '0' || s === 'no') return false;
  return dflt;
};

const intFromEnv = (env, key, dflt) => {
  const raw = env?.[key];
  if (raw == null || String(raw).trim() === '') return dflt;
  const n = Number(raw);
  return Number.isInteger(n) ? n : dflt;
};

const floatFromEnv = (env, key, dflt) => {
  const raw = env?.[key];
  if (raw == null || String(raw).trim() === '') return dflt;
  const n = Number(raw);
  return Number.isFinite(n) ? n : dflt;
};

const strFromEnv = (env, key, dflt) => {
  const raw = env?.[key];
  if (raw == null || String(raw).trim() === '') return dflt;
  return String(raw).trim();
};

/**
 * 读取全部 14 个 `AGENT_GUARD_MISSING_TOOL_*` 环境变量（与 AF `application.yml` / `GuardConfig` 缺省值一致）。
 */
export function readMissingToolGuardConfig(env = process.env) {
  return {
    enabled: boolFromEnv(env, 'AGENT_GUARD_MISSING_TOOL_ENABLED', false),
    mode: strFromEnv(env, 'AGENT_GUARD_MISSING_TOOL_MODE', 'shadow'),
    endpoint: strFromEnv(env, 'AGENT_GUARD_MISSING_TOOL_ENDPOINT', 'https://api.siliconflow.cn/v1/systemone'),
    apiKey: env?.AGENT_GUARD_MISSING_TOOL_API_KEY != null ? String(env.AGENT_GUARD_MISSING_TOOL_API_KEY).trim() : '',
    modelId: strFromEnv(env, 'AGENT_GUARD_MISSING_TOOL_MODEL_ID', 'Kev-4b'),
    timeoutMs: intFromEnv(env, 'AGENT_GUARD_MISSING_TOOL_TIMEOUT_MS', 5000),
    minConfidence: floatFromEnv(env, 'AGENT_GUARD_MISSING_TOOL_MIN_CONFIDENCE', 0.75),
    clarifySuppressThreshold: floatFromEnv(env, 'AGENT_GUARD_MISSING_TOOL_CLARIFY_SUPPRESS_THRESHOLD', 0.65),
    choiceMinConfidence: floatFromEnv(env, 'AGENT_GUARD_MISSING_TOOL_CHOICE_MIN_CONFIDENCE', 0.30),
    maxNudges: intFromEnv(env, 'AGENT_GUARD_MISSING_TOOL_MAX_NUDGES', 2),
    judgeAll: boolFromEnv(env, 'AGENT_GUARD_MISSING_TOOL_JUDGE_ALL', false),
    shortReplyMaxChars: intFromEnv(env, 'AGENT_GUARD_MISSING_TOOL_SHORT_REPLY_MAX_CHARS', 400),
    maxConcurrentJudges: intFromEnv(env, 'AGENT_GUARD_MISSING_TOOL_MAX_CONCURRENT_JUDGES', 16),
    logRetentionDays: intFromEnv(env, 'AGENT_GUARD_MISSING_TOOL_LOG_RETENTION_DAYS', 14),
  };
}

/** 解析有效运行模式：enabled=false → 'off'，否则 'off' | 'shadow' | 'enforce'（非法回落 'shadow'）。 */
export function resolveGuardMode(config) {
  if (!config?.enabled) return 'off';
  const raw = String(config.mode ?? '').trim().toLowerCase();
  if (raw === 'off' || raw === 'disabled' || raw === 'false') return 'off';
  if (raw === 'enforce') return 'enforce';
  if (raw === 'shadow') return 'shadow';
  return 'shadow';
}

/** 构造 enforce 模式下的 nudge 提示词（与 AF MissingToolCallGuardMiddleware.buildNudgePrompt 同文）。 */
export function buildNudgePrompt(suggestedTool = '') {
  const hint = suggestedTool && String(suggestedTool).trim() !== ''
    ? `（如 ${String(suggestedTool).trim()}）`
    : '';
  return '[System Reminder] 你上一条回复描述了即将执行的操作或以纯文本输出了工具调用，但没有实际发出任何工具调用（tool_calls 为空）。'
    + `请不要只做口头说明，立即通过工具调用通道调用所需工具${hint}继续完成任务；如果确实无需调用工具，请直接给出完整最终答复。`;
}

export class MissingToolGuard {
  /**
   * @param {object} [p]
   * @param {object} [p.config] readMissingToolGuardConfig() 返回值
   * @param {JevMissingToolJudgeClient|null} [p.client]
   * @param {{enqueue(entry: object): void}|null} [p.logStore]
   * @param {object} [p.log]
   */
  constructor({ config = readMissingToolGuardConfig(), client, logStore = null, log = console } = {}) {
    this.config = config;
    this.client = client !== undefined ? client : new JevMissingToolJudgeClient(config, { log });
    this.logStore = logStore;
    this.log = log;
  }

  resolvedMode() {
    return resolveGuardMode(this.config);
  }

  /**
   * 判定本轮是否需要调用 Jev 判别器：
   * - 模式为 off、无可用工具、回复为空、或已达 maxNudges 上限时跳过；
   * - judgeAll=true、回复长度 <= shortReplyMaxChars、或末尾 150 字符命中承诺动作模式时触发判别。
   */
  shouldJudge({ assistantReply = '', executedTools = [], availableTools = [], nudgesUsed = 0 } = {}) {
    if (this.resolvedMode() === 'off') return false;
    if (!Array.isArray(availableTools) || availableTools.length === 0) return false;
    if (nudgesUsed >= this.config.maxNudges) return false;
    const reply = assistantReply == null ? '' : String(assistantReply);
    if (reply.length === 0) return false;
    // executedTools 保留给上层或 Jev 上下文，此处不因历史工具调用阻断当前无工具步的判别
    void executedTools;
    if (this.config.judgeAll) return true;
    if (reply.length <= this.config.shortReplyMaxChars) return true;
    const tail = reply.slice(Math.max(0, reply.length - 150));
    return PROMISE_CUE_PATTERN.test(tail);
  }

  /**
   * 评估单轮助手回复，并将判别结果入队到 logStore（shadow 模式不触发 nudge，enforce 模式命中时触发）。
   */
  async evaluateTurn({
    sessionId = '',
    turnId = '',
    userGoal = '',
    executedTools = [],
    availableTools = [],
    assistantReply = '',
    nudgesUsed = 0,
  } = {}) {
    const mode = this.resolvedMode();
    if (mode === 'off' || !this.client || !this.shouldJudge({ assistantReply, executedTools, availableTools, nudgesUsed })) {
      return {
        shouldNudge: false,
        verdict: 'COMPLETED',
        confidence: 0,
        suggestedTool: '',
        reason: 'skipped',
        latencyMs: 0,
        errorFailOpen: false,
      };
    }

    const req = {
      userGoal: userGoal ?? '',
      availableTools: Array.isArray(availableTools) ? availableTools : [],
      executedToolsThisTurn: Array.isArray(executedTools) ? executedTools : [],
      assistantReply: assistantReply ?? '',
    };

    const result = await this.client.evaluate(req);
    const hit = isMissingToolCallResult(result, this.config.minConfidence);
    const shouldNudge = mode === 'enforce' && hit && nudgesUsed < this.config.maxNudges;

    if (this.logStore) {
      const enqueue = typeof this.logStore.enqueue === 'function'
        ? this.logStore.enqueue.bind(this.logStore)
        : this.logStore.record?.bind(this.logStore);
      enqueue?.({
        sessionId: sessionId ?? '',
        turnId: turnId ?? '',
        mode,
        model: result.model ?? this.config.modelId ?? '',
        verdict: result.verdict ?? 'COMPLETED',
        confidence: result.confidence ?? 0,
        suggestedTool: result.suggestedTool ?? '',
        nudgeTriggered: shouldNudge,
        errorFailOpen: Boolean(result.errorFailOpen),
        latencyMs: result.latencyMs ?? 0,
        probsJson: result.probs ? JSON.stringify(result.probs) : null,
        requestJson: JSON.stringify(req),
        reason: result.reason ?? '',
        createdAt: new Date(),
      });
    }

    return {
      shouldNudge,
      verdict: result.verdict ?? 'COMPLETED',
      confidence: result.confidence ?? 0,
      suggestedTool: result.suggestedTool ?? '',
      reason: result.reason ?? '',
      latencyMs: result.latencyMs ?? 0,
      errorFailOpen: Boolean(result.errorFailOpen),
    };
  }
}
