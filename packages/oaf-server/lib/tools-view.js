/**
 * GET /tools 视图（AF ToolController.listTools 的对位，纯函数）：
 * - `tools`：MCP 条目（裸名 + 全名别名 + server 归属 + 会话级可控性 + UI / app_only / direct_return 标记）
 *   + includeInternal 时的自定义工具条目；ActiveMCP.json 里 enabled=false 的工具未注册、不列；
 * - `sdkInternal`：SDK 内置工具（独立段落，恒不受会话级 tools 控制）；
 * - `sessionTools`：可传入 chat/A2A `tools` 字段的清单（MCP 非隐藏全名 + 自定义裸名，字典序）。
 * 条目先后来自 AF 的配置目录迭代序，不是契约（这里按 server 配置序 × 注册表序）。
 *
 * @module @oaf/oaf-server/tools-view
 */
import { AF_BUILTIN_TOOL_NAMES } from '@oaf/oaf-contract/af-tool-catalog';

export const SESSION_TOOLS_HINT = "Pass these names (bare) in chat/A2A 'tools'; MCP tools also accept full name mcp__{server}__{tool}. "
  + 'Built-in tools are always visible and not session-controllable (disable via package deniedTools).';

/**
 * @param {object} p
 * @param {string[]} p.registryNames 工具注册表全量名
 * @param {Array<{ server: string, uiMap: object, appOnlyAll: boolean, appOnlySet: Set<string>,
 *   activeMcp?: Map<string, boolean>|null, directReturn?: Set<string> }>} p.mcpServers MCP server 元数据（配置序）
 * @param {(qualifiedName: string) => { description?: string }} p.mcpSchemaOf MCP 工具描述取法
 * @param {string[]} p.internalTools 自定义工具（运行时注册序）
 * @param {(name: string) => boolean} p.sdkVisible SDK 内置工具是否已装配（记忆关断时 memory_* 不在）
 * @param {boolean} p.includeInternal
 * @param {string[]|null} [p.whitelist] `?tools=` 白名单（裸名 / 全名；null = 不过滤）
 */
export function buildToolsView({ registryNames, mcpServers, mcpSchemaOf, internalTools, sdkVisible, includeInternal, whitelist = null }) {
  const allowSet = whitelist == null ? null : (whitelist instanceof Set ? whitelist : new Set(whitelist));
  const tools = [];
  const sessionNames = new Set();
  for (const meta of mcpServers) {
    const prefix = `mcp__${meta.server}__`;
    for (const qualified of registryNames) {
      if (!qualified.startsWith(prefix)) continue;
      const raw = qualified.slice(prefix.length);
      if (meta.activeMcp?.get(raw) === false) continue;
      const appOnly = meta.appOnlyAll || meta.appOnlySet.has(raw);
      // app_only 工具不注册 Toolkit、不可传入 tools 字段 → 预览恒保留
      if (allowSet == null || allowSet.has(raw) || allowSet.has(qualified) || appOnly) {
        const item = {
          name: raw,
          fullName: qualified,
          server: meta.server,
          category: 'mcp',
          sessionControllable: !appOnly,
          description: mcpSchemaOf(qualified)?.description ?? '',
        };
        if (meta.uiMap[raw]) item.uiResourceUri = meta.uiMap[raw];
        if (appOnly) item.appOnly = true;
        if (meta.directReturn?.has(raw)) item.directReturn = true;
        tools.push(item);
      }
      if (!appOnly) sessionNames.add(qualified);
    }
  }
  const mcpCount = tools.length;
  let internalCount = 0;
  let sdkInternal = [];
  if (includeInternal) {
    for (const name of internalTools) {
      if (allowSet != null && !allowSet.has(name)) continue;
      tools.push({ declared: false, category: 'internal', source: 'builtin', name, sessionControllable: true });
      internalCount += 1;
    }
    sdkInternal = AF_BUILTIN_TOOL_NAMES.filter((name) => sdkVisible(name))
      .sort()
      .map((name) => ({ category: 'sdk', source: 'sdk', name, sessionControllable: false }));
  }
  for (const name of internalTools) sessionNames.add(name);
  return {
    totalCount: tools.length,
    sdkInternalCount: sdkInternal.length,
    tools,
    sdkInternal,
    mcpCount,
    sessionTools: { count: sessionNames.size, hint: SESSION_TOOLS_HINT, tools: [...sessionNames].sort() },
    internalCount,
  };
}
