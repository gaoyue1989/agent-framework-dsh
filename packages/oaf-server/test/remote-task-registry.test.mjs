import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  REMOTE_TASK_REGISTRY_MIGRATIONS,
  REMOTE_TASK_REGISTRY_DDL,
  STATUS_IN_FLIGHT,
  STATUS_TERMINAL,
  STATUS_GIVEN_UP,
  WAKE_CLAIM,
  upgradeConfirmContextSchema,
  RemoteTaskRegistryStore,
  RemoteConfirmBridge,
} from '../lib/remote-task-registry.js';

/** 内存模拟 MySQL pool（支持 remote_task_registry CRUD + INFORMATION_SCHEMA 升级测试） */
function createMockPool() {
  const rows = new Map(); // key: `${session_id}|${task_id}` -> row
  const executedSql = [];
  const confirmCols = new Set(['session_id', 'tool_calls_json', 'reply_id', 'consumed', 'created_at']);
  let confirmPk = ['session_id'];
  let failNextQuery = null;

  const pool = {
    rows,
    executedSql,
    confirmCols,
    get confirmPk() {
      return confirmPk;
    },
    setFailNextQuery(err) {
      failNextQuery = err;
    },
    async query(sql, params = []) {
      executedSql.push({ sql, params });
      if (failNextQuery) {
        const err = failNextQuery;
        failNextQuery = null;
        throw err;
      }

      if (/FROM INFORMATION_SCHEMA\.COLUMNS/i.test(sql)) {
        return [Array.from(confirmCols).map((col) => ({ col }))];
      }
      if (/FROM INFORMATION_SCHEMA\.KEY_COLUMN_USAGE/i.test(sql)) {
        return [confirmPk.map((col) => ({ col }))];
      }
      if (/ALTER TABLE .* ADD COLUMN (\w+)/i.test(sql)) {
        const m = /ADD COLUMN (\w+)/i.exec(sql);
        confirmCols.add(m[1].toLowerCase());
        return [{ affectedRows: 0 }];
      }
      if (/ALTER TABLE .* ADD PRIMARY KEY \(session_id, confirm_key\)/i.test(sql)) {
        confirmPk = ['session_id', 'confirm_key'];
        return [{ affectedRows: 0 }];
      }
      if (/^UPDATE .* SET confirm_key = 'local'/i.test(sql)) {
        return [{ affectedRows: 0 }];
      }

      if (/^INSERT IGNORE INTO/i.test(sql)) {
        const [session_id, task_id, service, endpoint, status] = params;
        const key = `${session_id}|${task_id}`;
        if (rows.has(key)) return [{ affectedRows: 0 }];
        const now = new Date();
        rows.set(key, {
          session_id,
          task_id,
          service,
          endpoint,
          status,
          created_at: now,
          updated_at: now,
        });
        return [{ affectedRows: 1 }];
      }

      if (/^UPDATE .* SET status = \?/is.test(sql)) {
        if (/AND status = \?/i.test(sql)) {
          const [nextStatus, session_id, task_id, expectedStatus] = params;
          const row = rows.get(`${session_id}|${task_id}`);
          if (!row || row.status !== expectedStatus) return [{ affectedRows: 0 }];
          row.status = nextStatus;
          row.updated_at = new Date();
          return [{ affectedRows: 1 }];
        }
        const [nextStatus, session_id, task_id] = params;
        const row = rows.get(`${session_id}|${task_id}`);
        if (!row) return [{ affectedRows: 0 }];
        row.status = nextStatus;
        row.updated_at = new Date();
        return [{ affectedRows: 1 }];
      }

      if (/^SELECT 1 FROM/i.test(sql)) {
        const [session_id, task_id] = params;
        return [rows.has(`${session_id}|${task_id}`) ? [{ 1: 1 }] : []];
      }

      if (/^SELECT endpoint FROM/i.test(sql)) {
        const [session_id, task_id] = params;
        const row = rows.get(`${session_id}|${task_id}`);
        return [row ? [{ endpoint: row.endpoint }] : []];
      }

      if (/^SELECT session_id, task_id, service, endpoint, status/i.test(sql)) {
        let list = Array.from(rows.values());
        if (/WHERE session_id = \? AND status = \?/i.test(sql)) {
          list = list.filter((r) => r.session_id === params[0] && r.status === params[1]);
        } else if (/WHERE session_id = \?/i.test(sql)) {
          list = list.filter((r) => r.session_id === params[0]);
        } else if (/WHERE status = \?/i.test(sql)) {
          list = list.filter((r) => r.status === params[0]).slice(0, params[1]);
        }
        list.sort((a, b) => a.created_at.getTime() - b.created_at.getTime());
        return [list];
      }

      if (/^DELETE FROM .* WHERE session_id = \?/i.test(sql)) {
        let deleted = 0;
        for (const [k, v] of rows.entries()) {
          if (v.session_id === params[0]) {
            rows.delete(k);
            deleted += 1;
          }
        }
        return [{ affectedRows: deleted }];
      }

      if (/^DELETE FROM .* WHERE status IN \(\?, \?\) AND updated_at < \?/i.test(sql)) {
        const [s1, s2, cutoff] = params;
        const cutoffMs = cutoff.getTime();
        let deleted = 0;
        for (const [k, v] of rows.entries()) {
          if ((v.status === s1 || v.status === s2) && v.updated_at.getTime() < cutoffMs) {
            rows.delete(k);
            deleted += 1;
          }
        }
        return [{ affectedRows: deleted }];
      }

      if (/^DELETE FROM .* WHERE updated_at < \?/i.test(sql)) {
        const cutoffMs = params[0].getTime();
        let deleted = 0;
        for (const [k, v] of rows.entries()) {
          if (v.updated_at.getTime() < cutoffMs) {
            rows.delete(k);
            deleted += 1;
          }
        }
        return [{ affectedRows: deleted }];
      }

      throw new Error(`Unexpected SQL in mock pool: ${sql}`);
    },
  };
  return pool;
}

test('REMOTE_TASK_REGISTRY_MIGRATIONS defines valid DDL for remote_task_registry', () => {
  assert.equal(REMOTE_TASK_REGISTRY_MIGRATIONS.length, 1);
  assert.equal(REMOTE_TASK_REGISTRY_MIGRATIONS[0].version, 1);
  assert.equal(REMOTE_TASK_REGISTRY_MIGRATIONS[0].name, 'remote_task_registry');
  assert.ok(REMOTE_TASK_REGISTRY_DDL.includes('CREATE TABLE IF NOT EXISTS remote_task_registry'));
  for (const col of ['session_id', 'task_id', 'service', 'endpoint', 'status', 'created_at', 'updated_at']) {
    assert.ok(REMOTE_TASK_REGISTRY_DDL.includes(col), `missing column ${col}`);
  }
});

test('upgradeConfirmContextSchema adds missing columns and upgrades composite PK idempotently', async () => {
  const pool = createMockPool();

  const first = await upgradeConfirmContextSchema(pool, { tablePrefix: 'p_' });
  assert.equal(first.table, 'p_confirm_context');
  assert.deepEqual(first.addedColumns, [
    'confirm_key',
    'skills_json',
    'remote_task',
    'runtime_session_id',
    'runtime_user_id',
  ]);
  assert.equal(first.upgradedPrimaryKey, true);
  assert.deepEqual(pool.confirmPk, ['session_id', 'confirm_key']);

  // Second run must be a strict idempotent no-op (no ALTER TABLE)
  const beforeCount = pool.executedSql.length;
  const second = await upgradeConfirmContextSchema(pool, { tablePrefix: 'p_' });
  assert.deepEqual(second.addedColumns, []);
  assert.equal(second.upgradedPrimaryKey, false);
  const secondSqls = pool.executedSql.slice(beforeCount).map((e) => e.sql);
  assert.ok(secondSqls.every((s) => !/ALTER TABLE/i.test(s)));
});

test('RemoteTaskRegistryStore supports register, updateStatus, findBySession, tryClaimWake, deleteBySession, deleteBefore', async () => {
  const pool = createMockPool();
  const store = new RemoteTaskRegistryStore(pool, { tablePrefix: 'dev_' });

  // Register (idempotent)
  const r1 = await store.register({
    sessionId: 'sid-1',
    taskId: 'task-a',
    service: 'booking',
    endpoint: 'http://booking:8080',
  });
  assert.equal(r1.inserted, true);

  const r1Dup = await store.register('sid-1', 'task-a', 'booking', 'http://booking:8080');
  assert.equal(r1Dup.inserted, false);

  await store.register('sid-1', 'task-b', 'flight', 'http://flight:8080');
  await store.register('sid-2', 'task-c', 'hotel', 'http://hotel:8080');

  // Verify table prefix applied
  assert.ok(pool.executedSql.some((e) => e.sql.includes('`dev_remote_task_registry`')));

  // findBySession & findEndpoint
  const sid1Rows = await store.findBySession('sid-1');
  assert.equal(sid1Rows.length, 2);
  assert.equal(sid1Rows[0].taskId, 'task-a');
  assert.equal(sid1Rows[0].status, STATUS_IN_FLIGHT);
  assert.equal(await store.findEndpoint('sid-1', 'task-a'), 'http://booking:8080');
  assert.equal(await store.findEndpoint('sid-1', 'missing'), null);

  // updateStatus with CAS
  assert.equal(await store.updateStatus('sid-1', 'task-a', STATUS_GIVEN_UP, { expectedStatus: STATUS_TERMINAL }), false);
  assert.equal(await store.updateStatus('sid-1', 'task-a', STATUS_GIVEN_UP, { expectedStatus: STATUS_IN_FLIGHT }), true);
  const onlyInFlight = await store.findBySession('sid-1', { status: STATUS_IN_FLIGHT });
  assert.equal(onlyInFlight.length, 1);
  assert.equal(onlyInFlight[0].taskId, 'task-b');

  // tryClaimWake CAS
  assert.equal(await store.tryClaimWake('sid-1', 'task-b'), WAKE_CLAIM.CLAIMED);
  assert.equal(await store.tryClaimWake('sid-1', 'task-b'), WAKE_CLAIM.CONTENTED);
  assert.equal(await store.tryClaimWake('sid-1', 'nonexistent'), WAKE_CLAIM.ABSENT);
  pool.setFailNextQuery(new Error('DB connection lost'));
  assert.equal(await store.tryClaimWake('sid-2', 'task-c'), WAKE_CLAIM.UNAVAILABLE);

  // deleteBefore (terminalOnly: true leaves IN_FLIGHT intact)
  const oldDate = new Date(Date.now() - 86_400_000 * 10);
  for (const row of pool.rows.values()) {
    row.updated_at = oldDate;
  }
  const cleanedTerminal = await store.deleteBefore(new Date(Date.now() - 86_400_000));
  assert.equal(cleanedTerminal, 2); // task-a (GIVEN_UP) + task-b (TERMINAL)
  assert.equal((await store.findBySession('sid-2')).length, 1); // task-c still IN_FLIGHT

  // deleteBySession
  const deletedSid2 = await store.deleteBySession('sid-2');
  assert.equal(deletedSid2, 1);
  assert.equal((await store.findBySession('sid-2')).length, 0);
});

test('RemoteConfirmBridge.resumeRemoteTask posts decision, auth header, handles errors and timeout', async () => {
  assert.equal(RemoteConfirmBridge.confirmKeyFor('t-1'), 'task:t-1');
  assert.equal(RemoteConfirmBridge.extractTaskId('{"msg":"spawned task_id: task_123-abc"}'), 'task_123-abc');
  assert.equal(RemoteConfirmBridge.extractTaskId('no task here'), null);

  let lastReq = null;
  let mode = 'ok';
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    lastReq = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
    };

    if (mode === 'slow') {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        }
      }, 300);
      return;
    }

    if (mode === 'error') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'task not found' }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ resumed: true, task_id: 'task-42' }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/`;

  try {
    const bridge = new RemoteConfirmBridge();

    // Success case with trailing slash and authToken
    const res = await bridge.resumeRemoteTask({
      endpoint: baseUrl,
      taskId: 'task-42',
      decision: 'ALLOW',
      authToken: 'secret-token',
      timeoutMs: 5000,
    });
    assert.equal(res.ok, true);
    assert.equal(res.status, 200);
    assert.equal(res.taskId, 'task-42');
    assert.deepEqual(res.body, { resumed: true, task_id: 'task-42' });
    assert.equal(lastReq.method, 'POST');
    assert.equal(lastReq.url, '/tasks/task-42/resume');
    assert.equal(lastReq.headers.authorization, 'Bearer secret-token');
    assert.deepEqual(lastReq.body, { decision: 'ALLOW' });

    // HTTP error case
    mode = 'error';
    await assert.rejects(
      () => bridge.resumeRemoteTask({ endpoint: baseUrl, taskId: 'task-404', decision: 'DENY' }),
      (err) => err.status === 404 && err.body?.error === 'task not found',
    );

    // Timeout case
    mode = 'slow';
    await assert.rejects(
      () =>
        bridge.resumeRemoteTask({
          endpoint: baseUrl,
          taskId: 'task-slow',
          decision: 'ALLOW',
          timeoutMs: 50,
        }),
      (err) => err.name === 'AbortError' || /timed out|abort/i.test(String(err.message)),
    );

    // Validation errors
    await assert.rejects(() => bridge.resumeRemoteTask({ taskId: 'x' }), /endpoint is required/);
    await assert.rejects(() => bridge.resumeRemoteTask({ endpoint: baseUrl }), /taskId is required/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
