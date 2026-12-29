/**
 * threads 的列表 / 详情 / PATCH 与路由方法语义——AF `controller/ThreadController`、
 * `SessionStreamController`、`ConfirmController`、`SessionContextController` 的对位。
 * 规范出处：AF 源码（SQL、upsertColumn、键序）与 Java harness 的实测矩阵
 * （映射已存在但方法不支持 → 500 internal_error；尾随斜杠 / 未映射子路径 → 404）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import OafServerService, { SessionStore } from '../../packages/oaf-server/lib/index.js';

const at = (iso) => new Date(iso);
const SH = 'Asia/Shanghai';
/** UTC 时刻 → 显示时区的 ISO_OFFSET_DATE_TIME（未设置 AGENT_DISPLAY_TIMEZONE 时的缺省）。 */
const display = (iso) => {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: SH, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'longOffset' }).formatToParts(new Date(iso))
    .reduce((acc, part) => { acc[part.type] = part.value; return acc; }, {});
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}${p.timeZoneName.replace(/^GMT/, '')}`;
};

/** 假数据源：记录每条 (sql, params)；script(sql, params) → 行数组 / { affectedRows } / Error（抛出）。 */
function fakePool(script = () => []) {
  const calls = [];
  const query = async (sql, params = []) => {
    const norm = sql.replace(/\s+/g, ' ').trim();
    calls.push({ sql: norm, params });
    const out = script(norm, params);
    if (out instanceof Error) throw out;
    return Array.isArray(out) || out == null ? [out ?? [], []] : [out, []];
  };
  return { calls, query };
}
const fakeDb = fakePool;

const bySql = (table) => (sql, params) => {
  for (const [needle, out] of table) {
    if (typeof needle === 'function' ? needle(sql, params) : sql.includes(needle)) return typeof out === 'function' ? out(sql, params) : out;
  }
  return [];
};

const stub = (pool) => {
  const svc = Object.create(OafServerService.prototype);
  svc.pool = pool;
  svc.runtimes = new Map();
  svc.store = new SessionStore(pool);
  return svc;
};

function fakeRes() {
  return {
    statusCode: 0, headers: null, chunks: [], ended: false, headersSent: false,
    writeHead(code, headers) { this.statusCode = code; this.headers = headers; this.headersSent = true; return this; },
    end(body) { this.chunks.push(body == null ? '' : body); this.ended = true; return this; },
  };
}

const req = (url, method = 'GET', headers = {}) => ({ url, method, headers });

// ── 列表 ──

const LIST_INNER = 'SELECT su.session_id, su.user_id, su.title, su.model, su.created_at, su.updated_at, '
  + '(SELECT MAX(l.created_at) FROM dsh_session_log l WHERE l.session_id = su.session_id) AS state_updated_at ';
const LIST_ORDER = ' ORDER BY GREATEST(t.updated_at, COALESCE(t.state_updated_at, t.created_at)) DESC';
const listRow = (sid, user, title, model, created, updated, state) => ({ session_id: sid, user_id: user, title, model, created_at: at(created), updated_at: at(updated), state_updated_at: state == null ? null : at(state) });

test('列表：session_user 驱动、不限条数；updated_at 取 su.updated_at 与状态轨最近写入时间的较大者；键序 session_id/thread_id/user_id/title/model/updated_at', async () => {
  const rows = [
    listRow('slug__t-1', 'u1', '甲', 'm1', '2026-12-01T00:00:00.000Z', '2026-12-08T01:00:00.000Z', '2026-12-08T01:05:00.000Z'),
    listRow('plain-2', 'u2', null, null, '2026-12-02T00:00:00.000Z', '2026-12-08T02:00:00.000Z', null),
    listRow('slug__t-3', 'u3', '丙', 'm3', '2026-12-03T00:00:00.000Z', '2026-12-03T00:00:01.000Z', null),
    ...Array.from({ length: 260 }, (_, i) => listRow(`s-${i}`, 'u', `t${i}`, '', '2026-11-01T00:00:00.000Z', '2026-11-02T00:00:00.000Z', null)),
  ];
  const pool = fakeDb(bySql([['FROM session_user su', rows]]));
  const svc = stub(pool);
  const all = await svc.store.listSessions('');
  assert.equal(all.length, 263, '不限条数（AF 无 LIMIT）');
  assert.deepEqual(all.slice(0, 3), [
    { session_id: 'slug__t-1', thread_id: 't-1', user_id: 'u1', title: '甲', model: 'm1', updated_at: display('2026-12-08T01:05:00.000Z') },
    { session_id: 'plain-2', thread_id: 'plain-2', user_id: 'u2', title: '', model: '', updated_at: display('2026-12-08T02:00:00.000Z') },
    { session_id: 'slug__t-3', thread_id: 't-3', user_id: 'u3', title: '丙', model: 'm3', updated_at: display('2026-12-03T00:00:01.000Z') },
  ]);
  assert.deepEqual(Object.keys(all[0]), ['session_id', 'thread_id', 'user_id', 'title', 'model', 'updated_at']);
  assert.equal(pool.calls[0].sql, `SELECT t.* FROM (${LIST_INNER}FROM session_user su ) t${LIST_ORDER}`);
  assert.deepEqual(pool.calls[0].params, []);
  // 指定 userId：行按 user_id 过滤，输出的 user_id 是规范化后的请求者
  pool.calls.length = 0;
  const mine = await svc.store.listSessions('u1');
  assert.equal(mine.length, 263);
  assert.ok(mine.every((r) => r.user_id === 'u1'), 'user_id 回显请求者');
  assert.equal(pool.calls[0].sql, `SELECT t.* FROM (${LIST_INNER}FROM session_user su WHERE su.user_id = ? ) t${LIST_ORDER}`);
  assert.deepEqual(pool.calls[0].params, ['u1']);
  // 查询失败：只告警并回已取到的空列表（AF List threads failed）
  const originalWarn = console.warn;
  const warns = [];
  console.warn = (m) => warns.push(m);
  try {
    assert.deepEqual(await stub(fakeDb(() => new Error('db down'))).store.listSessions(''), []);
  } finally {
    console.warn = originalWarn;
  }
  assert.deepEqual(warns, ['List threads failed: db down']);
});

test('GET /threads：网关头非空白时优先，否则回落 userId 查询参数（再规范化）；方法不支持 500；尾随斜杠 404', async () => {
  const svc = stub(fakePool());
  const calls = [];
  svc.store.listSessions = async (userId) => { calls.push(userId); return [{ session_id: 's', thread_id: 's', user_id: userId, title: '', model: '', updated_at: '' }]; };
  const get = async (url, method = 'GET', headers = {}) => {
    const r = fakeRes();
    await svc.dispatch(() => svc.handleThreads(req(url, method, headers), r), req(url, method, headers), r);
    return r;
  };
  const first = await get('/threads');
  assert.deepEqual([first.statusCode, JSON.parse(first.chunks[0]).length], [200, 1]);
  await get('/threads', 'GET', { 'x-user-id': ' u-1 ' });
  await get('/threads?userId=u-2', 'GET', { 'x-user-id': 'u-1' });
  await get('/threads?userId=u-3', 'GET', { 'x-user-id': '   ' });
  await get('/threads?userId=%20', 'GET', { 'x-user-id': '' });
  await get('/threads?userId=u-5');
  assert.deepEqual(calls, ['', 'u-1', 'u-1', 'u-3', '', 'u-5'], '空白头回落查询参数；空白参数 = 全量');
  // 映射已存在但方法不支持：AF 无专门处理 → 500 internal_error
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
    const wrong = await get('/threads', method);
    assert.deepEqual([wrong.statusCode, JSON.parse(wrong.chunks[0])], [500, { error: 'internal_error', message: '服务器内部错误，请稍后重试' }], method);
  }
  // 尾随斜杠：Spring 6 不再匹配 → 404，资源路径不带尾斜杠
  const slashed = await get('/threads/');
  assert.deepEqual([slashed.statusCode, JSON.parse(slashed.chunks[0])], [404, { error: 'not_found', message: '请求的资源不存在: threads' }]);
});

// ── 详情 ──

test('详情：updated_at 取状态轨（dsh 会话日志）最近写入时间，无记录为空串，查询失败也回空串', async () => {
  const pool = fakePool(bySql([
    ['SELECT session_id, user_id, title, model, title_source, updated_at FROM session_user', [{ session_id: 's1', user_id: 'u1', model: 'm', updated_at: at('2026-12-01T00:00:00.000Z') }]],
    ['SELECT MAX(created_at) AS updated_at FROM dsh_session_log', [{ updated_at: at('2026-12-08T02:00:00.000Z') }]],
  ]));
  const svc = stub(pool);
  svc.ownedBy = async () => true;
  svc.buildHistory = async () => ({ messages: [], hasMore: false, nextBeforeId: null });
  svc.pendingConfirmOf = async () => null;
  svc.filesOf = async () => [];
  svc.contextViewOf = async () => [];
  const res = fakeRes();
  await svc.handleThreadDetail(req('/threads/s1'), res, 's1');
  assert.equal(res.statusCode, 200);
  assert.deepEqual(Object.keys(JSON.parse(res.chunks[0])), ['session_id', 'user_id', 'model', 'updated_at', 'pendingConfirm', 'files', 'hasMore', 'nextBeforeId', 'context', 'messages']);
  assert.equal(JSON.parse(res.chunks[0]).updated_at, display('2026-12-08T02:00:00.000Z'), '不是 session_user.updated_at');
  assert.equal(pool.calls.at(-1).sql, 'SELECT MAX(created_at) AS updated_at FROM dsh_session_log WHERE session_id = ?');
  assert.deepEqual(pool.calls.at(-1).params, ['s1']);
  // 无状态记录 → 空串
  const empty = stub(fakePool(bySql([
    ['FROM session_user', []],
    ['SELECT MAX(created_at) AS updated_at FROM dsh_session_log', [{ updated_at: null }]],
  ])));
  Object.assign(empty, { ownedBy: svc.ownedBy, buildHistory: svc.buildHistory, pendingConfirmOf: svc.pendingConfirmOf, filesOf: svc.filesOf, contextViewOf: svc.contextViewOf });
  const r2 = fakeRes();
  await empty.handleThreadDetail(req('/threads/s2'), r2, 's2');
  assert.deepEqual([r2.statusCode, JSON.parse(r2.chunks[0]).user_id, JSON.parse(r2.chunks[0]).updated_at], [200, null, '']);
  // 查询失败：告警 + 空串，不影响其余字段
  const originalWarn = console.warn;
  const warns = [];
  console.warn = (m) => warns.push(m);
  try {
    const broken = stub(fakePool());
    Object.assign(broken, { ownedBy: svc.ownedBy, buildHistory: svc.buildHistory, pendingConfirmOf: svc.pendingConfirmOf, filesOf: svc.filesOf, contextViewOf: svc.contextViewOf });
    broken.store.latestStateTime = async () => { throw new Error('db down'); };
    const r3 = fakeRes();
    await broken.handleThreadDetail(req('/threads/s3'), r3, 's3');
    assert.equal(JSON.parse(r3.chunks[0]).updated_at, '');
  } finally {
    console.warn = originalWarn;
  }
  assert.deepEqual(warns, ['getThread meta failed for s3: db down']);
});

// ── SessionStore：单列 upsert ──

test('单列 upsert（AF upsertColumn）：UPDATE 命中即返回；0 行补建占位行（user_id=unknown）并 ON DUPLICATE KEY 只补该列；失败只告警', async () => {
  // title
  let pool = fakeDb(bySql([['UPDATE session_user SET title = ?', { affectedRows: 1 }]]));
  let svc = stub(pool);
  await svc.store.upsertTitle('s1', '新标题');
  assert.equal(pool.calls.length, 1, '命中即返回');
  assert.equal(pool.calls[0].sql, "UPDATE session_user SET title = ?, title_source = 'manual', updated_at = NOW(3) WHERE session_id = ?");
  assert.deepEqual(pool.calls[0].params, ['新标题', 's1']);
  pool = fakeDb(bySql([['UPDATE session_user SET title = ?', { affectedRows: 0 }]]));
  await stub(pool).store.upsertTitle('unknown-sid', 'x'.repeat(600));
  assert.equal(pool.calls[1].sql, "INSERT INTO session_user (session_id, user_id, title, title_source, created_at, updated_at) VALUES (?, ?, ?, 'manual', NOW(3), NOW(3)) "
    + 'ON DUPLICATE KEY UPDATE title = VALUES(title), title_source = VALUES(title_source), updated_at = NOW(3)');
  assert.deepEqual(pool.calls[1].params, ['unknown-sid', 'unknown', 'x'.repeat(600)], '不截断标题（列宽由数据库裁决，与 AF 同）');
  // model
  pool = fakeDb(bySql([['UPDATE session_user SET model = ?', { affectedRows: 0 }]]));
  await stub(pool).store.upsertModel('unknown-sid', 'm-1');
  assert.equal(pool.calls[0].sql, 'UPDATE session_user SET model = ?, updated_at = NOW(3) WHERE session_id = ?');
  assert.deepEqual(pool.calls[0].params, ['m-1', 'unknown-sid']);
  assert.equal(pool.calls[1].sql, 'INSERT INTO session_user (session_id, user_id, model, created_at, updated_at) VALUES (?, ?, ?, NOW(3), NOW(3)) '
    + 'ON DUPLICATE KEY UPDATE model = VALUES(model), updated_at = NOW(3)');
  assert.deepEqual(pool.calls[1].params, ['unknown-sid', 'unknown', 'm-1']);
  // 失败只告警
  const originalWarn = console.warn;
  const warns = [];
  console.warn = (m) => warns.push(m);
  try {
    await stub(fakeDb(() => new Error('db down'))).store.upsertModel('s9', 'm');
    await stub(fakeDb(bySql([['UPDATE session_user SET title = ?', { affectedRows: 0 }], ['INSERT INTO session_user', new Error('db down')]]))).store.upsertTitle('s9', 't');
  } finally {
    console.warn = originalWarn;
  }
  assert.deepEqual(warns, ['SessionUserStore: upsert model failed for sid=s9: db down', 'SessionUserStore: upsert title failed for sid=s9: db down']);
});

// ── PATCH ──

const modelEnv = { LLM_MODEL_ID: 'm-default' };

test('PATCH：title 非空白才写（回显请求原值的字符串形态，不截断）；model 缺省不变、system/空清除、非可选值 400 unknown_model；先 title 后 model', async () => {
  const pool = fakeDb(bySql([
    ['UPDATE session_user SET title = ?', { affectedRows: 1 }],
    ['UPDATE session_user SET model = ?', { affectedRows: 1 }],
    ['SELECT session_id, user_id, title, model, title_source, updated_at FROM session_user', [{ session_id: 's1', user_id: 'u1', model: 'm-bound', title: '旧', title_source: 'auto', updated_at: at('2026-12-01T00:00:00.000Z') }]],
  ]));
  const svc = stub(pool);
  svc.ownedBy = async () => true;
  svc.runtimes.set('s1', {});
  svc.modelCatalog = {
    validateSelectable: async (id) => (['', 'system', 'm-1', 'm-default'].includes(String(id).trim()) ? null
      : (id === 'm-disabled' ? 'model_disabled' : 'unknown_model')),
  };
  const patch = async (body, sid = 's1') => {
    const r = fakeRes();
    await svc.handlePatchThread({ url: `/threads/${sid}`, method: 'PATCH', headers: {}, [Symbol.asyncIterator]: async function* () { yield Buffer.from(JSON.stringify(body)); } }, r, sid);
    return [r.statusCode, JSON.parse(r.chunks[0])];
  };
  const prev = { ...process.env };
  Object.assign(process.env, modelEnv);
  try {
    // 只改标题：回显请求里的 title；model 回当前绑定
    let [code, body] = await patch({ title: '新标题' });
    assert.deepEqual([code, body], [200, { session_id: 's1', title: '新标题', model: 'm-bound' }]);
    assert.deepEqual(Object.keys(body), ['session_id', 'title', 'model']);
    // 空白标题不写，但仍按请求原值回显
    pool.calls.length = 0;
    [code, body] = await patch({ title: '   ' });
    assert.deepEqual([code, body.title], [200, '   ']);
    assert.equal(pool.calls.some((c) => c.sql.startsWith('UPDATE session_user SET title')), false);
    // model：system / 空 → 清除（AF isSystemSelection）；托管名照存（无 env 同名清除特判）
    pool.calls.length = 0;
    [code, body] = await patch({ model: ' system ' });
    assert.deepEqual([code, body.model], [200, '']);
    assert.deepEqual(pool.calls[0].params, ['', 's1']);
    [code, body] = await patch({ model: 'm-1' });
    assert.deepEqual([code, body.model], [200, 'm-1'], '托管模型名直接绑定（AF 无 env 同名清除）');
    pool.calls.length = 0;
    [code, body] = await patch({ model: 'm-other' });
    assert.deepEqual([code, body], [400, { error: 'unknown_model', message: 'unknown_model: m-other' }]);
    assert.equal(pool.calls.length, 0, '被拒的模型不写库');
    [code, body] = await patch({ model: 'm-disabled' });
    assert.deepEqual([code, body], [400, { error: 'model_disabled', message: 'model_disabled: m-disabled' }]);
    // 两者同时给：先写标题再写模型
    pool.calls.length = 0;
    [code, body] = await patch({ title: 123, model: 'm-default' });
    assert.deepEqual([code, body], [200, { session_id: 's1', title: '123', model: 'm-default' }], '数字标题按 Jackson 的字符串强制转换回显');
    assert.deepEqual(pool.calls.map((c) => c.sql.replace(/title = \?.*$/, 'title = …').replace(/model = \?.*$/, 'model = …')),
      ['UPDATE session_user SET title = …', 'UPDATE session_user SET model = …']);
    // PATCH 打向未知会话：补建占位行，照常 200
    pool.calls.length = 0;
    [code, body] = await patch({ title: '先改名', model: 'system' }, 'never-chatted');
    assert.deepEqual([code, body], [200, { session_id: 'never-chatted', title: '先改名', model: '' }]);
    // 缺请求体：400 bad_request
    const r = fakeRes();
    await svc.handlePatchThread({ url: '/threads/s1', method: 'PATCH', headers: {}, [Symbol.asyncIterator]: async function* () {} }, r, 's1');
    assert.deepEqual([r.statusCode, JSON.parse(r.chunks[0])], [400, { error: 'bad_request', message: '请求体格式不合法，请检查 JSON 语法' }]);
    // 非归属：404 thread_not_found
    svc.ownedBy = async () => false;
    await assert.rejects(patch({ title: 'x' }, 'other'), (err) => err.status === 404 && err.error === 'thread_not_found');
  } finally {
    process.env = prev;
  }
});

// ── 路由方法矩阵 ──

test('/threads/{sid}/**：映射存在但方法不支持 → 500；未映射的子路径 → 404；映射表内的方法各进各的 handler', async () => {
  const svc = stub(fakePool());
  const hit = [];
  svc.ownedBy = async () => true;
  for (const name of ['handleThreadDetail', 'handleHistory', 'handleLlmCalls', 'handleStatus', 'handleSubscribe', 'handleStop', 'handleConfirmSync', 'handleConfirmStream', 'handleContextInject', 'handleContextList', 'handlePatchThread', 'handleDeleteThread', 'handleFileArchive']) {
    svc[name] = (rq, rs, sid) => { hit.push([name, sid]); rs.end('{}'); };
  }
  svc.handleContextRemove = (rq, rs, sid, key) => { hit.push(['handleContextRemove', sid, key]); rs.end('{}'); };
  const call = async (url, method = 'GET') => {
    const r = fakeRes();
    await svc.dispatch(() => svc.handleThreads(req(url, method), r), req(url, method), r);
    return r;
  };
  const INTERNAL = { error: 'internal_error', message: '服务器内部错误，请稍后重试' };
  // 正确方法 → 各自 handler
  await call('/threads/s1');
  await call('/threads/s1', 'PATCH');
  await call('/threads/s1', 'DELETE');
  await call('/threads/s1/history');
  await call('/threads/s1/llm-calls');
  await call('/threads/s1/status');
  await call('/threads/s1/subscribe');
  await call('/threads/s1/stop', 'POST');
  await call('/threads/s1/confirm', 'POST');
  await call('/threads/s1/confirm-stream', 'POST');
  await call('/threads/s1/context', 'POST');
  await call('/threads/s1/context');
  await call('/threads/s1/context/my%20key', 'DELETE');
  await call('/threads/s1/files/archive');
  assert.deepEqual(hit.map((h) => h[0]), ['handleThreadDetail', 'handlePatchThread', 'handleDeleteThread', 'handleHistory', 'handleLlmCalls', 'handleStatus', 'handleSubscribe',
    'handleStop', 'handleConfirmSync', 'handleConfirmStream', 'handleContextInject', 'handleContextList', 'handleContextRemove', 'handleFileArchive']);
  // 方法不支持 → 500 internal_error（不进 handler）
  hit.length = 0;
  for (const [url, method] of [['/threads/s1', 'PUT'], ['/threads/s1', 'POST'], ['/threads/s1/history', 'POST'], ['/threads/s1/status', 'POST'], ['/threads/s1/subscribe', 'POST'],
    ['/threads/s1/stop', 'GET'], ['/threads/s1/confirm', 'GET'], ['/threads/s1/confirm-stream', 'PUT'], ['/threads/s1/llm-calls', 'POST'], ['/threads/s1/context', 'PATCH'],
    ['/threads/s1/context', 'DELETE'], ['/threads/s1/context', 'PUT'], ['/threads/s1/context/k', 'PUT'], ['/threads/s1/context/k', 'GET'], ['/threads/s1/context/k', 'POST'],
    ['/threads/s1/files/archive', 'POST']]) {
    const r = await call(url, method);
    assert.deepEqual([r.statusCode, JSON.parse(r.chunks[0])], [500, INTERNAL], `${method} ${url}`);
  }
  assert.equal(hit.length, 0);
  // 未映射的子路径：任何方法都 404 not_found
  for (const [url, method] of [['/threads/s1/nope', 'GET'], ['/threads/s1/nope', 'POST'], ['/threads/s1/history/x', 'GET'], ['/threads/s1/context/', 'DELETE'], ['/threads/s1/files/archive/x', 'GET'], ['/threads/s1/files', 'GET']]) {
    const r = await call(url, method);
    assert.deepEqual([r.statusCode, JSON.parse(r.chunks[0])], [404, { error: 'not_found', message: `请求的资源不存在: ${url.slice(1)}` }], `${method} ${url}`);
  }
});

test('路由层：各顶级路径带方法白名单（映射存在但方法不支持 → 500 internal_error）；/threads/chat 仅 POST 进 chat，其余按会话 id 走 threads 路由', async () => {
  const routes = new Map();
  let fallback = null;
  const svc = Object.create(OafServerService.prototype);
  svc.ctx = {
    effect: (fn) => { fn(); return () => {}; },
    webServer: {
      register(route) { routes.set(`${route.kind}:${route.path}`, route); return () => {}; },
      registerFallback(fn) { fallback = typeof fn === 'function' ? fn : fn.handler; },
    },
  };
  const hit = [];
  for (const name of ['handleChat', 'handleRoot', 'handleHealth', 'handleMetadata', 'handleSystemPrompt', 'handleAgentCard', 'handleTools', 'handleA2A']) {
    svc[name] = (rq, rs) => { hit.push(name); rs.end('{}'); };
  }
  svc.mcpSummaries = () => [];
  svc.handleThreads = (rq, rs) => { hit.push('handleThreads'); rs.end('{}'); };
  svc.mountRoutes(svc.ctx.webServer);
  const invoke = async (path, method = 'GET') => {
    hit.length = 0;
    const route = routes.get(`exact:${path}`);
    assert.ok(route, `exact route ${path}`);
    const r = fakeRes();
    await route.handler(req(path, method), r);
    return r;
  };
  const INTERNAL = { error: 'internal_error', message: '服务器内部错误，请稍后重试' };
  // 顶级路径：方法白名单
  for (const [path, allowed] of [['/', ['GET', 'POST']], ['/health', ['GET']], ['/metadata', ['GET']],
    ['/system-prompt', ['GET']], ['/.well-known/agent-card.json', ['GET']], ['/tools', ['GET']], ['/mcp', ['GET']]]) {
    for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']) {
      const r = await invoke(path, method);
      // HEAD 对 GET 映射视同 GET（Spring 自动支持）
      if (allowed.includes(method) || (method === 'HEAD' && allowed.includes('GET'))) {
        assert.ok(r.statusCode === 0 || r.statusCode === 200, `${method} ${path} 进 handler`);
      } else {
        assert.deepEqual([r.statusCode, JSON.parse(r.chunks[0])], [500, INTERNAL], `${method} ${path}`);
        assert.equal(hit.length, 0);
      }
    }
  }
  // 白名单内的方法进对应 handler；HEAD 视同 GET（Spring 对 GET 映射自动支持 HEAD）
  await invoke('/health', 'GET');
  assert.deepEqual(hit, ['handleHealth']);
  await invoke('/', 'POST');
  assert.deepEqual(hit, ['handleA2A']);
  await invoke('/', 'HEAD');
  assert.deepEqual(hit, ['handleRoot']);
  await invoke('/health', 'HEAD');
  assert.deepEqual(hit, ['handleHealth']);
  // /threads/chat：POST 进 chat；GET / PUT 等按会话 id "chat" 走 threads 路由（Spring 取更具体的 /{sessionId} 映射或报方法不支持）
  await invoke('/threads/chat', 'POST');
  assert.deepEqual(hit, ['handleChat']);
  for (const method of ['GET', 'PUT', 'DELETE', 'PATCH']) {
    await invoke('/threads/chat', method);
    assert.deepEqual(hit, ['handleThreads'], method);
  }
  // 兜底：URI 含 ; → Spring 防火墙 404；其余 404 not_found
  let r = fakeRes();
  await fallback(req('/a;b', 'GET'), r);
  assert.equal(JSON.parse(r.chunks[0]).status, 404);
  assert.equal(JSON.parse(r.chunks[0]).error, 'Not Found');
  r = fakeRes();
  await fallback(req('/nope', 'GET'), r);
  assert.deepEqual(JSON.parse(r.chunks[0]), { error: 'not_found', message: '请求的资源不存在: nope' });
});
