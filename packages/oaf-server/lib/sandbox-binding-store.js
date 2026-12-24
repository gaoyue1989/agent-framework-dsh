/**
 * 沙箱绑定 MySQL 存储（AF V15__sandbox_binding.sql + SandboxBindingStore 对位）。
 *
 * 两张表：
 * - sandbox_user (user_key PK, binding_count, created_at, updated_at) —— 配额锚行，FOR UPDATE 串行化
 * - sandbox_binding (id AI PK, user_key, session_id UK, sandbox_id UK, expires_at, created_at, updated_at)
 *
 * 所有修改 binding_count 的操作均在短事务内锁 sandbox_user 后重算/增减，保证跨副本一致性（M1/M2/M3）。
 */

function toMs(v) {
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'number') return v;
  const parsed = Date.parse(String(v ?? ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

function toIso(v) {
  const ms = toMs(v);
  return ms > 0 ? new Date(ms).toISOString() : new Date(0).toISOString();
}

function toMysqlDate(v) {
  if (v instanceof Date) return v;
  if (typeof v === 'number') return new Date(v);
  const ms = Date.parse(String(v ?? ''));
  return Number.isFinite(ms) ? new Date(ms) : new Date();
}

function mapRow(r) {
  return {
    id: Number(r.id),
    userKey: String(r.user_key),
    sessionId: String(r.session_id),
    sandboxId: String(r.sandbox_id),
    expiresAtMs: toMs(r.expires_at),
    createdAtMs: toMs(r.created_at),
    updatedAtMs: toMs(r.updated_at),
    expiresAt: toIso(r.expires_at),
    updatedAt: toIso(r.updated_at),
  };
}

export class SandboxBindingStore {
  constructor(pool) {
    this.pool = pool;
  }

  async findBySession(sessionId) {
    const [rows] = await this.pool.query(
      `SELECT id, user_key, session_id, sandbox_id, expires_at, created_at, updated_at
       FROM sandbox_binding
       WHERE session_id = ? AND sandbox_id NOT LIKE 'pending:%'
       LIMIT 1`,
      [String(sessionId)],
    );
    return rows.length > 0 ? mapRow(rows[0]) : null;
  }

  async findLiveByUser(userKey, graceSeconds) {
    const grace = Math.max(0, Number(graceSeconds) || 0);
    const [rows] = await this.pool.query(
      `SELECT sb.id, sb.user_key, sb.session_id, sb.sandbox_id, sb.expires_at, sb.created_at, sb.updated_at, sb.idle_marked_at,
              (tl.session_id IS NOT NULL OR (sb.updated_at >= DATE_SUB(NOW(3), INTERVAL ? SECOND) AND sb.idle_marked_at IS NULL)) AS is_fresh
       FROM sandbox_binding sb
       LEFT JOIN turn_lease tl ON tl.session_id = sb.session_id AND tl.expires_at > NOW(3)
       WHERE sb.user_key = ? AND sb.sandbox_id NOT LIKE 'pending:%' AND sb.expires_at > NOW(3)
       ORDER BY sb.expires_at ASC, sb.id ASC`,
      [grace, String(userKey)],
    );
    return rows.map((r) => ({ ...mapRow(r), fresh: Boolean(r.is_fresh) }));
  }

  async listAll(graceSeconds, limit = 200) {
    const grace = Math.max(0, Number(graceSeconds) || 0);
    const lim = Math.max(1, Math.min(1000, Number(limit) || 200));
    const [rows] = await this.pool.query(
      `SELECT sb.id, sb.user_key, sb.session_id, sb.sandbox_id, sb.expires_at, sb.created_at, sb.updated_at, sb.idle_marked_at,
              (tl.session_id IS NOT NULL OR (sb.updated_at >= DATE_SUB(NOW(3), INTERVAL ? SECOND) AND sb.idle_marked_at IS NULL)) AS is_fresh
       FROM sandbox_binding sb
       LEFT JOIN turn_lease tl ON tl.session_id = sb.session_id AND tl.expires_at > NOW(3)
       ORDER BY sb.updated_at DESC, sb.id DESC
       LIMIT ?`,
      [grace, lim],
    );
    return rows.map((r) => ({ ...mapRow(r), fresh: Boolean(r.is_fresh) }));
  }

  async touchOnReuse(sessionId, sandboxId) {
    const [res] = await this.pool.query(
      "UPDATE sandbox_binding SET idle_marked_at = NULL, updated_at = NOW(3) WHERE session_id = ? AND sandbox_id = ? AND sandbox_id NOT LIKE 'pending:%'",
      [String(sessionId), String(sandboxId)],
    );
    return Number(res?.affectedRows ?? 0) > 0;
  }

  async markIdle(sessionId) {
    if (!sessionId) return false;
    const [res] = await this.pool.query(
      "UPDATE sandbox_binding SET idle_marked_at = NOW(3) WHERE session_id = ? AND sandbox_id NOT LIKE 'pending:%'",
      [String(sessionId)],
    );
    return Number(res?.affectedRows ?? 0) > 0;
  }

  async markInUse(sessionId) {
    if (!sessionId) return false;
    const [res] = await this.pool.query(
      "UPDATE sandbox_binding SET idle_marked_at = NULL, updated_at = NOW(3) WHERE session_id = ? AND sandbox_id NOT LIKE 'pending:%'",
      [String(sessionId)],
    );
    return Number(res?.affectedRows ?? 0) > 0;
  }

  async touchExpiresAt(sandboxId, expiresAtIso) {
    const dt = toMysqlDate(expiresAtIso);
    const [res] = await this.pool.query(
      'UPDATE sandbox_binding SET expires_at = ?, updated_at = NOW(3) WHERE sandbox_id = ?',
      [dt, String(sandboxId)],
    );
    return Number(res?.affectedRows ?? 0) > 0;
  }

  async heartbeat(sandboxId) {
    const [res] = await this.pool.query(
      'UPDATE sandbox_binding SET updated_at = NOW(3) WHERE sandbox_id = ?',
      [String(sandboxId)],
    );
    return Number(res?.affectedRows ?? 0) > 0;
  }

  async tryReserveQuota(userKey, sessionId, quota, pendingId) {
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query(
        'INSERT IGNORE INTO sandbox_user (user_key, binding_count, created_at, updated_at) VALUES (?, 0, NOW(3), NOW(3))',
        [String(userKey)],
      );
      const [uRows] = await conn.query(
        'SELECT binding_count FROM sandbox_user WHERE user_key = ? FOR UPDATE',
        [String(userKey)],
      );
      const count = Number(uRows[0]?.binding_count ?? 0);
      if (count >= quota) {
        await conn.rollback();
        return { reserved: false, reason: 'quota_full' };
      }
      const [dup] = await conn.query(
        'SELECT id FROM sandbox_binding WHERE session_id = ? LIMIT 1',
        [String(sessionId)],
      );
      if (dup.length > 0) {
        await conn.rollback();
        return { reserved: false, reason: 'duplicate_session' };
      }
      await conn.query(
        `INSERT INTO sandbox_binding (user_key, session_id, sandbox_id, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, DATE_ADD(NOW(3), INTERVAL 10 MINUTE), NOW(3), NOW(3))`,
        [String(userKey), String(sessionId), String(pendingId)],
      );
      await conn.query(
        'UPDATE sandbox_user SET binding_count = binding_count + 1, updated_at = NOW(3) WHERE user_key = ?',
        [String(userKey)],
      );
      await conn.commit();
      return { reserved: true, pendingId };
    } catch (err) {
      await conn.rollback().catch(() => {});
      if (String(err?.code ?? '').startsWith('ER_DUP')) {
        return { reserved: false, reason: 'duplicate_session' };
      }
      throw err;
    } finally {
      conn.release();
    }
  }

  async promotePending(pendingId, realSandboxId, expiresAtIso) {
    const dt = toMysqlDate(expiresAtIso);
    const [res] = await this.pool.query(
      'UPDATE sandbox_binding SET sandbox_id = ?, expires_at = ?, updated_at = NOW(3) WHERE sandbox_id = ?',
      [String(realSandboxId), dt, String(pendingId)],
    );
    return Number(res?.affectedRows ?? 0) > 0;
  }

  async releasePending(userKey, pendingId) {
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query('SELECT binding_count FROM sandbox_user WHERE user_key = ? FOR UPDATE', [String(userKey)]);
      await conn.query('DELETE FROM sandbox_binding WHERE sandbox_id = ?', [String(pendingId)]);
      const [cRows] = await conn.query('SELECT COUNT(*) AS cnt FROM sandbox_binding WHERE user_key = ?', [String(userKey)]);
      const cnt = Number(cRows[0]?.cnt ?? 0);
      await conn.query('UPDATE sandbox_user SET binding_count = ?, updated_at = NOW(3) WHERE user_key = ?', [cnt, String(userKey)]);
      await conn.commit();
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
  }

  async lazyDeleteOwned(sandboxId, expectedSessionId = null) {
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      const [rows] = expectedSessionId != null
        ? await conn.query('SELECT id, user_key FROM sandbox_binding WHERE sandbox_id = ? AND session_id = ? LIMIT 1', [String(sandboxId), String(expectedSessionId)])
        : await conn.query('SELECT id, user_key FROM sandbox_binding WHERE sandbox_id = ? LIMIT 1', [String(sandboxId)]);
      if (rows.length === 0) {
        await conn.rollback();
        return false;
      }
      const userKey = String(rows[0].user_key);
      await conn.query('SELECT binding_count FROM sandbox_user WHERE user_key = ? FOR UPDATE', [userKey]);
      const [del] = await conn.query('DELETE FROM sandbox_binding WHERE id = ?', [rows[0].id]);
      const [cRows] = await conn.query('SELECT COUNT(*) AS cnt FROM sandbox_binding WHERE user_key = ?', [userKey]);
      const cnt = Number(cRows[0]?.cnt ?? 0);
      await conn.query('UPDATE sandbox_user SET binding_count = ?, updated_at = NOW(3) WHERE user_key = ?', [cnt, userKey]);
      await conn.commit();
      return Number(del?.affectedRows ?? 0) > 0;
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
  }

  async reconcileUser(userKey) {
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query(
        'INSERT IGNORE INTO sandbox_user (user_key, binding_count, created_at, updated_at) VALUES (?, 0, NOW(3), NOW(3))',
        [String(userKey)],
      );
      await conn.query('SELECT binding_count FROM sandbox_user WHERE user_key = ? FOR UPDATE', [String(userKey)]);
      await conn.query(
        `DELETE FROM sandbox_binding
         WHERE user_key = ?
           AND (
             (sandbox_id NOT LIKE 'pending:%' AND expires_at <= NOW(3))
             OR (sandbox_id LIKE 'pending:%' AND created_at < DATE_SUB(NOW(3), INTERVAL 10 MINUTE))
           )`,
        [String(userKey)],
      );
      const [cRows] = await conn.query('SELECT COUNT(*) AS cnt FROM sandbox_binding WHERE user_key = ?', [String(userKey)]);
      const cnt = Number(cRows[0]?.cnt ?? 0);
      await conn.query('UPDATE sandbox_user SET binding_count = ?, updated_at = NOW(3) WHERE user_key = ?', [cnt, String(userKey)]);
      await conn.commit();
      return cnt;
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
  }

  async tryRebindLruVictim(userKey, newSessionId, graceSeconds) {
    const grace = Math.max(0, Number(graceSeconds) || 0);
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query('SELECT binding_count FROM sandbox_user WHERE user_key = ? FOR UPDATE', [String(userKey)]);
      const [rows] = await conn.query(
        `SELECT sb.id, sb.session_id, sb.sandbox_id, sb.expires_at, sb.updated_at
         FROM sandbox_binding sb
         LEFT JOIN turn_lease tl ON tl.session_id = sb.session_id AND tl.expires_at > NOW(3)
         WHERE sb.user_key = ?
           AND sb.sandbox_id NOT LIKE 'pending:%'
           AND sb.expires_at > NOW(3)
           AND tl.session_id IS NULL
           AND (sb.idle_marked_at IS NOT NULL OR sb.updated_at <= DATE_SUB(NOW(3), INTERVAL ? SECOND))
         ORDER BY sb.expires_at ASC, sb.id ASC
         LIMIT 1`,
        [String(userKey), grace],
      );
      if (rows.length === 0) {
        await conn.rollback();
        return null;
      }
      const victim = rows[0];
      const [upd] = await conn.query(
        'UPDATE sandbox_binding SET session_id = ?, idle_marked_at = NULL, updated_at = NOW(3) WHERE id = ? AND updated_at = ?',
        [String(newSessionId), victim.id, victim.updated_at],
      );
      if (Number(upd?.affectedRows ?? 0) !== 1) {
        await conn.rollback();
        return null;
      }
      await conn.commit();
      return {
        id: Number(victim.id),
        sandboxId: String(victim.sandbox_id),
        victimSessionId: String(victim.session_id),
      };
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
  }

  async cleanupExpired(cutoffMs) {
    const cutoff = toMysqlDate(cutoffMs);
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      const [users] = await conn.query(
        'SELECT DISTINCT user_key FROM sandbox_binding WHERE expires_at < ?',
        [cutoff],
      );
      const [del] = await conn.query(
        'DELETE FROM sandbox_binding WHERE expires_at < ?',
        [cutoff],
      );
      for (const u of users) {
        const uk = String(u.user_key);
        const [cRows] = await conn.query('SELECT COUNT(*) AS cnt FROM sandbox_binding WHERE user_key = ?', [uk]);
        await conn.query('UPDATE sandbox_user SET binding_count = ?, updated_at = NOW(3) WHERE user_key = ?', [Number(cRows[0]?.cnt ?? 0), uk]);
      }
      await conn.commit();
      return Number(del?.affectedRows ?? 0);
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
  }

  async cleanupEmptyAnchors(cutoffMs) {
    const cutoff = toMysqlDate(cutoffMs);
    const [del] = await this.pool.query(
      `DELETE su FROM sandbox_user su
       WHERE su.binding_count = 0
         AND su.updated_at < ?
         AND NOT EXISTS (SELECT 1 FROM sandbox_binding sb WHERE sb.user_key = su.user_key)`,
      [cutoff],
    );
    return Number(del?.affectedRows ?? 0);
  }
}
