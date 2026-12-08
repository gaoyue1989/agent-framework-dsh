/**
 * MCP 工具的模型可见性规则（AF McpToolRegistrar 手动注册路径的两条摘除规则，纯函数）：
 * ui.app_only 声明的工具（仅卡片可调，不注册 Toolkit）与 ActiveMCP.json 里 enabled=false 的工具
 * 都不对模型暴露；未在 ActiveMCP 列出的工具照常注册。
 *
 * @module mcp-visibility
 */

/**
 * @param {{ appOnlyAll?: boolean, appOnlySet?: Set<string>, activeMcp?: Map<string, boolean> | null } | null | undefined} meta
 *   server 的展示元数据（见 oaf-loader summarizeMcpServer）
 * @param {string} rawName 工具在 server 上的裸名
 * @returns {boolean} 是否对模型隐藏
 */
export function isMcpToolHidden(meta, rawName) {
  if (!meta) return false;
  if (meta.appOnlyAll || meta.appOnlySet?.has(rawName)) return true;
  return meta.activeMcp?.get(rawName) === false;
}
