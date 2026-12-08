#!/usr/bin/env node
/**
 * 从模型侧 wire 金标准（golden/llm-wire.json，AF 实录）提取系统提示词模板，生成
 * packages/oaf-server/lib/af-prompt-template.js：dsh 发给模型的 SYSTEM 提示词以它为骨架
 * （装配逻辑见 af-prompt.js）。SDK（agentscope harness）的 WorkspaceContextMiddleware 负责拼接，
 * 源码不在 AF 仓内，录制件就是唯一的权威来源。
 *
 *   node e2e/af/gen-prompt-template.mjs        # 基线移动后重录 wire 再重跑
 *
 * 锚点缺失即失败（模板变了要人工重新对账，不静默生成错骨架）。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const golden = JSON.parse(readFileSync(join(HERE, 'golden', 'llm-wire.json'), 'utf8'));

const isAgent = r => r.messages.some(m => m.role === 'system' && String(m.content).includes('## AgentStateStore Context'));
const systemOf = (scenario) => {
  const r = golden.requests.find(x => x.scenario === scenario && isAgent(x));
  if (!r) throw new Error(`金标准缺场景 ${scenario} 的 agent 调用`);
  return r.messages.find(m => m.role === 'system').content;
};
const plain = systemOf('plain');
const withContext = systemOf('context-injected');

/** text 里唯一一处 start 之后、end 之前的位置：{value, start, end}。 */
function between(text, start, end, label) {
  const i = text.indexOf(start);
  if (i < 0 || text.indexOf(start, i + 1) >= 0) throw new Error(`锚点不唯一/缺失（${label}）：${JSON.stringify(start)}`);
  const j = text.indexOf(end, i + start.length);
  if (j < 0) throw new Error(`锚点缺失（${label}）：${JSON.stringify(end)}`);
  return { value: text.slice(i + start.length, j), start: i + start.length, end: j };
}
const must = (cond, message) => { if (!cond) throw new Error(message); };

// ── 切分（骨架基于 plain 场景；上下文段取自 context-injected 场景）─────────────
const nl = plain.indexOf('\n');
const baseLine = plain.slice(0, nl);
const agentName = /This is the ([^\n]+?)\. We are setting up the context for our chat\./.exec(plain)?.[1];
must(agentName, '锚点缺失：This is the … We are setting up the context for our chat.');

const agents = between(plain, '  <agents_context>\n', '\n  </agents_context>', 'agents_context');
const loadedTailEnd = '</loaded_context>\n';
const loadedTailIdx = plain.indexOf(loadedTailEnd, agents.end);
must(loadedTailIdx >= 0, '锚点缺失：</loaded_context>');
const skillsStart = loadedTailIdx + loadedTailEnd.length;
const stageMark = '\n\n[执行阶段播报规范]';
const stageIdx = plain.indexOf(stageMark, skillsStart);
must(stageIdx >= 0, '锚点缺失：[执行阶段播报规范]');

const promptHead = plain.slice(nl + 1, agents.start);            // 不含 base 行；到 <agents_context>（含）为止
const promptLoadedTail = plain.slice(agents.end, skillsStart);   // </agents_context> … </loaded_context>\n
const skillsSection = plain.slice(skillsStart, stageIdx);        // ## Available Skills … </available_skills>\n
const stageInstruction = plain.slice(stageIdx);                  // \n\n[执行阶段播报规范]…（到结尾）

// skills 段内再切：固定 usage 说明（含段头与 <available_skills> 开标签）+ 一个 <skill> 样例（字段即渲染契约）
const availOpen = '<available_skills>\n\n';
const availClose = '\n</available_skills>\n';
must(skillsSection.startsWith('## Available Skills\n') && skillsSection.endsWith(availClose), 'skills 段首尾与预期不符');
const openIdx = skillsSection.indexOf(availOpen);
must(openIdx > 0, '锚点缺失：<available_skills>');
const skillsUsage = skillsSection.slice(0, openIdx + availOpen.length);
const skillSample = skillsSection.slice(skillsUsage.length, skillsSection.length - availClose.length);
must(/^<skill>\n[\s\S]*<\/skill>\n$/.test(skillSample), '<skill> 样例形态与预期不符');

// 上下文注入段：withContext 相对 plain 多出来的那一段（SDK 提示词之后、阶段规范之前）
const ctxHeader = '\n\n# Session reference context\n';
const ctxIdx = withContext.indexOf(ctxHeader, skillsStart);
must(ctxIdx >= 0 && withContext.indexOf(ctxHeader, ctxIdx + 1) < 0, '锚点不唯一/缺失：# Session reference context');
// 引言到首个条目之间是「LEAD 自带的空行 + render 的前导换行」：按 render 恒以 "\n## [" 起头切分，
// LEAD 保留它自己的结尾空行（AF 常量 SECTION_LEAD 是带空行的文本块）
const firstEntryIdx = withContext.indexOf('\n## [', ctxIdx + ctxHeader.length);
must(firstEntryIdx >= 0, '锚点缺失：首个上下文条目 ## [');
const ctxLead = withContext.slice(ctxIdx + ctxHeader.length, firstEntryIdx);

/** 录制值 → 模板占位（{{name}} 由 af-prompt.js 的 fill 填充）；出现别的 ${…} 即模板里有未知变量，拒绝生成。 */
const VARS = ['workspace', 'threadId', 'date', 'os'];
const lit = (s) => {
  let t = s.replaceAll(`This is the ${agentName}.`, 'This is the {{agentName}}.');
  for (const v of VARS) t = t.replaceAll(`\${${v}}`, `{{${v}}}`);
  if (t.includes('${')) throw new Error(`模板里出现未知变量：${JSON.stringify(t.slice(t.indexOf('${'), t.indexOf('${') + 40))}`);
  return `\`${t.replaceAll('`', '\\`')}\``;
};

const out = `/**
 * AF 系统提示词模板（由 e2e/af/gen-prompt-template.mjs 从 golden/llm-wire.json 生成，勿手改）。
 * 来源：钉版基线 ${golden._meta.baseline} 的 AF 实发给模型的 SYSTEM 全文（SDK WorkspaceContextMiddleware
 * 的拼接结果）。占位符 {{name}} 由 af-prompt.js 的 fill 填充。
 */

/** base 行之后、<agents_context>（含）之前：AgentStateStore Context + Domain Knowledge + Memory + Workspace 说明。 */
export const PROMPT_HEAD = ${lit(promptHead)};

/** </agents_context> 到 </loaded_context>（含结尾换行）。 */
export const PROMPT_LOADED_TAIL = ${lit(promptLoadedTail)};

/** 技能使用说明：段头 + <usage> + <available_skills> 开标签（含其后空行）。 */
export const SKILLS_USAGE = ${lit(skillsUsage)};

/** <available_skills> 的收尾（条目均以换行结尾，这里再补一个空行）。 */
export const SKILLS_CLOSE = ${lit(availClose)};

/** 一个 <skill> 条目的录制样例（字段顺序与缩进即渲染契约；多条目之间以空行分隔）。 */
export const SKILL_SAMPLE = ${lit(skillSample)};

/** 阶段播报规范（AF StageProgressMiddleware.INSTRUCTION，带前导空行）。 */
export const STAGE_INSTRUCTION = ${lit(stageInstruction)};

/** 会话上下文注入段头（AF SessionContextInjectionMiddleware.SECTION_HEADER）。 */
export const CONTEXT_HEADER = ${lit(ctxHeader)};

/** 会话上下文注入段引言（SECTION_LEAD）。 */
export const CONTEXT_LEAD = ${lit(ctxLead)};

/** 录制场景的 base 行与 agent 名（AGENTS.md 首行 / frontmatter name；仅作单测对照，不参与装配）。 */
export const RECORDED_BASE_LINE = ${lit(baseLine)};
export const RECORDED_AGENT_NAME = ${lit(agentName)};
`;
const file = join(ROOT, 'packages', 'oaf-server', 'lib', 'af-prompt-template.js');
writeFileSync(file, out);
console.log(`[gen-prompt-template] → ${file}`);
console.log(`  head ${promptHead.length} / loadedTail ${promptLoadedTail.length} / skillsUsage ${skillsUsage.length} / skill ${skillSample.length} / stage ${stageInstruction.length} / ctxLead ${ctxLead.length}`);
