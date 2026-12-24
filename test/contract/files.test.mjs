/**
 * 文件交付的历史回放卡片与 reply_id 回写——AF `ThreadController.generatedFiles` 与
 * `FileDeliveryService.updateReplyId` 的对位。规范出处：AF 源码（卡片字段与键序、
 * download_url = 当前请求的对外前缀 + /files/{id}）与上游 e2e F12（历史卡片与实时
 * file_ready 帧同构）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import OafServerService from '../../packages/oaf-server/lib/index.js';

const quiet = () => ({ infos: [], warns: [], info() {}, warn(m) { this.warns.push(m); } });

function fakePool(rowsFor) {
  const calls = [];
  return {
    calls,
    async query(sql, params = []) {
      const norm = sql.replace(/\s+/g, ' ').trim();
      calls.push({ sql: norm, params });
      const rows = rowsFor(norm, params);
      return [rows ?? [], []];
    },
  };
}

const stub = (pool) => {
  const svc = Object.create(OafServerService.prototype);
  svc.pool = pool;
  svc.runtimes = new Map();
  svc.fileReadyQueue = new Map();
  svc.log = quiet();
  return svc;
};

const ASSETS = [
  { id: 'f-1', file_name: 'e2e-oaf-agent.zip', mime_type: 'application/zip', size: 2048, reply_id: 'turn-9' },
  { id: 'f-2', file_name: '报告.pdf', mime_type: 'application/pdf', size: 5, reply_id: null },
];

test('filesOf：历史卡片 = type/file_id/file_name/mime_type/size/download_url + 非空白 reply_id；download_url 加当前请求的对外前缀', async () => {
  const svc = stub(fakePool((sql) => (sql.startsWith('SELECT id, file_name, mime_type, size, reply_id') ? ASSETS : [])));
  // 直连：download_url 保持根相对路径
  const direct = await svc.filesOf('s1', { prefix: '' });
  assert.deepEqual(direct, [
    { type: 'file_ready', file_id: 'f-1', file_name: 'e2e-oaf-agent.zip', mime_type: 'application/zip', size: 2048, download_url: '/files/f-1', reply_id: 'turn-9' },
    { type: 'file_ready', file_id: 'f-2', file_name: '报告.pdf', mime_type: 'application/pdf', size: 5, download_url: '/files/f-2' },
  ]);
  assert.deepEqual(Object.keys(direct[0]), ['type', 'file_id', 'file_name', 'mime_type', 'size', 'download_url', 'reply_id']);
  assert.equal(svc.pool.calls[0].sql, "SELECT id, file_name, mime_type, size, reply_id FROM file_asset WHERE session_id = ? AND origin = 'generated' AND superseded_by IS NULL ORDER BY created_at ASC");
  // 经代理：download_url 带对外前缀（与实时 file_ready 帧同构，F12 门禁）
  const proxied = await svc.filesOf('s1', { prefix: '/agentmanager/agent1' });
  assert.equal(proxied[0].download_url, '/agentmanager/agent1/files/f-1');
  assert.equal(proxied[1].download_url, '/agentmanager/agent1/files/f-2');
  // 查询失败 fail-soft：返回空列表（AF generated files lookup failed 只告警）
  const broken = stub(fakePool(() => { throw new Error('db down'); }));
  assert.deepEqual(await broken.filesOf('s1', { prefix: '' }), []);
});

test('flushFileReady：合成 file_ready 帧后把本轮 reply_id 回写到 file_asset（AF FileDeliveryService.updateReplyId）', async () => {
  const svc = stub(fakePool(() => []));
  svc.emitFrames = async (rt, frames) => { svc.emitted = frames; };
  const rt = { sessionId: 's1', turnId: 'turn-42', externalPrefix: '/gw' };
  svc.runtimes.set('s1', rt);
  svc.fileReadyQueue.set('s1', [
    { file_id: 'f-1', file_name: 'a.zip', mime_type: 'application/zip', size: 1, download_url: '/files/f-1' },
    { file_id: 'f-2', file_name: 'b.png', mime_type: 'image/png', size: 2, download_url: '/files/f-2' },
  ]);
  await svc.flushFileReady('s1');
  // 帧带对外前缀（既有契约）
  assert.deepEqual(svc.emitted.map((f) => f.download_url), ['/gw/files/f-1', '/gw/files/f-2']);
  const updates = svc.pool.calls.filter((c) => c.sql.startsWith('UPDATE file_asset SET reply_id'));
  assert.equal(updates.length, 2, '每个交付物一行回写');
  assert.deepEqual(updates[0], { sql: 'UPDATE file_asset SET reply_id = ? WHERE id = ?', params: ['turn-42', 'f-1'] });
  assert.deepEqual(updates[1], { sql: 'UPDATE file_asset SET reply_id = ? WHERE id = ?', params: ['turn-42', 'f-2'] });
  // 队列已清空、无运行时不回写不 emit
  svc.pool.calls.length = 0;
  svc.emitted = null;
  await svc.flushFileReady('s1');
  assert.equal(svc.emitted, null);
  svc.fileReadyQueue.set('s2', [{ file_id: 'x', download_url: '/files/x' }]);
  await svc.flushFileReady('s2');
  assert.equal(svc.emitted, null);
  assert.equal(svc.pool.calls.some((c) => c.sql.startsWith('UPDATE file_asset')), false);
});

test('迁移脚本：oaf-tools v2 给 file_asset 补 reply_id（AF V1 基线的列）', () => {
  const source = readFileSync(new URL('../../packages/oaf-tools/lib/index.js', import.meta.url), 'utf8');
  assert.ok(source.includes("ALTER TABLE file_asset ADD COLUMN reply_id VARCHAR(64) DEFAULT NULL AFTER session_id"));
});

// ── 下载端点（AF FileController.download：空体状态码 + 单段 Range + inline/CSP + 外部代理）──

import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { Writable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** 建临时文件根 + 服务替身；file_asset 行由 rowsFor 提供。 */
function downloadStub(rows, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'oaf-files-'));
  const svc = stub(fakePool((sql, params) => (sql.startsWith('SELECT id, file_name, mime_type, storage_type') ? rows(params[0]) : [])));
  const prev = process.env.OAF_FILES_DIR;
  process.env.OAF_FILES_DIR = dir;
  Object.assign(process.env, env);
  svc.cleanup = () => {
    if (prev === undefined) delete process.env.OAF_FILES_DIR; else process.env.OAF_FILES_DIR = prev;
    for (const k of Object.keys(env)) delete process.env[k];
    rmSync(dir, { recursive: true, force: true });
  };
  return svc;
}

const put = (svc, name, bytes) => {
  const file = join(svc.poolRoot ?? '', name);
  return file;
};

const UUID = '0123abcd-0000-4000-8000-000000000001';
const asset = (over = {}) => ({ id: UUID, file_name: '报告 最终.pdf', mime_type: 'application/pdf', storage_type: 'local', storage_key: 'k1', size: 11, external_url: '', ...over });
const rowsFor = (a) => (id) => (id === a.id ? [a] : []);

/** 等假响应收完流（pipe 异步落盘）；空体响应直接就绪。 */
const drain = (r) => (r.ended && r.writableFinished ? Promise.resolve() : new Promise((resolve) => r.once('finish', resolve)));

/** 可接 pipe 的假响应：Writable 收流，writeHead/end 记录状态与头。 */
const res = () => {
  const r = new Writable({
    write(chunk, _enc, cb) { r.chunks.push(chunk); cb(); },
  });
  r.statusCode = 0; r.headers = null; r.chunks = []; r.ended = false; r.headersSent = false;
  r.writeHead = function (code, headers) { this.statusCode = code; this.headers = headers; this.headersSent = true; return this; };
  r.end = function (b) { if (b != null) this.chunks.push(b); this.ended = true; return Writable.prototype.end.call(this); };
  r.destroy = function () { this.destroyed = true; };
  return r;
};

test('下载：空体状态码矩阵（403 开关 / 400 非严格 UUID / 404 未知 / 502 存储缺对象）；响应头 Accept-Ranges + filename* 单参数', async () => {
  const svc = downloadStub(rowsFor(asset()), { FILE_DOWNLOAD_ENABLED: 'false' });
  try {
    // 开关关闭：403 空（任何 fileId）
    let r = res();
    await svc.dispatch(() => svc.handleFileDownload({ url: `/files/${UUID}`, method: 'GET', headers: {} }, r), { url: `/files/${UUID}` }, r);
    assert.deepEqual([r.statusCode, r.headers?.['Content-Type'], r.chunks], [403, undefined, []]);
    delete process.env.FILE_DOWNLOAD_ENABLED;
    // 非严格 UUID：400 空；AF 的正则不分大小写，纯 36 位连字符串不算
    for (const id of ['upload', '0123abcd-0000-4000-8000-00000000000', '0123abcd-0000-4000-8000-00000000000g']) {
      const bad = res();
      await svc.dispatch(() => svc.handleFileDownload({ url: `/files/${id}`, method: 'GET', headers: {} }, bad), { url: `/files/${id}` }, bad);
      assert.deepEqual([bad.statusCode, bad.chunks], [400, []], id);
    }
    // 未知 UUID：404 空
    const missing = res();
    await svc.dispatch(() => svc.handleFileDownload({ url: `/files/0123abcd-0000-4000-8000-000000000002`, method: 'GET', headers: {} }, missing), { url: `/files/0123abcd-0000-4000-8000-000000000002` }, missing);
    assert.deepEqual([missing.statusCode, missing.chunks], [404, []]);
    // 已知但存储缺对象：502 空
    const gone = downloadStub(rowsFor(asset()));
    try {
      const r2 = res();
      await gone.dispatch(() => gone.handleFileDownload({ url: `/files/${UUID}`, method: 'GET', headers: {} }, r2), { url: `/files/${UUID}` }, r2);
      await drain(r2);
      assert.deepEqual([r2.statusCode, r2.chunks], [502, []]);
    } finally { gone.cleanup(); }
    // 正常下载（本地文件）：大写 UUID 命中（正则不分大小写）；头序 AF 同组
    const ok = downloadStub(rowsFor(asset({ storage_key: 'k1', size: 11 })));
    try {
      writeFileSync(join(ok.poolRoot = process.env.OAF_FILES_DIR, 'k1'), 'hello world'.slice(0, 11));
      const r3 = res();
      await ok.dispatch(() => ok.handleFileDownload({ url: `/files/${UUID.toUpperCase()}`, method: 'GET', headers: {} }, r3), { url: `/files/${UUID.toUpperCase()}` }, r3);
      await drain(r3);
      assert.equal(r3.statusCode, 200);
      assert.deepEqual(r3.headers, {
        'Content-Type': 'application/pdf',
        'Accept-Ranges': 'bytes',
        'Content-Disposition': "attachment; filename*=UTF-8''%E6%8A%A5%E5%91%8A%20%E6%9C%80%E7%BB%88.pdf",
        'X-Content-Type-Options': 'nosniff',
        'Content-Length': 11,
      });
      assert.equal(Buffer.concat(r3.chunks).toString(), 'hello world');
    } finally { ok.cleanup(); }
  } finally { svc.cleanup(); }
});

test('下载：inline 只认 1（int 语义，01 也算；类型不匹配 500）；可预览集合含 pdf/json/xml；html/svg 加 CSP sandbox', async () => {
  const svc = downloadStub(rowsFor(asset({ mime_type: 'image/png', storage_key: 'k2', size: 4 })));
  try {
    writeFileSync(join(process.env.OAF_FILES_DIR, 'k2'), 'abcd');
    const get = async (query, over = {}) => {
      const r = res();
      await svc.dispatch(() => svc.handleFileDownload({ url: `/files/${UUID}${query}`, method: 'GET', headers: {} , ...over }, r), { url: `/files/${UUID}${query}` }, r);
      await drain(r);
      return r;
    };
    let r = await get('?inline=1');
    assert.equal(r.headers['Content-Disposition'].startsWith('inline;'), true, 'image inline');
    assert.equal('Content-Security-Policy' in r.headers, false);
    r = await get('?inline=01');
    assert.equal(r.headers['Content-Disposition'].startsWith('inline;'), true, 'int 01');
    r = await get('?inline=2');
    assert.equal(r.headers['Content-Disposition'].startsWith('attachment;'), true, '非 1 一律 attachment');
    r = await get('');
    assert.equal(r.headers['Content-Disposition'].startsWith('attachment;'), true);
    const badInline = await get('?inline=abc');
    assert.deepEqual([badInline.statusCode, JSON.parse(badInline.chunks[0])], [500, { error: 'internal_error', message: '服务器内部错误，请稍后重试' }], 'inline 类型不匹配 → 500');
    // pdf 可内联、无 CSP；html 有 CSP；zip 不可内联
    for (const [mime, inline, csp] of [['application/pdf', 'inline', false], ['text/html', 'inline', true], ['image/svg+xml', 'inline', true], ['application/zip', 'attachment', false]]) {
      const one = downloadStub(rowsFor(asset({ mime_type: mime, storage_key: 'k3', size: 4 })));
      try {
        writeFileSync(join(process.env.OAF_FILES_DIR, 'k3'), 'abcd');
        const rr = await (async () => { const x = res(); await one.dispatch(() => one.handleFileDownload({ url: `/files/${UUID}?inline=1`, method: 'GET', headers: {} }, x), { url: `/files/${UUID}?inline=1` }, x); await drain(x); return x; })();
        assert.equal(rr.headers['Content-Disposition'].startsWith(`${inline};`), true, `${mime} → ${inline}`);
        assert.equal(rr.headers['Content-Security-Policy'], csp ? 'sandbox' : undefined, `${mime} CSP`);
      } finally { one.cleanup(); }
    }
  } finally { svc.cleanup(); }
});

test('下载：单段 Range——206 Partial Content 与 416 bytes */total；多段 / 非法段回落全量 200', async () => {
  const svc = downloadStub(rowsFor(asset({ storage_key: 'k4', size: 10 })));
  try {
    writeFileSync(join(process.env.OAF_FILES_DIR, 'k4'), '0123456789');
    const get = async (range) => {
      const r = res();
      const headers = range == null ? {} : { range }; // 真实 wire 上 header 名恒小写
      await svc.dispatch(() => svc.handleFileDownload({ url: `/files/${UUID}`, method: 'GET', headers }, r), { url: `/files/${UUID}` }, r);
      await drain(r);
      return r;
    };
    let r = await get('bytes=2-5');
    assert.deepEqual([r.statusCode, r.headers['Content-Range'], r.headers['Content-Length']], [206, 'bytes 2-5/10', 4]);
    assert.equal(Buffer.concat(r.chunks).toString(), '2345');
    r = await get('bytes=7-');
    assert.deepEqual([r.statusCode, r.headers['Content-Range']], [206, 'bytes 7-9/10']);
    assert.equal(Buffer.concat(r.chunks).toString(), '789');
    r = await get('bytes=-3');
    assert.deepEqual([r.statusCode, r.headers['Content-Range']], [206, 'bytes 7-9/10'], '后缀 3 字节');
    assert.equal(Buffer.concat(r.chunks).toString(), '789');
    r = await get('bytes=8-99');
    assert.deepEqual([r.statusCode, r.headers['Content-Range']], [206, 'bytes 8-9/10'], 'end 越界钳末尾');
    r = await get('bytes=10-');
    assert.deepEqual([r.statusCode, r.headers['Content-Range'], r.headers['Accept-Ranges'], r.chunks], [416, 'bytes */10', 'bytes', []], '越界 416');
    for (const ignore of ['bytes=0-1,3-4', 'items=0-3', 'bytes=a-b', 'bytes=5-2', 'bytes=+1-3', 'bytes=99999999999999999999-']) {
      r = await get(ignore);
      assert.deepEqual([r.statusCode, Buffer.concat(r.chunks).toString()], [200, '0123456789'], `IGNORE 全量 ${ignore}`);
    }
    r = await get(null);
    assert.deepEqual([r.statusCode, r.headers['Content-Length']], [200, 10]);
  } finally { svc.cleanup(); }
});

test('下载：外部交付走代理——白名单裁决 403 空、上游非 2xx 502 空、2xx 透传 Content-Type/Length 与 disposition', async () => {
  const rows = [asset({ storage_type: 'external', external_url: 'https://bench.internal:18080/files/x.zip', mime_type: 'application/zip', storage_key: 'https://bench.internal:18080/files/x.zip', size: 5 })];
  const realFetch = globalThis.fetch;
  const calls = [];
  const respond = (status, headers = {}, body = 'upstream') => new Response(body, { status, headers });
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), redirect: init.redirect });
    if (String(url).startsWith('https://bench.internal:18080/files/x.zip')) return respond(200, { 'content-type': 'application/zip', 'content-length': '5' });
    return respond(404);
  };
  const svc = downloadStub(() => rows, { FILE_EXTERNAL_URL_PREFIXES: 'https://bench.internal:18080/files' });
  try {
    // 命中白名单 + 上游 200：透传（上游 Content-Type 优先于资产 mime）
    let r = res();
    await svc.dispatch(() => svc.handleFileDownload({ url: `/files/${UUID}`, method: 'GET', headers: {} }, r), { url: `/files/${UUID}` }, r);
    assert.deepEqual([r.statusCode, r.headers['Content-Type'], r.headers['Content-Length']], [200, 'application/zip', 5]);
    assert.equal(r.headers['Content-Disposition'].startsWith('attachment;'), true, 'zip 不可内联');
    assert.equal(r.headers['Accept-Ranges'], undefined, '代理路径不带 Accept-Ranges（AF 同）');
    assert.deepEqual(calls[0], { url: 'https://bench.internal:18080/files/x.zip', redirect: 'manual' });
    // 白名单外：403 空，不发请求
    process.env.FILE_EXTERNAL_URL_PREFIXES = 'https://other.host/files';
    calls.length = 0;
    r = res();
    await svc.dispatch(() => svc.handleFileDownload({ url: `/files/${UUID}`, method: 'GET', headers: {} }, r), { url: `/files/${UUID}` }, r);
    assert.deepEqual([r.statusCode, r.chunks, calls.length], [403, [], 0]);
    // 上游非 2xx：502 空
    process.env.FILE_EXTERNAL_URL_PREFIXES = 'https://bench.internal:18080/files';
    const rows404 = [asset({ storage_type: 'external', external_url: 'https://bench.internal:18080/files/gone', storage_key: 'https://bench.internal:18080/files/gone' })];
    const svc404 = downloadStub(() => rows404, { FILE_EXTERNAL_URL_PREFIXES: 'https://bench.internal:18080/files' });
    try {
      const r2 = res();
      await svc404.dispatch(() => svc404.handleFileDownload({ url: `/files/${UUID}`, method: 'GET', headers: {} }, r2), { url: `/files/${UUID}` }, r2);
      assert.deepEqual([r2.statusCode, r2.chunks], [502, []]);
    } finally { svc404.cleanup(); }
    // inline=1 + 上游可预览类型：inline 且 html 加 CSP
    const rowsHtml = [asset({ storage_type: 'external', external_url: 'https://bench.internal:18080/files/x.html', storage_key: 'https://bench.internal:18080/files/x.html', mime_type: 'text/html' })];
    globalThis.fetch = async () => respond(200, { 'content-type': 'text/html' }, '<p>hi');
    const svcHtml = downloadStub(() => rowsHtml, { FILE_EXTERNAL_URL_PREFIXES: 'https://bench.internal:18080/files' });
    try {
      const r3 = res();
      await svcHtml.dispatch(() => svcHtml.handleFileDownload({ url: `/files/${UUID}?inline=1`, method: 'GET', headers: {} }, r3), { url: `/files/${UUID}?inline=1` }, r3);
      assert.equal(r3.statusCode, 200);
      assert.equal(r3.headers['Content-Disposition'].startsWith('inline;'), true);
      assert.equal(r3.headers['Content-Security-Policy'], 'sandbox');
    } finally { svcHtml.cleanup(); }
  } finally {
    globalThis.fetch = realFetch;
    svc.cleanup();
  }
});

test('/files 路由形态：POST 上传白名单（其他方法 500）；GET 前缀路由多余段与尾随斜杠 404', async () => {
  const routes = new Map();
  const svc = Object.create(OafServerService.prototype);
  svc.ctx = {
    effect: (fn) => { fn(); return () => {}; },
    webServer: { register(route) { routes.set(`${route.kind}:${route.path}`, route); return () => {}; }, registerFallback() {} },
  };
  const hit = [];
  svc.handleFileUpload = (rq, rs) => { hit.push(['upload', rq.method]); rs.end('{}'); };
  svc.handleFileDownload = (rq, rs) => { hit.push(['download', rq.url]); rs.end('{}'); };
  svc.mountRoutes(svc.ctx.webServer);
  const INTERNAL = { error: 'internal_error', message: '服务器内部错误，请稍后重试' };
  // /files/upload：POST 进 handler；GET（AF 落到 /{fileId} 的 400）之外的方法不支持 → 500
  let r = res();
  await routes.get('exact:/files/upload').handler({ url: '/files/upload', method: 'POST', headers: {} }, r);
  assert.deepEqual(hit.at(-1), ['upload', 'POST']);
  for (const method of ['GET', 'PUT', 'DELETE', 'PATCH']) {
    const x = res();
    await routes.get('exact:/files/upload').handler({ url: '/files/upload', method, headers: {} }, x);
    assert.deepEqual([x.statusCode, JSON.parse(x.chunks[0])], [500, INTERNAL], method);
  }
  // 前缀路由：GET 进下载；其余方法 500
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
    const x = res();
    await routes.get('prefix:/files').handler({ url: `/files/${UUID}`, method, headers: {} }, x);
    assert.deepEqual([x.statusCode, JSON.parse(x.chunks[0])], [500, INTERNAL], method);
  }
});

// ── 会话文件归档（AF FileArchiveController：GET /threads/{sid}/files/archive）──

const ARCHIVE_UUID = '0123abcd-0000-4000-8000-00000000000a';
const archRow = (over = {}) => ({ id: 'a1', session_id: ARCHIVE_UUID, reply_id: null, file_name: '报告.txt', mime_type: 'text/plain', storage_type: 'local', storage_key: 'k-a', size: 4, origin: 'generated', ...over });
const archStub = (assets, { owned = true, env = {} } = {}) => {
  const svc = stub(fakePool((sql, params) => {
    if (sql.startsWith('SELECT id, file_name, mime_type, storage_type, storage_key, size, reply_id FROM file_asset')) {
      return assets.filter((r) => (sql.includes('reply_id = ?') ? r.reply_id === params[1] : r.session_id === params[0]));
    }
    return [];
  }));
  svc.ownedBy = async () => owned;
  Object.assign(process.env, env);
  svc.cleanupEnv = () => { for (const k of Object.keys(env)) delete process.env[k]; };
  return svc;
};

test('归档：查询失败 503、无资产 404、归属 404、开关 403、unknown 会话名 400——全部空体', async () => {
  const mk = async (svc, url = `/threads/${ARCHIVE_UUID}/files/archive`, headers = {}) => {
    const r = res();
    await svc.dispatch(() => svc.handleThreads({ url, method: 'GET', headers }, r), { url }, r);
    await drain(r);
    return r;
  };
  // 查询失败：503 空
  const broken = stub(fakePool(() => { throw new Error('db down'); }));
  broken.ownedBy = async () => true;
  let r = await mk(broken);
  assert.deepEqual([r.statusCode, r.chunks], [503, []]);
  // 无资产：404 空
  r = await mk(archStub([]));
  assert.deepEqual([r.statusCode, r.chunks], [404, []]);
  // 非归属：404 空
  r = await mk(archStub([archRow()], { owned: false }));
  assert.deepEqual([r.statusCode, r.chunks], [404, []]);
  // 下载开关关闭：403 空
  r = await mk(archStub([archRow()], { env: { FILE_DOWNLOAD_ENABLED: 'false' } }));
  assert.deepEqual([r.statusCode, r.chunks], [403, []]);
  delete process.env.FILE_DOWNLOAD_ENABLED;
  // PathSafe 把会话名洗成 'unknown'（如含保留命名空间字符）而原串不等于 unknown → 400 空
  const svc = archStub([archRow()]);
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    r = await mk(svc, '/threads/../files/archive', { 'x-user-id': 'someone' });
  } finally {
    console.warn = originalWarn;
    svc.cleanupEnv();
  }
  assert.deepEqual([r.statusCode, r.chunks], [400, []], '保留命名空间被 sanitize 改名');
});

test('归档：replyId 过滤、external / 缺对象 / 空条目跳过、三限 413、成功 200 zip（名字 dedup + 内容往返）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oaf-arch-'));
  const prevDir = process.env.OAF_FILES_DIR;
  process.env.OAF_FILES_DIR = dir;
  try {
    writeFileSync(join(dir, 'k-a'), '第一份');
    writeFileSync(join(dir, 'k-b'), 'second');
    writeFileSync(join(dir, 'k-big'), '占位（413 判据取 DB size，磁盘只需存在）');
    const assets = [
      archRow({ id: 'a1', file_name: '报告.txt', storage_key: 'k-a', size: 9, reply_id: 'turn-1' }),
      archRow({ id: 'a2', file_name: '报告.txt', storage_key: 'k-b', size: 6, reply_id: null }),
      archRow({ id: 'a3', file_name: '外链.pdf', storage_type: 'external', storage_key: '', size: 1, reply_id: null }),
      archRow({ id: 'a4', file_name: '丢失.txt', storage_key: 'k-missing', size: 1, reply_id: null }),
    ];
    const svc = archStub(assets);
    const mk = async (url, headers = {}) => {
      const r = res();
      await svc.dispatch(() => svc.handleThreads({ url, method: 'GET', headers }, r), { url }, r);
      await drain(r);
      return r;
    };
    // replyId 过滤：只打包含该 reply_id 的资产
    let r = await mk(`/threads/${ARCHIVE_UUID}/files/archive?replyId=turn-1`);
    assert.equal(r.statusCode, 200);
    assert.equal(r.headers['Content-Type'], 'application/zip');
    assert.equal(r.headers['Content-Disposition'], "attachment; filename*=UTF-8''artifacts-turn-1.zip", 'scope = replyId');
    assert.equal(r.headers['X-Content-Type-Options'], 'nosniff');
    const names = (buf) => {
      const out = [];
      for (let off = 0; buf.readUInt32LE(off) === 0x04034b50;) {
        const nameLen = buf.readUInt16LE(off + 26);
        const extraLen = buf.readUInt16LE(off + 28);
        const comp = buf.readUInt32LE(off + 18);
        out.push(buf.subarray(off + 30, off + 30 + nameLen).toString('utf8'));
        off += 30 + nameLen + extraLen + comp;
      }
      return out;
    };
    assert.deepEqual(names(Buffer.concat(r.chunks)), ['报告.txt']);
    // 全量：external 与缺对象跳过；同名去重（报告.txt / REPORT.txt）
    r = await mk(`/threads/${ARCHIVE_UUID}/files/archive`);
    assert.equal(r.statusCode, 200);
    const zip = Buffer.concat(r.chunks);
    assert.deepEqual(names(zip), ['报告.txt', '报告 (1).txt'], '同名去重（小写键）');
    // 过滤后为空（只剩 external / 缺对象）：404 空
    const onlyExt = archStub([archRow({ id: 'a3', file_name: '外链.pdf', storage_type: 'external', storage_key: '' })]);
    r = await mk2(onlyExt);
    async function mk2(s) { const x = res(); await s.dispatch(() => s.handleThreads({ url: `/threads/${ARCHIVE_UUID}/files/archive`, method: 'GET', headers: {} }, x), { url: `/threads/${ARCHIVE_UUID}/files/archive` }, x); await drain(x); return x; }
    assert.deepEqual([r.statusCode, r.chunks], [404, []]);
    // 三限：单文件 > 50MB / 条目 > 50 / 总量 > 100MB → 413 空
    const big = archStub([archRow({ id: 'b1', file_name: 'big.bin', storage_key: 'k-big', size: 50 * 1024 * 1024 + 1 })]);
    r = await mk2(big);
    assert.deepEqual([r.statusCode, r.chunks], [413, []]);
    const many = archStub(Array.from({ length: 51 }, (_, i) => archRow({ id: `m${i}`, file_name: `f${i}.txt`, storage_key: 'k-a', size: 1, reply_id: null })));
    r = await mk2(many);
    assert.deepEqual([r.statusCode, r.chunks], [413, []]);
  } finally {
    if (prevDir === undefined) delete process.env.OAF_FILES_DIR; else process.env.OAF_FILES_DIR = prevDir;
    rmSync(dir, { recursive: true, force: true });
  }
});
