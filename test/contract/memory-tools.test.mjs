/**
 * 文件记忆工具（memory_search / memory_get / memory_save）与记忆目录解析。
 * 规范出处：AF 所用 harness 2.0.4 的 MemorySearchTool / MemoryGetTool / MemorySaveTool 与
 * WorkspaceManager.appendUtf8WorkspaceRelative / listMemoryFilePaths（javap 逐条核对）；
 * 目录按会话键隔离：AF 的用户隔离档 IsolationScope.USER 在 /threads/chat（Channel 网关）下以会话键为键
 * （钉版实例 agent_fs 表：agents/{agent}/users/<sid>/memory/…）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoryDirOf, memoryGet, memorySave, memorySearch } from '../../packages/oaf-tools/lib/memory-tools.js';
import { createAfToolFacade } from '../../packages/oaf-tools/lib/af-tool-facade.js';

const dir = () => mkdtempSync(join(tmpdir(), 'oaf-memtools-'));
const ledger = (root) => join(root, 'memory', '2026-12-08.md');
const textOf = (out) => JSON.parse(out.text);

test('memory_save：MEMORY.md 与当天流水各追加一份（流水带 Memory Save 标题）；回执按条目数单复数', () => {
  const root = dir();
  assert.deepEqual(memorySave(root, { content: '  \n ' }, new Date()), { text: 'Error: content is required', error: true });
  assert.equal(existsSync(join(root, 'MEMORY.md')), false, '空内容不落盘');

  assert.deepEqual(memorySave(root, { content: '  - 喜欢简洁的回复\n- 项目用 pnpm  ' }, new Date(Date.UTC(2026, 11, 8, 5, 53, 51))),
    { text: '"Saved 2 memories to MEMORY.md"' });
  assert.equal(readFileSync(join(root, 'MEMORY.md'), 'utf8'), '\n- 喜欢简洁的回复\n- 项目用 pnpm\n');
  assert.equal(readFileSync(ledger(root), 'utf8'), '\n## Memory Save — 2026-12-08T05:53:51Z\n- 喜欢简洁的回复\n- 项目用 pnpm\n');

  // 非条目文本算 1 条；再存一次是追加，不写文件头
  assert.deepEqual(memorySave(root, { content: '记住了端到端回显' }, new Date(Date.UTC(2026, 11, 8, 5, 53, 52, 250))),
    { text: '"Saved 1 memory to MEMORY.md"' });
  assert.equal(readFileSync(join(root, 'MEMORY.md'), 'utf8'), '\n- 喜欢简洁的回复\n- 项目用 pnpm\n\n记住了端到端回显\n');
  assert.equal(readFileSync(ledger(root), 'utf8'),
    '\n## Memory Save — 2026-12-08T05:53:51Z\n- 喜欢简洁的回复\n- 项目用 pnpm\n\n## Memory Save — 2026-12-08T05:53:52.250Z\n记住了端到端回显\n');

  // 跨日：流水文件名跟本地日期走
  memorySave(root, { content: '- x' }, new Date(2026, 11, 9, 0, 0, 1));
  assert.equal(existsSync(join(root, 'memory', '2026-12-09.md')), true);
  rmSync(root, { recursive: true, force: true });
});

test('memory_get：行号区间（1 基闭区间）逐行 `<行号>|<行>`；越界 / 缺参 / 穿越的文案', () => {
  const root = dir();
  mkdirSync(join(root, 'memory'));
  writeFileSync(join(root, 'MEMORY.md'), '\n# 头\n- 第三行 \n- 第四行\n');
  assert.deepEqual(memoryGet(root, { path: '  ' }), { text: 'Error: path is required', error: true });
  assert.deepEqual(memoryGet(root, { path: '../secret.md', startLine: 1, endLine: 5 }), { text: 'Error: path traversal not allowed', error: true });
  assert.deepEqual(memoryGet(root, { path: 'memory/nope.md', startLine: 1, endLine: 5 }), { text: 'Error: file not found: memory/nope.md', error: true });
  // 原样取行：行尾空白不裁；每行以换行收尾
  assert.deepEqual(memoryGet(root, { path: 'MEMORY.md', startLine: 3, endLine: 4 }), { text: '"3|- 第三行 \\n4|- 第四行\\n"' });
  assert.deepEqual(memoryGet(root, { path: 'MEMORY.md', startLine: 9, endLine: 12 }), { text: 'Error: startLine 9 exceeds file length 5', error: true });
  // endLine 截到文件末尾（末尾换行后的空行也是一行）；区间为空 → 空串
  assert.deepEqual(memoryGet(root, { path: 'MEMORY.md', startLine: 4, endLine: 99 }), { text: '"4|- 第四行\\n5|\\n"' });
  assert.deepEqual(memoryGet(root, { path: 'MEMORY.md', startLine: 3, endLine: 2 }), { text: '""' });
  // 行号缺省按 Java int 的 0：start = max(0, -1) = 0、end = min(size, 0) = 0 → 空串
  assert.deepEqual(memoryGet(root, { path: 'MEMORY.md' }), { text: '""' });
  assert.deepEqual(memoryGet(root, { path: 'MEMORY.md', startLine: 1 }), { text: '""' });
  rmSync(root, { recursive: true, force: true });
});

test('memory_search：MEMORY.md 在前、memory/*.md 其后；大小写不敏感的字面匹配；`Source: <路径>#<行号>: <行>`', () => {
  const root = dir();
  assert.deepEqual(memorySearch(root, { query: '' }), { text: '"No query provided"' });
  assert.deepEqual(memorySearch(root, { query: 'pnpm' }), { text: '"No matching memories found for: pnpm"' });
  memorySave(root, { content: '- 项目用 pnpm 管理依赖\n- 部署在周五' }, new Date(2026, 11, 8, 13, 53, 51));
  memorySave(root, { content: '- 记住：PNPM 的版本是 9' }, new Date(2026, 11, 8, 13, 54, 0));
  const lines = textOf(memorySearch(root, { query: 'pnpm' })).split('\n');
  assert.equal(lines[0], 'Found 4 matches:');
  assert.equal(lines[1], '');
  // 行号 1 基、行原样；两个文件里各两条（文件以空行开头，每次追加也以空行起始）
  assert.deepEqual(lines.slice(2), [
    'Source: MEMORY.md#2: - 项目用 pnpm 管理依赖',
    'Source: MEMORY.md#5: - 记住：PNPM 的版本是 9',
    'Source: memory/2026-12-08.md#3: - 项目用 pnpm 管理依赖',
    'Source: memory/2026-12-08.md#7: - 记住：PNPM 的版本是 9',
  ]);
  // 查询词按字面匹配（Pattern.quote）：正则元字符不当正则
  memorySave(root, { content: '- 版本 9.15 起生效' }, new Date(2026, 11, 8, 13, 55, 0));
  assert.equal(textOf(memorySearch(root, { query: '9.15' })).split('\n')[0], 'Found 2 matches:');
  assert.equal(textOf(memorySearch(root, { query: '9x15' })), 'No matching memories found for: 9x15');
  rmSync(root, { recursive: true, force: true });
});

test('记忆目录：按会话键隔离（PathSafe），空键为 unknown；根目录下带 agent 段', () => {
  assert.equal(memoryDirOf('/ws/.memory', 'E2E Test Agent', 'wire-plain'), '/ws/.memory/agents/E2E Test Agent/users/wire-plain');
  assert.equal(memoryDirOf('/ws/.memory', 'E2E Test Agent', '  '), '/ws/.memory/agents/E2E Test Agent/users/unknown');
  assert.equal(memoryDirOf('/ws/.memory', 'E2E Test Agent', '../etc/passwd:x'), '/ws/.memory/agents/E2E Test Agent/users/__etc_passwd_x');
  assert.equal(memoryDirOf('/ws/.memory', 'a/b: c', 's1'), '/ws/.memory/agents/a_b_ c/users/s1');
});

test('门面接线：memory_* 工具落在 memoryDirOf(exec) 给的会话记忆目录，而不是会话工作区', async () => {
  const userDir = dir();
  const workspace = dir();
  const facade = createAfToolFacade({
    presentAsset: async (a) => a, sessionIdOf: () => 's1', userIdOf: () => 'u1', memoryDirOf: () => userDir,
  });
  const byName = Object.fromEntries(facade.global.map((t) => [t.name, t]));
  const exec = { agent: { session: { header: { cwd: workspace } } } };
  // 模型看到的回喂文本：正常回执走 render，错误按 dsh 的物化口径加 Error: 前缀
  const call = async (name, args) => {
    const tool = byName[name];
    try {
      return tool.output.render(args, await tool.execute(args, exec))[0].text;
    } catch (err) {
      return `Error: ${err.message}`;
    }
  };
  assert.equal(await call('memory_save', { content: '- 门面写入' }), '"Saved 1 memory to MEMORY.md"');
  assert.equal(existsSync(join(workspace, 'MEMORY.md')), false, '不写会话工作区');
  assert.equal(readFileSync(join(userDir, 'MEMORY.md'), 'utf8'), '\n- 门面写入\n');
  const found = await call('memory_search', { query: '门面' });
  assert.equal(found.startsWith('"Found 2 matches:\\n\\nSource: MEMORY.md#2: - 门面写入\\nSource: memory/'), true, found);
  assert.equal(found.endsWith('.md#3: - 门面写入"'), true, found);
  assert.equal(await call('memory_get', { path: 'MEMORY.md', startLine: 1, endLine: 1 }), '"1|\\n"');
  // No query provided 是普通回执（被引号包住），不是错误；Error: 开头的才是错误
  assert.equal(await call('memory_search', { query: '' }), '"No query provided"');
  assert.equal(await call('memory_save', { content: '   ' }), 'Error: content is required');
  rmSync(userDir, { recursive: true, force: true });
  rmSync(workspace, { recursive: true, force: true });
});
