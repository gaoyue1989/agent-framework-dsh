#!/usr/bin/env node
/**
 * [dsh-overlay] E2E 数据重置（dsh 运行时版；派生自上游 agent-framework/e2e/scripts/reset-data.mjs @ a98771a3）。
 *
 * 语义与上游一致：清空上一轮遗留的会话/租约/事件，保证每轮从干净状态开始。差异仅在清理对象——
 * dsh 沿用自有表结构（不建 AF 的 agent_state/flyway_schema_history 等），所以不按上游表名逐张 DROP，
 * 而是把 dsh 独占库里的全部表清掉（表由实例启动时的迁移器幂等重建）。
 *
 * 用法与上游相同：node scripts/reset-data.mjs <jdbcUrl> <user> <pass> <redisUrl>
 * node 直连实现（CI runner 不保证有 mysql/redis-cli 客户端）：MySQL 走套件依赖里的 mysql2，
 * Redis 走 RESP 协议裸 socket。
 */
import net from 'node:net';
import { createRequire } from 'node:module';
import { rmSync } from 'node:fs';

const [jdbcUrl, user, pass, redisUrl] = process.argv.slice(2);
const m = /jdbc:mysql:\/\/([^:/]+):(\d+)\/([^?]+)(\?.*)?/.exec(jdbcUrl ?? '');
if (!m) { console.log('[reset] MYSQL_URL 解析失败，跳过'); process.exit(0); }
const [, host, port, afDb, query] = m;
// dsh 独占库：与 overlay 的 start-agent.sh 同一命名规则（可用 DSH_DB_NAME 覆盖）
const db = process.env.DSH_DB_NAME || 'agent_framework_dsh';
void afDb; void query;

// mysql2 由套件自己的 node_modules 解析（playwright 与本脚本同目录树）
let mysql;
try {
  mysql = createRequire(import.meta.url)('mysql2/promise');
} catch {
  console.log('[reset] 未找到 mysql2（先完成 e2e 依赖安装），MySQL 跳过');
}

if (mysql) {
  let conn;
  try {
    conn = await mysql.createConnection({
      host, port: Number(port), database: db, user, password: pass ?? '',
    });
    const [rows] = await conn.query('SHOW TABLES');
    const tables = rows.map(r => Object.values(r)[0]).filter(t => /^[A-Za-z0-9_]+$/.test(t));
    if (tables.length > 0) {
      await conn.query('SET FOREIGN_KEY_CHECKS = 0');
      for (const t of tables) await conn.query(`DROP TABLE IF EXISTS \`${t}\``);
      await conn.query('SET FOREIGN_KEY_CHECKS = 1');
    }
    console.log(`[reset] dsh 库 ${db} 表清理：${tables.length} 张（${afDb} 为 AF 库，dsh 不使用）`);
  } catch (e) {
    console.log('[reset] MySQL 清理失败（库可能尚不存在，实例首启时创建）：', e.message);
  } finally {
    if (conn) await conn.end().catch(() => {});
  }
}

// 会话工作区与本地文件资产：AF 的工作区在配置目录下（env-up 重建配置目录即清空）；dsh 的落在本机临时目录，
// 需一并清掉，否则上一轮写入的文件会残留（write_file 的「已存在」分支、list_files 结果都会被污染）
for (const dir of [process.env.OAF_FILES_DIR ?? '/tmp/oaf-dsh-files', process.env.AGENT_WORKSPACE_DIR ?? '/tmp/oaf-dsh-workspaces']) {
  try {
    rmSync(dir, { recursive: true, force: true });
    console.log(`[reset] 目录清理: ${dir}`);
  } catch (e) {
    console.log(`[reset] 目录清理跳过 ${dir}:`, e.message);
  }
}

// Redis：FLUSHDB via RESP（裸 socket，无 redis-cli 依赖）——与上游同语义
const rm = /redis:\/\/([^:/]+):(\d+)/.exec(redisUrl ?? '');
if (rm) {
  await new Promise(resolve => {
    const sock = net.createConnection({ host: rm[1], port: Number(rm[2]) });
    sock.setTimeout(3000);
    sock.on('connect', () => sock.write('*1\r\n$7\r\nFLUSHDB\r\n'));
    sock.on('data', d => { console.log('[reset] Redis:', d.toString().trim().replace(/\r\n/g, ' ')); sock.end(); resolve(); });
    sock.on('error', e => { console.log('[reset] Redis 跳过:', e.message); resolve(); });
    sock.on('timeout', () => { sock.destroy(); resolve(); });
    sock.on('close', resolve);
  });
}
