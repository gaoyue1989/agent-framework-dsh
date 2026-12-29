/**
 * 模型侧 wire 门面（纯函数）：dsh agent 回路发给模型的请求在 `llm/stream` waterfall 处改写成 AF 形状，
 * 让「模型实际看到什么」与 AF 一致——
 * - SYSTEM：整段替换为 AF 装配的系统提示词（af-prompt.js）；dsh 自己的分段提示词不再上模型；
 * - USER：剔除 dsh 合成的运行时上下文快照（"Current runtime context…"，AF 请求里没有对应物）；
 * - tools：投影为 AF 的模型可见集（AF SDK 内置 + 自定义工具按名字套用线上 schema；MCP 工具保留
 *   dsh-mcp-client 注册的 schema；dsh 原生工具与裸名别名不露给模型），并按本轮白名单收敛；
 * - 直返之后的历史：直返那笔工具结果换成占位文案，原文作为一条助手消息跟在后面（SDK returnDirect）；
 * - 采样：AF 主对话调用恒为 temperature 0.3 / max_tokens 16384（LLM_TEMPERATURE / LLM_MAX_TOKENS 可调）——
 *   这两项是 dsh 回路的「请求头状态」，不在 waterfall 上改（回路会在派发前校验配置未被中途替换），
 *   而是经 `agent/request` waterfall 提案（AF_SAMPLING），由回路自己写进请求。
 *
 * 另给 llm-calls 观测面提供 AF LlmLoggingMiddleware 同款的消息投影（角色大写、只留文本）。
 * 模板与工具 schema 的权威来源：e2e/af/golden/llm-wire.json（AF 实录）。
 *
 * @module model-wire
 */
import { createAssistantMessage, createSystemMessage } from '@deepseek-ai/dsh-llm';
import { AF_BUILTIN_TOOL_NAMES, AF_CUSTOM_TOOL_NAMES, AF_TOOL_SCHEMAS } from '@oaf/oaf-contract/af-tool-catalog';

/** AF 主对话调用的采样参数（application.yml `llm.temperature` / `llm.max-tokens`；录制件：所有 agent 调用一致）。 */
export const AF_SAMPLING = Object.freeze({
  temperature: Number(process.env.LLM_TEMPERATURE ?? 0.3),
  maxTokens: Number(process.env.LLM_MAX_TOKENS ?? 16384),
});
/** AF llm-calls 的 request.messages[].content 截断上限。 */
export const AF_LOG_CONTENT_MAX_CHARS = 65536;

const textOf = (content) => {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((b) => (b?.type === 'text' ? String(b.text ?? '') : '')).join('');
  return '';
};

/**
 * 直返那笔工具结果在模型侧记忆里的占位文案（SDK ReActAgent.CallExecution.placeholderResultBlock）：
 * 原文已作为最终答案下发给用户，回喂模型的只是这一句。
 */
export const DIRECT_RETURN_PLACEHOLDER = 'Tool call completed. The result has been presented to the user as the final output of this turn.';

/** dsh 合成的运行时上下文快照消息（每会话一条、落进历史的 user 消息）。 */
export function isRuntimeContextMessage(message) {
  if (message?.role !== 'user') return false;
  const text = textOf(message.content);
  return text.startsWith('Current runtime context')
    || (text.startsWith('<system-reminder>') && text.trimEnd().endsWith('</system-reminder>'));
}

/** dsh 角色名 → AF llm-calls 的大写角色名。 */
const AF_ROLE = { system: 'SYSTEM', user: 'USER', assistant: 'ASSISTANT', tool: 'TOOL', developer: 'SYSTEM' };

/**
 * llm-calls 的 request.messages 投影（AF LlmLoggingMiddleware.toSimpleMessage）：只留角色与 TextBlock 的
 * 文本——工具结果在 AF 的消息里是 ToolResultBlock（不是 TextBlock），TOOL 消息因此恒为空串；
 * 只带工具调用的 ASSISTANT 消息同为空串。超长截断。
 */
export function simpleMessages(messages) {
  const out = [];
  for (const message of messages ?? []) {
    if (isRuntimeContextMessage(message)) continue;
    const role = AF_ROLE[message.role];
    if (!role) continue;
    out.push({ role, content: role === 'TOOL' ? '' : textOf(message.content).slice(0, AF_LOG_CONTENT_MAX_CHARS) });
  }
  return out;
}

/** 业务工具（受会话级 tools 白名单收敛）：MCP 工具 + 包自定义工具；其余为 SDK 内置，恒可见。 */
export const isBusinessTool = (name) => String(name).startsWith('mcp__') || AF_CUSTOM_TOOL_NAMES.includes(name);

/**
 * AF SessionToolScopeService.resolve：本轮 tools 名单 → 应保留的业务工具注册名集。
 * 注册名精确匹配，或按远端裸名反查（同名工具跨 server 全部保留）；内置名/未知名不进名单。
 * @param {string[]|null} requested 本轮声明的工具名；null = 未传（全部可见）
 * @param {string[]} registered 业务工具注册名全集
 */
export function resolveToolWhitelist(requested, registered) {
  if (requested == null) return null;
  const keep = new Set();
  const names = Array.isArray(requested) ? requested : String(requested).split(',');
  for (const raw of names) {
    const name = String(raw ?? '').trim();
    if (!name) continue;
    if (registered.includes(name)) keep.add(name);
    for (const candidate of registered) {
      // 远端裸名别名：mcp__{server}__{tool} 以 {tool} 结尾且 server 段合法
      if (candidate.startsWith('mcp__') && candidate.slice(5).includes('__') && candidate.endsWith(`__${name}`)) keep.add(candidate);
    }
  }
  return keep;
}

/**
 * 模型可见工具集（AF ToolFilterMiddleware.onReasoning 的收敛 + 线上 schema 套用）。
 * @param {Array<{name: string, description: string, parameters: object}>} schemas dsh 注册表当前的全部工具
 * @param {object} p
 * @param {Set<string>|null} p.whitelist 本轮保留集（null = 未传，全部可见）
 * @param {Set<string>} [p.hidden] 不对模型暴露的业务工具（app_only 等）
 * @param {(name: string) => boolean} [p.builtInVisible] 内置工具可见性（记忆关断等按装配裁剪）
 */
export function visibleToolSchemas(schemas, { whitelist = null, hidden = new Set(), builtInVisible = () => true } = {}) {
  const out = [];
  for (const schema of schemas ?? []) {
    const name = String(schema?.name ?? '');
    if (!name || hidden.has(name)) continue;
    const business = isBusinessTool(name);
    if (business) {
      if (whitelist && !whitelist.has(name)) continue;
    } else if (name !== 'agent_spawn' && (!AF_BUILTIN_TOOL_NAMES.includes(name) || !builtInVisible(name))) {
      continue; // dsh 原生工具与裸名别名：不在 AF 模型可见集
    }
    const af = AF_TOOL_SCHEMAS[name];
    // 内置/自定义工具用 AF 线上 schema；MCP 工具沿用 MCP server 的 schema（两侧同源）
    out.push(af
      ? { name, description: af.description, parameters: af.parameters }
      : { name, description: schema.description, parameters: schema.parameters ?? { type: 'object', properties: {} } });
  }
  // AF 侧工具序是 JVM HashMap 迭代序（逐次启动不同），不作为契约；这里取字典序，线上可复现
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * 历史思维块剥离（AF AdaptiveCompactionMiddleware.stripHistoricalThinkingInPlace）：最后一条真实 user 消息
 * 之前的 assistant 消息不带思维块——不回喂 reasoning_content；本轮之内的（工具调用步之间）保留。
 * AF 是就地改写 agent 记忆，这里按请求做等价投影。真实 user 消息 = user 角色且非合成消息
 * （dsh 的合成 user 消息只有 run_code 图片结果回灌 source.kind = 'ptc-mode'）。
 * @param {object[]} messages
 * @returns {object[]} 入参未被改写时返回原数组
 */
export function stripHistoricalThinking(messages) {
  const list = messages ?? [];
  let lastUser = -1;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]?.role === 'user' && list[i].source?.kind !== 'ptc-mode') {
      lastUser = i;
      break;
    }
  }
  if (lastUser <= 0) return messages;
  let changed = false;
  const out = list.map((message, i) => {
    if (i >= lastUser || message.role !== 'assistant' || !Array.isArray(message.content)) return message;
    if (!message.content.some((b) => b?.type === 'reasoning')) return message;
    changed = true;
    return { ...message, content: message.content.filter((b) => b?.type !== 'reasoning') };
  });
  return changed ? out : messages;
}

/**
 * 直返之后的模型侧历史（SDK finalizeReturnDirect / buildReturnDirectPlaceholderMsg）：直返那笔 tool 消息
 * 换成占位文案；整批结果的原文作为一条助手消息跟在批内最后一个结果之后。图片块沿用该 tool 消息里
 * 已入库的 attachment 引用（dsh 的 MCP 客户端在结果落库时做的图片入库）。
 * @param {object[]} messages
 * @param {Map<string, {blocks: object[], lastCallId: string}>} directReturns callId → 整批结果的原始块 + 批内最后一个 callId
 * @param {{provider?: string, model?: string}} source 模型路由（助手消息的 source 标签）
 */
export function applyDirectReturns(messages, directReturns, source = {}) {
  if (!directReturns?.size) return messages;
  const callIdOf = (message) => String(message.toolCallId ?? message.source?.callId ?? '');
  const out = [];
  for (const message of messages) {
    const callId = message.role === 'tool' ? callIdOf(message) : '';
    const direct = callId ? directReturns.get(callId) : undefined;
    if (!direct) {
      out.push(message);
      continue;
    }
    out.push({ ...message, isError: false, content: [{ type: 'text', text: DIRECT_RETURN_PLACEHOLDER }] });
    if (direct.lastCallId !== callId) continue;
    const images = (Array.isArray(message.content) ? message.content : []).filter((b) => b?.type === 'image' && b.attachment);
    const blocks = direct.blocks.map((b) => (b?.type === 'image' ? images.shift() : { type: 'text', text: String(b.text ?? '') }))
      .filter((b) => b != null);
    out.push(createAssistantMessage({ content: blocks, source }));
  }
  return out;
}

/**
 * 请求改写：返回新的 GenerateOptions（不改入参；采样参数原样保留）。systemText 为 null 时不触碰 system 消息。
 * - developer 消息（dsh 工具注册表的变更通告）整体剔除；
 * - cleanAssistantText：历史助手文本的清洗钩子（AF StageProgressMiddleware 剔除历史里的 <stage>/<summary> 标签）；
 * - names：AF 的 Msg.name 口径（user = userId、assistant = agent 名；system 提示词恒为 "system"），
 *   随请求以 oafNames 交给模型适配器落到 OpenAI 消息的 name 字段；辅助调用不传；
 * - directReturns：本会话的直返留痕（applyDirectReturns）；历史思维块按 AF 口径剥离（stripHistoricalThinking）。
 * toolHistory 一并清掉——它记录的是 dsh 自己的工具变更历史，与改写后的工具集无关。
 */
export function projectRequest(options, { systemText = null, tools, cleanAssistantText = null, names = null, directReturns = null, outputSchema = null } = {}) {
  const messages = [];
  let hasSystem = false;
  for (const message of options.messages ?? []) {
    if (isRuntimeContextMessage(message) || message.role === 'developer') continue;
    if (message.role === 'system') {
      if (systemText == null) messages.push(message);
      else if (!hasSystem) {
        messages.push(createSystemMessage(systemText));
        hasSystem = true;
      }
      continue;
    }
    if (message.role === 'assistant' && cleanAssistantText && Array.isArray(message.content)) {
      let changed = false;
      const content = message.content.map((block) => {
        if (block?.type !== 'text' || !String(block.text ?? '').includes('<')) return block;
        const text = cleanAssistantText(String(block.text));
        if (text === block.text) return block;
        changed = true;
        return { ...block, text };
      });
      messages.push(changed ? { ...message, content } : message);
      continue;
    }
    messages.push(message);
  }
  if (systemText != null && !hasSystem) messages.unshift(createSystemMessage(systemText));
  const out = {
    ...options,
    messages: applyDirectReturns(stripHistoricalThinking(messages), directReturns, { provider: options.provider, model: options.model }),
    tools,
  };
  delete out.toolHistory;
  delete out.system;
  if (names && names.user != null) {
    out.oafNames = { system: 'system', user: String(names.user), ...(names.assistant == null ? {} : { assistant: String(names.assistant) }) };
  }
  if (outputSchema != null) {
    out.outputSchema = outputSchema;
  }
  return out;
}
