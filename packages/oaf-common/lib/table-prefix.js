/**
 * MySQL 表名前缀解析与 SQL 表名安全重写（AGENT_DB_TABLE_PREFIX）。
 *
 * - resolveTablePrefix(env)：读取并校验合法标识符前缀（^[A-Za-z0-9_]*$，最长 32 字符）
 * - KNOWN_TABLES：OAF MySQL 表名白名单
 * - prefixTable(tableName, prefix)：单表名加前缀（prefix === '' 时严格 no-op）
 * - prefixSqlTables(sql, prefix)：基于词法扫描的 DDL/DML 表名加前缀，不破坏字符串字面量、注释和列名
 *
 * @module @oaf/oaf-common/table-prefix
 */

export const MAX_TABLE_PREFIX_LENGTH = 32;
const VALID_PREFIX_RE = /^[A-Za-z0-9_]*$/;

export const KNOWN_TABLES = Object.freeze([
  'session_user',
  'session_message',
  'session_archive_ack',
  'session_context',
  'session_event',
  'confirm_context',
  'model_config',
  'tool_audit_log',
  'turn_intent',
  'turn_stop',
  'turn_lease',
  'sandbox_user',
  'sandbox_binding',
  'guard_judge_log',
  'remote_task_registry',
  'file_asset',
  'ui_context',
  'user_skill',
  'package_skill_state',
  'protocol_task',
  'direct_return',
  'llm_call',
  'dsh_session_header',
  'dsh_session_log',
]);

const KNOWN_TABLE_SET = new Set(KNOWN_TABLES);

/** 校验前缀合法性；合法返回规范字符串，非法抛错（fail-fast）。 */
function assertValidPrefix(prefix) {
  if (prefix == null || prefix === '') return '';
  if (typeof prefix !== 'string') {
    throw new Error(`oaf-common: AGENT_DB_TABLE_PREFIX must be a string, got ${typeof prefix}`);
  }
  if (prefix.length > MAX_TABLE_PREFIX_LENGTH) {
    throw new Error(
      `oaf-common: AGENT_DB_TABLE_PREFIX length must be <= ${MAX_TABLE_PREFIX_LENGTH}, got ${prefix.length}`,
    );
  }
  if (!VALID_PREFIX_RE.test(prefix)) {
    throw new Error(
      `oaf-common: AGENT_DB_TABLE_PREFIX must match ^[A-Za-z0-9_]*$, got ${JSON.stringify(prefix)}`,
    );
  }
  return prefix;
}

/** 从环境变量解析并校验 AGENT_DB_TABLE_PREFIX（未设置或空串返回 ''）。 */
export function resolveTablePrefix(env = process.env) {
  const raw = env?.AGENT_DB_TABLE_PREFIX;
  if (raw == null || raw === '') return '';
  return assertValidPrefix(raw);
}

/** 为表名添加前缀；prefix 为空串时严格 no-op。 */
export function prefixTable(tableName, prefix = '') {
  const name = String(tableName ?? '');
  if (!prefix) return name;
  assertValidPrefix(prefix);
  return `${prefix}${name}`;
}

/**
 * 词法切分 SQL：完整保留单/双引号字符串、反引号标识符、行注释（-- / #）与块注释。
 * 返回数组元素：{ type: 'ws'|'comment'|'string'|'ident'|'punct', raw: string, value?: string, quoted?: boolean }
 */
function tokenizeSql(sql) {
  const tokens = [];
  const len = sql.length;
  let i = 0;

  while (i < len) {
    const ch = sql[i];

    // 空白
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f') {
      const start = i;
      i += 1;
      while (
        i < len &&
        (sql[i] === ' ' || sql[i] === '\t' || sql[i] === '\n' || sql[i] === '\r' || sql[i] === '\f')
      ) {
        i += 1;
      }
      tokens.push({ type: 'ws', raw: sql.slice(start, i) });
      continue;
    }

    // 单行注释：-- ... 或 # ...
    if (ch === '#' || (ch === '-' && i + 1 < len && sql[i + 1] === '-')) {
      const start = i;
      i += ch === '#' ? 1 : 2;
      while (i < len && sql[i] !== '\n') i += 1;
      tokens.push({ type: 'comment', raw: sql.slice(start, i) });
      continue;
    }

    // 块注释：/* ... */
    if (ch === '/' && i + 1 < len && sql[i + 1] === '*') {
      const start = i;
      i += 2;
      while (i < len && !(sql[i] === '*' && i + 1 < len && sql[i + 1] === '/')) i += 1;
      if (i < len) i += 2;
      tokens.push({ type: 'comment', raw: sql.slice(start, i) });
      continue;
    }

    // 字符串字面量：'...' 或 "..."（处理反斜杠转义与双写引号转义）
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const start = i;
      i += 1;
      while (i < len) {
        const c = sql[i];
        if (c === '\\') {
          i += 2;
          continue;
        }
        if (c === quote) {
          i += 1;
          if (i < len && sql[i] === quote) {
            i += 1;
            continue;
          }
          break;
        }
        i += 1;
      }
      tokens.push({ type: 'string', raw: sql.slice(start, i) });
      continue;
    }

    // 反引号标识符：`...`（处理双反引号转义）
    if (ch === '`') {
      const start = i;
      i += 1;
      let val = '';
      while (i < len) {
        if (sql[i] === '`') {
          if (i + 1 < len && sql[i + 1] === '`') {
            val += '`';
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        val += sql[i];
        i += 1;
      }
      tokens.push({ type: 'ident', raw: sql.slice(start, i), value: val, quoted: true });
      continue;
    }

    // 普通标识符 / 关键字
    if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_') {
      const start = i;
      i += 1;
      while (
        i < len &&
        ((sql[i] >= 'A' && sql[i] <= 'Z') ||
          (sql[i] >= 'a' && sql[i] <= 'z') ||
          (sql[i] >= '0' && sql[i] <= '9') ||
          sql[i] === '_' ||
          sql[i] === '$')
      ) {
        i += 1;
      }
      const raw = sql.slice(start, i);
      tokens.push({ type: 'ident', raw, value: raw, quoted: false });
      continue;
    }

    // 标点 / 数字 / 运算符
    tokens.push({ type: 'punct', raw: ch });
    i += 1;
  }

  return tokens;
}

/** 紧跟在表名之前的单关键字（裸关键字，大小写不敏感） */
const DIRECT_TABLE_KEYWORDS = new Set([
  'FROM',
  'JOIN',
  'STRAIGHT_JOIN',
  'INTO',
  'UPDATE',
  'TABLE',
  'TRUNCATE',
  'REFERENCES',
]);

/** 判断有效 token 序列中第 idx 个 token 是否紧跟在表名引导关键字之后（不含表限定符规则） */
function isAfterTableKeyword(sig, idx) {
  const prev = idx > 0 ? sig[idx - 1] : null;
  const prev2 = idx > 1 ? sig[idx - 2] : null;
  const prev3 = idx > 2 ? sig[idx - 3] : null;
  const prev4 = idx > 3 ? sig[idx - 4] : null;

  const kw = (t) => (t && t.type === 'ident' && !t.quoted ? t.value.toUpperCase() : '');

  if (!prev) return false;
  const p1 = kw(prev);

  // 直接表名引导词：FROM / JOIN / INTO / UPDATE / TABLE / TRUNCATE / REFERENCES
  if (DIRECT_TABLE_KEYWORDS.has(p1)) {
    return true;
  }

  // UPDATE [LOW_PRIORITY] [IGNORE] <table>
  if (
    (p1 === 'IGNORE' || p1 === 'LOW_PRIORITY') &&
    (kw(prev2) === 'UPDATE' || kw(prev3) === 'UPDATE')
  ) {
    return true;
  }

  // CREATE TABLE IF NOT EXISTS <table> / DROP TABLE IF EXISTS <table>
  if (p1 === 'EXISTS') {
    if (kw(prev2) === 'NOT' && kw(prev3) === 'IF' && kw(prev4) === 'TABLE') return true;
    if (kw(prev2) === 'IF' && kw(prev3) === 'TABLE') return true;
  }

  // CREATE [UNIQUE|FULLTEXT|SPATIAL] INDEX idx ON <table> / DROP INDEX idx ON <table>
  if (p1 === 'ON') {
    for (let k = idx - 2; k >= 0; k -= 1) {
      const tk = sig[k];
      if (tk.type === 'punct' && tk.raw === ';') break;
      const w = kw(tk);
      if (w === 'INDEX') return true;
      if (w === 'JOIN' || w === 'STRAIGHT_JOIN' || w === 'FROM' || w === 'WHERE' || w === 'DUPLICATE') {
        break;
      }
    }
  }

  // 语句起始的 DESCRIBE / DESC <table>（排除 ORDER BY col DESC）
  if (p1 === 'DESCRIBE' || p1 === 'DESC') {
    if (idx === 1 || (prev2 && prev2.type === 'punct' && prev2.raw === ';')) {
      return true;
    }
  }

  // RENAME TABLE a TO b
  if (p1 === 'TO') {
    for (let k = idx - 2; k >= 0; k -= 1) {
      const tk = sig[k];
      if (tk.type === 'punct' && tk.raw === ';') break;
      const w = kw(tk);
      if (w === 'RENAME') return true;
      if (w === 'SELECT' || w === 'INSERT' || w === 'UPDATE' || w === 'DELETE') break;
    }
  }

  return false;
}

/** 判断有效 token 序列中第 idx 个 token 是否位于表名位置 */
function isTablePosition(sig, idx) {
  const prev = idx > 0 ? sig[idx - 1] : null;
  const prev2 = idx > 1 ? sig[idx - 2] : null;
  const next = idx + 1 < sig.length ? sig[idx + 1] : null;

  // 1) 表限定符：table_name.column_name（前一个不是 '.'，后一个是 '.'）
  if (
    next &&
    next.type === 'punct' &&
    next.raw === '.' &&
    !(prev && prev.type === 'punct' && prev.raw === '.')
  ) {
    return true;
  }

  // 2) schema.table 形式：仅当 schema 名紧跟表名引导关键字（如 FROM mydb.session_user）
  if (prev && prev.type === 'punct' && prev.raw === '.' && prev2 && prev2.type === 'ident') {
    return isAfterTableKeyword(sig, idx - 2);
  }

  // 3) 直接位于表名引导关键字之后
  return isAfterTableKeyword(sig, idx);
}

/**
 * 为 DDL/DML SQL 中的已知 OAF 表名添加前缀。
 * - prefix === ''（或未传）时严格 no-op，原样返回 sql。
 * - 不修改字符串字面量、SQL 注释或普通列名。
 */
export function prefixSqlTables(sql, prefix = '') {
  if (!prefix) return sql;
  assertValidPrefix(prefix);
  if (typeof sql !== 'string' || sql.length === 0) return sql;

  const tokens = tokenizeSql(sql);
  // 有效 token 视图（跳过空白与注释）
  const sig = [];
  const sigIndexByToken = new Map();
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type !== 'ws' && t.type !== 'comment') {
      sigIndexByToken.set(i, sig.length);
      sig.push(t);
    }
  }

  let changed = false;
  const out = new Array(tokens.length);
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type === 'ident' && KNOWN_TABLE_SET.has(t.value.toLowerCase())) {
      const sIdx = sigIndexByToken.get(i);
      if (isTablePosition(sig, sIdx)) {
        const prefixed = `${prefix}${t.value}`;
        out[i] = t.quoted ? `\`${prefixed}\`` : prefixed;
        changed = true;
        continue;
      }
    }
    out[i] = t.raw;
  }

  return changed ? out.join('') : sql;
}
