/**
 * 技能体系的数据与纯函数层——AF `service/UserSkillService`（L4 个人技能，接口级兼容：
 * dsh 用独立 user_skill 表替代 agent_fs KV）+ `service/SkillInjectionService`
 * （/Skill 引用解析 / 注入 / history 剥离）的对位。
 *
 * @module user-skills
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';

/** 注入区块起始标记（与 strip 共用常量，剥离不漂移；AF SKILL_SECTION_MARKER）。 */
export const SKILL_SECTION_MARKER = '\n\n---\n## Referenced Skills\n';

/** L2 包内技能禁用状态文件名（AF SkillManageService.STATES_FILE）。 */
export const SKILL_STATES_FILE = '.skill-states.json';

const isJavaBlank = (v) => v == null || String(v).trim() === '';

/**
 * 解析查询参数 ?skills=a,b（AF ToolController.parseSkillNames 对位）：
 * 缺省/空白返回 null（不限制）；非空返回去空白去重的 Set<string>。
 * @param {string | null | undefined} raw
 * @returns {Set<string> | null}
 */
export function parseSkillsQueryParam(raw) {
  if (raw == null || isJavaBlank(raw)) return null;
  const names = new Set();
  for (const part of String(raw).split(',')) {
    const trimmed = part.trim();
    if (trimmed !== '') names.add(trimmed);
  }
  return names.size > 0 ? names : null;
}

/**
 * 归一会话级技能白名单（/threads/chat、AG-UI、A2A metadata.skills 同口径）：
 * - null / undefined → null（不限制）
 * - []（显式空数组）→ 空 Set（禁止全部技能）
 * - string[] → 去空白非空 Set
 * - string → 空白返回 null，否则按逗号拆分
 * @param {string[] | string | null | undefined} skills
 * @returns {Set<string> | null}
 */
export function normalizeSkillWhitelist(skills) {
  if (skills == null) return null;
  if (Array.isArray(skills)) {
    const names = new Set();
    for (const item of skills) {
      const trimmed = String(item ?? '').trim();
      if (trimmed !== '') names.add(trimmed);
    }
    return names;
  }
  return parseSkillsQueryParam(skills);
}

/**
 * 按本轮技能白名单裁剪可用技能名集合（null/undefined = 原样返回；[] = 空集）。
 * @param {Iterable<string>} enabledNames
 * @param {string[] | string | null | undefined} skills
 * @returns {Set<string>}
 */
export function filterSkillNamesByWhitelist(enabledNames, skills) {
  const base = enabledNames instanceof Set ? enabledNames : new Set(enabledNames);
  const allow = normalizeSkillWhitelist(skills);
  if (allow == null) return base;
  const out = new Set();
  for (const name of base) {
    if (allow.has(name)) out.add(name);
  }
  return out;
}

/** 控制字符（0x00-0x1F 与 0x7F）检测。 */
function hasControlChar(value) {
  for (const ch of String(value)) {
    const code = ch.codePointAt(0);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** AF PathSafe.sanitize 的对位（identity.js），此处避免循环依赖直接内联同口径。 */
const pathSafe = (key) => {
  if (key == null || isJavaBlank(key)) return 'unknown';
  let s = String(key).replace(/[^A-Za-z0-9._~-]/g, '_');
  s = s.replaceAll('..', '_');
  s = s.replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '');
  if (s === '' || /^_+$/.test(s)) return 'unknown';
  return s.length > 128 ? s.slice(0, 128) : s;
};

/** 技能名合法性：禁 .. / \ 与 . / _ 开头、控制字符，≤ 128（AF isValidSkillName）。 */
export function isValidSkillName(name) {
  if (name == null || isJavaBlank(name) || String(name).length > 128 || String(name).startsWith('_')) return false;
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(String(name)) && !String(name).includes('..');
}

/** 删除名合法性（AF isDeletableSkillName）。 */
export function isDeletableSkillName(name) {
  if (name == null || isJavaBlank(name) || String(name).length > 128
    || String(name).startsWith('_') || String(name).startsWith('.') || String(name).includes('..')) return false;
  return !hasControlChar(name) && !/[\\/]/.test(String(name));
}

/** 用户标识合法性：sanitize 幂等、禁穿越与控制字符、≤ 128（AF isValidUserId）。 */
export function isValidUserId(userId) {
  if (userId == null || isJavaBlank(userId) || String(userId).length > 128 || hasControlChar(userId)) return false;
  const text = String(userId);
  if (text.includes('..') || text.includes('/') || text.includes('\\') || text.startsWith('.')) return false;
  return text === pathSafe(text);
}

/** 技能内相对文件路径合法性：允许子目录，逐段禁 .. / . / _ 开头与控制字符（AF isValidSkillFilePath）。 */
export function isValidSkillFilePath(relPath) {
  if (relPath == null || isJavaBlank(relPath) || String(relPath).length > 256 || hasControlChar(relPath)
    || String(relPath).startsWith('/')) return false;
  return String(relPath).split('/').every((seg) => seg !== '' && !seg.startsWith('.') && !seg.startsWith('_'));
}

const isAsciiIdentChar = (ch) => (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch === '_' || ch === '-';

/** /SkillName 触发符：前一个字符不得是词字符 / 冒号 / 点 / 斜杠（AF SLASH_TRIGGER）。 */
const SLASH_TRIGGER = /(?<![\w:/.])\//g;

/** 右边界：名字末段是 ASCII 词字符时，后继不得是词字符 / 点 / 斜杠（AF hasValidRightBoundary）。 */
function hasValidRightBoundary(message, name, end) {
  if (end >= message.length || name === '') return true;
  const last = name.charAt(name.length - 1);
  if (!isAsciiIdentChar(last)) return true;
  const next = message.charAt(end);
  return !isAsciiIdentChar(next) && next !== '.' && next !== '/';
}

/**
 * 扫描消息中的 /SkillName（已知名最长前缀优先；命中即消费到名字尾）。
 * @returns {Array<{start: number, end: number, name: string}>} 仅 enabledNames 中的提及（按出现序）
 */
export function findSkillMentions(message, enabledNames, allKnownNames = null) {
  const candidates = new Set(enabledNames);
  if (allKnownNames != null) for (const n of allKnownNames) candidates.add(n);
  const ordered = [...candidates].sort((a, b) => (b.length - a.length) || (a < b ? -1 : 1));
  const mentions = [];
  let consumedTo = -1;
  const matcher = String(message).matchAll(SLASH_TRIGGER);
  for (const m of matcher) {
    if (m.index < consumedTo) continue;
    const nameStart = m.index + 1;
    for (const name of ordered) {
      const end = nameStart + name.length;
      if (message.startsWith(name, nameStart) && hasValidRightBoundary(message, name, end)) {
        consumedTo = end;
        if (enabledNames.has(name)) mentions.push({ start: m.index, end, name });
        break;
      }
    }
  }
  return mentions;
}

/** /Name → [/Skill:Name]（AF replaceSkillMentions）。 */
export function replaceSkillMentions(message, mentions) {
  let out = '';
  let cursor = 0;
  for (const mention of mentions) {
    out += message.slice(cursor, mention.start) + `[/Skill:${mention.name}]`;
    cursor = mention.end;
  }
  return out + message.slice(cursor);
}

/**
 * 解析消息中的 /Skill 引用（预览用）：去重保序，仅启用的名字（AF parseSkillReferences）。
 * @returns {string[]}
 */
export function parseSkillReferences(message, enabledNames, allKnownNames = null) {
  if (message == null || isJavaBlank(message) || !String(message).includes('/')) return [];
  if (!/(?<![\w:/.])\//.test(String(message))) return [];
  return [...new Set(findSkillMentions(message, enabledNames, allKnownNames).map((m) => m.name))];
}

/**
 * 注入 /Skill 引用（AF injectSkillReferences）：/Name → [/Skill:Name] + 追加 Referenced Skills
 * 内容块（每技能一个 fenced 段；readContentOf(name) 取内容，抛错则追加不可用提示不阻断）。
 * @param {(name: string) => string} readContentOf 技能主文件内容读取（L4 优先回落包内）
 */
export function injectSkillReferences(message, enabledNames, readContentOf, allKnownNames = null) {
  if (message == null || isJavaBlank(message) || !String(message).includes('/')) return message;
  if (!/(?<![\w:/.])\//.test(String(message))) return message;
  const mentions = findSkillMentions(message, enabledNames, allKnownNames);
  if (mentions.length === 0) return message;
  const referencedSkills = [...new Set(mentions.map((m) => m.name))];
  let out = replaceSkillMentions(message, mentions);
  out += SKILL_SECTION_MARKER;
  for (const name of referencedSkills) {
    try {
      const content = readContentOf(name);
      out += `\n### Skill: ${name}\n\`\`\`\n${content}${content.endsWith('\n') ? '' : '\n'}\`\`\`\n`;
    } catch (err) {
      out += `\n### Skill: ${name}\n> [Skill content unavailable: ${err?.message ?? err}]\n`;
    }
  }
  return `${out}\n---\n`;
}

/** history 剥离注入区块：截断标记及之后（AF stripInjectedSkills；null/空安全）。 */
export function stripInjectedSkills(text) {
  if (text == null) return '';
  const idx = String(text).indexOf(SKILL_SECTION_MARKER);
  return idx >= 0 ? String(text).slice(0, idx) : String(text);
}

/** SKILL.md frontmatter 的 displayName / description 解析（l4Brief 的覆盖值来源）。 */
export function parseSkillFrontmatter(content) {
  const text = String(content ?? '');
  if (!text.startsWith('---')) return { displayName: '', description: '' };
  const end = text.indexOf('\n---', 3);
  if (end < 0) return { displayName: '', description: '' };
  const head = text.slice(3, end);
  const pick = (key) => {
    const m = new RegExp(`^${key}:\\s*(.*)$`, 'm').exec(head);
    return m != null ? m[1].trim() : '';
  };
  return { displayName: pick('displayName'), description: pick('description') };
}

/**
 * user_skill 表的读写（AF UserSkillService 的接口级兼容：独立表替代 agent_fs KV；
 * 行 deleted=1 即墓碑——包内同名技能回落时管理面可见「已删除」标记）。
 * 读取失败抛错（不把「存储不可用」降级成空——SK1/管理面契约）。
 */
export class UserSkillStore {
  constructor(pool) {
    this.pool = pool;
  }

  /** 该用户的 L4 技能索引（name → {name, files, content, version, adminOverride, enabled}；tombstone 行不含）。 */
  async listSkills(userId) {
    const [rows] = await this.pool.query(
      'SELECT name, content, version, disabled FROM user_skill WHERE user_id = ? AND deleted = 0 ORDER BY name ASC', [userId]);
    return rows.map((r) => ({
      name: r.name,
      files: ['SKILL.md'],
      content: r.content,
      version: Number(r.version ?? 1),
      adminOverride: true,
      enabled: !r.disabled,
    }));
  }

  /** 墓碑列表（AF UserSkillService.listTombstones 形状：{name, clearHint}）。 */
  async listTombstones(userId) {
    const [rows] = await this.pool.query(
      'SELECT name FROM user_skill WHERE user_id = ? AND deleted = 1 ORDER BY name ASC', [userId]);
    return rows.map((r) => ({
      name: r.name,
      clearHint: '管理面重新写入（PUT /skills/users/{name}）或从包内下发（POST /skills/users/{name}/sync-from-package）会清除标记',
    }));
  }

  /** 单个 L4（含墓碑行）。 */
  async findRow(userId, name) {
    const [rows] = await this.pool.query(
      'SELECT name, content, version, deleted, disabled FROM user_skill WHERE user_id = ? AND name = ?', [userId, name]);
    return rows[0] ?? null;
  }

  /** 切换单个 L4 用户技能的启用/禁用状态；不存在或已删除返回 null。 */
  async toggleSkill(userId, name) {
    const row = await this.findRow(userId, name);
    if (!row || Number(row.deleted) !== 0) return null;
    const nextDisabled = row.disabled ? 0 : 1;
    await this.pool.query(
      'UPDATE user_skill SET disabled = ? WHERE user_id = ? AND name = ? AND deleted = 0',
      [nextDisabled, userId, name]);
    return { userId, name, enabled: nextDisabled === 0 };
  }

  /** 覆盖式写入主文件（清墓碑）。 */
  async writeSkill(userId, name, content) {
    await this.pool.query(
      'INSERT INTO user_skill (user_id, name, content, version, deleted) VALUES (?, ?, ?, 1, 0) '
      + 'ON DUPLICATE KEY UPDATE content = VALUES(content), version = version + 1, deleted = 0',
      [userId, name, content]);
  }

  /** 软删（置墓碑——包内同名回落）。 */
  async softDelete(userId, name) {
    await this.pool.query(
      'INSERT INTO user_skill (user_id, name, content, version, deleted) VALUES (?, ?, ?, 1, 1) '
      + 'ON DUPLICATE KEY UPDATE deleted = 1',
      [userId, name, null]);
  }

  /** 硬删（L4 独有技能）。 */
  async hardDelete(userId, name) {
    await this.pool.query('DELETE FROM user_skill WHERE user_id = ? AND name = ?', [userId, name]);
  }

  /** 全用户索引（调试页下拉：user_id → 技能名数组；墓碑不含）。 */
  async index() {
    const [rows] = await this.pool.query(
      'SELECT user_id, name FROM user_skill WHERE deleted = 0 ORDER BY user_id ASC, name ASC');
    const users = new Map();
    for (const { user_id: uid, name } of rows) {
      if (!users.has(uid)) users.set(uid, []);
      users.get(uid).push(name);
    }
    return [...users.entries()].map(([userId, names]) => ({ userId, names }));
  }

  /** 会话级清理钩子（保留期清理走 SessionCleanupService 的 hooks）。 */
  async deleteBySession() {
    return 0; // L4 与会话无关（按用户归属），会话删除不清
  }
}

/** 从单个 .skill-states.json 文件读取禁用名（AF SkillManageService.loadDisabledSet 同口径：JSON 字符串数组；fail-soft）。 */
export function readDisabledSkillsFile(filePath) {
  const out = new Set();
  if (!filePath) return out;
  let raw;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      console.warn(`SkillStateStore: failed to read ${filePath}: ${err?.message ?? err}`);
    }
    return out;
  }
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      for (const entry of parsed) {
        const name = String(entry ?? '').trim();
        if (name !== '') out.add(name);
      }
    } else if (parsed != null && typeof parsed === 'object') {
      for (const [key, val] of Object.entries(parsed)) {
        const name = String(key ?? '').trim();
        if (name === '') continue;
        if (val === false || val?.disabled === true || val?.enabled === false) out.add(name);
      }
    }
  } catch (err) {
    console.warn(`SkillStateStore: invalid JSON in ${filePath}: ${err?.message ?? err}`);
  }
  return out;
}

/** 包内技能状态表（L2 禁用集：合并 DB package_skill_state 与 {configDir}/skills/.skill-states.json；AF SkillManageService 同口径）。 */
export class SkillStateStore {
  constructor(pool, { configDir = null, getConfigDir = null } = {}) {
    this.pool = pool;
    this.configDir = configDir;
    this.getConfigDir = getConfigDir;
  }

  /** 解析当前生效的 configDir（支持动态 getter，避免初始化顺序耦合）。 */
  resolveConfigDir() {
    const dir = typeof this.getConfigDir === 'function' ? this.getConfigDir() : this.configDir;
    return dir != null && !isJavaBlank(dir) ? String(dir) : null;
  }

  /** 禁用名集合（DB ∪ {configDir}/skills/.skill-states.json ∪ {configDir}/.skill-states.json；任一来源读失败 fail-soft）。 */
  async disabledSet() {
    const disabled = new Set();
    if (this.pool) {
      try {
        const [rows] = await this.pool.query('SELECT name FROM package_skill_state WHERE disabled = 1');
        for (const r of rows ?? []) {
          const name = String(r?.name ?? '').trim();
          if (name !== '') disabled.add(name);
        }
      } catch (err) {
        console.warn(`SkillStateStore: disabled set read failed: ${err?.message ?? err}`);
      }
    }
    const configDir = this.resolveConfigDir();
    if (configDir != null) {
      for (const filePath of [
        path.join(configDir, 'skills', SKILL_STATES_FILE),
        path.join(configDir, SKILL_STATES_FILE),
      ]) {
        for (const name of readDisabledSkillsFile(filePath)) disabled.add(name);
      }
    }
    return disabled;
  }

  /** 翻转开关；返回翻转后的启用态。 */
  async toggle(name) {
    const [rows] = await this.pool.query('SELECT disabled FROM package_skill_state WHERE name = ?', [name]);
    const disabled = rows[0]?.disabled ? 0 : 1;
    await this.pool.query(
      'INSERT INTO package_skill_state (name, disabled) VALUES (?, ?) '
      + 'ON DUPLICATE KEY UPDATE disabled = VALUES(disabled)',
      [name, disabled]);
    return disabled === 0;
  }
}
