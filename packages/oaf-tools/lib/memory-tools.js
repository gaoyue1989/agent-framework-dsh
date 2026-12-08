/**
 * 文件记忆工具——AF 所用 SDK（harness 2.0.4）的 MemorySearchTool / MemoryGetTool / MemorySaveTool 逐条对位。
 *
 * 记忆目录按会话键隔离：AF 走的是 SDK 的用户隔离档（IsolationScope.USER，命名空间
 * `agents/{agentName}/users/{PathSafe(ctx.userId)}`），而 /threads/chat 经 Channel 网关后 SDK 的 ctx.userId
 * 就是前端会话键（AF SessionKeyResolver 注：网关把 sessionId 换成 gw-hash、会话键落在 userId）——
 * 钉版实例的存储里即 `users/<sid>/memory/YYYY-MM-DD.md`。目录解析见 memoryDirOf；
 * 抽取落盘（MemoryFlushManager）在 oaf-server 的 memory-flush.js，与这里共用同一目录。
 * - memory_search：MEMORY.md 在前、memory/*.md 其后，逐行做大小写不敏感的**字面**匹配，
 *   命中行 `Source: <相对路径>#<行号>: <行>`；
 * - memory_get：按行号区间（1 基、闭区间）取文件，每行 `<行号>|<行>`，以换行收尾；
 * - memory_save：MEMORY.md 与当天流水各**追加**一份（流水条目带 `## Memory Save — <时间>` 标题），
 *   回执按条目数单复数（`Saved N memory|memories to MEMORY.md`）。
 *
 * 回执里的引号来自 AF 的 Toolkit（字符串结果整体 JSON 引号化）；`Error:` 开头的是错误（不引号化）。
 *
 * @module memory-tools
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { isJavaBlank, pathSafe } from '@oaf/oaf-contract/identity';
import { localDate, toInstantString } from '@oaf/oaf-contract/time';

export const MEMORY_FILE = 'MEMORY.md';
export const MEMORY_DIR = 'memory';

const quoted = (text) => JSON.stringify(text);

/**
 * 会话记忆目录：命名空间同 AF（`agents/{agentName}/users/{PathSafe(键)}`，键 = 会话键），空键为 unknown。
 * 纯函数，不建目录。
 * @param {string} root 记忆根目录
 * @param {string} agentName agent 名（目录段，PathSafe）
 * @param {string} key 会话键（/threads/chat 的 sessionId）
 */
export function memoryDirOf(root, agentName, key) {
  // PathSafe 不处理 `/`（AF 里是 KV 命名空间段，不是文件路径）：落到文件系统前一并抹平，防穿越 / 多出目录层
  const segment = (value) => pathSafe(String(value ?? '').trim()).replaceAll('/', '_');
  return path.join(root, 'agents', segment(agentName), 'users', segment(key));
}

/** Java `int` 形参的取值：缺省 / 非数 → 0，否则取整。 */
const javaInt = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
};

/** WorkspaceManager.appendUtf8WorkspaceRelative：读旧内容（没有则空串）后整文件重写为「旧 + 新」。 */
function appendUtf8(memoryDir, rel, text) {
  if (!text) return;
  const file = path.join(memoryDir, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  appendFileSync(file, text, 'utf8');
}

/** 记忆文件的相对路径清单（WorkspaceManager.listMemoryFilePaths）：MEMORY.md 在前，其后 memory/*.md。 */
export function listMemoryFilePaths(memoryDir) {
  const out = [];
  if (existsSync(path.join(memoryDir, MEMORY_FILE))) out.push(MEMORY_FILE);
  const dir = path.join(memoryDir, MEMORY_DIR);
  if (existsSync(dir)) {
    for (const name of readdirSync(dir).sort()) if (name.endsWith('.md')) out.push(`${MEMORY_DIR}/${name}`);
  }
  return out;
}

/** memory_save：两处各追加一份；回执按条目数单复数。 */
export function memorySave(memoryDir, { content } = {}, now = new Date()) {
  if (isJavaBlank(content)) return { text: 'Error: content is required', error: true };
  const body = String(content).trim();
  appendUtf8(memoryDir, MEMORY_FILE, `\n${body}\n`);
  appendUtf8(memoryDir, `${MEMORY_DIR}/${localDate(now)}.md`, `\n## Memory Save — ${toInstantString(now)}\n${body}\n`);
  let bullets = 0;
  for (const line of body.split(/\r\n|\r|\n/)) {
    if (line.replace(/^\s+/, '').startsWith('-')) bullets += 1;
  }
  if (bullets === 0) bullets = 1;
  return { text: quoted(`Saved ${bullets} memor${bullets === 1 ? 'y' : 'ies'} to ${MEMORY_FILE}`) };
}

/** memory_get：按行号区间取文件；文件不存在 / 空白 → file not found。 */
export function memoryGet(memoryDir, { path: file, startLine, endLine } = {}) {
  const rel = String(file ?? '');
  if (isJavaBlank(rel)) return { text: 'Error: path is required', error: true };
  const root = path.resolve(memoryDir);
  // Path.startsWith 是按路径段的：/ws/abc 不以 /ws/ab 开头
  const inside = (candidate) => {
    const target = path.resolve(root, candidate);
    return target === root || target.startsWith(root + path.sep) ? target : null;
  };
  if (!inside(rel)) return { text: 'Error: path traversal not allowed', error: true };
  let text = null;
  // 托管文件读取会先归一相对路径（去首尾空白）再校验；读不到按空串处理
  const managed = inside(rel.trim());
  if (managed) {
    try {
      text = readFileSync(managed, 'utf8');
    } catch { /* 不存在或是目录：按 SDK 口径回 file not found */ }
  }
  if (text == null || isJavaBlank(text)) return { text: `Error: file not found: ${rel}`, error: true };
  const lines = text.split('\n');
  const start = Math.max(0, javaInt(startLine) - 1);
  const end = Math.min(lines.length, javaInt(endLine));
  if (start >= lines.length) return { text: `Error: startLine ${javaInt(startLine)} exceeds file length ${lines.length}`, error: true };
  let out = '';
  for (let i = start; i < end; i += 1) out += `${i + 1}|${lines[i]}\n`;
  return { text: quoted(out) };
}

/** memory_search：逐行大小写不敏感的字面匹配（Pattern.quote + CASE_INSENSITIVE）。 */
export function memorySearch(memoryDir, { query } = {}) {
  if (isJavaBlank(query)) return { text: quoted('No query provided') };
  const pattern = new RegExp(String(query).replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'), 'i');
  const hits = [];
  for (const rel of listMemoryFilePaths(memoryDir)) {
    let text;
    try {
      text = readFileSync(path.join(memoryDir, rel), 'utf8');
    } catch { continue; }
    if (text === '') continue;
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      if (pattern.test(lines[i])) hits.push(`Source: ${rel}#${i + 1}: ${lines[i]}`);
    }
  }
  if (hits.length === 0) return { text: quoted(`No matching memories found for: ${query}`) };
  return { text: quoted(`Found ${hits.length} matches:\n\n${hits.join('\n')}`) };
}
