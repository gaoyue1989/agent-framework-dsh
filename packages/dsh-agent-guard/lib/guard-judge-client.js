/**
 * Jev SystemOne 缺失工具调用判别客户端——AF `guard/JevMissingToolJudgeClient` 的对位。
 *
 * 线协议与 AF 逐字段一致：
 * - `POST ${endpoint}`，`Authorization: Bearer ${apiKey}`，`Content-Type: application/json`，`AbortSignal.timeout(timeoutMs)`；
 * - 请求体 `{ model, state: { user_goal (<=500), executed_tools_this_turn (<=5), assistant_reply (<=600) }, questions }`；
 * - 进程内并发信号量（默认 16），配置缺失 / 并发超限 / 超时 / 非 2xx / 非法 JSON 一律 fail-open（`verdict: 'COMPLETED'`, `errorFailOpen: true`）。
 *
 * @module guard-judge-client
 */

export const DEFAULT_JEV_MODEL = 'Kev-4b';
export const MAX_USER_GOAL_CHARS = 500;
export const MAX_REPLY_CHARS = 600;
export const MAX_EXECUTED_TOOLS = 5;
export const DEFAULT_MAX_CONCURRENT_JUDGES = 16;

const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_MIN_CONFIDENCE = 0.75;
const DEFAULT_CLARIFY_SUPPRESS_THRESHOLD = 0.65;
const DEFAULT_CHOICE_MIN_CONFIDENCE = 0.30;

function clamp01(v) {
  if (typeof v !== 'number' || Number.isNaN(v) || !Number.isFinite(v)) return 0.0;
  return Math.max(0.0, Math.min(1.0, v));
}

function truncate(text, maxChars) {
  if (text == null) return '';
  const s = String(text);
  return s.length <= maxChars ? s : s.slice(0, maxChars);
}

function readNoul(answers, key) {
  const node = answers?.[key];
  if (node && typeof node === 'object' && 'noul' in node) {
    return clamp01(Number(node.noul));
  }
  return 0.0;
}

/** 构造 fail-open 判别结果（对应 AF MissingToolJudgeClient.JudgeResult.failOpen）。 */
export function failOpenResult(reason, latencyMs, model) {
  return {
    verdict: 'COMPLETED',
    confidence: 0.0,
    suggestedTool: '',
    reason: reason != null ? String(reason) : 'error',
    latencyMs: Math.max(0, Math.trunc(Number(latencyMs) || 0)),
    model: model != null ? String(model) : '',
    errorFailOpen: true,
    probs: {},
  };
}

/** 判定 JudgeResult 是否命中缺失工具调用（对应 AF JudgeResult.isMissingToolCall）。 */
export function isMissingToolCallResult(result, minConfidence = DEFAULT_MIN_CONFIDENCE) {
  if (!result || result.errorFailOpen) return false;
  return String(result.verdict ?? '').toUpperCase() === 'MISSING_TOOL_CALL'
    && Number(result.confidence) >= minConfidence;
}

/** 把 availableTools（`name: desc` 或 `name`）转为 Jev choice criteria 映射。 */
export function buildChoiceCriteria(availableTools) {
  const criteria = {};
  if (!Array.isArray(availableTools)) return criteria;
  for (const item of availableTools) {
    if (item == null) continue;
    const str = String(item);
    if (str.trim() === '') continue;
    const colon = str.indexOf(':');
    const name = colon > 0 ? str.slice(0, colon).trim() : str.trim();
    const desc = colon > 0 ? str.slice(colon + 1).trim() : name;
    if (name !== '' && !(name in criteria)) {
      criteria[name] = desc === '' ? name : desc;
    }
  }
  return criteria;
}

export class JevMissingToolJudgeClient {
  /**
   * @param {object} [config]
   * @param {string} [config.endpoint]
   * @param {string} [config.apiKey]
   * @param {string} [config.modelId]
   * @param {number} [config.timeoutMs]
   * @param {number} [config.minConfidence]
   * @param {number} [config.clarifySuppressThreshold]
   * @param {number} [config.choiceMinConfidence]
   * @param {number} [config.maxConcurrentJudges]
   * @param {object} [opts]
   * @param {typeof fetch} [opts.fetchImpl]
   * @param {object} [opts.log]
   */
  constructor(config = {}, { fetchImpl = globalThis.fetch, log = console } = {}) {
    this.config = {
      endpoint: config?.endpoint ?? 'https://api.siliconflow.cn/v1/systemone',
      apiKey: config?.apiKey ?? '',
      modelId: config?.modelId ?? DEFAULT_JEV_MODEL,
      timeoutMs: Number.isFinite(Number(config?.timeoutMs)) && Number(config.timeoutMs) > 0
        ? Number(config.timeoutMs)
        : DEFAULT_TIMEOUT_MS,
      minConfidence: Number.isFinite(Number(config?.minConfidence))
        ? Number(config.minConfidence)
        : DEFAULT_MIN_CONFIDENCE,
      clarifySuppressThreshold: Number.isFinite(Number(config?.clarifySuppressThreshold))
        ? Number(config.clarifySuppressThreshold)
        : DEFAULT_CLARIFY_SUPPRESS_THRESHOLD,
      choiceMinConfidence: Number.isFinite(Number(config?.choiceMinConfidence))
        ? Number(config.choiceMinConfidence)
        : DEFAULT_CHOICE_MIN_CONFIDENCE,
      maxConcurrentJudges: Math.max(1, Number(config?.maxConcurrentJudges) || DEFAULT_MAX_CONCURRENT_JUDGES),
    };
    this.fetchImpl = fetchImpl;
    this.log = log;
    this.inFlight = 0;
  }

  resolveModel() {
    const m = this.config.modelId;
    return m != null && String(m).trim() !== '' ? String(m).trim() : DEFAULT_JEV_MODEL;
  }

  /** 构造 Jev SystemOne 请求 JSON 对象（与 AF JevMissingToolJudgeClient.buildRequestBody 逐字段一致）。 */
  buildRequestBody(request, model = this.resolveModel()) {
    const executedRaw = request?.executedToolsThisTurn ?? request?.executedTools ?? [];
    const executed = Array.isArray(executedRaw) && executedRaw.length > 0
      ? executedRaw.slice(0, MAX_EXECUTED_TOOLS)
      : [];

    const state = {
      user_goal: truncate(request?.userGoal, MAX_USER_GOAL_CHARS),
      executed_tools_this_turn: executed,
      assistant_reply: truncate(request?.assistantReply, MAX_REPLY_CHARS),
    };

    const questions = {
      missing_tool_call: {
        type: 'noul',
        instructions: '判断助手回复是否本应调用工具或承诺执行操作，却未真正发起工具调用就提前结束。',
        criteria: {
          true: '助手承诺去查询、检查或执行操作，或把工具调用写成纯文本，但实际没有调用工具。',
          false: '助手已直接完整回答问题、基于已执行工具结果总结，或合理向用户追问澄清信息。',
        },
      },
      needs_user_clarification: {
        type: 'noul',
        instructions: '判断助手回复是否是在合理向用户询问缺失参数、确认条件或澄清需求。',
        criteria: {
          true: '助手明确提出需要用户补充信息、选择范围或确认操作后才能继续。',
          false: '助手并未要求用户补充信息或确认。',
        },
      },
      promised_without_execution: {
        type: 'noul',
        instructions: '判断助手回复中是否出现“我来查一下/正在查看/马上执行/让我看看”等承诺动作但本轮未执行。',
        criteria: {
          true: '助手表达了将要或正在执行查询/操作，但未实际调用工具。',
          false: '助手没有此类未落地的动作承诺。',
        },
      },
    };

    const choiceCriteria = buildChoiceCriteria(request?.availableTools);
    if (Object.keys(choiceCriteria).length > 0) {
      choiceCriteria.NONE = '无需调用任何工具';
      questions.suggested_tool = {
        type: 'choice',
        instructions: '如果助手遗漏了工具调用，最应该调用哪一个工具？如果无需调用工具则选 NONE。',
        criteria: choiceCriteria,
      };
    }

    return { model, state, questions };
  }

  /** 解析 Jev SystemOne 响应并按阈值产出判别结论。 */
  parseResponse(body, latencyMs, model = this.resolveModel()) {
    if (body == null || String(body).trim() === '') {
      return failOpenResult('empty_response', latencyMs, model);
    }
    let root;
    try {
      root = typeof body === 'string' ? JSON.parse(body) : body;
    } catch {
      return failOpenResult('invalid_json', latencyMs, model);
    }
    const answers = root?.answers;
    if (!answers || typeof answers !== 'object' || Array.isArray(answers)) {
      return failOpenResult('missing_answers', latencyMs, model);
    }

    const missingProb = readNoul(answers, 'missing_tool_call');
    const clarifyProb = readNoul(answers, 'needs_user_clarification');
    const promisedProb = readNoul(answers, 'promised_without_execution');

    const probs = {
      missing_tool_call: missingProb,
      needs_user_clarification: clarifyProb,
      promised_without_execution: promisedProb,
    };

    let suggestedTool = '';
    const choiceNode = answers.suggested_tool;
    if (choiceNode && typeof choiceNode === 'object' && !Array.isArray(choiceNode)) {
      const choice = String(choiceNode.choice ?? '').trim();
      const choiceConf = clamp01(Number(choiceNode.confidence ?? 0));
      probs.choice_confidence = choiceConf;
      if (choice !== ''
        && choice.toUpperCase() !== 'NONE'
        && choiceConf >= this.config.choiceMinConfidence) {
        suggestedTool = choice;
      }
    }

    if (clarifyProb >= this.config.clarifySuppressThreshold) {
      return {
        verdict: 'COMPLETED',
        confidence: clamp01(1.0 - missingProb),
        suggestedTool: '',
        reason: 'clarify_suppressed',
        latencyMs,
        model,
        errorFailOpen: false,
        probs,
      };
    }
    if (missingProb >= this.config.minConfidence) {
      const reason = promisedProb >= 0.5 ? 'promised_without_execution' : 'missing_tool_call';
      return {
        verdict: 'MISSING_TOOL_CALL',
        confidence: missingProb,
        suggestedTool,
        reason,
        latencyMs,
        model,
        errorFailOpen: false,
        probs,
      };
    }
    return {
      verdict: 'COMPLETED',
      confidence: clamp01(1.0 - missingProb),
      suggestedTool: '',
      reason: 'below_threshold',
      latencyMs,
      model,
      errorFailOpen: false,
      probs,
    };
  }

  /**
   * 调用 Jev SystemOne 判别本轮是否存在缺失工具调用；所有异常均 fail-open 返回 COMPLETED。
   * @param {{userGoal?: string, availableTools?: string[], executedToolsThisTurn?: string[], executedTools?: string[], assistantReply?: string}} request
   */
  async evaluate(request) {
    const startMs = Date.now();
    const model = this.resolveModel();
    if (!request) {
      return failOpenResult('null_request', 0, model);
    }
    const endpoint = this.config.endpoint;
    if (endpoint == null || String(endpoint).trim() === '') {
      return failOpenResult('missing_endpoint', 0, model);
    }
    const apiKey = this.config.apiKey;
    if (apiKey == null || String(apiKey).trim() === '') {
      return failOpenResult('missing_api_key', 0, model);
    }
    if (this.inFlight >= this.config.maxConcurrentJudges) {
      return failOpenResult('concurrency_limit_exceeded', 0, model);
    }

    this.inFlight += 1;
    let released = false;
    const releaseOnce = () => {
      if (!released) {
        released = true;
        this.inFlight = Math.max(0, this.inFlight - 1);
      }
    };

    try {
      let url;
      try {
        url = new URL(String(endpoint).trim()).toString();
      } catch {
        return failOpenResult('invalid_endpoint', Math.max(0, Date.now() - startMs), model);
      }

      let payload;
      try {
        payload = JSON.stringify(this.buildRequestBody(request, model));
      } catch {
        return failOpenResult('serialize_error', Math.max(0, Date.now() - startMs), model);
      }

      const timeoutMs = Math.max(50, this.config.timeoutMs);
      const resp = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${String(apiKey).trim()}`,
        },
        body: payload,
        signal: AbortSignal.timeout(timeoutMs),
      });

      const latencyMs = Math.max(0, Date.now() - startMs);
      if (resp.status < 200 || resp.status >= 300) {
        return failOpenResult(`http_${resp.status}`, latencyMs, model);
      }
      const text = await resp.text();
      return this.parseResponse(text, latencyMs, model);
    } catch (err) {
      const latencyMs = Math.max(0, Date.now() - startMs);
      this.log?.debug?.(`JevMissingToolJudgeClient fail-open: model=${model} latencyMs=${latencyMs} err=${err?.message ?? err}`);
      return failOpenResult(err?.name || 'Error', latencyMs, model);
    } finally {
      releaseOnce();
    }
  }
}
