import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  KNOWN_TABLES,
  resolveTablePrefix,
  prefixTable,
  prefixSqlTables,
} from '../lib/table-prefix.js';
import * as commonIndex from '../lib/index.js';

test('re-exports table-prefix API from packages/oaf-common/lib/index.js', () => {
  assert.strictEqual(commonIndex.KNOWN_TABLES, KNOWN_TABLES);
  assert.strictEqual(commonIndex.resolveTablePrefix, resolveTablePrefix);
  assert.strictEqual(commonIndex.prefixTable, prefixTable);
  assert.strictEqual(commonIndex.prefixSqlTables, prefixSqlTables);
});

test('KNOWN_TABLES contains all 23 OAF tables and is frozen', () => {
  assert.ok(Object.isFrozen(KNOWN_TABLES));
  const expected = [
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
  ];
  assert.deepEqual([...KNOWN_TABLES], expected);
});

test('resolveTablePrefix validates AGENT_DB_TABLE_PREFIX', () => {
  assert.equal(resolveTablePrefix({}), '');
  assert.equal(resolveTablePrefix({ AGENT_DB_TABLE_PREFIX: '' }), '');
  assert.equal(resolveTablePrefix({ AGENT_DB_TABLE_PREFIX: 'oaf_dev_' }), 'oaf_dev_');
  assert.equal(resolveTablePrefix({ AGENT_DB_TABLE_PREFIX: 'Tenant1_2026_' }), 'Tenant1_2026_');
  assert.equal(resolveTablePrefix({ AGENT_DB_TABLE_PREFIX: 'a'.repeat(32) }), 'a'.repeat(32));

  assert.throws(() => resolveTablePrefix({ AGENT_DB_TABLE_PREFIX: 'a'.repeat(33) }), /length must be <= 32/);
  assert.throws(() => resolveTablePrefix({ AGENT_DB_TABLE_PREFIX: 'bad-prefix_' }), /must match/);
  assert.throws(() => resolveTablePrefix({ AGENT_DB_TABLE_PREFIX: 'bad prefix' }), /must match/);
  assert.throws(() => resolveTablePrefix({ AGENT_DB_TABLE_PREFIX: 'x;DROP TABLE y;--' }), /must match/);
  assert.throws(() => resolveTablePrefix({ AGENT_DB_TABLE_PREFIX: 'tbl.dot_' }), /must match/);
});

test('prefixTable is strict no-op when prefix is empty and prefixes otherwise', () => {
  assert.equal(prefixTable('session_user', ''), 'session_user');
  assert.equal(prefixTable('session_user'), 'session_user');
  assert.equal(prefixTable('session_user', 'app_'), 'app_session_user');
  assert.throws(() => prefixTable('session_user', 'bad-prefix'), /must match/);
});

test('prefixSqlTables is strict no-op when prefix is empty', () => {
  const sql = 'SELECT * FROM session_user JOIN confirm_context ON 1=1';
  assert.strictEqual(prefixSqlTables(sql, ''), sql);
  assert.strictEqual(prefixSqlTables(sql), sql);
});

test('prefixSqlTables rewrites DDL and DML statements accurately', () => {
  const p = 't1_';

  assert.equal(
    prefixSqlTables('CREATE TABLE IF NOT EXISTS remote_task_registry (id BIGINT PRIMARY KEY)', p),
    'CREATE TABLE IF NOT EXISTS t1_remote_task_registry (id BIGINT PRIMARY KEY)',
  );

  assert.equal(
    prefixSqlTables('ALTER TABLE `confirm_context` ADD COLUMN remote_task MEDIUMTEXT NULL', p),
    'ALTER TABLE `t1_confirm_context` ADD COLUMN remote_task MEDIUMTEXT NULL',
  );

  assert.equal(
    prefixSqlTables('DROP TABLE IF EXISTS turn_lease', p),
    'DROP TABLE IF EXISTS t1_turn_lease',
  );

  assert.equal(
    prefixSqlTables('CREATE INDEX idx_created ON confirm_context (created_at)', p),
    'CREATE INDEX idx_created ON t1_confirm_context (created_at)',
  );

  assert.equal(
    prefixSqlTables(
      'INSERT IGNORE INTO remote_task_registry (session_id, task_id) VALUES (?, ?)',
      p,
    ),
    'INSERT IGNORE INTO t1_remote_task_registry (session_id, task_id) VALUES (?, ?)',
  );

  assert.equal(
    prefixSqlTables(
      `SELECT sb.id FROM sandbox_binding sb
       LEFT JOIN turn_lease tl ON tl.session_id = sb.session_id
       WHERE sb.user_key = ?`,
      p,
    ),
    `SELECT sb.id FROM t1_sandbox_binding sb
       LEFT JOIN t1_turn_lease tl ON tl.session_id = sb.session_id
       WHERE sb.user_key = ?`,
  );

  assert.equal(
    prefixSqlTables('UPDATE IGNORE session_user SET updated_at = NOW(3) WHERE session_id = ?', p),
    'UPDATE IGNORE t1_session_user SET updated_at = NOW(3) WHERE session_id = ?',
  );

  assert.equal(
    prefixSqlTables('DELETE su FROM sandbox_user su WHERE su.binding_count = 0', p),
    'DELETE su FROM t1_sandbox_user su WHERE su.binding_count = 0',
  );

  assert.equal(
    prefixSqlTables('SELECT session_user.session_id FROM mydb.session_user WHERE session_user.id = 1', p),
    'SELECT t1_session_user.session_id FROM mydb.t1_session_user WHERE t1_session_user.id = 1',
  );
});

test('prefixSqlTables never corrupts string literals, comments, or column names', () => {
  const p = 'p_';
  const sql = [
    '-- FROM session_user JOIN confirm_context',
    '/* UPDATE turn_lease SET x = 1 */',
    '# DELETE FROM file_asset',
    "SELECT confirm_context, a.session_user, 'FROM session_user', \"JOIN turn_lease\", 'it\\'s confirm_context'",
    'FROM session_user a',
    "WHERE a.file_asset = 'remote_task_registry' AND session_context = ?",
  ].join('\n');

  const out = prefixSqlTables(sql, p);
  const expected = [
    '-- FROM session_user JOIN confirm_context',
    '/* UPDATE turn_lease SET x = 1 */',
    '# DELETE FROM file_asset',
    "SELECT confirm_context, a.session_user, 'FROM session_user', \"JOIN turn_lease\", 'it\\'s confirm_context'",
    'FROM p_session_user a',
    "WHERE a.file_asset = 'remote_task_registry' AND session_context = ?",
  ].join('\n');

  assert.equal(out, expected);

  // Unknown tables remain untouched
  assert.equal(
    prefixSqlTables('SELECT * FROM custom_other_table WHERE session_user = 1', p),
    'SELECT * FROM custom_other_table WHERE session_user = 1',
  );
});
