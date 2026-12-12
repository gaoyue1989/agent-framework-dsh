/**
 * 模型管理的数据与校验层——AF `service/ModelConfigStore` + `service/ModelCatalog` +
 * `controller/ModelController` 校验/视图纯函数的对位（不含 HTTP 与 LLM 构建层；
 * LLM 实例的方言落点见 @oaf/oaf-llm）。
 *
 * model_config 表（AF V1 基线同构）：default / fallback 为行内布尔标记，单语句原子替换
 * （多副本并发最终只有一行默认）。
 *
 * @module model-catalog
 */

import {
  DEFAULT_STRUCTURED_OUTPUT_MODE,
  parseStructuredOutputModeStrict,
  resolveStructuredOutputMode,
} from '@oaf/oaf-contract/structured-output';

export const SYSTEM_MODEL_ID = 'system';

/** provider 方言值域（AF PROVIDER_DIALECTS；错误消息用稳定排序）。 */
export const PROVIDER_DIALECTS = new Set(['openai', 'vllm', 'sglang', 'glm', 'deepseek']);
const PROVIDER_DIALECTS_SORTED = [...PROVIDER_DIALECTS].sort();

const MAX_NAME_LEN = 128;
const MAX_MODEL_ID_LEN = 128;
const MAX_BASE_URL_LEN = 512;
const MAX_API_KEY_LEN = 512;
const MAX_REASONING_EFFORT_LEN = 16;

const isJavaBlank = (v) => v == null || String(v).trim() === '';

/** 会话 model 字段是否等价于「默认（系统）模型」：空串 / "system"。 */
export function isSystemSelection(modelId) {
  return modelId == null || isJavaBlank(modelId) || SYSTEM_MODEL_ID === String(modelId).trim();
}

/** 掩码（AF maskKey）：≤ 8 字符全掩码，否则首 3 + *** + 尾 4。 */
export function maskKey(key) {
  if (key == null || isJavaBlank(key)) return null;
  const text = String(key);
  if (text.length <= 8) return '***';
  return `${text.slice(0, 3)}***${text.slice(-4)}`;
}

/** 长度上限校验；非 null = 400 message。 */
export function validateLengths(name, modelId, baseUrl, apiKey) {
  if (name.length > MAX_NAME_LEN) return `name exceeds ${MAX_NAME_LEN} chars`;
  if (modelId.length > MAX_MODEL_ID_LEN) return `modelId exceeds ${MAX_MODEL_ID_LEN} chars`;
  if (baseUrl.length > MAX_BASE_URL_LEN) return `baseUrl exceeds ${MAX_BASE_URL_LEN} chars`;
  if (apiKey != null && apiKey.length > MAX_API_KEY_LEN) return `apiKey exceeds ${MAX_API_KEY_LEN} chars`;
  return null;
}

/**
 * 采样参数校验（POST 全量 / PATCH 仅校验本次传入项）：provider 方言值域、reasoningEffort 格式
 * （小写字母数字下划线，值集因模型而异不做白名单）、frequencyPenalty 范围（OpenAI 语义 [-2.0, 2.0]）。
 */
export function validateSamplingParams(provider, reasoningEffort, frequencyPenalty) {
  if (provider != null && !isJavaBlank(provider) && !PROVIDER_DIALECTS.has(String(provider).trim())) {
    return `provider must be one of [${PROVIDER_DIALECTS_SORTED.join(', ')}]: ${String(provider).trim()}`;
  }
  if (reasoningEffort != null && !isJavaBlank(reasoningEffort)
    && !new RegExp(`^[a-z0-9_]{1,${MAX_REASONING_EFFORT_LEN}}$`).test(String(reasoningEffort).trim())) {
    return `reasoningEffort must match ^[a-z0-9_]{1,${MAX_REASONING_EFFORT_LEN}}$`;
  }
  if (frequencyPenalty != null && (frequencyPenalty < -2.0 || frequencyPenalty > 2.0)) {
    return 'frequencyPenalty must be within [-2.0, 2.0]';
  }
  return null;
}

/** reasoningEffort 归一：空白 → null（NULL = 不下发）；其余去空白。 */
export function normEffort(reasoningEffort) {
  if (reasoningEffort == null) return null;
  const trimmed = String(reasoningEffort).trim();
  return trimmed === '' ? null : trimmed;
}

/** 空串归 null（视图层：NULL = 不下发）。 */
export const blankToNull = (s) => (s == null || isJavaBlank(s) ? null : s);

/** 空白归一：null/空白 → null（DB 存 NULL = 回落系统密钥）。 */
export function normKey(apiKey) {
  if (apiKey == null) return null;
  const trimmed = String(apiKey).trim();
  return trimmed === '' ? null : trimmed;
}

/** 严格校验 structuredOutputMode（POST / PATCH 传入非空值时必须为 always / without_tools / off）。 */
export function validateStructuredOutputMode(raw) {
  if (raw == null) return null;
  if (typeof raw === 'string' && raw.trim() === '') return null;
  if (parseStructuredOutputModeStrict(raw) == null) {
    return `structuredOutputMode must be one of [always, without_tools, off]: ${raw}`;
  }
  return null;
}

/** 系统模型配置（LLM_* env 绑定；provider 视图原样回显，归一只在方言层）。 */
export function systemLlmFromEnv(env = process.env) {
  const num = (raw, dflt) => {
    if (raw == null || String(raw).trim() === '') return dflt;
    const n = Number(raw);
    return Number.isFinite(n) ? n : dflt;
  };
  const rawTimeout = !isJavaBlank(env.LLM_TIMEOUT) ? env.LLM_TIMEOUT : env.LLM_TIMEOUT_SECONDS;
  return {
    apiKey: normKey(env.LLM_API_KEY),
    modelId: env.LLM_MODEL_ID ?? '',
    baseUrl: env.LLM_BASE_URL ?? '',
    provider: String(env.LLM_PROVIDER ?? env.LLM_PROVIDER_ROUTE ?? 'openai').trim(),
    temperature: num(env.LLM_TEMPERATURE, 0.3),
    maxTokens: num(env.LLM_MAX_TOKENS, 16384),
    timeout: num(rawTimeout, 120),
    enableThinking: !['false', '0', 'no', 'off'].includes(String(env.LLM_ENABLE_THINKING ?? 'false').trim().toLowerCase()),
    contextLength: num(env.LLM_CONTEXT_LENGTH, 0),
    reasoningEffort: normEffort(env.LLM_REASONING_EFFORT),
    frequencyPenalty: env.LLM_FREQUENCY_PENALTY != null && env.LLM_FREQUENCY_PENALTY !== '' ? num(env.LLM_FREQUENCY_PENALTY, null) : null,
    structuredOutputMode: resolveStructuredOutputMode(env.LLM_STRUCTURED_OUTPUT_MODE),
  };
}

/** 行 → 托管配置对象（驼峰命名，供 catalog / 视图）。 */
const toConfig = (row) => ({
  id: row.id,
  name: row.name,
  provider: row.provider,
  modelId: row.model_id,
  baseUrl: row.base_url,
  apiKey: row.api_key,
  temperature: Number(row.temperature),
  maxTokens: Number(row.max_tokens),
  timeoutSeconds: Number(row.timeout_seconds),
  enableThinking: Boolean(row.enable_thinking),
  reasoningEffort: row.reasoning_effort ?? null,
  frequencyPenalty: row.frequency_penalty == null ? null : Number(row.frequency_penalty),
  contextLength: Number(row.context_length),
  structuredOutputMode: resolveStructuredOutputMode(row.structured_output_mode ?? DEFAULT_STRUCTURED_OUTPUT_MODE),
  enabled: Boolean(row.enabled),
  isDefault: Boolean(row.is_default),
  isFallback: Boolean(row.is_fallback),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const INSERT_COLUMNS = '(id, name, provider, model_id, base_url, api_key, temperature, max_tokens, timeout_seconds, '
  + 'enable_thinking, reasoning_effort, frequency_penalty, context_length, structured_output_mode, enabled, is_default, is_fallback)';

/** model_config 表的读写。 */
export class ModelConfigStore {
  constructor(pool) {
    this.pool = pool;
  }

  async listAll() {
    const [rows] = await this.pool.query(
      `SELECT * FROM model_config ORDER BY created_at ASC, id ASC`);
    return rows.map(toConfig);
  }

  async listEnabled() {
    const [rows] = await this.pool.query('SELECT * FROM model_config WHERE enabled = 1 ORDER BY created_at ASC, id ASC');
    return rows.map(toConfig);
  }

  async findById(id) {
    const [rows] = await this.pool.query('SELECT * FROM model_config WHERE id = ?', [id]);
    return rows[0] ? toConfig(rows[0]) : null;
  }

  async findByName(name) {
    const [rows] = await this.pool.query('SELECT * FROM model_config WHERE name = ?', [name]);
    return rows[0] ? toConfig(rows[0]) : null;
  }

  /** 默认对话模型 id（is_default 行）；无 → null（catalog 回落系统）。 */
  async findDefaultId() {
    const [rows] = await this.pool.query('SELECT id FROM model_config WHERE is_default = 1 LIMIT 1');
    return rows[0]?.id ?? null;
  }

  /** 单语句原子替换（多副本并发最终只有一行默认）。 */
  async setDefault(id) {
    await this.pool.query('UPDATE model_config SET is_default = 0 WHERE is_default = 1');
    await this.pool.query('UPDATE model_config SET is_default = 1 WHERE id = ?', [id]);
  }

  async clearDefault() {
    await this.pool.query('UPDATE model_config SET is_default = 0 WHERE is_default = 1');
  }

  async findFallbackId() {
    const [rows] = await this.pool.query('SELECT id FROM model_config WHERE is_fallback = 1 LIMIT 1');
    return rows[0] ?? null;
  }

  async setFallback(id) {
    await this.pool.query('UPDATE model_config SET is_fallback = 0 WHERE is_fallback = 1');
    await this.pool.query('UPDATE model_config SET is_fallback = 1 WHERE id = ?', [id]);
  }

  async clearFallback() {
    await this.pool.query('UPDATE model_config SET is_fallback = 0 WHERE is_fallback = 1');
  }

  async insert(cfg) {
    await this.pool.query(
      `INSERT INTO model_config ${INSERT_COLUMNS} VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [cfg.id, cfg.name, cfg.provider, cfg.modelId, cfg.baseUrl, cfg.apiKey, cfg.temperature,
        cfg.maxTokens, cfg.timeoutSeconds, cfg.enableThinking ? 1 : 0, cfg.reasoningEffort,
        cfg.frequencyPenalty, cfg.contextLength, resolveStructuredOutputMode(cfg.structuredOutputMode),
        cfg.enabled ? 1 : 0, cfg.isDefault ? 1 : 0, cfg.isFallback ? 1 : 0]);
  }

  /** 全字段覆盖更新（updated_at 由 DB 刷新）。 */
  async update(cfg) {
    await this.pool.query(
      'UPDATE model_config SET name = ?, provider = ?, model_id = ?, base_url = ?, api_key = ?, temperature = ?, '
      + 'max_tokens = ?, timeout_seconds = ?, enable_thinking = ?, reasoning_effort = ?, frequency_penalty = ?, '
      + 'context_length = ?, structured_output_mode = ?, enabled = ?, is_default = ?, is_fallback = ? WHERE id = ?',
      [cfg.name, cfg.provider, cfg.modelId, cfg.baseUrl, cfg.apiKey, cfg.temperature,
        cfg.maxTokens, cfg.timeoutSeconds, cfg.enableThinking ? 1 : 0, cfg.reasoningEffort,
        cfg.frequencyPenalty, cfg.contextLength, resolveStructuredOutputMode(cfg.structuredOutputMode),
        cfg.enabled ? 1 : 0, cfg.isDefault ? 1 : 0, cfg.isFallback ? 1 : 0, cfg.id]);
  }

  /** 直接删行（决策#4：引用它的会话下次模型调用回落默认模型）。返回是否删到。 */
  async deleteById(id) {
    const [result] = await this.pool.query('DELETE FROM model_config WHERE id = ?', [id]);
    return Number(result?.affectedRows ?? 0) > 0;
  }
}

const FALLBACK_SOURCE_DB = 'db';
const FALLBACK_SOURCE_ENV = 'env';
const FALLBACK_SOURCE_NONE = 'none';

/** 会话可选模型项（AF ModelOption）。 */
export class ModelOption {
  constructor(id, name, provider, modelId, isDefault, isFallback, source, enabled, structuredOutputMode = DEFAULT_STRUCTURED_OUTPUT_MODE) {
    this.id = id;
    this.name = name;
    this.provider = provider;
    this.modelId = modelId;
    this.isDefault = isDefault;
    this.isFallback = isFallback;
    this.source = source;
    this.enabled = enabled;
    this.structuredOutputMode = resolveStructuredOutputMode(structuredOutputMode);
  }

  /** JSON 键序（AF record + Jackson 注解：model_id / is_default / is_fallback 转下划线）。 */
  toJSON() {
    return {
      id: this.id,
      name: this.name,
      provider: this.provider,
      model_id: this.modelId,
      is_default: this.isDefault,
      is_fallback: this.isFallback,
      source: this.source,
      enabled: this.enabled,
      structured_output_mode: this.structuredOutputMode,
    };
  }
}

/** 托管配置 → LLM 配置（api_key 留空回落系统密钥；provider 空回落 openai）。 */
export function buildLlmConfig(cfg, systemLlm) {
  const apiKey = !isJavaBlank(cfg.apiKey) ? cfg.apiKey : systemLlm.apiKey;
  return {
    apiKey,
    modelId: cfg.modelId,
    baseUrl: cfg.baseUrl,
    provider: !isJavaBlank(cfg.provider) ? cfg.provider : 'openai',
    temperature: cfg.temperature,
    maxTokens: cfg.maxTokens,
    timeout: cfg.timeoutSeconds,
    enableThinking: cfg.enableThinking,
    contextLength: cfg.contextLength,
    reasoningEffort: cfg.reasoningEffort,
    frequencyPenalty: cfg.frequencyPenalty,
    structuredOutputMode: resolveStructuredOutputMode(cfg.structuredOutputMode),
  };
}

/**
 * 模型目录：系统模型（LLM_* env）+ 托管模型（model_config 表）的解析与校验。
 * default 不缓存（管理页设置后本副本下一次模型调用立即生效）；fallback 三源：db → env → none。
 */
export class ModelCatalog {
  /**
   * @param {ModelConfigStore} store
   * @param {object} systemLlm 系统模型配置（LLM_* env 绑定）
   * @param {{envFallbackModelId?: string}} [opts] envFallbackModelId = LLM_FALLBACK_MODEL_ID
   */
  constructor(store, systemLlm, { envFallbackModelId = '' } = {}) {
    this.store = store;
    this.systemLlm = systemLlm;
    this.envFallbackModelId = envFallbackModelId;
  }

  /** 系统模型名（LLM_MODEL_ID；未配置为空串）。 */
  systemModelId() {
    return this.systemLlm.modelId ?? '';
  }

  systemLlmConfig() {
    return this.systemLlm;
  }

  /** 默认对话模型 id：托管 id，或 system（未配置/读取失败/不可用）。读库异常 fail-soft 回落系统模型。 */
  async defaultModelId() {
    try {
      return (await this.store.findDefaultId()) ?? SYSTEM_MODEL_ID;
    } catch (err) {
      console.warn(`ModelCatalog: default model lookup failed, fall back to system model: ${err?.message ?? err}`);
      return SYSTEM_MODEL_ID;
    }
  }

  /** 备用选择：db > env（须存在且启用）> none。 */
  async fallbackSelection() {
    try {
      const dbFallback = await this.store.findFallbackId();
      if (dbFallback != null) {
        return { id: dbFallback.id ?? dbFallback, source: FALLBACK_SOURCE_DB };
      }
    } catch (err) {
      console.warn(`ModelCatalog: DB fallback lookup failed, trying env fallback: ${err?.message ?? err}`);
    }
    const envId = (this.envFallbackModelId ?? '').trim();
    if (envId !== '' && !isSystemSelection(envId)) {
      try {
        const cfg = await this.store.findById(envId);
        if (cfg != null && cfg.enabled) {
          return { id: envId, source: FALLBACK_SOURCE_ENV };
        }
        console.warn(`ModelCatalog: LLM_FALLBACK_MODEL_ID '${envId}' not found/enabled in model_config; fallback disabled`);
      } catch (err) {
        console.warn(`ModelCatalog: env fallback lookup failed for '${envId}': ${err?.message ?? err}`);
      }
    }
    return { id: '', source: FALLBACK_SOURCE_NONE };
  }

  async fallbackModelId() {
    return (await this.fallbackSelection()).id;
  }

  async fallbackSource() {
    return (await this.fallbackSelection()).source;
  }

  /**
   * 会话可选模型列表：系统模型（首位）+ 托管模型。
   * @param {boolean} includeDisabled true = 含禁用项（debug 管理视图）；false = 仅启用（会话 picker）
   */
  async options(includeDisabled = false) {
    const list = [];
    const defaultId = await this.defaultModelId();
    const fallback = await this.fallbackSelection();
    list.push(new ModelOption(SYSTEM_MODEL_ID, `${this.systemModelId()}（系统）`, this.systemLlm.provider,
      this.systemModelId(), isSystemSelection(defaultId), false, 'system', true, this.systemLlm.structuredOutputMode));
    for (const cfg of includeDisabled ? await this.store.listAll() : await this.store.listEnabled()) {
      list.push(new ModelOption(cfg.id, cfg.name, cfg.provider, cfg.modelId,
        cfg.id === defaultId, cfg.id === fallback.id, 'managed', cfg.enabled, cfg.structuredOutputMode));
    }
    return list;
  }

  /**
   * 校验会话模型选择（会话切换接口共用）。
   * @returns {Promise<string|null>} null = 通过；'unknown_model' / 'model_disabled' = 拒绝原因
   */
  async validateSelectable(modelId) {
    if (isSystemSelection(modelId)) return null;
    const cfg = await this.store.findById(String(modelId).trim());
    if (cfg == null) return 'unknown_model';
    if (!cfg.enabled) return 'model_disabled';
    return null;
  }

  /** 连接测试用配置：system 或任意托管配置（不校验 enabled——用于验证连不通的配置）；无 → null。 */
  async configForTest(modelId) {
    if (isSystemSelection(modelId)) {
      return { ...this.systemLlm, source: 'system' };
    }
    const cfg = await this.store.findById(String(modelId).trim());
    return cfg == null ? null : { ...buildLlmConfig(cfg, this.systemLlm), source: 'managed' };
  }

  /** 托管配置 → LLM 配置（api_key 留空回落系统密钥；导出供连接测试）。 */
  buildForTest(cfg) {
    return buildLlmConfig(cfg, this.systemLlm);
  }
}
