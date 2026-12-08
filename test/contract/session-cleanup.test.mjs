/**
 * 会话保留期清理（session-cleanup.js）——AF `service/SessionCleanupService` 的对位。
 * 用例移植自 AF 的 `SessionCleanupServiceRetentionTest`（缺省 30 天、按配置清理各会话表、
 * 保留期 <= 0 时跳过会话类清理），表名换成 dsh 的会话日志与映射。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SESSION_RETENTION_DAYS, DELETE_BATCH_SIZE, SessionCleanupService, cleanupConfigFromEnv,
} from '../../packages/oaf-server/lib/session-cleanup.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 8, 3, 0, 0);
const quiet = () => ({ infos: [], warns: [], info(m) { this.infos.push(m); }, warn(m) { this.warns.push(m); } });

/** 假连接池：记录每条 (sql, params)；answer(sql) → 受影响行数，或 { rows }（SELECT 的行；缺省空）。 */
function fakePool(answer = () => ({ rows: [], affectedRows: 0 })) {
  const calls = [];
  return {
    calls,
    async query(sql, params = []) {
      const norm = sql.replace(/\s+/g, ' ');
      calls.push({ sql: norm, params });
      const a = answer(norm);
      if (norm.startsWith('SELECT')) return [a.rows ?? [], []];
      return [{ affectedRows: a.affectedRows ?? 0 }, []];
    },
  };
}
const make = (pool, { config = cleanupConfigFromEnv({}), hooks = {}, runtimes = new Map(), now = () => NOW, extra = {} } = {}) => {
  const log = quiet();
  const service = new SessionCleanupService({ pool, config, hooks, runtimes, log, now, ...extra });
  return { service, log };
};

test('缺省配置与 AGENT_CLEANUP_* 绑定', () => {
  assert.deepEqual(cleanupConfigFromEnv({}), {
    confirmTtlMinutes: 30, turnLeaseTtlSeconds: 60, turnLeaseRenewSeconds: 20, auditRetentionDays: 30, sessionRetentionDays: 30,
  });
  assert.equal(DEFAULT_SESSION_RETENTION_DAYS, 30);
  assert.deepEqual(cleanupConfigFromEnv({
    AGENT_CLEANUP_CONFIRM_TTL_MINUTES: '5', AGENT_CLEANUP_TURN_LEASE_TTL_SECONDS: '15', AGENT_CLEANUP_TURN_LEASE_RENEW_SECONDS: '5',
    AGENT_CLEANUP_AUDIT_RETENTION_DAYS: '7', AGENT_CLEANUP_SESSION_RETENTION_DAYS: '0',
  }), { confirmTtlMinutes: 5, turnLeaseTtlSeconds: 15, turnLeaseRenewSeconds: 5, auditRetentionDays: 7, sessionRetentionDays: 0 });
  // 非整数回落缺省
  assert.equal(cleanupConfigFromEnv({ AGENT_CLEANUP_SESSION_RETENTION_DAYS: 'abc' }).sessionRetentionDays, 30);
});

test('按配置的保留期清理各会话表：截止线 = 现在 - 15 天；归档分批删到不足一批为止；日志行与 AF 同词', async () => {
  let messageDeletes = 0;
  const pool = fakePool((sql) => {
    if (sql.startsWith('DELETE FROM session_message')) { messageDeletes += 1; return { affectedRows: messageDeletes === 1 ? DELETE_BATCH_SIZE : 12 }; }
    if (sql.startsWith('DELETE FROM dsh_session_log')) return { affectedRows: 1000 };
    if (sql.startsWith('DELETE FROM dsh_session_header')) return { affectedRows: 1 };
    if (sql.startsWith('SELECT session_id FROM session_user')) return { rows: [{ session_id: 'old-1' }, { session_id: 'old-2' }] };
    return { affectedRows: 3 };
  });
  const auditCutoffs = [];
  const hooksCalled = [];
  const { service, log } = make(pool, {
    config: { ...cleanupConfigFromEnv({}), sessionRetentionDays: 15 },
    hooks: {
      deleteTerminalRemoteTasks: async (c) => hooksCalled.push(['remote', c.getTime()]),
      deleteUiContexts: async () => 2,
      deleteExpiredSessionFiles: async () => 4,
      deleteExpiredUploads: async () => hooksCalled.push(['uploads']),
    },
    extra: { audit: { deleteBefore: async (cutoff) => { auditCutoffs.push(cutoff.getTime()); return 9; } } },
  });
  assert.equal(service.sessionRetentionDays(), 15);
  const counts = await service.cleanup();

  const cutoff = NOW - 15 * DAY;
  const sqls = pool.calls.map((c) => c.sql);
  const has = (sql) => pool.calls.find((c) => c.sql === sql);
  // 过期的确认上下文（30 分钟）/ 排队意图 / 工具审计（30 天）
  assert.ok(has('DELETE FROM confirm_context WHERE created_at < DATE_SUB(NOW(3), INTERVAL ? SECOND)'));
  assert.deepEqual(has('DELETE FROM confirm_context WHERE created_at < DATE_SUB(NOW(3), INTERVAL ? SECOND)').params, [1800]);
  assert.ok(has('DELETE FROM turn_intent WHERE expires_at < NOW(3)'));
  assert.deepEqual(auditCutoffs, [NOW - 30 * DAY]);
  // 会话消息轨按 created_at、LIMIT 1000，删到不足一批
  assert.ok(has(`DELETE FROM session_message WHERE created_at < ? LIMIT ${DELETE_BATCH_SIZE}`), 'DELETE FROM session_message WHERE created_at < ? LIMIT 1000');
  assert.equal(messageDeletes, 2);
  assert.deepEqual(has(`DELETE FROM session_message WHERE created_at < ? LIMIT ${DELETE_BATCH_SIZE}`).params, [new Date(cutoff)]);
  // 超期会话：先删它们的会话日志与随会话的行，再删映射
  assert.ok(has('SELECT session_id FROM session_user WHERE updated_at < ? LIMIT ?'));
  for (const sid of ['old-1', 'old-2']) {
    for (const table of ['dsh_session_log', 'dsh_session_header', 'confirm_context', 'llm_call', 'turn_intent', 'session_context', 'direct_return']) {
      assert.ok(pool.calls.some((c) => c.sql === `DELETE FROM ${table} WHERE session_id = ?` && c.params[0] === sid), `${table} ${sid}`);
    }
  }
  assert.ok(has('DELETE FROM session_user WHERE updated_at < ?'));
  // 截止线落在 [before, after]
  const stateTs = has('SELECT session_id FROM session_user WHERE updated_at < ? LIMIT ?').params[0];
  assert.equal(stateTs.getTime(), cutoff);
  assert.deepEqual(hooksCalled, [['remote', cutoff], ['uploads']]);
  // 返回计数
  assert.deepEqual(counts, { memory: 0, state: 2 * (1000 + 1 + 3 * 5), fs: 0, message: DELETE_BATCH_SIZE + 12, uiContext: 2, sessionFiles: 4, userMapping: 3 });
  assert.equal(log.infos[0], 'Starting session cleanup...');
  assert.ok(log.infos.includes(`SessionUserStore: cleaned 3 record(s) before ${new Date(cutoff).toISOString().replace('.000Z', 'Z')}`));
  assert.equal(log.infos.at(-1), `Session cleanup done: memory=0, agent_state=${counts.state}, agent_fs=0, session_message=${DELETE_BATCH_SIZE + 12}, ui_context=2, session_files=4, session_user=3`);
  assert.deepEqual(log.warns, []);
});

test('保留期 <= 0：跳过会话类清理（不动会话日志 / 归档 / 映射），过期确认与审计照清', async () => {
  const pool = fakePool();
  const hooks = { deleteTerminalRemoteTasks: async () => { throw new Error('must not run'); }, deleteExpiredSessionFiles: async () => 1, deleteExpiredUploads: async () => 1 };
  const auditCalls = [];
  const { service, log } = make(pool, { config: { ...cleanupConfigFromEnv({}), sessionRetentionDays: 0 }, hooks, extra: { audit: { deleteBefore: async (c) => { auditCalls.push(c); return 0; } } } });
  await service.cleanup();
  const sqls = pool.calls.map((c) => c.sql);
  assert.equal(sqls.some((sql) => sql.includes('DELETE FROM dsh_session_log')), false);
  assert.equal(sqls.some((sql) => sql.includes('DELETE FROM session_message')), false);
  assert.equal(sqls.some((sql) => sql.includes('DELETE FROM session_user')), false);
  assert.ok(sqls.some((sql) => sql.startsWith('DELETE FROM confirm_context')));
  assert.equal(auditCalls.length, 1);
  assert.ok(log.infos.includes('Session retention cleanup disabled (retentionDays=0)'));
  // 孤儿上下文与超期上传不在「会话保留期」之列，照常清理
  assert.ok(sqls.some((sql) => sql.includes('DELETE FROM session_context WHERE NOT EXISTS')));
});

test('单步失败只告警，不阻断其余步骤', async () => {
  const pool = fakePool((sql) => { if (sql.startsWith('DELETE FROM confirm_context')) throw new Error('db down'); return { affectedRows: 0 }; });
  const { service, log } = make(pool);
  await service.cleanup();
  assert.deepEqual(log.warns, ['cleanup: confirm context failed: db down']);
  assert.ok(pool.calls.some((c) => c.sql.includes('DELETE FROM session_user')));
  assert.ok(log.infos.at(-1).startsWith('Session cleanup done:'));
  // 白名单外的表拒绝清理
  await assert.rejects(service.deleteBefore('session_user', new Date(NOW)), /Table not in cleanup whitelist: session_user/);
});

test('内存回收：超过 30 天未活动的会话运行体被回收（执行中的不动），首次见到按当前时间起算', async () => {
  const evicted = [];
  const runtimes = new Map([
    ['idle', { turnOpen: false, touchedAt: NOW - 31 * DAY, handle: {} }],
    ['fresh', { turnOpen: false, touchedAt: NOW - 3 * DAY }],
    ['unknown-age', { turnOpen: false }],
    ['busy', { turnOpen: true, touchedAt: NOW - 40 * DAY }],
    ['asking', { turnOpen: false, asking: true, touchedAt: NOW - 40 * DAY }],
    ['streaming', { turnOpen: false, writers: new Set([1]), touchedAt: NOW - 40 * DAY }],
  ]);
  const { service, log } = make(fakePool(), { runtimes, hooks: { evictRuntime: async (rt) => { evicted.push(rt); } } });
  assert.equal(await service.evictIdleRuntimes(NOW), 1);
  assert.deepEqual(evicted, [{ turnOpen: false, touchedAt: NOW - 31 * DAY, handle: {} }]);
  assert.equal(runtimes.has('idle'), false);
  assert.equal(runtimes.get('unknown-age').touchedAt, NOW);
  assert.equal(runtimes.size, 5);
  assert.equal(log.infos.at(-1), '[SessionManager] cleaned 1 expired sessions, active=5');
});

test('孤儿上下文：已无归属会话的上下文行分批删除（每批 1000，至多 20 批）', async () => {
  let batches = 0;
  const pool = fakePool((sql) => (sql.includes('DELETE FROM session_context WHERE NOT EXISTS') ? { affectedRows: ++batches <= 3 ? 1000 : 7 } : { affectedRows: 0 }));
  const { service, log } = make(pool);
  assert.equal(await service.deleteOrphanSessionContext(), 3007);
  assert.equal(batches, 4);
  assert.deepEqual(pool.calls[0].params, [1000]);
  assert.equal(log.infos[0], 'cleanup: session_context orphans=3007');
});

test('调度：start 后在下一个本地 03:00 触发，定时器不阻止进程退出；stop 取消', async () => {
  const pool = fakePool();
  let ran = 0;
  // 「现在」为本地 01:00：下一次 03:00 在 2 小时后
  let now = new Date(2026, 11, 8, 1, 0, 0, 0).getTime();
  const { service } = make(pool, { now: () => now });
  service.cleanup = async () => { ran += 1; };
  service.start();
  try {
    assert.ok(service.timer, '注册了定时器');
    assert.equal(service.timer.hasRef(), false, 'unref');
    assert.equal(service.firesAt(), new Date(2026, 11, 8, 3, 0, 0, 0).getTime());
    // 已过当日 03:00 的时刻：排到次日
    now = new Date(2026, 11, 8, 4, 0, 0, 0).getTime();
    service.start();
    assert.equal(service.firesAt(), new Date(2026, 11, 9, 3, 0, 0, 0).getTime());
  } finally {
    service.stop();
  }
  assert.equal(service.timer, null);
  assert.equal(ran, 0);
});
