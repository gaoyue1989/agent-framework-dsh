/**
 * GET /system-prompt 的 MCP 概览段与 llm-calls 的 SYSTEM 文本口径——AF AgentRuntimeService.buildSystemPrompt /
 * LlmLoggingMiddleware 的对位。规范出处：钉版 AF 的金标准（e2e/af/golden/af/system-prompt.json、
 * thread-llm-calls-after-*.json）与模型侧录制（llm-wire-raw.json）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { STAGE_INSTRUCTION } from '../../packages/oaf-server/lib/af-prompt-template.js';
import { buildSystemPrompt, loggedSystemText, mcpServersSection, presetLoggedSystemText } from '../../packages/oaf-server/lib/af-prompt.js';

const goldenBody = (name) => JSON.parse(readFileSync(new URL(`../../e2e/af/golden/af/${name}.json`, import.meta.url), 'utf8')).body;
/** 易变值归一（corpus 的 llm-text 规则 + 工作区路径：日期 / 系统 / 线程内部 id / 工作区逐次、两侧不同）。 */
const normalize = (text) => String(text)
  .replace(/\/tmp\/[^\s"`)]*\/\.agentscope\/workspace/g, '${workspace}')
  .replace(/\/tmp\/oaf-dsh-workspaces\/[^\s"`)]+/g, '${workspace}')
  .replace(/\bgw-[0-9a-f]{12}\b/g, '${threadId}')
  .replace(/Today's date is [^\n]*/g, "Today's date is ${date}")
  .replace(/My operating system is: [^\n]*/g, 'My operating system is: ${os}');

test('/system-prompt 的 MCP 概览段：按清单声明序列出 ActiveMCP.json 里启用的 selectedTools（至多前 10 个名字）', () => {
  assert.equal(mcpServersSection([]), '');
  assert.equal(mcpServersSection(undefined), '');
  const golden = goldenBody('system-prompt');
  // base_prompt 是包提示词；system_prompt = 包提示词 + 概览段（录制序 = AGENTS.md frontmatter mcpServers 的声明序）
  assert.ok(golden.system_prompt.startsWith(golden.base_prompt));
  const section = golden.system_prompt.slice(golden.base_prompt.length);
  assert.equal(mcpServersSection([
    { server: 'bench', enabledTools: [] },
    { server: 'approval', enabledTools: [] },
    { server: 'denied', enabledTools: ['get_application'] },
    { server: 'cards', enabledTools: [] },
    { server: 'order', enabledTools: [] },
  ]), section);
  assert.equal(section, '\n\n## Available MCP Servers\n- **bench** (0 tools: )\n- **approval** (0 tools: )\n'
    + '- **denied** (1 tools: get_application)\n- **cards** (0 tools: )\n- **order** (0 tools: )\n');
  // 至多列前 10 个名字；计数仍是全部启用工具数
  const many = Array.from({ length: 12 }, (_, i) => `t${i}`);
  assert.equal(mcpServersSection([{ server: 's', enabledTools: many }]),
    `\n\n## Available MCP Servers\n- **s** (12 tools: ${many.slice(0, 10).join(', ')})\n`);
});

test('预置轮的 llm-calls SYSTEM 文本：没有阶段播报规范，结尾不带换行（钉版 AF 金标准）', () => {
  const wire = normalize(JSON.parse(readFileSync(new URL('../../e2e/af/golden/llm-wire-raw.json', import.meta.url), 'utf8')).requests
    .find((r) => r.scenario === 'preset-then-chat' && r.body.messages[0].role === 'system' && String(r.body.messages[0].content).includes('## AgentStateStore Context')).body.messages[0].content);
  const logged = presetLoggedSystemText(wire);
  assert.equal(logged.includes('[执行阶段播报规范]'), false);
  assert.equal(normalize(logged), normalize(goldenBody('thread-llm-calls-after-preset').calls[0].request.messages[0].content));
  // 基础提示词本身即模型侧全文去掉阶段规范
  assert.equal(`${logged}\n${STAGE_INSTRUCTION}`, wire);
  // 带阶段规范与不带都收敛到同一结果
  const vars = { systemPrompt: '人设', agentName: 'A', workspace: '/w', threadId: 'gw-0123456789ab', skills: [] };
  assert.equal(presetLoggedSystemText(buildSystemPrompt({ ...vars, stageEnabled: true })), presetLoggedSystemText(buildSystemPrompt({ ...vars, stageEnabled: false })));
  assert.equal(presetLoggedSystemText(''), '');
});

test('llm-calls 的 SYSTEM 文本：阶段播报规范前比模型侧少一个换行；没有阶段规范时去掉结尾换行', () => {
  const wire = normalize(JSON.parse(readFileSync(new URL('../../e2e/af/golden/llm-wire-raw.json', import.meta.url), 'utf8')).requests
    .find((r) => r.scenario === 'plain' && r.body.messages[0].role === 'system' && String(r.body.messages[0].content).includes('## AgentStateStore Context')).body.messages[0].content);
  // 钉版 AF：模型侧 SYSTEM 以「换行 + 阶段规范」收尾；调用记录里同一处只隔一个空行
  assert.ok(wire.endsWith(`\n${STAGE_INSTRUCTION}`));
  assert.equal(normalize(loggedSystemText(wire)), normalize(goldenBody('thread-llm-calls-after-chat').calls[0].request.messages[0].content));
  // 无阶段规范（工具为空 / 进度关断）：基础提示词块同样不以换行收尾
  const plain = buildSystemPrompt({ systemPrompt: '人设', agentName: 'A', workspace: '/w', threadId: 'gw-0123456789ab', skills: [], stageEnabled: false });
  assert.equal(plain.includes('[执行阶段播报规范]'), false);
  assert.equal(loggedSystemText(plain), plain.slice(0, -1));
  assert.equal(loggedSystemText('裸文本'), '裸文本');
  assert.equal(loggedSystemText(''), '');
  assert.equal(loggedSystemText(null), '');
  // 自己装配的提示词同样适用：装配全文 → 调用记录文本只少衔接处的一个换行
  const staged = buildSystemPrompt({ systemPrompt: '人设', agentName: 'A', workspace: '/w', threadId: 'gw-0123456789ab', skills: [], stageEnabled: true });
  assert.ok(staged.endsWith(STAGE_INSTRUCTION));
  assert.equal(loggedSystemText(staged).length, staged.length - 1);
  assert.equal(`${loggedSystemText(staged).slice(0, -STAGE_INSTRUCTION.length)}\n${STAGE_INSTRUCTION}`, staged);
});
