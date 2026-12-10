/**
 * 运营监控五端点（oaf-server/lib/monitor.js）——AF `controller/DebugApiController` 的
 * `/debug/monitor/overview|tools|sessions|messages|qa-export` 的对位。规范出处：AF 源码
 * （SQL 文本、范围条件、分页与钳制、fail-soft 响应体）与上游 e2e MO1 / MO2。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import OafServerService from '../../packages/oaf-server/lib/index.js';
import { MonitorService } from '../../packages/oaf-server/lib/monitor.js';
import { QA_EXPORT_MAX_TURNS, QA_EXPORT_SCAN_ROWS } from '@oaf/oaf-contract/monitor';

const quiet = () => ({
  infos: [], warns: [],
  info(m) { this.infos.push(m); },
  warn(m) { this.warns.push(m); },
});
const node = (data) => JSON.stringify(data);
const at = (iso) => new Date(iso);
/** 归档行的 UTC 时刻 → 显示时区（未设置 AGENT_DISPLAY_TIMEZONE 时为 Asia/Shanghai）的 ISO_OFFSET_DATE_TIME。 */
const display = (iso) => {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'longOffset' }).formatToParts(new Date(iso))
    .reduce((acc, part) => { acc[part.type] = part.value; return acc; }, {});
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}${p.timeZoneName.replace(/^GMT/, '')}`;
};

/**
 * 假数据源：记录每条 (sql, params)；script(sql, params) → 行数组（缺省空）、或 Error（抛出）。
 * 同时提供 getConnection 与直连 query，两条路径共用一份记录。
 */
function fakeDb(script = () => []) {
  const calls = [];
  let acquired = 0;
  let released = 0;
  const query = async (sql, params = []) => {
    const norm = sql.replace(/\s+/g, ' ');
    calls.push({ sql: norm, params });
    const out = script(norm, params);
    if (out instanceof Error) throw out;
    return [out ?? [], []];
  };
  const pool = {
    calls,
    query,
    async getConnection() {
      acquired += 1;
      return { query, release() { released += 1; } };
    },
    stats: () => ({ acquired, released }),
  };
  return pool;
}

const make = (pool, extra = {}) => {
  const log = quiet();
  const service = new MonitorService({ pool, confirmTtlSeconds: 1800, remoteConfirmTtlSeconds: 86400, log, ...extra });
  return { service, log };
};

/** 按出现顺序用子串 / 谓词匹配 SQL，返回对应的行。 */
const bySql = (table) => (sql, params) => {
  for (const [needle, rows] of table) {
    if (typeof needle === 'function' ? needle(sql, params) : sql.includes(needle)) return typeof rows === 'function' ? rows(sql, params) : rows;
  }
  return [];
};

const SLOT_SCOPE = (expr) => `AND EXISTS (SELECT 1 FROM session_user su WHERE su.user_id = ? AND (SUBSTRING_INDEX(${expr}, ':', 1) COLLATE utf8mb4_unicode_ci = su.session_id COLLATE utf8mb4_unicode_ci OR SUBSTRING_INDEX(${expr}, ':', -1) COLLATE utf8mb4_unicode_ci = su.session_id COLLATE utf8mb4_unicode_ci)) `;

// ── overview ──

const OVERVIEW_TABLE = [
  ['COUNT(DISTINCT su.user_id)', [{ total_sessions: '3', total_users: 2 }]],
  [(sql) => sql.startsWith('SELECT COUNT(*) FROM session_user su WHERE 1=1'), [{ 'COUNT(*)': 1 }]],
  ['GROUP BY sm.role', [{ role: 'USER', c: '2' }, { role: 'ASSISTANT', c: 5 }, { role: 'TOOL', c: '4' }]],
  [(sql) => sql.startsWith("SELECT COUNT(*) FROM tool_audit_log t WHERE t.state = 'TOOL_CALL_START'"), [{ 'COUNT(*)': '7' }]],
  [(sql) => sql.startsWith('SELECT su.session_id FROM session_user su WHERE 1=1'), [{ session_id: 'sid-a' }, { session_id: 'sid-b' }, { session_id: '' }]],
  ['SUM(CASE WHEN (msg_data LIKE', [
    { session_id: 'sid-a:gw-1', total: '3', turns: '1', errors: '0' },
    { session_id: 'nobody:gw-9', total: '9', turns: '9', errors: '9' },
    { session_id: 'gw-2:sid-b', total: '2', turns: '1', errors: '1' },
    { session_id: 'sid-a:gw-7', total: '1', turns: '1', errors: '1' },
  ]],
  ['consumed = 0 AND', [{ session_id: 'sid-a' }, { session_id: 'unregistered' }, { session_id: null }]],
];

test('overview：会话 / 用户 / 新会话按 session_user，消息按 role 聚合，工具按 TOOL_CALL_START；问题会话经 slot 归属到业务会话；键序与 AF 一致', async () => {
  const pool = fakeDb(bySql(OVERVIEW_TABLE));
  const { service, log } = make(pool);
  const body = await service.overview({ userId: ' u1 ', from: '2026-12-08', to: '2026-12-08T10:30:00Z' });
  assert.deepEqual(body, {
    total_sessions: 3, total_users: 2, new_sessions: 1, total_messages: 11, total_turns: 2, total_answers: 5, tool_calls: 7,
    sessions_with_error: 2, sessions_pending_confirm: 1, sessions_with_problem: 2, connected: true,
  });
  assert.deepEqual(Object.keys(body), ['total_sessions', 'total_users', 'new_sessions', 'total_messages', 'total_turns', 'total_answers', 'tool_calls',
    'sessions_with_error', 'sessions_pending_confirm', 'sessions_with_problem', 'connected']);
  assert.deepEqual(log.warns, []);

  const sqls = pool.calls.map((c) => c.sql);
  const time = 'AND su.updated_at >= ? AND su.updated_at <= ? ';
  assert.equal(sqls[0], `SELECT COUNT(*) AS total_sessions, COUNT(DISTINCT su.user_id) AS total_users FROM session_user su WHERE 1=1 AND su.user_id = ? ${time}`);
  assert.deepEqual(pool.calls[0].params, ['u1', '2026-12-07 16:00:00.000', '2026-12-08 10:30:00.000'], '时间界是显示时区的本地时间，绑定前转 UTC');
  assert.equal(sqls[1], 'SELECT COUNT(*) FROM session_user su WHERE 1=1 AND su.user_id = ? AND su.created_at >= ? AND su.created_at <= ? ');
  assert.equal(sqls[2], `SELECT sm.role, COUNT(*) AS c FROM session_message sm WHERE 1=1 AND sm.created_at >= ? AND sm.created_at <= ? ${SLOT_SCOPE('sm.session_id')}GROUP BY sm.role`);
  assert.deepEqual(pool.calls[2].params, ['2026-12-07 16:00:00.000', '2026-12-08 10:30:00.000', 'u1']);
  assert.equal(sqls[3], `SELECT COUNT(*) FROM tool_audit_log t WHERE t.state = 'TOOL_CALL_START' AND t.created_at >= ? AND t.created_at <= ? ${SLOT_SCOPE('t.session_id')}`);
  assert.deepEqual(pool.calls[3].params, ['2026-12-07 16:00:00.000', '2026-12-08 10:30:00.000', 'u1']);
  // 问题标记：已登记会话（只按 userId 限定，不带时间窗）→ 按完整 slot 分组聚合 → 待确认（本地 30min / 远程 24h 分档）
  assert.equal(sqls[4], 'SELECT su.session_id FROM session_user su WHERE 1=1 AND su.user_id = ? ');
  assert.equal(sqls[5], `SELECT sm.session_id, COUNT(*) AS total, SUM(CASE WHEN sm.role = 'USER' THEN 1 ELSE 0 END) AS turns, `
    + `SUM(CASE WHEN (msg_data LIKE '%"state":"error"%' OR msg_data LIKE '%"state":"denied"%' OR msg_data LIKE '%"state":"interrupted"%') THEN 1 ELSE 0 END) AS errors `
    + `FROM session_message sm WHERE 1=1 AND sm.created_at >= ? AND sm.created_at <= ? GROUP BY sm.session_id`);
  assert.equal(sqls[6], "SELECT DISTINCT session_id FROM confirm_context WHERE consumed = 0 AND ((confirm_key = 'local' AND created_at > DATE_SUB(NOW(3), INTERVAL ? SECOND)) "
    + "OR (confirm_key <> 'local' AND created_at > DATE_SUB(NOW(3), INTERVAL ? SECOND)))");
  assert.deepEqual(pool.calls[6].params, [1800, 86400]);
  // 每个请求一条连接，用完归还
  assert.deepEqual(pool.stats(), { acquired: 1, released: 1 });
});

test('overview：无范围条件时不拼子句；非法时间界只告警并忽略；SQL 异常回 connected:false + error（不抛）', async () => {
  const pool = fakeDb(bySql([
    ['COUNT(DISTINCT su.user_id)', [{ total_sessions: 0, total_users: 0 }]],
    [(sql) => sql.startsWith('SELECT COUNT(*) FROM session_user su'), [{ 'COUNT(*)': 0 }]],
    ['GROUP BY sm.role', []],
    [(sql) => sql.startsWith('SELECT COUNT(*) FROM tool_audit_log'), [{ 'COUNT(*)': 0 }]],
    [(sql) => sql.startsWith('SELECT su.session_id FROM session_user'), []],
    ['SUM(CASE WHEN (msg_data LIKE', []],
    ['consumed = 0 AND', []],
  ]));
  const { service, log } = make(pool);
  const body = await service.overview({ userId: '', from: '昨天', to: '  ' });
  assert.deepEqual(body, { total_sessions: 0, total_users: 0, new_sessions: 0, total_messages: 0, total_turns: 0, total_answers: 0, tool_calls: 0,
    sessions_with_error: 0, sessions_pending_confirm: 0, sessions_with_problem: 0, connected: true });
  assert.equal(pool.calls[0].sql, 'SELECT COUNT(*) AS total_sessions, COUNT(DISTINCT su.user_id) AS total_users FROM session_user su WHERE 1=1 ');
  assert.deepEqual(pool.calls[0].params, []);
  // appendTimeScope 每次拼时间窗都告警：overview 共 5 条带时间窗的查询（会话 / 新会话 / 消息 / 工具 / 问题聚合），与 AF 同
  assert.deepEqual(log.warns, Array(5).fill('ignoring unparseable monitor from=昨天'));

  const broken = fakeDb(() => new Error('db down'));
  const brokenLog = quiet();
  const svc = new MonitorService({ pool: broken, log: brokenLog });
  assert.deepEqual(await svc.overview({}), { connected: false, error: 'db down' });
  assert.deepEqual(brokenLog.warns, ['monitor overview failed: db down']);
  assert.deepEqual(broken.stats(), { acquired: 1, released: 1 });
});

// ── tools ──

const RESULT_JOIN = 'LEFT JOIN tool_audit_log e ON e.id = (SELECT e2.id FROM tool_audit_log e2 WHERE e2.tool_call_id = s.tool_call_id AND e2.session_id = s.session_id '
  + "AND e2.state = 'TOOL_RESULT_END' AND e2.created_at >= s.created_at AND e2.id > s.id "
  + "AND e2.id < COALESCE((SELECT MIN(s2.id) FROM tool_audit_log s2 WHERE s2.tool_call_id = s.tool_call_id AND s2.session_id = s.session_id "
  + "AND s2.state = 'TOOL_CALL_START' AND s2.id > s.id), 9223372036854775807) ORDER BY e2.created_at ASC, e2.id ASC LIMIT 1) ";

test('tools：每工具聚合（calls / errors / last_call）+ 最近明细（limit 默认 50，钳制 [1, 200]）；终态由同会话内本 START 之后的最早 END 行带回', async () => {
  const pool = fakeDb(bySql([
    ['AS last_call', [{ tool_name: 'echo', calls: '4', errors: '0', last_call: at('2026-12-08T02:00:03.000Z') },
      { tool_name: 'read_file', calls: '2', errors: '1', last_call: null }]],
    ['e.result_state FROM', [{ created_at: at('2026-12-08T02:00:03.000Z'), tool_name: 'echo', session_id: 'sid-a', tool_call_id: 'call_0', result_state: 'success' },
      { created_at: null, tool_name: 'read_file', session_id: 'sid-a:gw-1', tool_call_id: 'c-9', result_state: null }]],
  ]));
  const { service } = make(pool);
  assert.deepEqual(await service.tools({ userId: 'u1' }), {
    connected: true,
    tools: [
      { tool_name: 'echo', calls: 4, errors: 0, last_call: display('2026-12-08T02:00:03.000Z') },
      { tool_name: 'read_file', calls: 2, errors: 1, last_call: null },
    ],
    recent: [
      { created_at: display('2026-12-08T02:00:03.000Z'), tool_name: 'echo', session_id: 'sid-a', tool_call_id: 'call_0', result_state: 'success' },
      { created_at: null, tool_name: 'read_file', session_id: 'sid-a:gw-1', tool_call_id: 'c-9', result_state: null },
    ],
  });
  assert.deepEqual(Object.keys(await service.tools({})), ['connected', 'tools', 'recent']);
  const [agg, recent] = pool.calls;
  assert.equal(agg.sql, `SELECT s.tool_name, COUNT(*) AS calls, SUM(CASE WHEN e.result_state = 'error' THEN 1 ELSE 0 END) AS errors, MAX(s.created_at) AS last_call `
    + `FROM tool_audit_log s ${RESULT_JOIN}WHERE s.state = 'TOOL_CALL_START' ${SLOT_SCOPE('s.session_id')}GROUP BY s.tool_name ORDER BY calls DESC`);
  assert.deepEqual(agg.params, ['u1']);
  assert.equal(recent.sql, `SELECT s.created_at, s.tool_name, s.session_id, s.tool_call_id, e.result_state FROM tool_audit_log s ${RESULT_JOIN}`
    + `WHERE s.state = 'TOOL_CALL_START' ${SLOT_SCOPE('s.session_id')}ORDER BY s.created_at DESC LIMIT ?`);
  assert.deepEqual(recent.params, ['u1', 50], '默认 limit 50');
  // 时间界落在 s.created_at；limit 钳制到 [1, 200]
  await service.tools({ from: '2026-12-08T00:00:00Z', to: '2026-12-09T00:00:00Z' }, 0);
  await service.tools({}, 999);
  const recents = pool.calls.filter((c) => c.sql.startsWith('SELECT s.created_at, s.tool_name')).map((c) => c.params);
  assert.deepEqual(recents, [['u1', 50], [50], ['2026-12-08 00:00:00.000', '2026-12-09 00:00:00.000', 1], [200]]);
  // SQL 异常：connected:false + error
  const svc = new MonitorService({ pool: fakeDb(() => new Error('boom')), log: quiet() });
  assert.deepEqual(await svc.tools({}), { connected: false, error: 'boom' });
});

// ── sessions ──

const sessionRows = () => [
  { session_id: 'sid-a', user_id: 'u1', remark: '标题 A', model: 'm1', created_at: at('2026-12-01T00:00:00.000Z'), updated_at: at('2026-12-08T01:00:00.000Z'), state_updated_at: at('2026-12-08T01:05:00.000Z') },
  { session_id: 'sid-b', user_id: 'u1', remark: null, model: null, created_at: at('2026-12-02T00:00:00.000Z'), updated_at: at('2026-12-08T02:00:00.000Z'), state_updated_at: null },
  { session_id: 'sid-c', user_id: 'u2', remark: 'C', model: 'm', created_at: at('2026-12-03T00:00:00.000Z'), updated_at: at('2026-12-07T03:00:00.000Z'), state_updated_at: at('2026-12-08T03:00:00.000Z') },
  { session_id: 'sid-d', user_id: 'u2', remark: 'D', model: 'm', created_at: at('2026-12-04T00:00:00.000Z'), updated_at: at('2026-12-06T04:00:00.000Z'), state_updated_at: null },
];

const SESSIONS_TABLE = [
  [(sql) => sql.startsWith('SELECT su.session_id FROM session_user su WHERE 1=1'), [{ session_id: 'sid-a' }, { session_id: 'sid-b' }, { session_id: 'sid-c' }, { session_id: 'sid-d' }]],
  ['GROUP BY sm.session_id', [{ session_id: 'sid-a:gw-1', total: '5', turns: '2', errors: '0' }, { session_id: 'sid-c:gw-3', total: '3', turns: '1', errors: '2' }]],
  ['consumed = 0 AND', [{ session_id: 'sid-b' }, { session_id: 'sid-zzz' }]],
  [(sql) => sql.includes('FROM session_user su WHERE 1=1'), sessionRows()],
];

const SESSIONS_SQL = 'SELECT t.* FROM (SELECT su.session_id, su.user_id, su.title AS remark, su.model, su.created_at, su.updated_at, '
  + '(SELECT MAX(l.created_at) FROM dsh_session_log l WHERE l.session_id = su.session_id) AS state_updated_at '
  + 'FROM session_user su WHERE 1=1 ';

test('sessions：session_user 驱动 + 消息轨最近写入时间与 updated_at 取大者；内存分页；每行带消息 / 轮次 / 异常计数与待确认标记', async () => {
  const pool = fakeDb(bySql(SESSIONS_TABLE));
  const { service } = make(pool);
  const body = await service.sessions({ userId: 'u1', from: '2026-12-01', to: '2026-12-31' }, { keyword: ' 关键词 ', onlyProblem: false, limit: 100, offset: 0 });
  assert.deepEqual(Object.keys(body), ['sessions', 'count', 'total', 'hasMore', 'limit', 'offset', 'onlyProblem']);
  assert.deepEqual([body.count, body.total, body.hasMore, body.limit, body.offset, body.onlyProblem], [4, 4, false, 100, 0, false]);
  assert.deepEqual(body.sessions, [
    { session_id: 'sid-a', user_id: 'u1', title: '标题 A', model: 'm1', created_at: display('2026-12-01T00:00:00.000Z'), updated_at: display('2026-12-08T01:05:00.000Z'),
      message_count: 5, turn_count: 2, error_count: 0, has_error: false, pending_confirm: false },
    { session_id: 'sid-b', user_id: 'u1', title: '', model: '', created_at: display('2026-12-02T00:00:00.000Z'), updated_at: display('2026-12-08T02:00:00.000Z'),
      message_count: 0, turn_count: 0, error_count: 0, has_error: false, pending_confirm: true },
    { session_id: 'sid-c', user_id: 'u2', title: 'C', model: 'm', created_at: display('2026-12-03T00:00:00.000Z'), updated_at: display('2026-12-08T03:00:00.000Z'),
      message_count: 3, turn_count: 1, error_count: 2, has_error: true, pending_confirm: false },
    { session_id: 'sid-d', user_id: 'u2', title: 'D', model: 'm', created_at: display('2026-12-04T00:00:00.000Z'), updated_at: display('2026-12-06T04:00:00.000Z'),
      message_count: 0, turn_count: 0, error_count: 0, has_error: false, pending_confirm: false },
  ]);
  assert.deepEqual(Object.keys(body.sessions[0]), ['session_id', 'user_id', 'title', 'model', 'created_at', 'updated_at', 'message_count', 'turn_count', 'error_count', 'has_error', 'pending_confirm']);
  const list = pool.calls.at(-1);
  assert.equal(list.sql, `${SESSIONS_SQL}AND su.user_id = ? AND (su.title LIKE ? ESCAPE '!' OR su.session_id LIKE ? ESCAPE '!') AND su.updated_at >= ? AND su.updated_at <= ? ) t `
    + 'ORDER BY GREATEST(t.updated_at, COALESCE(t.state_updated_at, t.created_at)) DESC LIMIT ?');
  assert.deepEqual(list.params, ['u1', '%关键词%', '%关键词%', '2026-11-30 16:00:00.000', '2026-12-31 15:59:59.999', 101], '时间过滤作用于 su.updated_at；扫描窗口 = offset + limit + 1');
  assert.deepEqual(pool.stats(), { acquired: 1, released: 1 });

  // 分页：limit=2 offset=1 → 扫描到第 4 行，页为第 2–3 行，hasMore
  const page = await service.sessions({}, { keyword: null, onlyProblem: false, limit: 2, offset: 1 });
  assert.deepEqual(page.sessions.map((r) => r.session_id), ['sid-b', 'sid-c']);
  assert.deepEqual([page.count, page.total, page.hasMore, page.limit, page.offset], [2, 4, true, 2, 1]);
  assert.equal(pool.calls.at(-1).params.at(-1), 4);
  assert.equal(pool.calls.at(-1).sql, `${SESSIONS_SQL}) t ORDER BY GREATEST(t.updated_at, COALESCE(t.state_updated_at, t.created_at)) DESC LIMIT ?`);
  // 负 offset 归零；limit 钳制 [1, 500]
  const clamped = await service.sessions({}, { onlyProblem: true, limit: 0, offset: -5 });
  assert.deepEqual([clamped.onlyProblem, clamped.limit, clamped.offset], [true, 1, 0]);
  assert.equal(pool.calls.at(-1).params.at(-1), 2000, '仅异常：扫描上限放宽到 2000 后内存过滤');
});

test('sessions：onlyProblem 只留工具失败或待确认的会话；列表查询对非法时间界静默忽略（告警只来自问题聚合）；SQL 异常回带 error 的降级体', async () => {
  const pool = fakeDb(bySql(SESSIONS_TABLE));
  const { service, log } = make(pool);
  const body = await service.sessions({ from: '不是时间', to: '' }, { onlyProblem: true, limit: 10, offset: 0 });
  assert.deepEqual(body.sessions.map((r) => [r.session_id, r.has_error, r.pending_confirm]), [['sid-b', false, true], ['sid-c', true, false]]);
  assert.deepEqual([body.count, body.total, body.hasMore], [2, 2, false]);
  assert.equal(pool.calls.at(-1).sql.includes('AND su.updated_at'), false);
  // 列表查询本身不告警；loadMonitorProblems 的时间窗走 AF appendTimeScope，照常告警
  assert.deepEqual(log.warns, ['ignoring unparseable monitor from=不是时间']);

  const svc = new MonitorService({ pool: fakeDb(() => new Error('db down')), log: quiet() });
  assert.deepEqual(await svc.sessions({}, {}), { sessions: [], count: 0, hasMore: false, error: 'db down' });
});

// ── messages ──

const textNode = (role, text, extra = {}) => node({ role, content: [{ type: 'text', text }], ...extra });
const MSG_SELECT = 'SELECT sm.id, sm.session_id, sm.msg_id, sm.role, sm.msg_data, sm.created_at, sm.trace_id, su.session_id AS business_sid, su.user_id, su.title AS remark '
  + "FROM session_message sm JOIN session_user su ON SUBSTRING_INDEX(sm.session_id, ':', 1) = su.session_id COLLATE utf8mb4_unicode_ci "
  + "OR SUBSTRING_INDEX(sm.session_id, ':', -1) = su.session_id COLLATE utf8mb4_unicode_ci WHERE sm.kind = ? AND sm.role IN ('USER', 'ASSISTANT') ";
const msgRow = (id, role, data, createdAt, extra = {}) => ({
  id, session_id: 'sid-a:gw-1', msg_id: `m${id}`, role, msg_data: data, created_at: at(createdAt), trace_id: null, business_sid: 'sid-a', user_id: 'u1', remark: '标题 A', ...extra,
});

test('messages：归档轨 JOIN session_user（slot 双形态归属）；只列有正文的 USER / ASSISTANT；关键词先 LIKE 粗筛再正文精确判定；内存分页', async () => {
  const marked = `${'前'.repeat(100)}Mark${'后'.repeat(200)}`;
  const pool = fakeDb(bySql([[(sql) => sql.startsWith('SELECT sm.id, sm.session_id, sm.msg_id'), [
    msgRow(9, 'USER', textNode('USER', marked), '2026-12-08T02:00:00.000Z', { trace_id: 'trace-9' }),
    msgRow(9, 'USER', textNode('USER', marked), '2026-12-08T02:00:00.000Z', { trace_id: 'trace-9' }),
    msgRow(8, 'USER', node({ role: 'user', name: 'system', content: [{ type: 'text', text: 'Mark 合成提醒' }] }), '2026-12-08T01:59:00.000Z'),
    msgRow(7, 'USER', node({ role: 'USER', name: '__compaction_summary__', content: [{ type: 'text', text: 'Mark 摘要' }] }), '2026-12-08T01:58:00.000Z'),
    msgRow(6, 'ASSISTANT', node({ role: 'ASSISTANT', content: [{ type: 'tool_use', id: 't1', name: 'echo' }] }), '2026-12-08T01:57:00.000Z'),
    msgRow(5, 'ASSISTANT', textNode('ASSISTANT', 'echo\n  结果 Mark-ok'), '2026-12-08T01:56:00.000Z'),
    msgRow(4, 'ASSISTANT', 'not json', '2026-12-08T01:55:00.000Z'),
  ]]]));
  const { service } = make(pool, { stageProgressEnabled: () => false });
  const body = await service.messages({ userId: 'u1', from: '2026-12-08T00:00:00Z', to: '2026-12-09T00:00:00Z' }, { keyword: ' mark ', limit: 10, offset: 0 });
  assert.deepEqual(Object.keys(body), ['messages', 'count', 'total', 'hasMore', 'limit', 'offset', 'keyword', 'scan_capped']);
  assert.deepEqual([body.count, body.total, body.hasMore, body.limit, body.offset, body.keyword, body.scan_capped], [2, 2, false, 10, 0, 'mark', false]);
  const [q, a] = body.messages;
  // 命中窗口：前 60 字 + 关键词 + 后 120 字，两头加省略号
  assert.deepEqual(q, {
    session_id: 'sid-a', user_id: 'u1', title: '标题 A', role: 'user',
    content: `…${marked.slice(40, 224)}…`, content_truncated: true, content_length: marked.length,
    created_at: display('2026-12-08T02:00:00.000Z'), msg_id: 'm9', trace_id: 'trace-9',
  });
  assert.deepEqual(Object.keys(q), ['session_id', 'user_id', 'title', 'role', 'content', 'content_truncated', 'content_length', 'created_at', 'msg_id', 'trace_id']);
  // 空白折叠为单行；短正文不截断；trace_id 缺失为 ""
  assert.deepEqual(a, {
    session_id: 'sid-a', user_id: 'u1', title: '标题 A', role: 'assistant', content: 'echo 结果 Mark-ok', content_truncated: false,
    content_length: 'echo 结果 Mark-ok'.length, created_at: display('2026-12-08T01:56:00.000Z'), msg_id: 'm5', trace_id: '',
  });
  // 关键词路径：LIKE 粗筛参数原样（未转义形态相同则只绑一个）；扫描上限 1000 + 1
  assert.equal(pool.calls[0].sql, `${MSG_SELECT}AND su.user_id = ? AND sm.created_at >= ? AND sm.created_at <= ? AND (sm.msg_data LIKE ? ESCAPE '!') ORDER BY sm.id DESC LIMIT ?`);
  assert.deepEqual(pool.calls[0].params, ['message', 'u1', '2026-12-08 00:00:00.000', '2026-12-09 00:00:00.000', '%mark%', 1001]);
  assert.deepEqual(pool.stats(), { acquired: 1, released: 1 });

  // 无关键词：不做 LIKE 粗筛，直接取到目标页 + 1；分页
  const plain = await service.messages({}, { keyword: '  ', limit: 2, offset: 1 });
  assert.deepEqual([plain.keyword, plain.count, plain.total, plain.hasMore, plain.limit, plain.offset], ['', 1, 2, false, 2, 1]);
  assert.deepEqual(plain.messages.map((m) => m.msg_id), ['m5']);
  assert.equal(pool.calls.at(-1).sql, `${MSG_SELECT}ORDER BY sm.id DESC LIMIT ?`);
  assert.deepEqual(pool.calls.at(-1).params, ['message', 4], 'offset + limit + 1');

  // 关键词含引号：原样与 JSON 转义两种形态分别粗筛
  await service.messages({}, { keyword: 'say "hi', limit: 10, offset: 0 });
  assert.equal(pool.calls.at(-1).sql.includes("AND (sm.msg_data LIKE ? ESCAPE '!' OR sm.msg_data LIKE ? ESCAPE '!') "), true);
  assert.deepEqual(pool.calls.at(-1).params.slice(1), ['%say "hi%', '%say \\"hi%', 1001]);

  // 非法时间界：告警并忽略
  const { service: svc2, log } = make(pool, { stageProgressEnabled: () => false });
  await svc2.messages({ from: 'x', to: 'y' }, { keyword: 'mark', limit: 10, offset: 0 });
  assert.deepEqual(log.warns, ['ignoring unparseable monitor messages from=x', 'ignoring unparseable monitor messages to=y']);
});

test('messages：正文含 <stage>/<summary> 时按该轮 USER 消息的阶段进度标记决定是否清洗；扫描超 1000 行置 scan_capped；SQL 异常回降级体', async () => {
  const staged = textNode('ASSISTANT', '<stage>正在执行相关工具操作</stage>最终 回答 <summary>小结</summary>');
  const oneRow = [msgRow(30, 'ASSISTANT', staged, '2026-12-08T02:00:00.000Z')];
  const probe = (sql) => sql.startsWith('SELECT msg_data FROM session_message WHERE session_id = ?');
  // 开关关闭：该轮 USER 消息标记为 true → 清洗（并查前序 USER 消息）
  const pool = fakeDb(bySql([
    [(sql) => sql.startsWith('SELECT sm.id, sm.session_id, sm.msg_id'), oneRow],
    [probe, [{ msg_data: node({ role: 'USER', metadata: { agent_stage_progress: true }, content: [{ type: 'text', text: '问' }] }) }]],
  ]));
  let body = await make(pool, { stageProgressEnabled: () => false }).service.messages({}, { keyword: null, limit: 10, offset: 0 });
  assert.equal(body.messages[0].content, '最终 回答');
  assert.equal(pool.calls.at(-1).sql, "SELECT msg_data FROM session_message WHERE session_id = ? AND role = 'USER' AND id < ? ORDER BY id DESC LIMIT 5");
  assert.deepEqual(pool.calls.at(-1).params, ['sid-a:gw-1', 30]);
  // 开关开启：一律清洗，不查前序 USER 消息
  body = await make(pool, { stageProgressEnabled: () => true }).service.messages({}, { keyword: null, limit: 10, offset: 0 });
  assert.equal(body.messages[0].content, '最终 回答');
  assert.equal(pool.calls.filter((c) => probe(c.sql)).length, 1);
  // 开关关闭且该轮未标记：不清洗
  const offPool = fakeDb(bySql([
    [(sql) => sql.startsWith('SELECT sm.id, sm.session_id, sm.msg_id'), oneRow],
    [probe, [{ msg_data: textNode('USER', '问') }]],
  ]));
  body = await make(offPool, { stageProgressEnabled: () => false }).service.messages({}, { keyword: null, limit: 10, offset: 0 });
  assert.equal(body.messages[0].content, '<stage>正在执行相关工具操作</stage>最终 回答 <summary>小结</summary>');

  // 扫描封顶：关键词路径扫过 1000 行即停（scan_capped=true），已扫到的行照常分页
  const many = Array.from({ length: 1001 }, (_, i) => msgRow(10_000 - i, 'USER', textNode('USER', `mark 第 ${i} 条`), '2026-12-08T02:00:00.000Z'));
  const capped = await make(fakeDb(bySql([[(sql) => sql.startsWith('SELECT sm.id, sm.session_id, sm.msg_id'), many]]))).service
    .messages({}, { keyword: 'mark', limit: 10, offset: 0 });
  assert.deepEqual([capped.scan_capped, capped.total, capped.messages.length], [true, 1000, 10]);

  const svc = new MonitorService({ pool: fakeDb(() => new Error('db down')), log: quiet() });
  assert.deepEqual(await svc.messages({}, {}), { messages: [], count: 0, hasMore: false, error: 'db down' });
});

// ── qa-export ──

const QA_SELECT = 'SELECT sm.id, sm.session_id, sm.role, sm.msg_data, sm.created_at, sm.trace_id, su.session_id AS business_sid, su.user_id, su.title AS remark '
  + "FROM session_message sm JOIN session_user su ON SUBSTRING_INDEX(sm.session_id, ':', 1) = su.session_id COLLATE utf8mb4_unicode_ci "
  + "OR SUBSTRING_INDEX(sm.session_id, ':', -1) = su.session_id COLLATE utf8mb4_unicode_ci WHERE sm.kind = ? AND sm.role IN ('USER', 'ASSISTANT') ";
const row = (id, sid, role, data, createdAt, extra = {}) => ({
  id, session_id: `${sid}:gw`, role, msg_data: data, created_at: at(createdAt), trace_id: null, business_sid: sid, user_id: 'u1', remark: `标题 ${sid}`, ...extra,
});

/**
 * 样本（按业务会话、归档行 id 升序）：
 * sid-a：问一 →（纯工具调用）→ 第一段 →（确认恢复控制消息）→ 第二段 →（空白提问）→ 无提问的回答 → 问三 → 答三
 * sid-b：问四 → 答四 → 问五（无回答）
 */
function qaRows() {
  return [
    row(1, 'sid-a', 'USER', textNode('USER', '  问一  '), '2026-12-08T01:00:00.000Z', { trace_id: 'trace-q1' }),
    row(2, 'sid-a', 'ASSISTANT', node({ role: 'ASSISTANT', content: [{ type: 'tool_use', id: 't1', name: 'echo' }] }), '2026-12-08T01:00:05.000Z', { trace_id: 'trace-only-tool' }),
    row(3, 'sid-a', 'ASSISTANT', textNode('ASSISTANT', '第一段'), '2026-12-08T01:00:06.000Z'),
    row(4, 'sid-a', 'ASSISTANT', node({ role: 'USER', metadata: { agentscope_confirm_results: '[]' }, content: [{ type: 'text', text: '人工已批准上述工具调用' }] }), '2026-12-08T01:00:07.000Z'),
    row(5, 'sid-a', 'ASSISTANT', textNode('ASSISTANT', '第二段'), '2026-12-08T01:00:08.000Z', { trace_id: 'trace-a2' }),
    row(6, 'sid-a', 'USER', textNode('USER', '   '), '2026-12-08T01:01:00.000Z'),
    row(7, 'sid-a', 'ASSISTANT', textNode('ASSISTANT', '无提问的回答'), '2026-12-08T01:01:05.000Z'),
    row(8, 'sid-a', 'USER', textNode('USER', '问三'), '2026-12-08T01:02:00.000Z'),
    row(9, 'sid-a', 'ASSISTANT', textNode('ASSISTANT', '答三'), '2026-12-08T01:02:05.000Z'),
    row(10, 'sid-b', 'USER', textNode('USER', '问四 =SUM(A1)'), '2026-12-08T02:00:00.000Z', { trace_id: 'trace-q4' }),
    row(11, 'sid-b', 'ASSISTANT', textNode('ASSISTANT', '答四, 含"引号"'), '2026-12-08T02:00:03.000Z'),
    row(12, 'sid-b', 'USER', textNode('USER', '问五'), '2026-12-08T02:05:00.000Z'),
  ];
}

const T = (time) => display(`2026-12-08T${time}000Z`);
/** 样本在无上界时的全部轮次（单元格）。 */
const ALL_TURNS = [
  ['u1', 'sid-a', '标题 sid-a', T('01:00:00.'), '问一', T('01:00:08.'), '第一段\n\n第二段', 'trace-q1'],
  ['u1', 'sid-a', '标题 sid-a', T('01:02:00.'), '问三', T('01:02:05.'), '答三', ''],
  ['u1', 'sid-b', '标题 sid-b', T('02:00:00.'), '问四 =SUM(A1)', T('02:00:03.'), '答四, 含"引号"', 'trace-q4'],
  ['u1', 'sid-b', '标题 sid-b', T('02:05:00.'), '问五', '', '', ''],
];

const parseCsv = (body) => {
  const rows = [];
  for (const line of body.subarray(3).toString('utf8').split('\r\n').filter(Boolean)) {
    const cells = [];
    const re = /"((?:""|[^"])*)"(?:,|$)/g;
    let m;
    while ((m = re.exec(line))) cells.push(m[1].replace(/""/g, '"'));
    rows.push(cells);
  }
  return rows;
};
const qaPool = () => fakeDb(bySql([[(sql) => sql.startsWith(QA_SELECT), qaRows()]]));
const NOW = new Date(2026, 11, 8, 9, 5, 7);

test('qa-export：以 USER 消息为轮次边界，之后的 ASSISTANT 文本合并为一轮回答；提问晚于 to 即收尾该会话；CSV 带 BOM 与响应头', async () => {
  const pool = qaPool();
  const { service, log } = make(pool, { stageProgressEnabled: () => false, now: () => NOW });
  const out = await service.qaExport({ userId: 'u1', from: '2026-12-08T00:00:00Z', to: '2026-12-08T01:30:00Z' }, { keyword: '  ' });
  assert.equal(out.status, 200);
  assert.deepEqual(out.headers, {
    'Content-Type': 'text/csv;charset=UTF-8',
    'Content-Disposition': 'attachment; filename="monitor-qa-20261208-090507.csv"',
    'Cache-Control': 'no-store',
    'X-Export-Truncated': 'false',
    'X-Export-Turns': '2',
  });
  assert.deepEqual(log.warns, []);
  assert.deepEqual([...out.body.subarray(0, 3)], [0xEF, 0xBB, 0xBF], 'UTF-8 BOM（Excel 直接打开）');
  const [header, ...data] = parseCsv(out.body);
  assert.deepEqual(header, ['用户', '会话ID', '会话标题', '提问时间', '用户提问', '回答时间', '助手回答', 'trace_id']);
  assert.deepEqual(data, ALL_TURNS.slice(0, 2), '问三之后 sid-b 的提问晚于 to → 不导出');
  // 取数：与 messages 同源；SQL 只约束 from（to 在应用侧判定提问时间）；按业务会话、归档行 id 升序
  assert.equal(pool.calls[0].sql, `${QA_SELECT}AND su.user_id = ? AND sm.created_at >= ? ORDER BY su.session_id, sm.id LIMIT ?`);
  assert.deepEqual(pool.calls[0].params, ['message', 'u1', '2026-12-08 00:00:00.000', QA_EXPORT_SCAN_ROWS + 1]);
  assert.deepEqual(pool.stats(), { acquired: 1, released: 1 });
});

test('qa-export：无上界导出全部轮次（无回答的轮也成行）；to 之后的提问先落上一轮再收尾；关键词轮级过滤；非法 to 告警后忽略', async () => {
  const { service, log } = make(qaPool(), { stageProgressEnabled: () => false, now: () => NOW });
  let out = await service.qaExport({}, { keyword: null });
  assert.equal(out.headers['X-Export-Turns'], '4');
  assert.deepEqual(parseCsv(out.body).slice(1), ALL_TURNS);
  // to=01:00:30：问一照常导出（空白提问晚于 to → sid-a 收尾），sid-b 的提问也晚于 to
  out = await service.qaExport({ to: '2026-12-08T01:00:30Z' }, { keyword: null });
  assert.deepEqual([out.headers['X-Export-Turns'], out.headers['X-Export-Truncated']], ['1', 'false']);
  assert.deepEqual(parseCsv(out.body).slice(1), [ALL_TURNS[0]]);
  // 关键词：命中提问（问三）或回答（第二段 → 问一）的轮
  out = await service.qaExport({}, { keyword: '第二段' });
  assert.deepEqual([out.headers['X-Export-Turns'], parseCsv(out.body)[1][4]], ['1', '问一']);
  out = await service.qaExport({}, { keyword: '问三' });
  assert.deepEqual([out.headers['X-Export-Turns'], parseCsv(out.body)[1][4]], ['1', '问三']);
  out = await service.qaExport({}, { keyword: '不存在的词' });
  assert.equal(out.headers['X-Export-Turns'], '0');
  // 非法 to：告警并忽略上界
  out = await service.qaExport({ to: '明天' }, { keyword: null });
  assert.equal(out.headers['X-Export-Turns'], '4');
  assert.deepEqual(log.warns, ['monitor qa export: invalid to=明天 — 忽略时间上界']);
});
test('qa-export：扫描行数触顶 / 轮数触顶 → X-Export-Truncated:true；SQL 异常回 500 JSON', async () => {
  // 扫描行数触顶：超过 200000 行即停（全是无提问的回答 → 0 轮）
  const many = Array.from({ length: QA_EXPORT_SCAN_ROWS + 2 }, (_, i) => row(i + 1, 'sid-a', 'ASSISTANT', textNode('ASSISTANT', `答 ${i}`), '2026-12-08T01:00:00.000Z'));
  const huge = await make(fakeDb(bySql([[(sql) => sql.startsWith(QA_SELECT), many]]))).service.qaExport({}, { keyword: null });
  assert.deepEqual([huge.headers['X-Export-Truncated'], huge.headers['X-Export-Turns']], ['true', '0']);
  // 轮数触顶：满 5000 轮后停止扫描
  const turns = Array.from({ length: QA_EXPORT_MAX_TURNS + 3 }, (_, i) => row(i * 2 + 1, 'sid-a', 'USER', textNode('USER', `问 ${i}`), '2026-12-08T01:00:00.000Z'));
  const full = await make(fakeDb(bySql([[(sql) => sql.startsWith(QA_SELECT), turns]]))).service.qaExport({}, { keyword: null });
  assert.deepEqual([full.headers['X-Export-Truncated'], full.headers['X-Export-Turns']], ['true', String(QA_EXPORT_MAX_TURNS)]);
  // 恰好 5000 轮未超：不截断
  const exact = await make(fakeDb(bySql([[(sql) => sql.startsWith(QA_SELECT), turns.slice(0, QA_EXPORT_MAX_TURNS)]]))).service.qaExport({}, { keyword: null });
  assert.deepEqual([exact.headers['X-Export-Truncated'], exact.headers['X-Export-Turns']], ['false', String(QA_EXPORT_MAX_TURNS)]);
  // 异常：500 + application/json {error}
  const svc = new MonitorService({ pool: fakeDb(() => new Error('db down')), log: quiet() });
  const failed = await svc.qaExport({}, { keyword: null });
  assert.equal(failed.status, 500);
  assert.deepEqual(failed.headers, { 'Content-Type': 'application/json' });
  assert.deepEqual(JSON.parse(failed.body.toString('utf8')), { error: 'db down' });
});

test('qa-export：trace 取提问行优先、否则回答行；阶段进度按轮开关清洗回答；无正文消息跳过', async () => {
  const rows = [
    row(1, 'sid-a', 'USER', node({ role: 'USER', metadata: { agent_stage_progress: true }, content: [{ type: 'text', text: '问' }] }), '2026-12-08T01:00:00.000Z'),
    row(2, 'sid-a', 'ASSISTANT', textNode('ASSISTANT', '<stage>正在执行相关工具操作</stage>回答<summary>小结</summary>'), '2026-12-08T01:00:05.000Z', { trace_id: 'trace-a' }),
    row(3, 'sid-a', 'USER', textNode('USER', '问二'), '2026-12-08T01:01:00.000Z', { trace_id: 'trace-q2' }),
    row(4, 'sid-a', 'ASSISTANT', textNode('ASSISTANT', '答二'), '2026-12-08T01:01:05.000Z', { trace_id: 'trace-a2' }),
    row(5, 'sid-b', 'USER', textNode('USER', '问三'), '2026-12-08T01:02:00.000Z'),
    row(6, 'sid-b', 'ASSISTANT', textNode('ASSISTANT', '<stage>不该清洗</stage>回答三'), '2026-12-08T01:02:05.000Z', { trace_id: 'trace-a3' }),
  ];
  const out = await make(fakeDb(bySql([[(sql) => sql.startsWith(QA_SELECT), rows]])), { stageProgressEnabled: () => false, now: () => NOW }).service
    .qaExport({}, { keyword: null });
  assert.deepEqual(parseCsv(out.body).slice(1).map((r) => [r[4], r[6], r[7]]), [
    ['问', '回答', 'trace-a'],
    ['问二', '答二', 'trace-q2'],
    ['问三', '<stage>不该清洗</stage>回答三', 'trace-a3'],
  ]);
  // 开关开启：各轮回答一律清洗
  const on = await make(fakeDb(bySql([[(sql) => sql.startsWith(QA_SELECT), rows]])), { stageProgressEnabled: () => true, now: () => NOW }).service
    .qaExport({}, { keyword: null });
  assert.deepEqual(parseCsv(on.body).slice(1).map((r) => r[6]), ['回答', '答二', '回答三']);
});

// ── 服务器接线 ──

/** 假响应：记下状态码、响应头与正文。 */
function fakeRes() {
  return {
    statusCode: 0, headers: null, chunks: [], ended: false, headersSent: false,
    writeHead(code, headers) { this.statusCode = code; this.headers = headers; this.headersSent = true; return this; },
    end(body) { this.chunks.push(body == null ? '' : body); this.ended = true; return this; },
  };
}

const stub = (monitor) => {
  const svc = Object.create(OafServerService.prototype);
  svc.monitor = monitor;
  return svc;
};

test('路由：/debug/monitor/{overview,tools,sessions,messages,qa-export}；查询参数按 Spring 语义（AF 实测矩阵）；其余子路径 404', async () => {
  const calls = [];
  const svc = stub({
    overview: async (scope) => { calls.push(['overview', scope]); return { connected: true, tool_calls: 1 }; },
    tools: async (scope, limit) => { calls.push(['tools', scope, limit]); return { connected: true, tools: [], recent: [] }; },
    sessions: async (scope, p) => { calls.push(['sessions', scope, p]); return { sessions: [], count: 0 }; },
    messages: async (scope, p) => { calls.push(['messages', scope, p]); return { messages: [], count: 0 }; },
    qaExport: async (scope, p) => { calls.push(['qaExport', scope, p]); return { status: 200, headers: { 'Content-Type': 'text/csv;charset=UTF-8', 'X-Export-Turns': '1' }, body: Buffer.from('\uFEFF"用户"\r\n') }; },
  });
  const req = (url, method = 'GET') => ({ url, method, headers: {} });
  const get = async (url) => {
    const res = fakeRes();
    await svc.dispatch(() => svc.handleDebugMonitor(req(url), res), req(url), res);
    return res;
  };
  const none = { userId: null, from: null, to: null };

  let res = await get('/debug/monitor/overview?userId=u1&from=2000-01-01T00%3A00%3A00Z&to=2099-12-31T23%3A59%3A59Z');
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.headers, { 'Content-Type': 'application/json' });
  assert.deepEqual(JSON.parse(res.chunks[0]), { connected: true, tool_calls: 1 });
  assert.deepEqual(calls[0], ['overview', { userId: 'u1', from: '2000-01-01T00:00:00Z', to: '2099-12-31T23:59:59Z' }]);
  // 缺省参数：tools limit 50；sessions limit 100 offset 0 onlyProblem false；messages limit 100 offset 0
  res = await get('/debug/monitor/tools');
  assert.deepEqual(calls[1], ['tools', none, 50]);
  res = await get('/debug/monitor/sessions');
  assert.deepEqual(calls[2], ['sessions', none, { keyword: null, onlyProblem: false, limit: 100, offset: 0 }]);
  res = await get('/debug/monitor/messages');
  assert.deepEqual(calls[3], ['messages', none, { keyword: null, limit: 100, offset: 0 }]);
  // 布尔认 true/on/yes/1（不分大小写）；空值取默认；keyword 原样交给服务层
  await get('/debug/monitor/sessions?onlyProblem=ON&limit=&offset=&keyword=abc');
  assert.deepEqual(calls[4], ['sessions', none, { keyword: 'abc', onlyProblem: true, limit: 100, offset: 0 }]);
  await get('/debug/monitor/sessions?onlyProblem=0&limit=7&offset=3');
  assert.deepEqual(calls[5], ['sessions', none, { keyword: null, onlyProblem: false, limit: 7, offset: 3 }]);
  await get('/debug/monitor/tools?limit=7&userId=');
  assert.deepEqual(calls[6], ['tools', { userId: '', from: null, to: null }, 7], '空串是有效值（不取默认）');
  await get('/debug/monitor/qa-export?keyword=echo');
  assert.deepEqual(calls[7], ['qaExport', none, { keyword: 'echo' }]);
  // qa-export：原始字节 + 自定义响应头
  res = await get('/debug/monitor/qa-export?keyword=echo');
  assert.deepEqual(res.headers, { 'Content-Type': 'text/csv;charset=UTF-8', 'X-Export-Turns': '1' });
  assert.deepEqual(res.chunks[0], Buffer.from('\uFEFF"用户"\r\n'), '原始字节透传');

  // 数字：去掉全部空白后解析，另认 Integer.decode 的 0x / # 十六进制；仅空白的包装类型 Integer 视同缺失 → 默认 50
  await get('/debug/monitor/tools?limit=%200x10%20');
  await get('/debug/monitor/tools?limit=007');
  await get('/debug/monitor/tools?limit=+');
  await get('/debug/monitor/tools?limit=+%20');
  await get('/debug/monitor/tools?limit=%09');
  await get('/debug/monitor/tools?limit=+7');
  assert.deepEqual(calls.slice(-6).map((c) => c[2]), [16, 7, 50, 50, 50, 7]);
  // 基本类型 int / boolean：两端空白不计、不分大小写
  await get('/debug/monitor/sessions?onlyProblem=%20YES%20&limit=%202%20&offset=+%203');
  assert.deepEqual(calls.at(-1), ['sessions', none, { keyword: null, onlyProblem: true, limit: 2, offset: 3 }]);
  // 类型不匹配：Spring 无专门处理 → 500 internal_error。
  // 仅空白对基本类型（int limit / offset、boolean onlyProblem）是类型不匹配，对包装类型（tools 的 Integer limit）不是
  for (const url of ['/debug/monitor/tools?limit=abc', '/debug/monitor/tools?limit=1.5', '/debug/monitor/tools?limit=%20%2B',
    '/debug/monitor/tools?limit=%C2%A0', '/debug/monitor/tools?limit=0x', '/debug/monitor/tools?limit=2147483648', '/debug/monitor/tools?limit=9223372036854775807',
    '/debug/monitor/sessions?limit=99999999999', '/debug/monitor/sessions?limit=+', '/debug/monitor/sessions?offset=%20%09', '/debug/monitor/sessions?onlyProblem=+',
    '/debug/monitor/sessions?onlyProblem=maybe', '/debug/monitor/messages?offset=x', '/debug/monitor/messages?limit=++']) {
    res = await get(url);
    assert.deepEqual([res.statusCode, JSON.parse(res.chunks[0])], [500, { error: 'internal_error', message: '服务器内部错误，请稍后重试' }], url);
  }
  // 方法不匹配：AF 无专门处理 → 500 internal_error
  const post = fakeRes();
  await svc.dispatch(() => svc.handleDebugMonitor(req('/debug/monitor/overview', 'POST'), post), req('/debug/monitor/overview', 'POST'), post);
  assert.deepEqual([post.statusCode, JSON.parse(post.chunks[0])], [500, { error: 'internal_error', message: '服务器内部错误，请稍后重试' }]);
  // 未知子路径：404 not_found，不触碰数据层
  res = await get('/debug/monitor/unknown');
  assert.deepEqual([res.statusCode, JSON.parse(res.chunks[0])], [404, { error: 'not_found', message: '请求的资源不存在: debug/monitor/unknown' }]);
  assert.equal(calls.length, 9 + 6 + 1, '未知子路径 / 被拒请求不触碰数据层');
});

test('远程确认行 TTL 读 env AGENT_REMOTE_CONFIRM_TTL_HOURS（缺省 24h；非正数 / 非法回缺省）', () => {
  const ttl = (env) => MonitorService.remoteConfirmTtlSecondsFromEnv(env);
  assert.equal(ttl({}), 86400);
  assert.equal(ttl({ AGENT_REMOTE_CONFIRM_TTL_HOURS: '2.5' }), 9000);
  assert.equal(ttl({ AGENT_REMOTE_CONFIRM_TTL_HOURS: ' 48 ' }), 172800);
  for (const bad of ['0', ' 0 ', '-3', 'abc', '']) assert.equal(ttl({ AGENT_REMOTE_CONFIRM_TTL_HOURS: bad }), 86400, JSON.stringify(bad));
});

test('迁移脚本：confirm_context 补 confirm_key（AF V7：本地 HITL 恒 local）与 idx_created_at', () => {
  const source = readFileSync(new URL('../../packages/oaf-server/lib/index.js', import.meta.url), 'utf8');
  assert.ok(source.includes("ALTER TABLE confirm_context ADD COLUMN confirm_key VARCHAR(191) NOT NULL DEFAULT 'local'"));
  assert.ok(source.includes('ALTER TABLE confirm_context ADD KEY idx_created_at (created_at)'));
});
