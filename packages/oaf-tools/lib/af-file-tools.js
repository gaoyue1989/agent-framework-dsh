/**
 * AF SDK 内置文件工具的执行实现（纯函数 + 可注入的 fs 适配器，无 dsh 依赖）：read_file / write_file /
 * edit_file / list_files / glob_files / grep_files。路径口径与 AF 一致——相对路径以会话工作区为根，
 * 工作区外的路径拒绝。沙箱模式（后续阶段）把 fs 适配器换成沙箱内实现即可，结果文本不变。
 *
 * 结果文本取自 AF 实录（e2e/af/golden/llm-wire.json 的 tool-read / tool-write 场景）：
 * - write_file 成功 `Written to {path}`；已存在时不覆盖，回 `Error: Cannot write to {path} because it
 *   already exists. Read and then make an edit, or write to a new path.`（仍是成功态结果）；
 * - list_files 每行 `[FILE] {相对路径} ({size} bytes)`；
 * - read_file 回文件原文。
 * 其余格式（glob/grep/edit、读不存在的文件）AF 侧未留录制件，按同风格实现，待差分录制后校正。
 *
 * @module af-file-tools
 */
import * as nodeFs from 'node:fs';
import path from 'node:path';

/** AF 的缺省上限（录制件里的工具描述口径）。 */
export const GLOB_DEFAULT_LIMIT = 200;
export const GREP_DEFAULT_LIMIT = 100;
/** grep 跳过的二进制判定：首块里出现 NUL。 */
const BINARY_SNIFF_BYTES = 8000;
const SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__']);

const quoted = (text) => JSON.stringify(text);

/** 本机 fs 适配器（沙箱阶段替换）。 */
export const localFs = {
  sep: path.sep,
  isDirectory: (p) => nodeFs.statSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false,
  stat: (p) => nodeFs.statSync(p, { throwIfNoEntry: false }),
  readdir: (p) => nodeFs.readdirSync(p, { withFileTypes: true }).map((e) => ({ name: e.name, directory: e.isDirectory() })),
  readFile: (p) => nodeFs.readFileSync(p),
  writeFile: (p, bytes) => nodeFs.writeFileSync(p, bytes),
  mkdirp: (p) => nodeFs.mkdirSync(p, { recursive: true }),
};

/**
 * 路径解析：相对路径以工作区为根；拒绝逃出工作区的 `..`。返回绝对路径，或抛 Error（文案带原路径）。
 */
export function resolveInWorkspace(workspace, requested) {
  const raw = String(requested ?? '');
  if (!raw) throw new Error('path is required');
  const abs = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(workspace, raw);
  const root = path.resolve(workspace);
  if (abs !== root && !abs.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`)) {
    throw new Error(`Path escapes workspace: ${raw}`);
  }
  return abs;
}

const kindOf = (fs, abs) => fs.stat(abs);

export function readFile(fs, workspace, { path: file, offset, limit }) {
  let abs;
  try {
    abs = resolveInWorkspace(workspace, file);
  } catch (err) {
    return { text: `Error: ${err.message}`, error: true };
  }
  const st = kindOf(fs, abs);
  if (!st || st.isDirectory()) return { text: `Error: File not found: ${file}`, error: true };
  const lines = fs.readFile(abs).toString('utf8').split('\n');
  // offset / limit 均 1 基；缺省读全文
  const start = Math.max(1, Number(offset) || 1) - 1;
  const count = limit == null ? lines.length : Math.max(0, Number(limit) || 0);
  const slice = lines.slice(start, start + count);
  return { text: quoted(slice.join('\n')) };
}

export function writeFile(fs, workspace, { path: file, content }) {
  let abs;
  try {
    abs = resolveInWorkspace(workspace, file);
  } catch (err) {
    return { text: `Error: ${err.message}`, error: true };
  }
  if (kindOf(fs, abs)) {
    return { text: quoted(`Error: Cannot write to ${file} because it already exists. Read and then make an edit, or write to a new path.`) };
  }
  try {
    const parent = path.dirname(abs);
    if (!kindOf(fs, parent)) fs.mkdirp(parent);
    fs.writeFile(abs, String(content ?? ''));
  } catch (err) {
    return { text: `Error: ${err.message}`, error: true };
  }
  return { text: quoted(`Written to ${file}`) };
}

export function editFile(fs, workspace, { path: file, old_string: oldString, new_string: newString, replace_all: replaceAll }) {
  let abs;
  try {
    abs = resolveInWorkspace(workspace, file);
  } catch (err) {
    return { text: `Error: ${err.message}`, error: true };
  }
  const st = kindOf(fs, abs);
  if (!st || st.isDirectory()) return { text: `Error: File not found: ${file}`, error: true };
  const source = fs.readFile(abs).toString('utf8');
  const needle = String(oldString ?? '');
  if (!needle) return { text: 'Error: old_string must not be empty', error: true };
  const count = source.split(needle).length - 1;
  if (count === 0) return { text: quoted(`Error: old_string not found in ${file}`) };
  if (count > 1 && !replaceAll) return { text: quoted(`Error: old_string matches ${count} locations in ${file}; add more context to make it unique or set replace_all=true.`) };
  const updated = replaceAll ? source.replaceAll(needle, String(newString ?? '')) : source.replace(needle, () => String(newString ?? ''));
  fs.writeFile(abs, updated);
  return { text: quoted(`Edited ${file}`) };
}

/** 工作区相对路径（目录以 / 结尾）。 */
function relativeDisplay(workspace, abs, directory) {
  const rel = path.relative(path.resolve(workspace), abs).split(path.sep).join('/');
  return directory ? `${rel}/` : rel;
}

export function listFiles(fs, workspace, { path: dir = '.' }) {
  let abs;
  try {
    abs = resolveInWorkspace(workspace, dir);
  } catch (err) {
    return { text: `Error: ${err.message}`, error: true };
  }
  const st = kindOf(fs, abs);
  if (!st) return { text: `Error: Path not found: ${dir}`, error: true };
  if (!st.isDirectory()) return { text: `Error: Not a directory: ${dir}`, error: true };
  const lines = fs.readdir(abs)
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((entry) => (entry.directory
      ? `[DIR] ${relativeDisplay(workspace, path.join(abs, entry.name), true)}`
      : `[FILE] ${relativeDisplay(workspace, path.join(abs, entry.name))} (${kindOf(fs, path.join(abs, entry.name))?.size ?? 0} bytes)`));
  return { text: quoted(lines.join('\n')) };
}

/** glob → 正则：`**` 跨目录、`*` 段内、`?` 单字符、`[...]` 字符类、`{a,b}` 分支。 */
export function globToRegExp(pattern) {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        // `**/` 可匹配零层目录；裸 `**` 匹配任意路径
        if (pattern[i + 2] === '/') { re += '(?:[^/]+/)*'; i += 2; } else { re += '.*'; i += 1; }
      } else re += '[^/]*';
    } else if (ch === '?') re += '[^/]';
    else if (ch === '{') {
      const end = pattern.indexOf('}', i);
      if (end < 0) re += '\\{';
      else { re += `(?:${pattern.slice(i + 1, end).split(',').map(globToRegExp).join('|')})`; i = end; }
    } else if (ch === '[') {
      const end = pattern.indexOf(']', i + 1);
      re += end < 0 ? '\\[' : pattern.slice(i, end + 1);
      if (end >= 0) i = end;
    } else re += ch.replace(/[.+^$()|\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

function walk(fs, dir, workspace, out, depth = 0) {
  if (depth > 64) return;
  let entries;
  try {
    entries = fs.readdir(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const abs = path.join(dir, entry.name);
    if (entry.directory) {
      out.push({ path: relativeDisplay(workspace, abs, true), directory: true });
      walk(fs, abs, workspace, out, depth + 1);
    } else {
      out.push({ path: relativeDisplay(workspace, abs), directory: false, abs });
    }
  }
}

export function globFiles(fs, workspace, { pattern, path: dir = '.', limit }) {
  const raw = String(pattern ?? '');
  if (!raw) return { text: 'Error: pattern is required', error: true };
  let root;
  try {
    root = resolveInWorkspace(workspace, dir);
  } catch (err) {
    return { text: `Error: ${err.message}`, error: true };
  }
  const st = kindOf(fs, root);
  if (!st || !st.isDirectory()) return { text: `Error: Path not found: ${dir}`, error: true };
  // 不含分隔符的 pattern 匹配任意深度的文件名（basename）
  const re = globToRegExp(raw);
  const all = [];
  walk(fs, root, workspace, all);
  const relRoot = dir === '.' ? '' : `${relativeDisplay(workspace, root).replace(/\/$/, '')}/`;
  const hits = all
    .filter((e) => !e.directory)
    .map((e) => e.path.slice(relRoot.length))
    .filter((p) => (raw.includes('/') ? re.test(p) : re.test(p.slice(p.lastIndexOf('/') + 1))))
    .sort();
  const max = limit == null ? GLOB_DEFAULT_LIMIT : Math.max(0, Number(limit) || 0);
  const shown = hits.slice(0, max).map((p) => `[FILE] ${relRoot}${p}`);
  return { text: quoted(shown.join('\n')) };
}

export function grepFiles(fs, workspace, { pattern, path: where = '.', glob, limit }) {
  const needle = String(pattern ?? '');
  if (!needle) return { text: 'Error: pattern is required', error: true };
  let root;
  try {
    root = resolveInWorkspace(workspace, where);
  } catch (err) {
    return { text: `Error: ${err.message}`, error: true };
  }
  const st = kindOf(fs, root);
  if (!st) return { text: `Error: Path not found: ${where}`, error: true };
  const all = [];
  if (st.isDirectory()) walk(fs, root, workspace, all);
  else all.push({ path: relativeDisplay(workspace, root), directory: false, abs: root });
  const filter = glob ? globToRegExp(String(glob)) : null;
  const relRoot = where === '.' ? '' : `${relativeDisplay(workspace, root).replace(/\/$/, '')}/`;
  const max = limit == null ? GREP_DEFAULT_LIMIT : Math.max(0, Number(limit) || 0);
  const lines = [];
  for (const entry of all) {
    if (lines.length >= max) break;
    if (entry.directory) continue;
    const rel = entry.path.slice(relRoot.length);
    if (filter && !filter.test(rel.includes('/') && !String(glob).includes('/') ? rel.slice(rel.lastIndexOf('/') + 1) : rel)) continue;
    let bytes;
    try {
      bytes = fs.readFile(entry.abs);
    } catch {
      continue;
    }
    if (bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) continue;
    const text = bytes.toString('utf8');
    if (!text.includes(needle)) continue;
    text.split('\n').forEach((line, i) => {
      if (lines.length < max && line.includes(needle)) lines.push(`${entry.path}:${i + 1}: ${line.trimEnd()}`);
    });
  }
  return { text: quoted(lines.join('\n')) };
}
