/**
 * JSON Schema → dsh 参数 DSL 的契约单测：AF 工具目录（26 个线上 schema）逐个经 dsh 的 DSL 编回 JSON Schema，
 * 与线上原文语义相等（只有 required 的次序由 dsh 排序，不参与比较）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import { AF_TOOL_SCHEMAS } from '@oaf/oaf-contract/af-tool-catalog';
import { jsonSchemaToParamSpec, jsonSchemaToValueSpec } from '@oaf/oaf-contract/json-schema';

// dsh-tools 只在 oaf-tools 的包作用域内可解析（pnpm 严格隔离）：从该包目录解析
const require = createRequire(new URL('../../packages/oaf-tools/package.json', import.meta.url));
const { parameterSchemaSpecToJsonSchema, valueSchemaSpecToJsonSchema } = await import(require.resolve('@deepseek-ai/dsh-tools'));

const sort = (v) => (Array.isArray(v) ? v.map(sort)
  : (v && typeof v === 'object') ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])])) : v);
// 可比口径：required 次序不敏感；嵌套对象的 additionalProperties:false（dsh DSL 必填，线上 schema 缺省即同义）抹平
const comparable = (schema) => {
  const walk = (v) => {
    if (Array.isArray(v)) return v.map(walk);
    if (!v || typeof v !== 'object') return v;
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      if (k === 'required' && Array.isArray(x)) out.required = [...x].sort();
      else if (k === 'additionalProperties' && x === false) continue;
      else out[k] = walk(x);
    }
    return out;
  };
  return sort(walk(schema));
};

test('json-schema: AF 工具目录全部能被 dsh DSL 接受，且编回后与线上 schema 语义相等', () => {
  const names = Object.keys(AF_TOOL_SCHEMAS);
  assert.ok(names.length >= 26);
  for (const name of names) {
    const expected = AF_TOOL_SCHEMAS[name].parameters;
    const actual = parameterSchemaSpecToJsonSchema(jsonSchemaToParamSpec(expected));
    assert.deepEqual(comparable(actual), comparable(expected), name);
  }
});

test('json-schema: 嵌套对象与数组的 required 标记、additionalProperties 缺省为 false、未知键丢弃', () => {
  assert.deepEqual(jsonSchemaToValueSpec({
    type: 'object',
    properties: {
      a: { type: 'string', description: 'A' },
      b: { type: 'array', items: { type: 'object', properties: { p: { type: 'string' }, q: { type: 'integer' } }, required: ['p'] } },
      c: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    },
    required: ['a'],
    additionalProperties: true,
    pattern: '^x',
    minLength: 2,
  }), {
    type: 'object',
    properties: {
      a: { type: 'string', description: 'A', required: true },
      b: { type: 'array', items: { type: 'object', properties: { p: { type: 'string', required: true }, q: { type: 'integer' } }, additionalProperties: false } },
      c: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    },
    additionalProperties: true,
  });
  assert.deepEqual(valueSchemaSpecToJsonSchema(jsonSchemaToValueSpec({ type: 'string', enum: ['a', 'b'], default: 'a' })), { type: 'string', enum: ['a', 'b'], default: 'a' });
  assert.deepEqual(jsonSchemaToParamSpec({}), {});
});
