/**
 * 工具摘要 / 结果预览文案的契约单测（AF ToolSummaryGenerator 逐条对位；期望值取自 AF 实录金标准）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { callSummary, friendlyName, resumedCallSummary, resultPreview } from '@oaf/oaf-contract/tool-summary';

test('tool-summary: 未识别工具（自定义 / MCP）= 末段名 + 最短的短标量参数（AF 实录）', () => {
  assert.equal(callSummary('echo', '{"text": "端到端回显内容"}'), 'echo 端到端回显内容');
  assert.equal(callSummary('mcp__bench__bench_echo', '{"text": "mcp连通性检查"}'), 'bench_echo mcp连通性检查');
  assert.equal(callSummary('mcp__order__render_confirm_card', '{"order_id": "o-1"}'), 'render_confirm_card o-1');
  assert.equal(callSummary('mcp__approval__delete_service', '{"serviceId":"99999","confirm_k8s_name":"fake"}'), 'delete_service fake', '取最短的短标量');
  assert.equal(callSummary('get_current_time', '{"timezone":"Asia/Shanghai"}'), 'get_current_time Asia/Shanghai');
  assert.equal(friendlyName('mcp__a__b__c'), 'c');
  assert.equal(friendlyName('read_file'), 'read_file');
  // 无参数 / 参数非对象 / 解析失败：只剩工具名
  assert.equal(callSummary('mcp__a__b', ''), 'b');
  assert.equal(callSummary('mcp__a__b', '[1,2]'), 'b');
  assert.equal(callSummary('mcp__a__b', '{oops'), 'b');
  assert.equal(callSummary(' ', '{}'), '调用工具');
  // 超过 160 字的参数不作兜底提示（只剩工具名）；空白压缩、单行 120 字截断
  assert.equal(callSummary('mcp__a__b', JSON.stringify({ q: 'x'.repeat(161) })), 'b');
  assert.equal(callSummary('mcp__a__b', JSON.stringify({ q: 'x'.repeat(159) })), `b ${'x'.repeat(118)}…`);
  assert.equal(callSummary('mcp__a__b', JSON.stringify({ q: 'a  b\n\nc' })), 'b a b c');
  assert.equal(callSummary('mcp__a__b', JSON.stringify({ q: 'y'.repeat(130) })).length, 121);
});

test('tool-summary: 内置工具按名提取关键参数', () => {
  assert.equal(callSummary('read_file', '{"path": "/workspace/a/b.txt"}'), '读取 a/b.txt');
  assert.equal(callSummary('write_file', '{"path": "e2e-notes/record.txt", "content": "l1\\nl2\\n"}'), '创建 e2e-notes/record.txt 1行');
  assert.equal(callSummary('write_file', '{"path": "a.txt", "content": "l1\\nl2"}'), '创建 a.txt 2行');
  assert.equal(callSummary('write_file', '{"path": "a.txt"}'), '创建 a.txt');
  assert.equal(callSummary('edit_file', '{"path": "a.txt"}'), '编辑 a.txt');
  assert.equal(callSummary('list_files', '{}'), '列出目录 ?');
  assert.equal(callSummary('glob_files', '{"pattern": "**/*.md"}'), '搜索文件 **/*.md');
  assert.equal(callSummary('grep_files', '{"pattern": "TODO"}'), '搜索内容 TODO');
  assert.equal(callSummary('load_skill_through_path', '{"skillId": "demo-skill_oaf-package"}'), '加载技能 demo-skill_oaf-package');
  assert.equal(callSummary('memory_search', '{"query": "部署 流程"}'), '回忆 部署 流程');
  assert.equal(callSummary('memory_get', '{"path": "MEMORY.md"}'), '读取记忆 MEMORY.md');
  assert.equal(callSummary('present_file', '{"file_path": "outputs/r.txt"}'), '交付文件 outputs/r.txt');
  assert.equal(callSummary('present_files', '{}'), '批量交付文件');
  assert.equal(callSummary('plan_exit', '{}'), '退出计划模式');
  assert.equal(callSummary('wait_async_results', '{}'), '等待异步结果');
  // 过长路径折叠为 …/末两级
  assert.equal(callSummary('read_file', JSON.stringify({ path: `/${'d'.repeat(60)}/x/y/z.txt` })), '读取 …/y/z.txt');
});

test('tool-summary: 恢复段兜底摘要与结果预览', () => {
  assert.equal(resumedCallSummary('mcp__approval__submit_application'), '执行 submit_application');
  assert.equal(resumedCallSummary(''), '调用工具');
  assert.equal(resultPreview('echo', '"echo: 端到端回显内容"', 'SUCCESS'), '"echo: 端到端回显内容"');
  assert.equal(resultPreview('x', '{\n  "type": "confirm_card"\n', 'SUCCESS'), '{');
  assert.equal(resultPreview('x', 'Error: tool \'mcp__bench__bench_echo\' is not in this turn\'s allowed tools list', 'DENIED'), '❌ 已被拒绝');
  assert.equal(resultPreview('x', 'boom', 'ERROR'), '❌ 执行失败');
  assert.equal(resultPreview('x', '', 'INTERRUPTED'), '❌ 已中断');
  assert.equal(resultPreview('x', '   ', 'SUCCESS'), null);
  assert.equal(resultPreview('x', '  \n \n', null), null);
  assert.equal(resultPreview('x', 'a'.repeat(130), 'SUCCESS').length, 121);
});
