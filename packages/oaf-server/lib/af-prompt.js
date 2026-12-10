/**
 * AF 模型侧系统提示词装配（纯函数）：等价于 AF 把 OAF 包投影到工作区再由 SDK 拼接的全过程——
 * - WorkspaceInitializer.writeAgentsMd：包 frontmatter + 正文 → 工作区 AGENTS.md；
 * - HarnessAgentFactory.deduplicatedSysPrompt：AGENTS.md 已进 <loaded_context> 时 sysPrompt 只留首行标题；
 * - SDK WorkspaceContextMiddleware：AgentStateStore Context / Domain Knowledge / Memory / Workspace 分段 +
 *   <loaded_context> + 技能使用说明与 <available_skills>（骨架见 af-prompt-template.js，录制件为准）；
 * - SessionContextInjectionMiddleware：会话上下文注入段（排在最后、阶段规范之前）；
 * - StageProgressMiddleware.onReasoning：工具非空时追加阶段播报规范。
 *
 * @module af-prompt
 */
import os from 'node:os';
import {
  CONTEXT_HEADER, CONTEXT_LEAD, PROMPT_HEAD, PROMPT_LOADED_TAIL, SKILLS_CLOSE, SKILLS_USAGE, STAGE_INSTRUCTION,
} from './af-prompt-template.js';

/** 模板占位 {{name}} → 变量值。 */
const fill = (template, vars) => template.replaceAll(/\{\{(\w+)\}\}/g, (_, key) => {
  if (!(key in vars)) throw new Error(`af-prompt: 模板占位 {{${key}}} 缺少取值`);
  return String(vars[key]);
});

const WEEKDAYS_ZH = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];

/** AF 的日期行（Java `EEEE M月 d, yyyy`，中文星期、月日不补零）。 */
export function formatAgentStateDate(date = new Date()) {
  return `${WEEKDAYS_ZH[date.getDay()]} ${date.getMonth() + 1}月 ${date.getDate()}, ${date.getFullYear()}`;
}

/** AF 的系统行（Java `os.name + " " + os.version`）。 */
export function formatOsLine() {
  return `${os.type()} ${os.release()}`;
}

/** 逐行缩进（空行也缩进——与 SDK 的 <agents_context> 缩进结果逐字节一致）。 */
export function indentBlock(text, indent = '  ') {
  return String(text ?? '')
    .split('\n')
    .map((line) => `${indent}${line}`)
    .join('\n');
}

/**
 * 工作区 AGENTS.md（AF WorkspaceInitializer.writeAgentsMd 的投影结果）：frontmatter 取包声明的
 * name / description / model / config，正文为系统提示词全文。
 */
export function workspaceAgentsMd({ name, description = '', model, runtimeConfig, systemPrompt }) {
  let out = `---\nname: ${name ?? ''}\ndescription: ${description ?? ''}\n`;
  if (model != null) out += `model:\n  provider: ${model.provider}\n  name: ${model.name}\n`;
  if (runtimeConfig != null) out += `config:\n  temperature: ${runtimeConfig.temperature}\n  max_tokens: ${runtimeConfig.maxTokens}\n`;
  return `${out}---\n\n${systemPrompt ?? ''}`;
}

/**
 * sysPrompt 去重（AF HarnessAgentFactory.deduplicatedSysPrompt）：工作区 AGENTS.md 存在且正文多行时
 * 只保留首行标题（标题保留 name 语境）；否则原样返回，防 persona 丢失。
 */
export function dedupeBasePrompt(systemPrompt, hasWorkspaceAgentsMd = true) {
  const prompt = String(systemPrompt ?? '');
  if (!prompt.trim() || !prompt.includes('\n') || !hasWorkspaceAgentsMd) return prompt;
  return prompt.slice(0, prompt.indexOf('\n')).trimEnd();
}

/** <skill> 条目：标量元数据逐项成子元素（无值的不出），<skill-id> 恒追加在最后。 */
export function renderSkillEntry(skill, { skillId } = {}) {
  const fields = [
    ['name', skill?.name],
    ['displayName', skill?.displayName],
    ['description', skill?.description],
    ['version', skill?.version],
  ];
  const lines = ['<skill>'];
  for (const [tag, value] of fields) {
    if (value == null || value === '') continue;
    lines.push(`  <${tag}>${value}</${tag}>`);
  }
  lines.push(`  <skill-id>${skillId ?? `${skill?.name ?? ''}_oaf-package`}</skill-id>`, '</skill>');
  return `${lines.join('\n')}\n`;
}

/** 技能段：使用说明 + <available_skills>（条目间空行）；无技能时整段不出（SKL-L1 显式 [] 的收敛结果）。 */
export function renderSkillsSection(skills) {
  const list = (skills ?? []).filter((skill) => skill && skill.name);
  if (list.length === 0) return '';
  return `${SKILLS_USAGE}${list.map((skill) => renderSkillEntry(skill)).join('\n')}${SKILLS_CLOSE}`;
}

/** 上下文注入段（AF SessionContextInjectionMiddleware.render）：\n## [key] title\n + content.strip() + 换行。 */
export function renderContextEntries(entries) {
  let out = '';
  for (const entry of entries ?? []) {
    out += `\n## [${entry.key}] ${entry.title ?? entry.key}\n${String(entry.content ?? '').trim()}\n`;
  }
  return out;
}

/**
 * 「## Available MCP Servers」概览段（AF AgentRuntimeService.buildSystemPrompt）——只用于 GET /system-prompt
 * 的展示，不进模型提示词：按包清单声明序列出各 server 在 ActiveMCP.json 里启用的 selectedTools
 * （至多列前 10 个名字）。
 * @param {Array<{server: string, enabledTools: string[]}>} servers 清单声明序
 */
export function mcpServersSection(servers) {
  const list = (servers ?? []).filter((entry) => entry?.server);
  if (list.length === 0) return '';
  const lines = list.map(({ server, enabledTools = [] }) => {
    const names = enabledTools.filter((name) => name != null).map(String);
    return `- **${server}** (${names.length} tools: ${names.slice(0, 10).join(', ')})\n`;
  });
  return `\n\n## Available MCP Servers\n${lines.join('')}`;
}

/**
 * llm-calls 里的 SYSTEM 文本（AF LlmLoggingMiddleware.toSimpleMessage）。AF 的系统消息是若干 TextBlock
 * 无分隔拼接：基础提示词块不以换行收尾，阶段规范（StageProgressMiddleware 追加的另一个块）以
 * 「\n\n[执行阶段播报规范]」开头；发往模型前格式化器才在块间补一个换行。这里的全文是模型侧形态
 * （块间带那个换行），落记录时去掉它。没有阶段规范时同理去掉结尾换行。
 */
export function loggedSystemText(text) {
  const value = String(text ?? '');
  if (value.endsWith(STAGE_INSTRUCTION)) return `${value.slice(0, -STAGE_INSTRUCTION.length - 1)}${STAGE_INSTRUCTION}`;
  return value.endsWith('\n') ? value.slice(0, -1) : value;
}

/**
 * 预置轮的 llm-calls SYSTEM 文本：预置轮不带阶段进度标记（AF isEnabledForTurn 看 user 消息的
 * agent_stage_progress 元数据），系统消息只有基础提示词块——没有阶段规范，也不以换行收尾。
 */
export function presetLoggedSystemText(text) {
  const value = String(text ?? '');
  const base = value.endsWith(STAGE_INSTRUCTION) ? value.slice(0, -STAGE_INSTRUCTION.length) : value;
  return base.endsWith('\n') ? base.slice(0, -1) : base;
}

/**
 * 模型可见的系统提示词全文。
 * @param {object} p
 * @param {string} p.systemPrompt 包正文（AGENTS.md body，未去重）
 * @param {string} p.agentName 包 name（frontmatter）
 * @param {string} p.workspace 工作区目录（绝对路径）
 * @param {string} p.threadId 会话内部 id（AgentStateStore ID）
 * @param {Array} [p.skills] 本轮可见技能（已按会话级白名单收敛）
 * @param {Array} [p.contextEntries] 会话上下文条目 [{key, title, content}]
 * @param {boolean} [p.stageEnabled] 本轮启用阶段进度（AF：工具列表非空时追加规范）
 * @param {object} [p.vars] 其余模板变量的测试注入（date / os）
 */
export function buildSystemPrompt({
  systemPrompt, agentName, workspace, threadId, skills, contextEntries, stageEnabled = true,
  description = '', model = { provider: 'openai', name: '' }, runtimeConfig = { temperature: 0.7, maxTokens: 4096 },
  date = new Date(), osLine = formatOsLine(), uiContextText = '', turnSystemPrompt = '',
}) {
  const body = String(systemPrompt ?? '');
  const agentsMd = workspaceAgentsMd({ name: agentName, description, model, runtimeConfig, systemPrompt: body });
  const vars = { agentName: agentName ?? '', date: formatAgentStateDate(date), os: osLine, workspace, threadId };
  const base = dedupeBasePrompt(body);
  let prompt = base
    ? `${base}\n${fill(PROMPT_HEAD, vars)}`
    : fill(PROMPT_HEAD, vars);
  prompt += `${indentBlock(agentsMd)}${PROMPT_LOADED_TAIL}`;
  // 技能段收尾自带一个换行；无技能时整段不出，只留一个换行（录制口径：skills:[] 轮）
  prompt += renderSkillsSection(skills) || '\n';
  // 每轮动态 systemPrompt（AF TurnSystemPromptMiddleware order=2：位于基础提示词/技能段之后、会话上下文注入之前）
  const extraTurnPrompt = String(turnSystemPrompt ?? '').trim();
  if (extraTurnPrompt) {
    prompt = `${prompt.trimEnd()}\n\n${extraTurnPrompt}\n`;
  }
  // 注入段（录制口径的衔接）：去掉技能段的结尾换行后接 SECTION_HEADER，末尾补一个换行再接后续段
  const context = renderContextEntries(contextEntries);
  if (context) prompt = `${prompt.trimEnd()}${CONTEXT_HEADER}${CONTEXT_LEAD}${context}\n`;
  if (stageEnabled) prompt += STAGE_INSTRUCTION;
  // MCP Apps 卡片上下文（AF UiContextInjectionHook.appendSystemContent：系统内容尾部追加）
  const uiText = String(uiContextText ?? '');
  if (uiText !== '') prompt = `${prompt.trimEnd()}\n\n${uiText}\n`;
  return prompt;
}
