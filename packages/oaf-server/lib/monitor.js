/**
 * 运营监控（GET /debug/monitor/*）——AF `controller/DebugApiController` 五个监控端点的对位：
 * overview（系统使用概览）、tools（工具调用统计）、sessions（跨用户会话列表）、
 * messages（对话日志 + 正文检索）、qa-export（问答导出 CSV）。
 *
 * 数据源与 AF 相同：会话维度取 session_user，消息维度取 session_message 归档轨，工具维度取
 * tool_audit_log，HITL 待确认取 confirm_context。归档关闭时消息类指标为 0（不报错）。
 * 每个端点单条连接内完成；SQL 异常不抛出，回 AF 的 fail-soft 响应体（connected:false / error）。
 *
 * 与 AF 的两处存储差异：
 * - sessions 的「状态轨最近写入时间」取 dsh 会话日志的 MAX(created_at)（AF 取 agent_state.updated_at；
 *   dsh 会话日志按业务会话 id 精确键入，正是 agent_state 的对位，不受归档开关影响）；
 * - session_message 与 session_user 的排序规则不同（unicode_ci vs 0900_ai_ci），JOIN 处显式 COLLATE
 *   （AF 对 tool_audit_log 的处理同法；dsh 的槽位键恒为 Channel 形态 `{会话 id}:{会话内部 id}`）。
 *
 * @module monitor
 */
import {
  MESSAGE_MAX_LIMIT, MESSAGE_SCAN_LIMIT, PROBLEM_SCAN_LIMIT, QA_EXPORT_MAX_TURNS, QA_EXPORT_SCAN_ROWS, SESSION_MAX_LIMIT,
  TOOL_RECENT_MAX_LIMIT, capLimit, flushQaTurn, javaIsBlank, javaStrip, jsonEscaped, messageSnippet, normalizeMessageText,
  parseQueryBoundToInstant, parseQueryBoundToUtcSql, qaCsv, qaExportStamp, resolveBusinessSid,
} from '@oaf/oaf-contract/monitor';
import { parseStageContent } from '@oaf/oaf-contract/stage-progress';
import { formatInstant, formatUtcDateTime, toUtcSql, utcDateTimeToMs } from '@oaf/oaf-contract/time';
import { METADATA_STAGE_PROGRESS } from './history-nodes.js';
import { KIND_MESSAGE, SUMMARY_MESSAGE_NAME, extractContentText, isConfirmResume, isSyntheticReminder, parseMsgNode } from './history-view.js';

/** 跨表 slot 比较的显式排序规则（基线表 0900_ai_ci vs session_user 的比较对象，见 AF V1 基线注释）。 */
const SLOT_COLLATE = ' COLLATE utf8mb4_unicode_ci';

/** 工具失败判据：归档消息 JSON 中 tool_result 块的终态（error / denied / interrupted）。 */
const TOOL_ERROR_PREDICATE = 'msg_data LIKE \'%"state":"error"%\' OR msg_data LIKE \'%"state":"denied"%\' OR msg_data LIKE \'%"state":"interrupted"%\'';

/**
 * 工具调用的 START 行与其 END 行配对：同会话、同 tool_call_id，本 START 之后、下一次 START 之前
 * 最早的 END 行（部分供应商的 tool_call_id 只在单次响应内唯一，仅按 created_at 限定会串扰）。
 */
const RESULT_END_JOIN = 'LEFT JOIN tool_audit_log e ON e.id = (SELECT e2.id FROM tool_audit_log e2 '
  + 'WHERE e2.tool_call_id = s.tool_call_id AND e2.session_id = s.session_id '
  + "AND e2.state = 'TOOL_RESULT_END' AND e2.created_at >= s.created_at AND e2.id > s.id "
  + 'AND e2.id < COALESCE((SELECT MIN(s2.id) FROM tool_audit_log s2 WHERE s2.tool_call_id = s.tool_call_id '
  + "AND s2.session_id = s.session_id AND s2.state = 'TOOL_CALL_START' AND s2.id > s.id), 9223372036854775807) "
  + 'ORDER BY e2.created_at ASC, e2.id ASC LIMIT 1) ';

/** 会话列表：session_user 驱动，带出该会话在状态轨（dsh 会话日志）上的最近写入时间。 */
const SESSIONS_BASE = 'SELECT t.* FROM (SELECT su.session_id, su.user_id, su.title AS remark, su.model, su.created_at, su.updated_at, '
  + '(SELECT MAX(l.created_at) FROM dsh_session_log l WHERE l.session_id = su.session_id) AS state_updated_at '
  + 'FROM session_user su WHERE 1=1 ';

/** 归档消息 JOIN 会话归属（slot 双形态：冒号前 = Channel 形态 / 冒号后 = 规范形态）。 */
const ARCHIVE_USER_SELECT = 'su.session_id AS business_sid, su.user_id, su.title AS remark '
  + `FROM session_message sm JOIN session_user su ON SUBSTRING_INDEX(sm.session_id, ':', 1) = su.session_id${SLOT_COLLATE} `
  + `OR SUBSTRING_INDEX(sm.session_id, ':', -1) = su.session_id${SLOT_COLLATE} `
  + "WHERE sm.kind = ? AND sm.role IN ('USER', 'ASSISTANT') ";
const MESSAGES_SELECT = 'SELECT sm.id, sm.session_id, sm.msg_id, sm.role, sm.msg_data, sm.created_at, sm.trace_id, ' + ARCHIVE_USER_SELECT;
const QA_EXPORT_SELECT = 'SELECT sm.id, sm.session_id, sm.role, sm.msg_data, sm.created_at, sm.trace_id, ' + ARCHIVE_USER_SELECT;

/** 待确认会话：confirm_context 未消费且未过期（TTL 按 confirm_key 分档：本地 30min / 远程 24h）。两个 ? 依次为本地 / 远程秒数。 */
const PENDING_CONFIRM_SQL = "SELECT DISTINCT session_id FROM confirm_context WHERE consumed = 0 AND ("
  + "(confirm_key = 'local' AND created_at > DATE_SUB(NOW(3), INTERVAL ? SECOND)) "
  + "OR (confirm_key <> 'local' AND created_at > DATE_SUB(NOW(3), INTERVAL ? SECOND)))";

/** AGENT_REMOTE_CONFIRM_TTL_HOURS 缺省 24h（ConfirmContextStore.DEFAULT_REMOTE_TTL）。 */
const DEFAULT_REMOTE_CONFIRM_TTL_SECONDS = 24 * 3600;
/** java.lang.Long 的上限（(long) 强转对超范围浮点数的饱和值）。 */
const LONG_MAX_SECONDS = 9223372036;

const hasText = (value) => value != null && String(value).trim() !== '';
const count = (value) => Number(value ?? 0);
/** TimeDisplay.format(Timestamp)：null → ""。 */
const format = (ts) => (ts == null ? '' : formatUtcDateTime(ts));
/** TimeDisplay.formatOrNull(Timestamp)。 */
const formatOrNull = (ts) => (ts == null ? null : formatUtcDateTime(ts));
const isUser = (role) => String(role ?? '').toUpperCase() === 'USER';
const isAssistant = (role) => String(role ?? '').toLowerCase() === 'assistant';
/** DATETIME → epoch 毫秒（mysql2 按 UTC 时区给出 Date；字符串字面量按 UTC 解释）；缺失为 null。 */
const toMs = (value) => (value == null ? null : utcDateTimeToMs(value));

/** 追加 session_user 用户条件（别名固定 su）。 */
function appendUserScope(sql, params, scope) {
  if (hasText(scope?.userId)) {
    sql.push('AND su.user_id = ? ');
    params.push(scope.userId.trim());
  }
}

/** 追加时间窗条件（column 为完整列名，可带表别名）；时间界为显示时区本地时间，绑定前转 UTC；非法界告警并忽略。 */
function appendTimeScope(sql, params, scope, column, log, what = 'monitor') {
  if (hasText(scope?.from)) {
    const fromUtc = parseQueryBoundToUtcSql(scope.from, false);
    if (fromUtc != null) {
      sql.push(`AND ${column} >= ? `);
      params.push(fromUtc);
    } else {
      log.warn(`ignoring unparseable ${what} from=${scope.from}`);
    }
  }
  if (hasText(scope?.to)) {
    const toUtc = parseQueryBoundToUtcSql(scope.to, true);
    if (toUtc != null) {
      sql.push(`AND ${column} <= ? `);
      params.push(toUtc);
    } else {
      log.warn(`ignoring unparseable ${what} to=${scope.to}`);
    }
  }
}

/**
 * 追加「会话归属用户」条件：session_id 是 slot 复合键，按前缀（Channel 形态 = 业务会话）/
 * 后缀（规范形态 = 业务会话）双形态匹配已登记会话。EXISTS 避免 JOIN 双命中导致重复计数。
 */
function appendUserSlotScope(sql, params, scope, sessionIdExpr) {
  if (!hasText(scope?.userId)) return;
  const prefix = `SUBSTRING_INDEX(${sessionIdExpr}, ':', 1)${SLOT_COLLATE}`;
  const suffix = `SUBSTRING_INDEX(${sessionIdExpr}, ':', -1)${SLOT_COLLATE}`;
  sql.push(`AND EXISTS (SELECT 1 FROM session_user su WHERE su.user_id = ? AND (`
    + `${prefix} = su.session_id${SLOT_COLLATE} OR ${suffix} = su.session_id${SLOT_COLLATE})) `);
  params.push(scope.userId.trim());
}

/** 单值计数查询（无结果返回 0）。 */
async function scalar(conn, sql, params) {
  const [rows] = await conn.query(sql, params);
  return rows[0] ? count(Object.values(rows[0])[0]) : 0;
}

export class MonitorService {
  /**
   * @param {object} p
   * @param {object} p.pool MySQL 连接池（getConnection 可缺省：退回直接用池查询）
   * @param {number} [p.confirmTtlSeconds] 本地确认上下文 TTL（秒）
   * @param {number} [p.remoteConfirmTtlSeconds] 远程确认行 TTL（秒）
   * @param {() => boolean} [p.stageProgressEnabled] 阶段进度开关
   */
  constructor({
    pool, confirmTtlSeconds = 1800, remoteConfirmTtlSeconds = MonitorService.remoteConfirmTtlSecondsFromEnv(),
    stageProgressEnabled = () => true, log = console, now = () => new Date(),
  } = {}) {
    this.pool = pool;
    this.confirmTtlSeconds = confirmTtlSeconds;
    this.remoteConfirmTtlSeconds = remoteConfirmTtlSeconds;
    this.stageProgressEnabled = stageProgressEnabled;
    this.log = log;
    this.now = now;
  }

  /** 远程确认行独立 TTL 读 env AGENT_REMOTE_CONFIRM_TTL_HOURS（Double 字面量，小时）；非正数 / 非法回缺省。 */
  static remoteConfirmTtlSecondsFromEnv(env = process.env) {
    const raw = env?.AGENT_REMOTE_CONFIRM_TTL_HOURS;
    if (!hasText(raw)) return DEFAULT_REMOTE_CONFIRM_TTL_SECONDS;
    const text = String(raw).trim();
    if (/^[+-]?(Infinity|∞)$/i.test(text)) return text.startsWith('-') ? DEFAULT_REMOTE_CONFIRM_TTL_SECONDS : LONG_MAX_SECONDS;
    if (!/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?[fFdD]?$/.test(text)) return DEFAULT_REMOTE_CONFIRM_TTL_SECONDS;
    const hours = Number(text.replace(/[fFdD]$/, ''));
    if (!(hours > 0)) return DEFAULT_REMOTE_CONFIRM_TTL_SECONDS;
    const nanos = hours * 3600 * 1_000_000_000;
    const truncated = nanos >= 9_223_372_036_854_775_807 ? 9_223_372_036_854_775_807n : BigInt(Math.trunc(nanos));
    return Number(truncated / 1_000_000_000n);
  }

  /** 每个端点一条连接跑完（AF 的 try (var conn = dataSource.getConnection())），用完归还。 */
  async withConnection(fn) {
    if (typeof this.pool?.getConnection !== 'function') return fn(this.pool);
    const conn = await this.pool.getConnection();
    try {
      return await fn(conn);
    } finally {
      conn.release();
    }
  }

  /**
   * 系统使用概览。范围口径：会话类指标按 session_user.updated_at 落在时间窗，new_sessions 按 created_at，
   * 消息 / 工具指标按各自 created_at；sessions_pending_confirm 是实时状态，不做时间截断。
   */
  async overview(scope = {}) {
    const result = {};
    try {
      await this.withConnection(async (conn) => {
        const sessionParams = [];
        const sessionSql = ['SELECT COUNT(*) AS total_sessions, COUNT(DISTINCT su.user_id) AS total_users FROM session_user su WHERE 1=1 '];
        appendUserScope(sessionSql, sessionParams, scope);
        appendTimeScope(sessionSql, sessionParams, scope, 'su.updated_at', this.log);
        const [sessionRows] = await conn.query(sessionSql.join(''), sessionParams);
        const first = sessionRows[0];
        if (first) {
          result.total_sessions = count(first.total_sessions);
          result.total_users = count(first.total_users);
        }

        const newSessionParams = [];
        const newSessionSql = ['SELECT COUNT(*) FROM session_user su WHERE 1=1 '];
        appendUserScope(newSessionSql, newSessionParams, scope);
        appendTimeScope(newSessionSql, newSessionParams, scope, 'su.created_at', this.log);
        result.new_sessions = await scalar(conn, newSessionSql.join(''), newSessionParams);

        let turns = 0;
        let answers = 0;
        let totalMessages = 0;
        const messageParams = [];
        const messageSql = ['SELECT sm.role, COUNT(*) AS c FROM session_message sm WHERE 1=1 '];
        appendTimeScope(messageSql, messageParams, scope, 'sm.created_at', this.log);
        appendUserSlotScope(messageSql, messageParams, scope, 'sm.session_id');
        messageSql.push('GROUP BY sm.role');
        const [roleRows] = await conn.query(messageSql.join(''), messageParams);
        // 归档 role 存 SDK MsgRole 名（大写 USER/ASSISTANT/TOOL）；一条 USER 消息 = 一轮
        for (const row of roleRows) {
          const c = count(row.c);
          totalMessages += c;
          if (isUser(row.role)) turns += c;
          else if (isAssistant(row.role)) answers += c;
        }
        result.total_messages = totalMessages;
        result.total_turns = turns;
        result.total_answers = answers;
        result.tool_calls = await this.toolCallsInScope(conn, scope);
        // 问题会话：工具失败（error/denied/interrupted）或 HITL 待确认
        const problems = await this.loadMonitorProblems(conn, scope);
        result.sessions_with_error = problems.errorCounts.size;
        result.sessions_pending_confirm = problems.pendingSessions.size;
        result.sessions_with_problem = new Set([...problems.errorCounts.keys(), ...problems.pendingSessions]).size;
        result.connected = true;
      });
      return result;
    } catch (err) {
      this.log.warn(`monitor overview failed: ${err?.message ?? err}`);
      return { connected: false, error: err?.message ?? String(err) };
    }
  }

  /** 范围内工具调用数（计数口径 = TOOL_CALL_START 行，与 tools 同源）。 */
  async toolCallsInScope(conn, scope) {
    const params = [];
    const sql = ["SELECT COUNT(*) FROM tool_audit_log t WHERE t.state = 'TOOL_CALL_START' "];
    appendTimeScope(sql, params, scope, 't.created_at', this.log);
    appendUserSlotScope(sql, params, scope, 't.session_id');
    return scalar(conn, sql.join(''), params);
  }

  /**
   * 工具调用轻量统计：每工具聚合 + 最近调用明细。
   * @param {number|null} limitParam 最近明细返回上限（缺省 50，钳制在 [1, 200]）
   */
  async tools(scope = {}, limitParam = null) {
    const limit = limitParam == null ? 50 : capLimit(limitParam, TOOL_RECENT_MAX_LIMIT);
    try {
      const result = { connected: true, tools: [], recent: [] };
      await this.withConnection(async (conn) => {
        const toolParams = [];
        const toolSql = ['SELECT s.tool_name, COUNT(*) AS calls, SUM(CASE WHEN e.result_state = \'error\' THEN 1 ELSE 0 END) AS errors, '
          + `MAX(s.created_at) AS last_call FROM tool_audit_log s ${RESULT_END_JOIN}WHERE s.state = 'TOOL_CALL_START' `];
        appendTimeScope(toolSql, toolParams, scope, 's.created_at', this.log);
        appendUserSlotScope(toolSql, toolParams, scope, 's.session_id');
        toolSql.push('GROUP BY s.tool_name ORDER BY calls DESC');
        const [toolRows] = await conn.query(toolSql.join(''), toolParams);
        result.tools = toolRows.map((row) => ({
          tool_name: row.tool_name,
          calls: count(row.calls),
          errors: count(row.errors),
          last_call: formatOrNull(row.last_call),
        }));

        const recentParams = [];
        const recentSql = [`SELECT s.created_at, s.tool_name, s.session_id, s.tool_call_id, e.result_state FROM tool_audit_log s ${RESULT_END_JOIN}`
          + "WHERE s.state = 'TOOL_CALL_START' "];
        appendTimeScope(recentSql, recentParams, scope, 's.created_at', this.log);
        appendUserSlotScope(recentSql, recentParams, scope, 's.session_id');
        recentSql.push('ORDER BY s.created_at DESC LIMIT ?');
        recentParams.push(limit);
        const [recentRows] = await conn.query(recentSql.join(''), recentParams);
        result.recent = recentRows.map((row) => ({
          created_at: formatOrNull(row.created_at),
          tool_name: row.tool_name,
          session_id: row.session_id,
          tool_call_id: row.tool_call_id,
          result_state: row.result_state ?? null,
        }));
      });
      return result;
    } catch (err) {
      this.log.warn(`monitor tools failed: ${err?.message ?? err}`);
      return { connected: false, error: err?.message ?? String(err) };
    }
  }

  /**
   * 跨用户会话列表（可按 user / 标题关键词 / 时间范围 / 仅异常过滤）。
   * 时间过滤作用于 session_user.updated_at；展示 / 排序的 updated_at 取它与状态轨最近写入时间的较大者。
   * 异常标记需在内存判定，随后统一在内存分页，保证 offset/limit/hasMore 与过滤后的集合一致。
   * @param {object} p
   * @param {string|null} [p.keyword]
   * @param {boolean} [p.onlyProblem] 仅返回存在工具失败或 HITL 待确认的会话（扫描上限 2000）
   * @param {number} [p.limit] 缺省 100，钳制在 [1, 500]
   * @param {number} [p.offset]
   */
  async sessions(scope = {}, { keyword = null, onlyProblem = false, limit = 100, offset = 0 } = {}) {
    const cappedLimit = capLimit(limit, SESSION_MAX_LIMIT);
    const safeOffset = Math.max(offset, 0);
    const rows = [];
    try {
      await this.withConnection(async (conn) => {
        const problems = await this.loadMonitorProblems(conn, scope);
        const sql = [SESSIONS_BASE];
        const params = [];
        if (hasText(scope?.userId)) {
          sql.push('AND su.user_id = ? ');
          params.push(scope.userId.trim());
        }
        if (hasText(keyword)) {
          sql.push("AND (su.title LIKE ? ESCAPE '!' OR su.session_id LIKE ? ESCAPE '!') ");
          const kw = `%${escapeLike(keyword.trim())}%`;
          params.push(kw, kw);
        }
        const fromUtc = parseQueryBoundToUtcSql(scope?.from, false);
        if (fromUtc != null) {
          sql.push('AND su.updated_at >= ? ');
          params.push(fromUtc);
        }
        const toUtc = parseQueryBoundToUtcSql(scope?.to, true);
        if (toUtc != null) {
          sql.push('AND su.updated_at <= ? ');
          params.push(toUtc);
        }
        sql.push(') t ORDER BY GREATEST(t.updated_at, COALESCE(t.state_updated_at, t.created_at)) DESC LIMIT ?');
        // 扫描窗口：仅异常需放宽到问题扫描上限后内存过滤；否则取到目标页 +1 即可
        params.push(onlyProblem ? PROBLEM_SCAN_LIMIT : safeOffset + cappedLimit + 1);
        const [list] = await conn.query(sql.join(''), params);
        for (const r of list) {
          const sid = r.session_id;
          const errorCount = problems.errorCounts.get(sid) ?? 0;
          const createdAt = r.created_at;
          const suUpdated = toMs(r.updated_at);
          const stateUpdated = r.state_updated_at == null ? null : toMs(r.state_updated_at);
          // GREATEST(su.updated_at, COALESCE(MAX(状态轨写入时间), su.created_at))
          const updatedAt = Math.max(suUpdated ?? 0, stateUpdated ?? toMs(createdAt) ?? 0);
          rows.push({
            session_id: sid,
            user_id: r.user_id,
            title: r.remark != null ? r.remark : '',
            model: r.model != null ? r.model : '',
            created_at: format(createdAt),
            updated_at: format(new Date(updatedAt)),
            message_count: problems.messageCounts.get(sid) ?? 0,
            turn_count: problems.turnCounts.get(sid) ?? 0,
            error_count: errorCount,
            has_error: errorCount > 0,
            pending_confirm: problems.pendingSessions.has(sid),
          });
        }
      });
    } catch (err) {
      this.log.warn(`monitor sessions failed: ${err?.message ?? err}`);
      return { sessions: rows, count: rows.length, hasMore: false, error: err?.message ?? String(err) };
    }
    let filtered = rows;
    if (onlyProblem) filtered = rows.filter((r) => r.has_error || r.pending_confirm);
    const total = filtered.length;
    const fromIdx = Math.min(safeOffset, total);
    const toIdx = Math.min(fromIdx + cappedLimit, total);
    const page = filtered.slice(fromIdx, toIdx);
    return {
      sessions: page,
      count: page.length,
      total,
      hasMore: toIdx < total,
      limit: cappedLimit,
      offset: safeOffset,
      onlyProblem,
    };
  }

  /** 正文含 <stage>/<summary> 时，取该消息之前最近一条真实 USER 消息的阶段进度标记（查询失败按 false）。 */
  async isStageProgressTurnForArchivedMessage(conn, sessionId, msgId, rawContent) {
    const lowerRaw = rawContent == null ? '' : String(rawContent).toLowerCase();
    if (!lowerRaw.includes('<stage>') && !lowerRaw.includes('<summary>')) return false;
    try {
      const [rows] = await conn.query(
        "SELECT msg_data FROM session_message WHERE session_id = ? AND role = 'USER' AND id < ? ORDER BY id DESC LIMIT 5",
        [sessionId, msgId],
      );
      for (const row of rows) {
        const node = parseMsgNode(row.msg_data);
        if (node == null || isSyntheticReminder(node) || isConfirmResume(node)) continue;
        return node?.metadata?.[METADATA_STAGE_PROGRESS] === true;
      }
    } catch {
      // 查询失败按未标记处理
    }
    return false;
  }

  /**
   * 对话日志（消息粒度）+ 正文模糊检索。只返回有正文的 USER / ASSISTANT 消息（纯工具调用消息、
   * 压缩摘要、SDK 合成提醒跳过）。LIKE '%kw%' 只是粗筛，正文精确包含判定在应用侧；扫描窗口封顶 1000 行。
   * @param {object} p
   * @param {string|null} [p.keyword]
   * @param {number} [p.limit] 缺省 100，钳制在 [1, 500]
   * @param {number} [p.offset]
   */
  async messages(scope = {}, { keyword = null, limit = 100, offset = 0 } = {}) {
    const cappedLimit = capLimit(limit, MESSAGE_MAX_LIMIT);
    const safeOffset = Math.max(offset, 0);
    const kw = hasText(keyword) ? keyword.trim() : null;
    const rows = [];
    let scanCapped = false;
    try {
      await this.withConnection(async (conn) => {
        const sql = [MESSAGES_SELECT];
        const params = [KIND_MESSAGE];
        if (hasText(scope?.userId)) {
          sql.push('AND su.user_id = ? ');
          params.push(scope.userId.trim());
        }
        appendTimeScope(sql, params, scope, 'sm.created_at', this.log, 'monitor messages');
        if (kw != null) {
          // 正文在 JSON 中可能被转义（引号 / 反斜杠）：原样与 JSON 转义两种形态都粗筛；两种形态相同时只绑一个参数
          const jsonKw = jsonEscaped(kw);
          sql.push("AND (sm.msg_data LIKE ? ESCAPE '!'");
          params.push(`%${escapeLike(kw)}%`);
          if (jsonKw !== kw) {
            sql.push(" OR sm.msg_data LIKE ? ESCAPE '!'");
            params.push(`%${escapeLike(jsonKw)}%`);
          }
          sql.push(') ');
        }
        sql.push('ORDER BY sm.id DESC LIMIT ?');
        // 关键词路径多取一条用于判定 scan_capped；无关键词直接取到目标页 +1
        params.push(kw != null ? MESSAGE_SCAN_LIMIT + 1 : safeOffset + cappedLimit + 1);
        const [list] = await conn.query(sql.join(''), params);
        const seen = new Set();
        const stageEnabled = this.stageProgressEnabled();
        let scanned = 0;
        for (const r of list) {
          scanned += 1;
          if (kw != null && scanned > MESSAGE_SCAN_LIMIT) {
            scanCapped = true;
            break;
          }
          // slot 双形态可能同时命中同一归档行（罕见）：按归档行 id 去重
          if (seen.has(r.id)) continue;
          seen.add(r.id);
          const node = parseMsgNode(r.msg_data);
          if (node == null || isSyntheticReminder(node) || SUMMARY_MESSAGE_NAME === node?.name) continue; // 合成提醒 / 压缩摘要不是真实问答
          const rawMsgRole = r.role;
          let rawContent = extractContentText(node);
          if (isAssistant(rawMsgRole) && (stageEnabled || await this.isStageProgressTurnForArchivedMessage(conn, r.session_id, r.id, rawContent))) {
            rawContent = parseStageContent(rawContent).cleanText;
          }
          const content = normalizeMessageText(rawContent);
          if (content === '') continue; // 纯工具调用消息：对话日志只列有正文的问答
          if (kw != null && !content.toLowerCase().includes(kw.toLowerCase())) continue; // JSON 结构误报（如命中字段名 "text"）
          const snippet = messageSnippet(content, kw);
          rows.push({
            session_id: r.business_sid,
            user_id: r.user_id,
            title: r.remark != null ? r.remark : '',
            role: rawMsgRole != null ? String(rawMsgRole).toLowerCase() : '',
            content: snippet,
            content_truncated: snippet !== content,
            content_length: content.length,
            created_at: format(r.created_at),
            msg_id: r.msg_id,
            trace_id: r.trace_id != null ? r.trace_id : '',
          });
        }
      });
    } catch (err) {
      this.log.warn(`monitor messages failed: ${err?.message ?? err}`);
      return { messages: rows, count: rows.length, hasMore: false, error: err?.message ?? String(err) };
    }
    const total = rows.length;
    const fromIdx = Math.min(safeOffset, total);
    const toIdx = Math.min(fromIdx + cappedLimit, total);
    const page = rows.slice(fromIdx, toIdx);
    return {
      messages: page,
      count: page.length,
      total,
      hasMore: toIdx < total,
      limit: cappedLimit,
      offset: safeOffset,
      keyword: kw != null ? kw : '',
      scan_capped: scanCapped,
    };
  }

  /**
   * 把查询范围内的用户提问与对应回答导出为 CSV（UTF-8 BOM + RFC4180）。以归档轨 USER 消息为轮次边界：
   * 提问之后的 ASSISTANT 文本合并为该轮回答。时间窗口只约束提问时间（to 之后的提问即收尾该会话，
   * 回答即使晚于 to 也一并带上）；keyword 在轮级按「提问或回答包含」过滤。上限 5000 轮，触顶时
   * X-Export-Truncated=true。
   * @returns {Promise<{status: number, headers: object, body: Buffer}>}
   */
  async qaExport(scope = {}, { keyword = null } = {}) {
    const kw = hasText(keyword) ? keyword.trim() : null;
    const toInstant = parseQueryBoundToInstant(scope?.to, true);
    if (hasText(scope?.to) && toInstant == null) this.log.warn(`monitor qa export: invalid to=${scope.to} — 忽略时间上界`);
    const turns = [];
    let truncated = false;
    try {
      await this.withConnection(async (conn) => {
        const sql = [QA_EXPORT_SELECT];
        const params = [KIND_MESSAGE];
        if (hasText(scope?.userId)) {
          sql.push('AND su.user_id = ? ');
          params.push(scope.userId.trim());
        }
        appendTimeScope(sql, params, { from: scope?.from }, 'sm.created_at', this.log, 'qa-export');
        sql.push('ORDER BY su.session_id, sm.id LIMIT ?');
        params.push(QA_EXPORT_SCAN_ROWS + 1);
        const [list] = await conn.query(sql.join(''), params);
        const stageEnabled = this.stageProgressEnabled();
        const seen = new Set();
        let scanned = 0;
        let groupSid = null;
        let groupUser = '';
        let groupTitle = '';
        let sessionDone = false;
        let turnStageEnabled = stageEnabled;
        let qText = null;
        let qTime = '';
        let qTrace = '';
        let answer = '';
        let aTime = '';
        let aTrace = '';
        // 落一轮（关键词轮级过滤 + 上限判定）；false = 已达导出上限
        const flush = () => flushQaTurn(turns, kw, {
          userId: groupUser, sessionId: groupSid, title: groupTitle, questionTime: qTime, question: qText,
          answerTime: aTime, answer, questionTrace: qTrace, answerTrace: aTrace,
        });
        for (const r of list) {
          scanned += 1;
          if (scanned > QA_EXPORT_SCAN_ROWS) {
            truncated = true;
            break;
          }
          if (seen.has(r.id)) continue;
          seen.add(r.id);
          const sid = r.business_sid;
          if (groupSid === null || groupSid !== sid) {
            if (!flush()) {
              truncated = true;
              break;
            }
            groupSid = sid;
            groupUser = r.user_id;
            groupTitle = r.remark;
            sessionDone = false;
            turnStageEnabled = stageEnabled;
            qText = null;
            qTime = '';
            qTrace = '';
            answer = '';
            aTime = '';
            aTrace = '';
          }
          if (sessionDone) continue;
          const role = r.role;
          const createdAt = toMs(r.created_at);
          const node = parseMsgNode(r.msg_data);
          if (node == null || isSyntheticReminder(node) || isConfirmResume(node) || SUMMARY_MESSAGE_NAME === node?.name) continue;
          let rawContent = extractContentText(node);
          if (isUser(role)) {
            turnStageEnabled = stageEnabled || node?.metadata?.[METADATA_STAGE_PROGRESS] === true;
          } else if (isAssistant(role) && turnStageEnabled) {
            rawContent = parseStageContent(rawContent).cleanText;
          }
          const content = rawContent == null ? '' : javaStrip(rawContent);
          const time = format(r.created_at);
          const trace = r.trace_id;
          if (isUser(role)) {
            if (!flush()) {
              truncated = true;
              break;
            }
            qText = null;
            answer = '';
            aTime = '';
            aTrace = '';
            if (toInstant != null && createdAt != null && createdAt > toInstant) {
              sessionDone = true;
              continue;
            }
            if (content === '') continue;
            qText = content;
            qTime = time;
            qTrace = trace;
          } else if (isAssistant(role) && qText != null && content !== '') {
            if (answer !== '') answer += '\n\n';
            answer += content;
            aTime = time;
            if (javaIsBlank(aTrace) && trace != null) aTrace = trace;
          }
        }
        if (!truncated) truncated = !flush();
      });
      return {
        status: 200,
        headers: {
          'Content-Type': 'text/csv;charset=UTF-8',
          'Content-Disposition': `attachment; filename="monitor-qa-${qaExportStamp(this.now())}.csv"`,
          'Cache-Control': 'no-store',
          'X-Export-Truncated': truncated ? 'true' : 'false',
          'X-Export-Turns': String(turns.length),
        },
        body: Buffer.from(`\uFEFF${qaCsv(turns)}`, 'utf8'),
      };
    } catch (err) {
      this.log.warn(`monitor qa export failed: ${err?.message ?? err}`);
      return {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
        body: Buffer.from(JSON.stringify({ error: err?.message != null ? err.message : 'export failed' })),
      };
    }
  }

  /**
   * 问题标记（三次查询，均为单遍扫描）：每会话消息 / 轮次 / 工具失败计数 + 待确认会话集合。
   * 消息按完整 slot 键 GROUP BY，再归属到真实业务会话——只取尾段会把 Channel 形态
   * （`{业务会话}:{网关键}`）全归到网关键，产生「概览有、列表无」的幽灵计数。
   */
  async loadMonitorProblems(conn, scope) {
    // 已登记业务会话 id（session_user 为权威来源；按 userId 限定，时间窗只作用于消息聚合）
    const known = new Set();
    const knownParams = [];
    const knownSql = ['SELECT su.session_id FROM session_user su WHERE 1=1 '];
    appendUserScope(knownSql, knownParams, scope);
    const [knownRows] = await conn.query(knownSql.join(''), knownParams);
    for (const { session_id: sid } of knownRows) {
      if (sid != null && String(sid).trim() !== '') known.add(sid);
    }

    const messageCounts = new Map();
    const turnCounts = new Map();
    const errorCounts = new Map();
    const aggParams = [];
    const aggSql = [`SELECT sm.session_id, COUNT(*) AS total, SUM(CASE WHEN sm.role = 'USER' THEN 1 ELSE 0 END) AS turns, `
      + `SUM(CASE WHEN (${TOOL_ERROR_PREDICATE}) THEN 1 ELSE 0 END) AS errors FROM session_message sm WHERE 1=1 `];
    appendTimeScope(aggSql, aggParams, scope, 'sm.created_at', this.log);
    aggSql.push('GROUP BY sm.session_id');
    const [aggRows] = await conn.query(aggSql.join(''), aggParams);
    for (const row of aggRows) {
      const businessSid = resolveBusinessSid(row.session_id, known);
      if (businessSid == null) continue; // 不属于任何已登记会话（已清理 / 网关键）：跳过，避免幽灵计数
      messageCounts.set(businessSid, (messageCounts.get(businessSid) ?? 0) + count(row.total));
      turnCounts.set(businessSid, (turnCounts.get(businessSid) ?? 0) + count(row.turns));
      const errors = count(row.errors);
      if (errors > 0) errorCounts.set(businessSid, (errorCounts.get(businessSid) ?? 0) + errors);
    }

    const pendingSessions = new Set();
    const [pendingRows] = await conn.query(PENDING_CONFIRM_SQL, [this.confirmTtlSeconds, this.remoteConfirmTtlSeconds]);
    for (const { session_id: sid } of pendingRows) {
      if (sid != null && known.has(sid)) pendingSessions.add(sid);
    }
    return { messageCounts, turnCounts, errorCounts, pendingSessions };
  }

  /**
   * Missing-Tool Guard 监控查询（GET /debug/monitor/guard，AF DebugApiController.monitorGuard）：
   * 缺省 7 天时间窗，最大钳制 30 天（`window_clamped`），支持模型/模式/判别结果/会话/用户过滤与游标分页。
   */
  async guard({
    from = null,
    to = null,
    model = null,
    mode = null,
    verdict = null,
    sessionId = null,
    userId = null,
    beforeId = null,
    limit: limitParam = 50,
    includeSummary = true,
    includeRequest = false,
  } = {}) {
    const rawLimit = limitParam == null ? 50 : Number(limitParam);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(Math.trunc(rawLimit), 100)) : 50;

    const nowMs = this.now().getTime();
    let toMsVal = parseQueryBoundToInstant(to, true);
    if (toMsVal == null) toMsVal = nowMs;
    let fromMsVal = parseQueryBoundToInstant(from, false);
    if (fromMsVal == null) fromMsVal = toMsVal - 7 * 86_400_000;

    let windowClamped = false;
    const minAllowedFrom = toMsVal - 30 * 86_400_000;
    if (fromMsVal < minAllowedFrom) {
      fromMsVal = minAllowedFrom;
      windowClamped = true;
    }

    const fromUtc = toUtcSql(fromMsVal);
    const toUtc = toUtcSql(toMsVal);
    const scope = { userId };

    const result = {
      connected: true,
      from: formatInstant(fromMsVal),
      to: formatInstant(toMsVal),
      window_clamped: windowClamped,
    };

    try {
      await this.withConnection(async (conn) => {
        if (includeSummary) {
          const sumParams = [fromUtc, toUtc];
          const sumSql = [
            'SELECT COUNT(*) AS total, '
              + "SUM(CASE WHEN g.verdict = 'MISSING_TOOL_CALL' THEN 1 ELSE 0 END) AS missing_count, "
              + 'SUM(CASE WHEN g.nudge_triggered = 1 THEN 1 ELSE 0 END) AS nudge_count, '
              + 'SUM(CASE WHEN g.error_fail_open = 1 THEN 1 ELSE 0 END) AS fail_open_count, '
              + 'AVG(g.latency_ms) AS avg_latency_ms, '
              + 'MAX(g.latency_ms) AS max_latency_ms, '
              + 'SUM(CASE WHEN g.latency_ms < 500 THEN 1 ELSE 0 END) AS lt_500, '
              + 'SUM(CASE WHEN g.latency_ms >= 500 AND g.latency_ms < 1000 THEN 1 ELSE 0 END) AS b_500_1000, '
              + 'SUM(CASE WHEN g.latency_ms >= 1000 AND g.latency_ms < 2000 THEN 1 ELSE 0 END) AS b_1000_2000, '
              + 'SUM(CASE WHEN g.latency_ms >= 2000 THEN 1 ELSE 0 END) AS ge_2000 '
              + 'FROM guard_judge_log g WHERE g.created_at >= ? AND g.created_at <= ? ',
          ];
          appendGuardFilters(sumSql, sumParams, { model, mode, verdict, sessionId, scope });
          const [sumRows] = await conn.query(sumSql.join(''), sumParams);
          const summary = {};
          const first = sumRows[0];
          if (first) {
            const total = count(first.total);
            const missingCount = count(first.missing_count);
            const nudgeCount = count(first.nudge_count);
            const failOpenCount = count(first.fail_open_count);
            summary.total = total;
            summary.missing_count = missingCount;
            summary.missing_rate = total > 0 ? missingCount / total : 0.0;
            summary.nudge_count = nudgeCount;
            summary.fail_open_count = failOpenCount;
            summary.fail_open_rate = total > 0 ? failOpenCount / total : 0.0;
            summary.avg_latency_ms = Math.round(Number(first.avg_latency_ms ?? 0) * 10) / 10;
            summary.max_latency_ms = count(first.max_latency_ms);
            summary.latency_buckets = {
              lt_500: count(first.lt_500),
              b_500_1000: count(first.b_500_1000),
              b_1000_2000: count(first.b_1000_2000),
              ge_2000: count(first.ge_2000),
            };
          }
          result.summary = summary;

          const modelParams = [fromUtc, toUtc];
          const modelSql = [
            'SELECT g.model, COUNT(*) AS total, '
              + "SUM(CASE WHEN g.verdict = 'MISSING_TOOL_CALL' THEN 1 ELSE 0 END) AS missing_count, "
              + 'SUM(CASE WHEN g.error_fail_open = 1 THEN 1 ELSE 0 END) AS fail_open_count, '
              + 'AVG(g.latency_ms) AS avg_latency_ms '
              + 'FROM guard_judge_log g WHERE g.created_at >= ? AND g.created_at <= ? ',
          ];
          appendGuardFilters(modelSql, modelParams, { model, mode, verdict, sessionId, scope });
          modelSql.push('GROUP BY g.model');
          const [modelRows] = await conn.query(modelSql.join(''), modelParams);
          result.by_model = modelRows.map((row) => {
            const total = count(row.total);
            const missingCount = count(row.missing_count);
            return {
              model: row.model,
              total,
              missing_count: missingCount,
              missing_rate: total > 0 ? missingCount / total : 0.0,
              fail_open_count: count(row.fail_open_count),
              avg_latency_ms: Math.round(Number(row.avg_latency_ms ?? 0) * 10) / 10,
            };
          });
        }

        const itemParams = [fromUtc, toUtc];
        const itemSql = [
          'SELECT g.id, g.session_id, g.turn_id, g.mode, g.model, g.verdict, g.confidence, '
            + 'g.suggested_tool, g.nudge_triggered, g.error_fail_open, g.latency_ms, '
            + 'g.probs_json, g.reason, g.human_label, g.created_at'
            + (includeRequest ? ', g.request_json' : '')
            + ' FROM guard_judge_log g WHERE g.created_at >= ? AND g.created_at <= ? ',
        ];
        appendGuardFilters(itemSql, itemParams, { model, mode, verdict, sessionId, scope });
        const beforeIdNum = beforeId == null ? null : Number(beforeId);
        if (beforeIdNum != null && Number.isFinite(beforeIdNum) && beforeIdNum > 0) {
          itemSql.push('AND g.id < ? ');
          itemParams.push(Math.trunc(beforeIdNum));
        }
        itemSql.push('ORDER BY g.id DESC LIMIT ?');
        itemParams.push(limit + 1);

        const [itemRows] = await conn.query(itemSql.join(''), itemParams);
        let hasMore = false;
        const items = [];
        for (const r of itemRows) {
          if (items.length >= limit) {
            hasMore = true;
            break;
          }
          const item = {
            id: Number(r.id),
            session_id: r.session_id,
            turn_id: r.turn_id,
            mode: r.mode,
            model: r.model,
            verdict: r.verdict,
            confidence: Number(r.confidence ?? 0),
            suggested_tool: r.suggested_tool,
            nudge_triggered: Boolean(r.nudge_triggered),
            error_fail_open: Boolean(r.error_fail_open),
            latency_ms: count(r.latency_ms),
            probs_json: r.probs_json ?? null,
            reason: r.reason ?? '',
            human_label: r.human_label ?? null,
            created_at: formatOrNull(r.created_at),
          };
          if (includeRequest) item.request_json = r.request_json ?? null;
          items.push(item);
        }
        result.items = items;
        result.has_more = hasMore;
        result.next_before_id = hasMore && items.length > 0 ? items[items.length - 1].id : null;
      });
      return result;
    } catch (err) {
      this.log.warn(`monitor guard failed: ${err?.message ?? err}`);
      return { connected: false, error: err?.message ?? String(err) };
    }
  }
}

/** guard_judge_log 查询过滤条件（模型 / 模式 / 判别结果 / 会话 / 用户归属）。 */
function appendGuardFilters(sql, params, { model, mode, verdict, sessionId, scope }) {
  if (hasText(model)) {
    sql.push('AND g.model = ? ');
    params.push(String(model).trim());
  }
  if (hasText(mode)) {
    sql.push('AND g.mode = ? ');
    params.push(String(mode).trim());
  }
  if (hasText(verdict)) {
    sql.push('AND g.verdict = ? ');
    params.push(String(verdict).trim());
  }
  if (hasText(sessionId)) {
    sql.push('AND g.session_id = ? ');
    params.push(String(sessionId).trim());
  }
  appendUserSlotScope(sql, params, scope, 'g.session_id');
}

/** SQL LIKE 通配符转义（配合 `ESCAPE '!'`，对齐 AF DebugApiController.escapeLike）。 */
export function escapeLike(raw) {
  return String(raw ?? '').replaceAll('!', '!!').replaceAll('%', '!%').replaceAll('_', '!_');
}
