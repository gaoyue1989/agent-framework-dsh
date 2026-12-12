/**
 * Stage S5 上游增量纯逻辑与本地批处理：
 * - 每轮动态 systemPrompt 开关与长度校验（AF ChatStreamController + TurnSystemPromptMiddleware）
 * - POST /skills/batch 批量上传（AF SkillManageController.uploadBatch + SkillManageService.uploadSkillsBatch）
 * - Skill 临时文件/目录路由至 workspace/tmp（AF SkillManageService.getTempRootDir）
 *
 * @module skill-batch
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';

export const MAX_TURN_SYSTEM_PROMPT_LENGTH = 65536;
export const MAX_BATCH_FILES = 20;
export const MAX_SKILL_ZIP_BYTES = 20 * 1024 * 1024;
export const TEMP_ENTRY_PREFIXES = [
  'skill-batch-',
  'skill-upload-',
  's3-skill-rollback-',
  'skill-zip-check-',
  'user-skill-validate-',
];
export const DEFAULT_TEMP_MAX_AGE_MS = 2 * 3600_000;
const BUNDLES_DIR = '_bundles';
const MANIFEST_FILE = '_manifest.json';

/** 解析并校验每轮动态 systemPrompt（AF ChatStreamController + TurnSystemPromptMiddleware）。 */
export function resolveTurnSystemPrompt(raw, { enabled = false } = {}) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { ok: true, value: null, ignored: false };
  }
  if (!enabled) {
    return { ok: true, value: null, ignored: true };
  }
  if (raw.length > MAX_TURN_SYSTEM_PROMPT_LENGTH) {
    return {
      ok: false,
      error: `system_prompt_too_long: systemPrompt exceeds max length ${MAX_TURN_SYSTEM_PROMPT_LENGTH}`,
    };
  }
  return { ok: true, value: raw, ignored: false };
}

/** 保留的顶层 Skill 名称（AF S3SkillStore.isReservedTopLevel）。 */
export function isReservedSkillName(name) {
  if (name == null || name === '') return true;
  const s = String(name);
  return s.startsWith('.') || s === BUNDLES_DIR || s === MANIFEST_FILE;
}

/** Skill 解压/校验临时根目录：`{workspaceBaseDir}/tmp`（AF SkillManageService.getTempRootDir）。 */
export function skillTempRootDir(workspaceBaseDir) {
  const base = workspaceBaseDir || path.join(os.tmpdir(), 'oaf-dsh-workspaces');
  return path.join(base, 'tmp');
}

/**
 * 清理 tmpRoot 下超期的 Skill 临时文件/目录（AF SkillManageService.cleanupStaleTempEntries，commit 1950a9fb）。
 * 仅清理命中 TEMP_ENTRY_PREFIXES 的条目，返回删除数量。
 */
export function cleanupStaleSkillTempEntries(tmpRoot, maxAgeMs = DEFAULT_TEMP_MAX_AGE_MS, { now = Date.now(), log = console } = {}) {
  if (!tmpRoot) return 0;
  try {
    if (!fs.existsSync(tmpRoot) || !fs.statSync(tmpRoot).isDirectory()) return 0;
  } catch {
    return 0;
  }
  const effectiveMaxAge = maxAgeMs != null ? Number(maxAgeMs) : DEFAULT_TEMP_MAX_AGE_MS;
  const cutoffMs = now - effectiveMaxAge;
  let removed = 0;
  let names;
  try {
    names = fs.readdirSync(tmpRoot);
  } catch (err) {
    log?.warn?.(`Failed to scan temp root dir ${tmpRoot}: ${err?.message ?? err}`);
    return 0;
  }
  for (const name of names) {
    if (!TEMP_ENTRY_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
    const entryPath = path.join(tmpRoot, name);
    try {
      const stat = fs.lstatSync(entryPath);
      if (stat.mtimeMs < cutoffMs) {
        fs.rmSync(entryPath, { recursive: true, force: true });
        removed += 1;
      }
    } catch (err) {
      log?.debug?.(`Failed to clean stale temp entry ${entryPath}: ${err?.message ?? err}`);
    }
  }
  if (removed > 0) {
    log?.info?.(`Cleaned ${removed} stale temp entries under ${tmpRoot}`);
  }
  return removed;
}

/** 从 multipart/form-data 请求体解析所有文件 part（支持多同名字段如 `files`）。 */
export function parseMultipartFiles(contentType, body, fieldName = 'files') {
  const ct = String(contentType ?? '');
  if (!ct.includes('multipart/form-data')) return null;
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(ct);
  if (!m) return null;
  const boundary = Buffer.from(`--${(m[1] ?? m[2]).trim()}`);
  const files = [];
  let pos = body.indexOf(boundary);
  while (pos >= 0) {
    const next = body.indexOf(boundary, pos + boundary.length);
    if (next < 0) break;
    const part = body.subarray(pos + boundary.length, next);
    const headerEnd = part.indexOf(Buffer.from('\r\n\r\n'));
    if (headerEnd >= 0) {
      const headers = part.subarray(0, headerEnd).toString('utf8');
      const data = part.subarray(headerEnd + 4, Math.max(headerEnd + 4, part.length - 2));
      const nameMatch = /name="([^"]*)"/.exec(headers);
      const fileMatch = /filename="([^"]*)"/.exec(headers);
      if (fileMatch && (!fieldName || nameMatch?.[1] === fieldName)) {
        let fileName = fileMatch[1];
        try { fileName = decodeURIComponent(fileName); } catch { /* keep raw */ }
        files.push({ fileName, bytes: data, size: data.length });
      }
    }
    pos = next;
  }
  return files;
}

/** 纯 JS 解压 zip Buffer 到目标目录（支持 Stored=0 / Deflate=8，带 zip-slip 与路径安全防护）。 */
export function extractZipToDir(buf, targetDir) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw new Error('无效的 zip 压缩包');
  }
  // 定位 EOCD (0x06054b50)
  const minPos = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minPos; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('无效的 zip 压缩包（缺少 EOCD）');
  }
  const cdCount = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const absRoot = path.resolve(targetDir);
  let ptr = cdOffset;

  for (let i = 0; i < cdCount; i += 1) {
    if (ptr + 46 > buf.length || buf.readUInt32LE(ptr) !== 0x02014b50) {
      throw new Error('损坏的 zip 中央目录');
    }
    const method = buf.readUInt16LE(ptr + 10);
    const compSize = buf.readUInt32LE(ptr + 20);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localHeaderOffset = buf.readUInt32LE(ptr + 42);
    const rawName = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    ptr += 46 + nameLen + extraLen + commentLen;

    const normalized = rawName.replaceAll('\\', '/');
    if (normalized === '' || normalized.startsWith('/') || normalized.split('/').includes('..')) {
      throw new Error(`非法的 zip 条目路径: ${rawName}`);
    }
    const dest = path.resolve(absRoot, normalized);
    if (dest !== absRoot && !dest.startsWith(`${absRoot}${path.sep}`)) {
      throw new Error(`zip 路径穿越: ${rawName}`);
    }
    if (normalized.endsWith('/')) {
      fs.mkdirSync(dest, { recursive: true });
      continue;
    }
    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error('损坏的 zip 本地文件头');
    }
    const lNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    const compBytes = buf.subarray(dataStart, dataStart + compSize);
    let content;
    if (method === 0) {
      content = compBytes;
    } else if (method === 8) {
      content = inflateRawSync(compBytes);
    } else {
      throw new Error(`不支持的 zip 压缩方法: ${method}`);
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
  }
}

/** 定位解压后的 skillRoot 与 SKILL.md（支持根级 SKILL.md 或单顶层目录包裹）。 */
function locateSkillRoot(dir) {
  const direct = path.join(dir, 'SKILL.md');
  if (fs.existsSync(direct) && fs.statSync(direct).isFile()) {
    return { skillRoot: dir, skillMd: direct };
  }
  const entries = fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => !e.name.startsWith('.') && e.name !== '__MACOSX');
  if (entries.length === 1 && entries[0].isDirectory()) {
    const subRoot = path.join(dir, entries[0].name);
    const subMd = path.join(subRoot, 'SKILL.md');
    if (fs.existsSync(subMd) && fs.statSync(subMd).isFile()) {
      return { skillRoot: subRoot, skillMd: subMd };
    }
  }
  return null;
}

function sanitizeSkillName(raw) {
  const s = String(raw ?? '').trim().replaceAll('/', '_').replaceAll('\\', '_').replaceAll('..', '');
  return s.replace(/^\.+/, '').trim();
}

function isShellSafeSegment(name) {
  return !/[\\/\0\r\n;|&$`<>]/.test(String(name ?? '')) && !String(name ?? '').includes('..');
}

function stripZipExt(fileName) {
  return String(fileName ?? '').replace(/\.zip$/i, '');
}

function extractFrontmatterName(content) {
  const text = String(content ?? '').replace(/^\uFEFF/, '');
  if (!text.startsWith('---')) return '';
  const end = text.indexOf('\n---', 3);
  if (end < 0) return '';
  const head = text.slice(3, end);
  const m = /^name:\s*(.*)$/m.exec(head);
  if (!m) return '';
  let val = m[1].trim();
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
    val = val.slice(1, -1).trim();
  }
  return val;
}

function canonicalSkillName(dirPath) {
  const mdPath = path.join(dirPath, 'SKILL.md');
  try {
    if (fs.existsSync(mdPath) && fs.statSync(mdPath).isFile()) {
      const fmName = extractFrontmatterName(fs.readFileSync(mdPath, 'utf8'));
      if (fmName) return fmName;
    }
  } catch { /* fallback to basename */ }
  return path.basename(dirPath);
}

/**
 * 原子批量上传 Skill zip 包（AF SkillManageController.uploadBatch + SkillManageService.uploadSkillsBatch）。
 * @returns {{ok:true, names:string[], count:number, revision:number} | {ok:false, status:number, error:string, message:string}}
 */
export function processSkillBatchUpload(files, { skillsDir, readOnly = false, tmpRoot } = {}) {
  if (readOnly) {
    return { ok: false, status: 403, error: 'read_only', message: '当前技能目录为只读挂载，不支持上传系统技能' };
  }
  if (!Array.isArray(files) || files.length === 0) {
    return { ok: false, status: 400, error: 'no_file', message: '请至少选择一个 zip 文件' };
  }
  if (files.length > MAX_BATCH_FILES) {
    return { ok: false, status: 400, error: 'too_many_files', message: `单次批量上传最多支持 ${MAX_BATCH_FILES} 个 Skill 包` };
  }
  for (const file of files) {
    const size = file?.size ?? file?.bytes?.length ?? 0;
    if (!file || !file.bytes || size === 0) {
      return { ok: false, status: 400, error: 'no_file', message: '存在空的上传文件' };
    }
    const fileName = String(file.fileName ?? '');
    if (!fileName.toLowerCase().endsWith('.zip')) {
      return { ok: false, status: 400, error: 'invalid_format', message: '仅支持 .zip 格式的 Skill 包' };
    }
    if (size > MAX_SKILL_ZIP_BYTES) {
      return { ok: false, status: 413, error: 'file_too_large', message: '文件大小超过 20MB 限制' };
    }
  }

  const effectiveTmpRoot = tmpRoot || skillTempRootDir();
  fs.mkdirSync(effectiveTmpRoot, { recursive: true });
  const tmpDirs = [];
  const entries = [];
  const seenNames = new Set();

  try {
    const existingDirs = (skillsDir && fs.existsSync(skillsDir) && fs.statSync(skillsDir).isDirectory())
      ? fs.readdirSync(skillsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
        .map((d) => ({
          dirName: d.name,
          fullPath: path.resolve(skillsDir, d.name),
          canonical: canonicalSkillName(path.join(skillsDir, d.name)),
        }))
      : [];

    for (const file of files) {
      const tmpDir = fs.mkdtempSync(path.join(effectiveTmpRoot, 'skill-batch-'));
      tmpDirs.push(tmpDir);
      extractZipToDir(file.bytes, tmpDir);
      const located = locateSkillRoot(tmpDir);
      if (!located) {
        return { ok: false, status: 400, error: 'upload_failed', message: `Zip 包 '${file.fileName}' 中未找到 SKILL.md 文件` };
      }
      const mdText = fs.readFileSync(located.skillMd, 'utf8');
      const frontmatterName = extractFrontmatterName(mdText);
      if (frontmatterName && !isShellSafeSegment(frontmatterName)) {
        return { ok: false, status: 400, error: 'upload_failed', message: `SKILL.md frontmatter name '${frontmatterName}' 包含不支持的字符` };
      }
      let skillName = frontmatterName;
      if (!skillName) {
        skillName = located.skillRoot !== tmpDir
          ? path.basename(located.skillRoot)
          : stripZipExt(file.fileName);
      }
      skillName = sanitizeSkillName(skillName);
      if (!skillName) {
        return { ok: false, status: 400, error: 'upload_failed', message: `无效的 Skill 名称: ${file.fileName}` };
      }
      if (isReservedSkillName(skillName)) {
        return { ok: false, status: 400, error: 'upload_failed', message: `保留的 Skill 名称不可使用: ${skillName}` };
      }
      if (seenNames.has(skillName)) {
        return { ok: false, status: 400, error: 'upload_failed', message: `批量上传包含重复的 Skill 名称: ${skillName}` };
      }
      seenNames.add(skillName);
      const targetFull = skillsDir ? path.resolve(skillsDir, skillName) : '';
      const dirsToReplace = [];
      for (const existing of existingDirs) {
        if (existing.canonical === skillName || existing.fullPath === targetFull) {
          dirsToReplace.push(existing.dirName);
        }
      }
      entries.push({ canonicalName: skillName, skillName, skillRoot: located.skillRoot, dirsToReplace });
    }

    for (const entry of entries) {
      for (const dirName of entry.dirsToReplace) {
        if (entry.canonicalName !== dirName && seenNames.has(dirName)) {
          return {
            ok: false,
            status: 400,
            error: 'upload_failed',
            message: `批量上传存在目录替换冲突: Skill '${entry.canonicalName}' 需要替换目录 '${dirName}'，与同批次中的 Skill 冲突`,
          };
        }
      }
    }

    fs.mkdirSync(skillsDir, { recursive: true });
    for (const entry of entries) {
      for (const dirName of entry.dirsToReplace) {
        fs.rmSync(path.join(skillsDir, dirName), { recursive: true, force: true });
      }
      const targetDir = path.join(skillsDir, entry.skillName);
      fs.rmSync(targetDir, { recursive: true, force: true });
      fs.cpSync(entry.skillRoot, targetDir, { recursive: true });
    }
    const names = [...seenNames];
    return { ok: true, names, count: names.length, revision: 0 };
  } catch (err) {
    return { ok: false, status: 400, error: 'upload_failed', message: err?.message ?? String(err) };
  } finally {
    for (const d of tmpDirs) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }
}
