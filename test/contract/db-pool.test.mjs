/**
 * oaf-common 的连接池——AF `config/AgentScopeConfig.dataSource` 的对位：JDBC 连接固定 UTC
 * （connectionTimeZone=UTC + forceConnectionTimeZoneToSession=true + connectionInitSql）。
 * 库里的 DATETIME 一律按 UTC 解释，不随 Node 进程或 MySQL 服务器的时区漂移；NOW(3) /
 * CURRENT_TIMESTAMP 写入的也是 UTC。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPool } from '../../packages/oaf-common/lib/index.js';

test('createPool：DATETIME 按 UTC 解释（timezone=Z），每个新连接先把会话时区设成 UTC', async () => {
  const pool = createPool({ jdbcUrl: 'jdbc:mysql://127.0.0.1:13306/agent_framework_dsh', username: 'e2e', password: 'x' });
  try {
    assert.equal(pool.pool.config.connectionConfig.timezone, 'Z');
    const issued = [];
    // mysql2 在连接入池时发 'connection' 事件：这里用一个假连接对象接住初始化语句
    pool.pool.emit('connection', { query: (sql) => issued.push(sql) });
    assert.deepEqual(issued, ["SET time_zone = '+00:00'"]);
  } finally {
    await pool.end();
  }
});
