#!/usr/bin/env node
/**
 * 从模型侧 wire 金标准（golden/llm-wire.json，AF 实录）提取非 MCP 工具的线上 schema，生成
 * packages/oaf-contract/lib/af-tool-catalog.js：dsh 发给模型的工具描述与参数 schema 以它为准
 * （AF 的 SDK 内置工具 + 自定义工具；MCP 工具的描述来自各 MCP server，两侧同源，不在此列）。
 *
 *   node e2e/af/gen-tool-catalog.mjs        # 基线移动后重录 wire 再重跑
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const golden = JSON.parse(readFileSync(join(HERE, 'golden', 'llm-wire.json'), 'utf8'));

// 取工具最全的那次 agent 调用（缺省轮：全集）
const agentCalls = golden.requests.filter(r => r.messages.some(m => m.role === 'system' && String(m.content).includes('## AgentStateStore Context')));
const fullest = agentCalls.reduce((best, r) => (r.tools.length > best.tools.length ? r : best), agentCalls[0]);
const schemas = Object.fromEntries(fullest.tools
  .map(t => t.function ?? t)
  .filter(f => !String(f.name).startsWith('mcp__'))
  .map(f => [f.name, { description: f.description, parameters: f.parameters }])
  .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

const out = `/**
 * AF 工具线上 schema 目录（由 e2e/af/gen-tool-catalog.mjs 从 golden/llm-wire.json 生成，勿手改）。
 * 来源：钉版基线 ${golden._meta.baseline} 的 AF 实发给模型的 tools[].function（SDK 内置 + 自定义工具）。
 * dsh 的模型请求经 oaf-server 的 wire 门面按名字套用这里的 description / parameters；
 * 工具的执行实现见 @oaf/oaf-tools 的 AF 命名门面（同名工具）。
 */

export const AF_TOOL_SCHEMAS = ${JSON.stringify(schemas, null, 2)};

/** AF SDK 内置工具名（恒对模型可见，不受会话级工具白名单收敛；顺序即目录序）。 */
export const AF_BUILTIN_TOOL_NAMES = Object.freeze(${JSON.stringify(Object.keys(schemas).filter(n => !['echo', 'get_current_time', 'present_file', 'present_url', 'present_files'].includes(n)))});

/** AF 自定义工具名（AGENTS.md「自定义工具」表；受会话级工具白名单收敛）。 */
export const AF_CUSTOM_TOOL_NAMES = Object.freeze(${JSON.stringify(Object.keys(schemas).filter(n => ['echo', 'get_current_time', 'present_file', 'present_url', 'present_files'].includes(n)))});
`;
const file = join(ROOT, 'packages', 'oaf-contract', 'lib', 'af-tool-catalog.js');
writeFileSync(file, out);
console.log(`[gen-tool-catalog] ${Object.keys(schemas).length} 个工具 → ${file}`);
console.log(Object.keys(schemas).join(', '));
