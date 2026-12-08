/**
 * JSON Schema → dsh 工具参数 DSL（`defineTool` 的 ParameterSchemaSpec / ValueSchemaSpec）。
 * AF 的工具参数是普通 JSON Schema（线上录制件，见 af-tool-catalog.js），dsh 的 DSL 是它的一个子集：
 * 对象的 `required` 数组改成各属性上的 `required: true` 标记、对象必须声明 `additionalProperties`、
 * 只认 type/description/title/default/examples/enum/const/items/properties/oneOf 这些键。
 * 模型看到的 schema 由 oaf-server 的 wire 门面按线上 JSON Schema 原样下发，这里只服务参数校验。
 *
 * @module json-schema
 */

const ANNOTATIONS = ['description', 'title', 'default', 'examples'];
const SCALAR = ['type', 'enum', 'const'];

const pick = (node, keys) => Object.fromEntries(keys.filter((k) => node[k] !== undefined).map((k) => [k, node[k]]));

/** 对象 schema：属性表（required 数组 → 属性标记）。 */
export function jsonSchemaToParamSpec(schema) {
  const node = schema ?? {};
  const required = new Set(Array.isArray(node.required) ? node.required : []);
  const spec = {};
  for (const [key, property] of Object.entries(node.properties ?? {})) {
    spec[key] = required.has(key) ? { ...jsonSchemaToValueSpec(property), required: true } : jsonSchemaToValueSpec(property);
  }
  return spec;
}

/** 任意 JSON Schema 节点 → dsh ValueSchemaSpec（递归；DSL 不认的键丢弃）。 */
export function jsonSchemaToValueSpec(node) {
  const n = node ?? {};
  const annotations = pick(n, ANNOTATIONS);
  if (n.oneOf) return { ...annotations, oneOf: n.oneOf.map(jsonSchemaToValueSpec) };
  if (n.type === 'object') {
    return { ...annotations, type: 'object', properties: jsonSchemaToParamSpec(n), additionalProperties: n.additionalProperties === true };
  }
  if (n.type === 'array') {
    return { ...annotations, type: 'array', ...(n.items !== undefined ? { items: jsonSchemaToValueSpec(n.items) } : {}) };
  }
  return { ...annotations, ...pick(n, SCALAR) };
}
