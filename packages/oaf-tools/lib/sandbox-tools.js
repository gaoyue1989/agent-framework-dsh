/**
 * 沙箱执行世界工具——AF SDK ShellExecuteTool（注册名 `execute`，全模式唯一 shell 面）与
 * SDK FileSystemTool 的沙箱档对位：SANDBOX_ENABLED 时按 agent 作用域注册（遮蔽同名全局
 * 本地实现），read_file/write_file/edit_file 走容器 files API，execute 走 /command。
 *
 * 结果文本与本地档（af-file-tools）逐条同构：
 * - execute：`Exit code: {code}\n\n{output}`（output 空 → 省略；截断 → `\n(output was truncated)`）；
 *   working_directory 非法 → `Error: working_directory must be a relative path within the
 *   workspace (absolute paths, '~', and '..' are not allowed).`
 * - read_file：`quoted(内容)` / `Error: File not found: {path}`
 * - write_file：`Written to {path}` / 已存在 → `Error: Cannot write to ...`
 * - edit_file：`Edited {path}` / not-found / not-unique
 * 命令失败 ≠ 工具失败：exitCode ≠ 0 也按 SUCCESS 回喂（工具执行完成 ≠ 命令成功，X8 契约）。
 */
import path from 'node:path';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { jsonSchemaToParamSpec } from '@oaf/oaf-contract/json-schema';
import { AF_TOOL_SCHEMAS } from '@oaf/oaf-contract/af-tool-catalog';
import {
  execCommand, downloadFile, uploadFile, fileInfo,
} from './opensandbox-client.js';

/** 容器内工作区根（AF OpenSandboxFilesystemSpec：工作区 = /workspace）。 */
export const SANDBOX_WORKSPACE = '/workspace';
/** 默认镜像（mock sandboxObj 同款；OPENSANDBOX_IMAGE 覆盖）。 */
export const OPEN_SANDBOX_IMAGE_DEFAULT = 'opensandbox/code-interpreter:v1.1.0';
/** execute 输出截断上限（超出补 `\n(output was truncated)`）。 */
export const EXEC_OUTPUT_LIMIT = 30_000;

const quoted = (text) => JSON.stringify(text);

/** 文本结果工具输出（af-tool-facade TEXT_OUTPUT 同款：schema + render）。 */
const TEXT_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: { text: { type: 'string', required: true } },
};
const textOutput = { schema: TEXT_OUTPUT, render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }] };

/**
 * 容器内工作区路径解析：相对 → /workspace 根；绝对须已在 /workspace 下（剥前缀）；
 * 拒绝 `..` 逃逸。文案与本地 resolveInWorkspace 同构。
 */
export function resolveInSandboxWorkspace(requested) {
  const raw = String(requested ?? '');
  if (!raw) throw new Error('path is required');
  let rel = raw;
  if (rel.startsWith(SANDBOX_WORKSPACE)) rel = rel.slice(SANDBOX_WORKSPACE.length);
  else if (path.isAbsolute(rel)) throw new Error(`Path escapes workspace: ${raw}`);
  rel = rel.replace(/^\/+/, '');
  const segs = [];
  for (const seg of rel.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') throw new Error(`Path escapes workspace: ${raw}`);
    segs.push(seg);
  }
  return segs.length === 0 ? SANDBOX_WORKSPACE : `${SANDBOX_WORKSPACE}/${segs.join('/')}`;
}

/** execute 结果文本（ShellExecuteTool 同款拼装）。 */
export function executeResultText({ exitCode, stdout, stderr }) {
  const combined = [String(stdout ?? ''), String(stderr ?? '')].filter((s) => s !== '').join('\n');
  let out = `Exit code: ${exitCode ?? -1}\n`;
  if (combined.trim() !== '') out += `\n${combined.length > EXEC_OUTPUT_LIMIT ? combined.slice(0, EXEC_OUTPUT_LIMIT) : combined}`;
  if (combined.length > EXEC_OUTPUT_LIMIT) out += '\n(output was truncated)';
  return out;
}

/**
 * 沙箱档工具组（agent 作用域注册）。闭包仅捕获世界句柄；sandboxId 在调用点按 session 实时解析
 * （换代/改绑后自然跟随新绑定）。
 * @param {object} p
 * @param {object} p.client {baseUrl, apiKey, execdPort, image}
 * @param {object} p.world SandboxLifecycleManager（bindingOf/hasBinding）
 * @param {() => string} p.sessionOf 当前 agent 的 sessionId
 */
export function createSandboxTools({ client, world, sessionOf, fns = {} }) {
  const io = { execCommand, downloadFile, uploadFile, fileInfo, ...fns };
  const sandboxIdOf = () => {
    const binding = world.bindingOf(sessionOf());
    if (binding == null) throw new Error('sandbox not bound for session');
    return binding.sandboxId;
  };

  /** 读容器内文本（download → utf8）；不存在 → null。 */
  const readContainerText = async (containerPath) => {
    const buf = await io.downloadFile({ baseUrl: client.baseUrl, apiKey: client.apiKey, sandboxId: sandboxIdOf(), path: containerPath, execdPort: client.execdPort });
    return buf == null ? null : buf.toString('utf8');
  };

  /** 写容器内文件（upload 原样字节）。 */
  const writeContainerBytes = async (containerPath, text) => {
    await io.uploadFile({ baseUrl: client.baseUrl, apiKey: client.apiKey, sandboxId: sandboxIdOf(), path: containerPath, bytes: Buffer.from(String(text ?? ''), 'utf8'), execdPort: client.execdPort });
  };

  const sandboxPath = (raw) => {
    try {
      return { ok: true, path: resolveInSandboxWorkspace(raw) };
    } catch (err) {
      return { ok: false, text: `Error: ${err.message}` };
    }
  };

  const execute = defineTool({
    name: 'execute',
    description: AF_TOOL_SCHEMAS.execute.description,
    parameters: jsonSchemaToParamSpec(AF_TOOL_SCHEMAS.execute.parameters),
    output: textOutput,
    async execute(args) {
      const wd = args.working_directory;
      if (wd != null && String(wd).trim() !== ''
        && (String(wd).startsWith('/') || String(wd).startsWith('~') || String(wd).includes('..'))) {
        return { text: quoted("Error: working_directory must be a relative path within the workspace (absolute paths, '~', and '..' are not allowed).") };
      }
      const command = args.command;
      // AF ShellExecuteTool wire 组装：working_directory → `cd '<wd>' && ` 前缀；整体 `sh -c '<cmd>'`
      // 包裹（单引号 → `'\''` 转义）——mock/execd 白名单按 sh 命中，长命令（sleep 20）保持真实时长
      const quoteSh = (v) => `'${String(v).replaceAll("'", `'\''`)}'`;
      const wdPart = wd != null && String(wd).trim() !== '' ? `cd ${quoteSh(wd)} && ` : '';
      const effective = `${wdPart}${command}`;
      const wire = `sh -c ${quoteSh(effective)}`;
      // 未显式传 timeout 时放宽到 240s（对位 AF OpenSandbox.doExec：长命令 sleep 70/140 不应被 30s 截断）
      const hasExplicitTimeout = args.timeout != null && Number.isFinite(Number(args.timeout)) && Number(args.timeout) > 0;
      const timeoutMs = hasExplicitTimeout ? Number(args.timeout) * 1000 + 5000 : 240_000;
      const result = await io.execCommand({
        baseUrl: client.baseUrl, apiKey: client.apiKey, sandboxId: sandboxIdOf(),
        command: wire, execdPort: client.execdPort, timeoutMs,
      });
      // AF 线形态：结果文本 JSON 引号包裹（`"Exit code: 0\n\nhello-e2a"`，夹具实录同款）
      return { text: quoted(executeResultText(result)) };
    },
  });

  const read_file = defineTool({
    name: 'read_file',
    description: 'Read a file from the workspace. Prefer this over shell commands (e.g. cat).',
    parameters: jsonSchemaToParamSpec({
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workspace-relative file path' },
        offset: { type: 'number', description: '1-based line number to start reading from' },
        limit: { type: 'number', description: 'Number of lines to read' },
      },
      required: ['path'],
    }),
    output: textOutput,
    async execute(args) {
      const p = sandboxPath(args.path);
      if (!p.ok) return { text: p.text };
      const content = await readContainerText(p.path);
      if (content == null) return { text: `Error: File not found: ${args.path}` };
      const lines = content.split('\n');
      const start = Math.max(1, Number(args.offset) || 1) - 1;
      const count = args.limit == null ? lines.length : Math.max(0, Number(args.limit) || 0);
      return { text: quoted(lines.slice(start, start + count).join('\n')) };
    },
  });

  const write_file = defineTool({
    name: 'write_file',
    description: 'Write a file to the workspace. The file must not already exist.',
    parameters: jsonSchemaToParamSpec({
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workspace-relative file path' },
        content: { type: 'string', description: 'Complete file content' },
      },
      required: ['path', 'content'],
    }),
    output: textOutput,
    async execute(args) {
      const p = sandboxPath(args.path);
      if (!p.ok) return { text: p.text };
      const info = await io.fileInfo({ baseUrl: client.baseUrl, apiKey: client.apiKey, sandboxId: sandboxIdOf(), paths: [p.path], execdPort: client.execdPort });
      if (p.path in info) {
        return { text: quoted(`Error: Cannot write to ${args.path} because it already exists. Read and then make an edit, or write to a new path.`) };
      }
      await writeContainerBytes(p.path, args.content);
      return { text: quoted(`Written to ${args.path}`) };
    },
  });

  const edit_file = defineTool({
    name: 'edit_file',
    description: 'Edit a file in the workspace by replacing a unique string.',
    parameters: jsonSchemaToParamSpec({
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workspace-relative file path' },
        old_string: { type: 'string', description: 'Exact text to replace' },
        new_string: { type: 'string', description: 'Replacement text' },
        replace_all: { type: 'boolean', description: 'Replace every occurrence' },
      },
      required: ['path', 'old_string', 'new_string'],
    }),
    output: textOutput,
    async execute(args) {
      const p = sandboxPath(args.path);
      if (!p.ok) return { text: p.text };
      const source = await readContainerText(p.path);
      if (source == null) return { text: `Error: File not found: ${args.path}` };
      const needle = String(args.old_string ?? '');
      if (!needle) return { text: 'Error: old_string must not be empty' };
      const count = source.split(needle).length - 1;
      if (count === 0) return { text: quoted(`Error: old_string not found in ${args.path}`) };
      if (count > 1 && !args.replace_all) {
        return { text: quoted(`Error: old_string matches ${count} locations in ${args.path}; add more context to make it unique or set replace_all=true.`) };
      }
      const updated = args.replace_all
        ? source.replaceAll(needle, String(args.new_string ?? ''))
        : source.replace(needle, () => String(args.new_string ?? ''));
      await writeContainerBytes(p.path, updated);
      return { text: quoted(`Edited ${args.path}`) };
    },
  });

  return [execute, read_file, write_file, edit_file];
}
