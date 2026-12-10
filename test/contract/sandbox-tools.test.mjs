/**
 * 沙箱执行世界工具契约——路径解析（剥 /workspace 前缀、拒 .. 与 /workspace 外绝对路径）、
 * execute 结果文本（`Exit code: N` + 空输出省略 + 截断尾注）、working_directory 校验文案、
 * write_file 已存在栅栏、read_file 缺文件文案与 offset/limit 切片（与本地档 af-file-tools 同构）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSandboxTools, resolveInSandboxWorkspace, executeResultText, SANDBOX_WORKSPACE } from '../../packages/oaf-tools/lib/sandbox-tools.js';

test('resolveInSandboxWorkspace：相对 → /workspace 根；/workspace 前缀剥除；外绝对路径与 .. 拒绝', () => {
  assert.equal(resolveInSandboxWorkspace('uploads/a.md'), '/workspace/uploads/a.md');
  assert.equal(resolveInSandboxWorkspace('/workspace/uploads/a.md'), '/workspace/uploads/a.md');
  assert.equal(resolveInSandboxWorkspace('.'), SANDBOX_WORKSPACE);
  assert.throws(() => resolveInSandboxWorkspace(''), /path is required/);
  assert.throws(() => resolveInSandboxWorkspace('..'), /escapes workspace/);
  assert.throws(() => resolveInSandboxWorkspace('a/../../etc'), /escapes workspace/);
  assert.throws(() => resolveInSandboxWorkspace('/etc/passwd'), /escapes workspace/);
});

test('executeResultText：Exit code 行 + 空输出省略 + stdout/stderr 合并 + 截断尾注', () => {
  assert.equal(executeResultText({ exitCode: 0, stdout: 'hello-e2a', stderr: '' }), 'Exit code: 0\n\nhello-e2a');
  assert.equal(executeResultText({ exitCode: 2, stdout: '', stderr: 'ls: cannot access x' }), 'Exit code: 2\n\nls: cannot access x');
  assert.equal(executeResultText({ exitCode: 127, stdout: '', stderr: '' }), 'Exit code: 127\n');
  assert.equal(executeResultText({ exitCode: null, stdout: 'a'.repeat(30_001), stderr: '' }), `Exit code: -1\n\n${'a'.repeat(30_000)}\n(output was truncated)`);
});

/** 假世界/IO：bindingOf 固定 sbx-1；io 面记录调用。 */
function harness() {
  const log = { commands: [], uploads: [], infos: [], downloads: [] };
  const tools = createSandboxTools({
    client: { baseUrl: 'http://sbx', apiKey: 'k', execdPort: 44772 },
    world: { bindingOf: () => ({ sandboxId: 'sbx-1' }) },
    sessionOf: () => 'sess-1',
    fns: {
      execCommand: async (p) => { log.commands.push(p); return { exitCode: 0, stdout: 'out-text', stderr: '' }; },
      uploadFile: async (p) => { log.uploads.push(p); return true; },
      fileInfo: async (p) => { log.infos.push(p); return p.paths.includes('/workspace/new.md') ? {} : { [p.paths[0]]: { size: 1 } }; },
      downloadFile: async (p) => { log.downloads.push(p); return p.path === '/workspace/gone.md' ? null : Buffer.from('l1\nl2\nl3', 'utf8'); },
    },
  });
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  return { tools, byName, log };
}

test('execute：/command 携带命令与工作目录 cd 前缀；working_directory 非法 → 精确错误文案（工具 SUCCESS）', async () => {
  const { byName, log } = harness();
  const ok = await byName.execute.execute({ command: 'cat a.md', working_directory: 'sub' });
  assert.equal(JSON.parse(ok.text), 'Exit code: 0\n\nout-text');
  assert.equal(log.commands[0].sandboxId, 'sbx-1');
  // wire 组装：`sh -c 'cd 'sub' && cat a.md'`（wd 引号转义后 effective 整体再包一层）
  assert.equal(log.commands[0].command, "sh -c 'cd '\''sub'\'' && cat a.md'");
  const plain = await byName.execute.execute({ command: 'echo x' });
  assert.equal(JSON.parse(plain.text), 'Exit code: 0\n\nout-text');
  assert.equal(log.commands[1].command, "sh -c 'echo x'");
  const bad = await byName.execute.execute({ command: 'ls', working_directory: '/abs' });
  assert.equal(JSON.parse(bad.text), "Error: working_directory must be a relative path within the workspace (absolute paths, '~', and '..' are not allowed).");
});

test('fs 三件套：write_file 已存在栅栏 / 新文件上传；read_file 缺文件文案 + 切片 quoted；edit_file 走读改写', async () => {
  const { byName, log } = harness();
  const exists = await byName.write_file.execute({ path: 'dup.md', content: 'x' });
  assert.ok(exists.text.includes('Cannot write to dup.md'));
  const fresh = await byName.write_file.execute({ path: 'new.md', content: 'body' });
  assert.equal(fresh.text, JSON.stringify('Written to new.md'));
  assert.equal(log.uploads[0].path, '/workspace/new.md');
  const missing = await byName.read_file.execute({ path: 'gone.md' });
  assert.equal(missing.text, 'Error: File not found: gone.md');
  const slice = await byName.read_file.execute({ path: 'f.md', offset: 2, limit: 1 });
  assert.equal(slice.text, JSON.stringify('l2'));
  const edited = await byName.edit_file.execute({ path: 'f.md', old_string: 'l2', new_string: 'L2' });
  assert.equal(edited.text, JSON.stringify('Edited f.md'));
  assert.equal(log.uploads[1].path, '/workspace/f.md');
});
