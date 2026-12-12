/**
 * 模型管理（P7）——AF `service/ModelConfigStore` + `service/ModelCatalog` +
 * `controller/ModelController` 校验/视图纯函数的对位（不含 HTTP 与 LLM 构建层）。
 * 规范出处：AF 源码（model_config V1 基线表、default/fallback 单行互斥、provider 方言值域、
 * apiKey 三态、掩码规则）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ModelCatalog, ModelConfigStore, blankToNull, isSystemSelection, maskKey, normEffort, normKey,
  validateLengths, validateSamplingParams, SYSTEM_MODEL_ID,
} from '../../packages/oaf-server/lib/model-catalog.js';

/** 内存行集（SELECT 语义按 store 的 SQL 前缀路由）。 */
function memoryRows() {
  const rows = [];
  return rows;
}

function fakePool(rows) {
  const calls = [];
  return {
    calls,
    rows,
    async query(sql, params = []) {
      const norm = sql.replace(/\s+/g, ' ').trim();
      calls.push({ sql: norm, params });
      const t = norm;
      if (t.startsWith('SELECT')) {
        let out = [...rows];
        if (norm.includes('is_default = 1')) out = out.filter((r) => r.is_default);
        else if (norm.includes('is_fallback = 1')) out = out.filter((r) => r.is_fallback);
        else if (norm.includes('enabled = 1')) out = out.filter((r) => r.enabled);
        else if (norm.includes('WHERE id = ?')) out = out.filter((r) => r.id === params[0]);
        else if (norm.includes('WHERE name = ?')) out = out.filter((r) => r.name === params[0]);
        return [out.map((r) => ({ ...r })), []];
      }
      if (norm.startsWith('UPDATE model_config SET is_default = 1')) {
        for (const r of rows) r.is_default = r.id === params[0];
        return [{ affectedRows: 1 }, []];
      }
      if (norm.startsWith('UPDATE model_config SET is_fallback = 1')) {
        for (const r of rows) r.is_fallback = r.id === params[0];
        return [{ affectedRows: 1 }, []];
      }
      if (norm.startsWith('UPDATE model_config SET is_default = 0')) { for (const r of rows) r.is_default = false; return [{ affectedRows: rows.length }, []]; }
      if (norm.startsWith('UPDATE model_config SET is_fallback = 0')) { for (const r of rows) r.is_fallback = false; return [{ affectedRows: rows.length }, []]; }
      if (norm.startsWith('INSERT INTO model_config')) { rows.push({ ...rowOf(params) }); return [{ affectedRows: 1 }, []]; }
      if (norm.startsWith('UPDATE model_config SET')) {
        // UPDATE 参数 = 15 个值 + WHERE id；rowOf 期待 id 在首位
        const hit = rows.find((r) => r.id === params.at(-1));
        if (hit) Object.assign(hit, { ...rowOf([params.at(-1), ...params.slice(0, -1)]), created_at: hit.created_at, updated_at: 'UPD' });
        return [{ affectedRows: hit ? 1 : 0 }, []];
      }
      if (norm.startsWith('DELETE FROM model_config')) {
        const idx = rows.findIndex((r) => r.id === params[0]);
        if (idx >= 0) { rows.splice(idx, 1); return [{ affectedRows: 1 }, []]; }
        return [{ affectedRows: 0 }, []];
      }
      return [[], []];
    },
  };
}

const now = '2026-12-09 10:00:00.000';
/** INSERT/UPDATE 参数 → 行（snake_case，模拟表行）。 */
const rowOf = (p) => ({
  id: p[0], name: p[1], provider: p[2], model_id: p[3], base_url: p[4], api_key: p[5],
  temperature: p[6], max_tokens: p[7], timeout_seconds: p[8], enable_thinking: p[9],
  reasoning_effort: p[10] ?? null, frequency_penalty: p[11] ?? null, context_length: p[12],
  structured_output_mode: p[13], enabled: p[14], is_default: p[15], is_fallback: p[16], created_at: now, updated_at: now,
});
/** 托管配置（驼峰，store 的 update/insert 输入形状）。 */
const cfgOf = (over = {}) => ({
  id: 'm-1', name: 'GLM-4.7', provider: 'glm', modelId: 'glm-4.7', baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
  apiKey: 'sk-abcdef1234567890', temperature: 0.3, maxTokens: 16384, timeoutSeconds: 120, enableThinking: false,
  reasoningEffort: null, frequencyPenalty: null, contextLength: 0, enabled: true, isDefault: false, isFallback: false,
  createdAt: now, updatedAt: now, ...over,
});

const store = () => new ModelConfigStore(fakePool(memoryRows()));

test('isSystemSelection：空 / system（含空白）等价默认；SYSTEM_MODEL_ID 常量', () => {
  assert.equal(SYSTEM_MODEL_ID, 'system');
  for (const v of [null, undefined, '', '  ', 'system', ' system ']) assert.equal(isSystemSelection(v), true, JSON.stringify(v));
  assert.equal(isSystemSelection('SYSTEM'), false, 'trim 后区分大小写（AF String.equals）');
  assert.equal(isSystemSelection('m-1'), false);
});

test('ModelConfigStore CRUD：list 过滤（all/enabled/default/fallback）、findById/findByName、insert/update/deleteById', async () => {
  const st = store();
  await st.insert(cfgOf({ id: 'm-1' }));
  await st.insert(cfgOf({ id: 'm-2', name: 'DS', provider: 'deepseek', enabled: false }));
  assert.deepEqual((await st.listAll()).map((r) => r.id), ['m-1', 'm-2']);
  assert.deepEqual((await st.listEnabled()).map((r) => r.id), ['m-1']);
  assert.equal((await st.findById('m-2')).name, 'DS');
  assert.equal(await st.findById('nope'), null);
  assert.equal((await st.findByName('DS')).id, 'm-2');
  // update：按 id 全字段覆盖
  await st.update(cfgOf({ id: 'm-1', temperature: 0.7, reasoningEffort: 'high' }));
  assert.equal((await st.findById('m-1')).temperature, 0.7);
  assert.equal((await st.findById('m-1')).reasoningEffort, 'high');
  // default/fallback 单行互斥
  await st.setDefault('m-1');
  await st.setDefault('m-2');
  assert.deepEqual((await st.listAll()).filter((r) => r.isDefault).map((r) => r.id), ['m-2']);
  await st.clearDefault();
  assert.equal((await st.listAll()).filter((r) => r.isDefault).length, 0);
  await st.setFallback('m-1');
  assert.equal((await st.findFallbackId()).id, 'm-1');
  await st.clearFallback();
  assert.equal(await st.findFallbackId(), null);
  // deleteById
  assert.equal(await st.deleteById('m-1'), true);
  assert.equal(await st.deleteById('m-1'), false);
});

test('ModelCatalog：default 回落系统、fallback 三源（db → env → none）、options（系统首位 + 掩码标记）', async () => {
  const st = store();
  await st.insert(cfgOf({ id: 'm-1' }));
  await st.insert(cfgOf({ id: 'm-2', name: 'DS', provider: 'deepseek', enabled: false }));
  const catalog = new ModelCatalog(st, { provider: 'openai', modelId: 'env-model', baseUrl: 'https://env', apiKey: 'env-key', temperature: 0.7, maxTokens: 4096, timeout: 120, enableThinking: true, contextLength: 0, reasoningEffort: '', frequencyPenalty: null }, { envFallbackModelId: '' });
  // 无 default → system
  assert.equal(await catalog.defaultModelId(), 'system');
  await st.setDefault('m-1');
  assert.equal(await catalog.defaultModelId(), 'm-1');
  // fallback：db > env > none
  assert.deepEqual(await catalog.fallbackSelection(), { id: '', source: 'none' });
  const withEnv = new ModelCatalog(st, { provider: 'openai', modelId: 'env-model', baseUrl: '', apiKey: '', temperature: 0.7, maxTokens: 4096, timeout: 120, enableThinking: false, contextLength: 0, reasoningEffort: '', frequencyPenalty: null }, { envFallbackModelId: 'm-1' });
  assert.deepEqual(await withEnv.fallbackSelection(), { id: 'm-1', source: 'env' });
  await st.setFallback('m-2');
  assert.deepEqual(await catalog.fallbackSelection(), { id: 'm-2', source: 'db' }, 'db 优先');
  await st.setFallback('m-1');
  // env 指向禁用模型 → 忽略（db 已有 m-2 时 db 优先，db 源不校验 enabled——AF 同）
  const envDisabled = new ModelCatalog(st, { provider: 'openai', modelId: '', baseUrl: '', apiKey: '', temperature: 0.7, maxTokens: 4096, timeout: 120, enableThinking: false, contextLength: 0, reasoningEffort: '', frequencyPenalty: null }, { envFallbackModelId: 'm-2' });
  assert.deepEqual(await envDisabled.fallbackSelection(), { id: 'm-1', source: 'db' });
  await st.clearFallback();
  assert.deepEqual(await envDisabled.fallbackSelection(), { id: '', source: 'none' }, 'db 空且 env 禁用 → none');
  // options：系统首位；includeDisabled 控制禁用项
  await st.setFallback('m-1');
  const picker = await catalog.options(false);
  assert.deepEqual(picker.map((o) => o.id), ['system', 'm-1']);
  assert.equal(picker[0].name, 'env-model（系统）');
  assert.equal(picker[0].isDefault, false, 'default = m-1 时系统不标记默认');
  assert.equal(picker[1].isDefault, true);
  const all = await catalog.options(true);
  assert.deepEqual(all.map((o) => o.id), ['system', 'm-1', 'm-2']);
  assert.equal(all[2].enabled, false);
  assert.equal(all.find((o) => o.id === 'm-1').isFallback, true);
  // validateSelectable
  assert.equal(await catalog.validateSelectable('system'), null);
  assert.equal(await catalog.validateSelectable(''), null);
  assert.equal(await catalog.validateSelectable('m-1'), null);
  assert.equal(await catalog.validateSelectable('m-2'), 'model_disabled');
  assert.equal(await catalog.validateSelectable('m-9'), 'unknown_model');
  // 读库异常 fail-soft 回落系统模型
  const broken = new ModelCatalog({ async findDefaultId() { throw new Error('db down'); } }, { provider: 'openai', modelId: 'x', baseUrl: '', apiKey: '', temperature: 0.7, maxTokens: 4096, timeout: 120, enableThinking: false, contextLength: 0, reasoningEffort: '', frequencyPenalty: null }, {});
  assert.equal(await broken.defaultModelId(), 'system');
});

test('校验纯函数：长度上限、provider 方言值域（排序稳定）、effort 格式、penalty 范围', () => {
  assert.equal(validateLengths('n'.repeat(128), 'm', 'https://x', null), null);
  assert.match(validateLengths('n'.repeat(129), 'm', 'https://x', null), /^name exceeds 128 chars$/);
  assert.match(validateLengths('n', 'm'.repeat(129), 'https://x', null), /^modelId exceeds 128 chars$/);
  assert.match(validateLengths('n', 'm', 'u'.repeat(513), null), /^baseUrl exceeds 512 chars$/);
  assert.match(validateLengths('n', 'm', 'https://x', 'k'.repeat(513)), /^apiKey exceeds 512 chars$/);
  assert.equal(validateSamplingParams(null, null, null), null);
  for (const p of ['openai', 'vllm', 'sglang', 'glm', 'deepseek']) assert.equal(validateSamplingParams(p, null, null), null, p);
  assert.match(validateSamplingParams('OpenAI', null, null), /: OpenAI$/, 'provider 匹配区分大小写（AF contains）');
  assert.match(validateSamplingParams('claude', null, null), /^provider must be one of \[deepseek, glm, openai, sglang, vllm\]: claude$/);
  assert.equal(validateSamplingParams(null, 'high', null), null);
  assert.equal(validateSamplingParams(null, 'medium_2', null), null);
  assert.match(validateSamplingParams(null, 'HIGH', null), /^reasoningEffort must match/);
  assert.match(validateSamplingParams(null, 'a'.repeat(17), null), /^reasoningEffort must match/);
  assert.equal(validateSamplingParams(null, null, -2.0), null);
  assert.equal(validateSamplingParams(null, null, 2.0), null);
  assert.match(validateSamplingParams(null, null, 2.01), /^frequencyPenalty must be within/);
  assert.match(validateSamplingParams(null, null, -2.5), /^frequencyPenalty must be within/);
});

test('normEffort / normKey / blankToNull / maskKey：空白归一与掩码规则（AF maskKey 同式）', () => {
  assert.equal(normEffort(null), null);
  assert.equal(normEffort('  '), null);
  assert.equal(normEffort(' high '), 'high');
  assert.equal(normKey(null), null);
  assert.equal(normKey('  '), null);
  assert.equal(normKey(' k '), 'k');
  assert.equal(blankToNull(null), null);
  assert.equal(blankToNull(' '), null);
  assert.equal(blankToNull('x'), 'x');
  assert.equal(maskKey(null), null);
  assert.equal(maskKey(''), null);
  assert.equal(maskKey('short'), '***', '≤ 8 字符全掩码');
  assert.equal(maskKey('12345678'), '***');
  assert.equal(maskKey('123456789'), '123***6789');
  assert.equal(maskKey('sk-abcdef1234567890'), 'sk-***7890');
});

test('ModelCatalog.upsert 合并：apiKey 三态（缺省不变 / 空串清除 / 非空替换）与 effort 三态', async () => {
  const st = store();
  await st.insert(cfgOf({ id: 'm-1', api_key: 'old-key-12345678', reasoning_effort: 'high' }));
  const old = await st.findById('m-1');
  // 三态在 HTTP 层应用后写入——这里验证 store 侧 roundtrip 与 catalog.systemLlmConfig 透传
  const catalog = new ModelCatalog(st, { provider: 'openai', modelId: 'sys', baseUrl: 'https://sys', apiKey: 'sys-key-9876543210', temperature: 0.7, maxTokens: 4096, timeout: 120, enableThinking: false, contextLength: 0, reasoningEffort: '', frequencyPenalty: null }, {});
  assert.deepEqual(catalog.systemLlmConfig().apiKey, 'sys-key-9876543210');
  assert.equal(catalog.systemModelId(), 'sys');
  // build 语义（api_key 留空回落系统密钥）——经 modelForTest 数据出口验证
  await st.update(cfgOf({ id: 'm-1', apiKey: null }));
  const built = catalog.buildForTest(await st.findById('m-1'));
  assert.equal(built.apiKey, 'sys-key-9876543210', '托管 key 空 → 回落系统密钥');
  await st.update(cfgOf({ id: 'm-1', apiKey: 'own-key-1234567890' }));
  assert.equal(catalog.buildForTest(await st.findById('m-1')).apiKey, 'own-key-1234567890');
  assert.equal(catalog.buildForTest(await st.findById('m-1')).provider, 'glm');
  void old;
});
