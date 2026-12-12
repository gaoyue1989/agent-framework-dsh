/**
 * 会话事件流存储——AF `service/RedisEventLog` + `service/SessionEventStore` 的移植
 * （durable SSE：断连续传的回放源，`/subscribe?afterSeq=` 与 `/status` 只读这里）。
 *
 * Redis 键布局与 AF 逐字节一致（key 不出现在任何响应里，但 Java/dsh 对照与运维工具依赖它）：
 *
 *   sess:{sid}:events   Stream   一条事件一条记录，ID = `<seq>-0`（ID 就是 seq）
 *   sess:{sid}:replies  ZSET     member = replyId，score = 该 reply 的首个 seq（供 replyId 过滤）
 *
 * - **没有 `sess:{sid}:seq` 计数器 key**：seq 由进程内计数器发号，turn 开始时从流顶端播种
 *   （XREVRANGE COUNT 1），流本身是唯一事实来源。
 * - **ID 固定 `<seq>-0`，绝不 XADD ***：Redis 原子拒绝 ID ≤ 流顶端的 XADD，这同时保证了
 *   唯一与单调（比唯一键更强）——另一副本已写入更高 seq 时本副本的写入会被响亮拒绝。
 * - delta（`*_DELTA`）进缓冲攒批（200 行 / 1 秒）；里程碑事件连同缓冲在同一条管道里刷出。
 * - 写路径失败返回 -1 不抛（持久化失败不阻塞主链路）；读路径抛，由调用方决定哪里宽容、
 *   哪里严格（/status 读不到要 503，不能假装 idle）。
 *
 * @module oaf-server/event-store（经 @oaf/oaf-server 内部使用）
 */
import { RespConnection, parseRedisUrl } from '@oaf/oaf-common/resp';
import { RedisClusterClient, parseClusterNodes } from './redis-cluster.js';

const DELTA_SUFFIX = '_DELTA';
const DEFAULT_BATCH_SIZE = 200;
const DEFAULT_FLUSH_INTERVAL_MS = 1000;
const QUERY_PAGE_SIZE = 500;
const REBUILD_PAGE_SIZE = 500;
const INDEX_REPAIR_COOLDOWN_MS = 60_000;
const SECONDS_PER_DAY = 86_400;

/** 字段名：t=type, r=replyId, p=payload；pa 可选（AG-UI 帧，native 轮不写）。 */
const FIELD = { TYPE: 't', REPLY: 'r', PAYLOAD: 'p', AGUI: 'pa' };

/** Redis 对「ID 不大于流顶端」与「到顶」的报错原文（用于把「丢租约」与「容量问题」分开） */
const ERR_NON_INCREASING_ID = 'equal or smaller than the target stream top item';
const ERR_OOM = 'OOM command not allowed';

/** turn 终态帧类型（与 AF SessionEventTailer.TERMINAL_TYPES 一致：/status 的 completed 与 subscribe 的 done 都看它） */
export const TERMINAL_TYPES = new Set(['AGENT_END', 'error', 'cancelled']);

const isBlank = s => s == null || String(s).trim() === '';
const isDelta = type => type != null && type.endsWith(DELTA_SUFFIX);
const noopLog = { debug() {}, info() {}, warn() {}, error() {} };

/** 解析 Stream ID 的 seq 部分（`123-0` → 123）；非该形态即协议被破坏，响亮失败。 */
function parseSeq(id) {
  const head = String(id).split('-')[0];
  const seq = Number(head);
  if (!Number.isInteger(seq)) {
    throw new Error(`RedisEventLog: stream ID 不是 <seq>-0 形态（${id}）——该 key 上不应出现 XADD * 或 XSETID 写入的条目`);
  }
  return seq;
}

function toEvent(id, body) {
  const field = name => {
    const i = body.indexOf(name);
    return i >= 0 ? body[i + 1] : null;
  };
  const reply = field(FIELD.REPLY);
  const agui = field(FIELD.AGUI);
  return {
    seq: parseSeq(id),
    type: field(FIELD.TYPE),
    payload: field(FIELD.PAYLOAD),
    replyId: isBlank(reply) ? null : reply,
    aguiPayload: isBlank(agui) ? null : agui,
  };
}

/**
 * Redis Streams 上的事件日志（AF RedisEventLog）。
 * @param opts `{ conn: RespConnection, prefix?: string, clusterMode?: boolean,
 *   maxLenPerStream?: number, log?: console }`
 */
export class RedisEventLog {
  constructor({ conn, prefix = '', clusterMode = false, maxLenPerStream = 250_000, log = noopLog }) {
    this.conn = conn;
    this.prefix = prefix;
    this.clusterMode = clusterMode;
    this.maxLenPerStream = maxLenPerStream;
    this.log = log;
    this.selfChecked = false;
  }

  // cluster 模式下 sid 加 hash tag，让 events 与 replies 必落同一 slot（管道序恢复成立）
  #sidKey(sessionId) {
    return this.clusterMode ? `{${sessionId}}` : sessionId;
  }

  key(name) {
    return `${this.prefix}${name}`;
  }

  eventsKey(sessionId) {
    return this.key(`sess:${this.#sidKey(sessionId)}:events`);
  }

  repliesKey(sessionId) {
    return this.key(`sess:${this.#sidKey(sessionId)}:replies`);
  }

  /**
   * 启动自检：appendonly 与 maxmemory-policy 是否合规——**只告警，绝不 abort**（托管 Redis 可能禁用 CONFIG GET）。
   * 失败不置位，留给下一次建连重试。日志前缀与 AF 同款（运维可直接 grep 一个前缀拿到结论）。
   */
  async selfCheck() {
    if (this.selfChecked) return;
    try {
      const appendonly = await this.conn.cmd('CONFIG', 'GET', 'appendonly');
      const policy = await this.conn.cmd('CONFIG', 'GET', 'maxmemory-policy');
      const aof = appendonly?.[1];
      const pol = policy?.[1];
      if (String(aof).toLowerCase() !== 'yes') {
        this.log.error('RedisEventLog: 持久性自检**未通过**——appendonly=%s，未开 AOF，会话事件的「持久回放」承诺不成立：'
          + '进程/实例崩溃会丢掉最后一次快照之后的**全部**事件，而客户端无法察觉这个空洞。请设 appendonly yes', aof);
      }
      if (String(pol).toLowerCase() !== 'noeviction') {
        this.log.error('RedisEventLog: 持久性自检**未通过**——maxmemory-policy=%s，到内存上限时会**静默淘汰**会话事件，'
          + '表现为断线回放莫名少一段（比写入失败更难查）。请设 noeviction', pol);
      }
      if (String(aof).toLowerCase() === 'yes' && String(pol).toLowerCase() === 'noeviction') {
        this.log.info('RedisEventLog: 持久性自检通过——appendonly=yes, maxmemory-policy=noeviction');
      }
      this.selfChecked = true;
    } catch (err) {
      this.log.warn('RedisEventLog: 持久性自检跳过（%s）', err?.message ?? err);
    }
  }

  /**
   * 一条管道刷出一批事件。返回写入条数；**< 0 表示失败**（本批可能已部分写入——Redis 无回滚）。
   *
   * 命令顺序不要重排：ZADD NX（索引）→ XADD（数据）→ EXPIRE。索引先于数据，使截断的管道
   * 只会留下「有索引没数据」（无害），不会留下「有数据没索引」（带 replyId 的回放会静默为空）。
   */
  async appendBatch(sessionId, entries, ttlSeconds) {
    if (entries.length === 0) return 0;
    const events = this.eventsKey(sessionId);
    const replies = this.repliesKey(sessionId);
    const ttl = String(ttlSeconds);
    const cmds = [];
    try {
      const firstSeq = new Map();
      for (const e of entries) {
        if (!isBlank(e.replyId)) firstSeq.set(e.replyId, Math.min(firstSeq.get(e.replyId) ?? Infinity, e.seq));
      }
      for (const [replyId, seq] of firstSeq) cmds.push(['ZADD', replies, 'NX', String(seq), replyId]);
      if (ttlSeconds > 0) cmds.push(['EXPIRE', replies, ttl]);
      for (const e of entries) {
        const body = [FIELD.TYPE, e.type, FIELD.REPLY, e.replyId ?? '', FIELD.PAYLOAD, e.payload];
        if (!isBlank(e.aguiPayload)) body.push(FIELD.AGUI, e.aguiPayload);
        cmds.push(['XADD', events, 'MAXLEN', '~', String(this.maxLenPerStream), `${e.seq}-0`, ...body]);
      }
      if (ttlSeconds > 0) cmds.push(['EXPIRE', events, ttl], ['EXPIRE', replies, ttl]);
      for (const reply of await this.conn.pipeline(cmds)) await reply;
      return entries.length;
    } catch (err) {
      return this.#fail(entries, sessionId, err);
    }
  }

  /** 刷出失败的分类与日志——三类原因处置完全不同，必须分开说。 */
  #fail(entries, sessionId, cause) {
    const msg = cause?.message ?? '';
    const firstSeq = entries[0].seq;
    const lastSeq = entries[entries.length - 1].seq;
    if (msg.includes(ERR_NON_INCREASING_ID)) {
      this.log.error('RedisEventLog: XADD 被拒——session %s 本批 %d 行（seq %d..%d，批内不同 seq 数 %d）。'
        + 'Redis 拒绝了 ID ≤ 流顶端的事件，说明本副本分配的 seq 区间与流中已有事件重叠。'
        + '两种可能：(a) 另一副本已写入更高的 seq（本副本丢了 turn_lease 却仍在写）；'
        + '(b) 本副本的 seq 计数器偏低（播种失败或旧计数器未清）。',
      sessionId, entries.length, firstSeq, lastSeq, new Set(entries.map(e => e.seq)).size);
    } else if (msg.includes(ERR_OOM)) {
      this.log.error('RedisEventLog: 写入被拒——**Redis 内存已达 maxmemory**（noeviction）——session %s 本批 %d 行（seq %d..%d）未写入，'
        + '这段回放会缺。这是容量问题，不是租约问题。', sessionId, entries.length, firstSeq, lastSeq);
    } else {
      // 可自愈的一类：Redis 抖动/不可达。单条 WARN——它会随每次 append 重复
      this.log.warn('RedisEventLog: 刷出失败——session %s 本批 %d 行（seq %d..%d）：%s',
        sessionId, entries.length, firstSeq, lastSeq, cause?.message ?? cause);
    }
    return -1;
  }

  /** 按 seq 区间读事件（升序）。游标是闭区间：调用方传 fromSeq = afterSeq + 1。 */
  async range(sessionId, fromSeq, toSeqInclusive, limit) {
    const upper = toSeqInclusive != null ? `${toSeqInclusive}-0` : '+';
    const msgs = await this.conn.cmd('XRANGE', this.eventsKey(sessionId), `${fromSeq}-0`, upper, 'COUNT', String(limit));
    return msgs.map(([id, body]) => toEvent(id, body));
  }

  /** 最新一条事件；无事件返回 null。 */
  async latest(sessionId) {
    const msgs = await this.conn.cmd('XREVRANGE', this.eventsKey(sessionId), '+', '-', 'COUNT', '1');
    return msgs.length === 0 ? null : toEvent(msgs[0][0], msgs[0][1]);
  }

  /** 流顶端的 seq；流不存在或为空时返回 0（seq 计数器的唯一播种来源）。 */
  async tailSeq(sessionId) {
    const latest = await this.latest(sessionId);
    return latest ? latest.seq : 0;
  }

  /** 该 session 出现过的 replyId 及其首个 seq，按首个 seq 升序。 */
  async replies(sessionId) {
    const flat = await this.conn.cmd('ZRANGE', this.repliesKey(sessionId), '0', '-1', 'WITHSCORES');
    const out = [];
    for (let i = 0; i < flat.length; i += 2) out.push({ replyId: flat[i], firstSeq: Number(flat[i + 1]) });
    return out;
  }

  /**
   * 重建 reply 索引（ZSET 丢失而事件流仍在时的自愈）：扫描整条流，按 replyId 取最小 seq 补齐。
   * 幂等，多副本并发重建也安全。@returns 补齐的 boundary 数；流为空返回 0
   */
  async rebuildReplyIndex(sessionId, ttlSeconds) {
    const firstSeq = new Map();
    let from = 0;
    for (;;) {
      const page = await this.range(sessionId, from, null, REBUILD_PAGE_SIZE);
      if (page.length === 0) break;
      for (const e of page) {
        if (!isBlank(e.replyId)) firstSeq.set(e.replyId, Math.min(firstSeq.get(e.replyId) ?? Infinity, e.seq));
      }
      const last = page[page.length - 1].seq;
      if (page.length < REBUILD_PAGE_SIZE || last === Number.MAX_SAFE_INTEGER) break;
      from = last + 1;
    }
    if (firstSeq.size === 0) return 0;
    const replies = this.repliesKey(sessionId);
    const cmds = [];
    for (const [replyId, seq] of firstSeq) cmds.push(['ZADD', replies, String(seq), replyId]);
    if (ttlSeconds > 0) cmds.push(['EXPIRE', replies, String(ttlSeconds)]);
    for (const reply of await this.conn.pipeline(cmds)) await reply;
    return firstSeq.size;
  }

  /** 删除该 session 的全部 key。两次单 key DEL 不合并（cluster 下多 key 命令有 CROSSSLOT 约束）。 */
  async deleteSession(sessionId) {
    const n1 = await this.conn.cmd('DEL', this.eventsKey(sessionId));
    const n2 = await this.conn.cmd('DEL', this.repliesKey(sessionId));
    return Number(n1 ?? 0) + Number(n2 ?? 0);
  }
}

/** 带 seq 的事件信封（对应 durable-sse-plan §3.2 EnvelopedEvent）。 */
export function enveloped(e) {
  return { seq: e.seq, type: e.type, payload: e.payload, replyId: e.replyId, aguiPayload: e.aguiPayload };
}

/**
 * 会话事件存储（AF SessionEventStore）：seq 发号、攒批刷出、回放查询。
 * @param opts `{ eventLog: RedisEventLog, retentionDays?: 7, batchSize?, flushIntervalMs?, log? }`
 */
export class SessionEventStore {
  #seqCounters = new Map();
  #pending = new Map();
  #lastIndexRepairAt = new Map();
  #seeding = new Map();

  constructor({ eventLog, retentionDays = 7, batchSize = DEFAULT_BATCH_SIZE, flushIntervalMs = DEFAULT_FLUSH_INTERVAL_MS, log = noopLog }) {
    this.eventLog = eventLog;
    this.retentionDays = retentionDays;
    this.batchSize = batchSize > 0 ? batchSize : DEFAULT_BATCH_SIZE;
    this.flushIntervalMs = flushIntervalMs >= 0 ? flushIntervalMs : DEFAULT_FLUSH_INTERVAL_MS;
    this.log = log;
  }

  /** TTL（秒）：留存由 Redis key TTL 承担；retentionDays <= 0 时返回 0（不设 EXPIRE） */
  ttlSeconds() {
    if (this.retentionDays <= 0) return 0;
    return Math.max(1, this.retentionDays * SECONDS_PER_DAY);
  }

  // ------------------------------------------------------------ seq 分配

  /** 播种/校正 seq 计数器（turn 开始、拿到 turn 租约之后调用）：只抬不降。 */
  async seedSeq(sessionId) {
    await this.#seedFloorIfLower(sessionId);
  }

  releaseSeq(sessionId) {
    this.#seqCounters.delete(sessionId);
  }

  /** 播种下界 = max(流顶端, 本 session 缓冲中已分配的最大 seq) */
  async #seedFloor(sessionId) {
    const tail = await this.eventLog.tailSeq(sessionId);
    const buf = this.#pending.get(sessionId);
    return Math.max(tail, buf ? buf.maxSeq : 0);
  }

  async #seedFloorIfLower(sessionId) {
    const floor = await this.#seedFloor(sessionId);
    const cur = this.#seqCounters.get(sessionId);
    if (cur == null) this.#seqCounters.set(sessionId, { value: floor });
    else if (cur.value < floor) cur.value = floor;
  }

  /** 取该 session 的计数器，不存在则惰性播种（并发首写共用同一次播种）。 */
  async #counterFor(sessionId) {
    const existing = this.#seqCounters.get(sessionId);
    if (existing) return existing;
    let seeding = this.#seeding.get(sessionId);
    if (!seeding) {
      seeding = this.#seedFloorIfLower(sessionId).finally(() => this.#seeding.delete(sessionId));
      this.#seeding.set(sessionId, seeding);
    }
    await seeding;
    return this.#seqCounters.get(sessionId);
  }

  /** 取下一个 seq：一律走内存计数器（未播种 session 的后续行不得都拿到同一个 seq）。 */
  async #nextSeq(sessionId) {
    const counter = await this.#counterFor(sessionId);
    counter.value += 1;
    return counter.value;
  }

  // ------------------------------------------------------------ 写

  /**
   * 追加一条事件，返回分配的 seq（从 1 递增）；-1 表示刷出失败。
   * delta 进缓冲攒批；里程碑触发一次 flush，把缓冲与自身放在同一条管道中刷出。
   */
  async append(sessionId, replyId, eventType, payload, aguiPayload = null) {
    const seq = await this.#nextSeq(sessionId);
    const row = { seq, replyId, type: eventType, payload, aguiPayload };
    let buf = this.#pending.get(sessionId);
    if (!buf) {
      buf = { rows: [], lastFlushAt: Date.now(), maxSeq: 0 };
      this.#pending.set(sessionId, buf);
    }
    buf.rows.push(row);
    if (seq > buf.maxSeq) buf.maxSeq = seq;
    const now = Date.now();
    // 三个条件都只按本 session 的行数/时间窗评估：别的 session 攒了多少与本 session 的回放滞后无关
    const milestone = !isDelta(eventType);
    const full = buf.rows.length >= this.batchSize;
    const timedOut = now - buf.lastFlushAt >= this.flushIntervalMs;
    let toFlush = null;
    if (milestone || full || timedOut) {
      toFlush = buf.rows;
      this.#pending.delete(sessionId);
    }
    if (toFlush && (await this.#flushBatch(sessionId, toFlush)) < 0) return -1;
    return seq;
  }

  /** turn 结束：刷出本 session 的缓冲并释放计数器（终态路径必须调用）。 */
  async finishTurn(sessionId) {
    const buf = this.#pending.get(sessionId);
    const rows = buf ? buf.rows : [];
    this.#pending.delete(sessionId);
    await this.#flushBatch(sessionId, rows);
    this.#releaseSeqIfIdle(sessionId);
  }

  /** turn 因租约丢失而终止：**丢弃**待落库行（不刷出）并释放计数器。 */
  async abandonTurn(sessionId) {
    const buf = this.#pending.get(sessionId);
    this.#pending.delete(sessionId);
    this.#releaseSeqIfIdle(sessionId);
    if (buf && buf.rows.length > 0) {
      this.log.warn('SessionEventStore: turn abandoned (lease lost, sid=%s) — dropped %d buffered row(s) without writing',
        sessionId, buf.rows.length);
    }
  }

  #releaseSeqIfIdle(sessionId) {
    if (this.#pending.has(sessionId)) return; // 收尾与尾部事件并发：保留计数器语义
    this.releaseSeq(sessionId);
  }

  async #flushBatch(sessionId, rows) {
    if (rows.length === 0) return 0;
    return this.eventLog.appendBatch(sessionId, rows, this.ttlSeconds());
  }

  // ------------------------------------------------------------ 读

  /**
   * 查询 afterSeq 之后的事件（回放用），按页拉取。失败必须可见（抛出）——静默返回空与「没有新事件」无法区分。
   * @param replyId turn 标识（可选）；null 表示不限 turn
   * @param allowFallbackScan false 用于「replyId 可能尚未写入事件」的排队轮次
   */
  async *queryAfter(sessionId, replyId, afterSeq, allowFallbackScan = true) {
    let cursor = afterSeq;
    let initialized = false;
    for (;;) {
      const page = await this.#queryPage(sessionId, replyId, initialized ? cursor : afterSeq, QUERY_PAGE_SIZE, allowFallbackScan);
      if (page.length === 0) return;
      for (const e of page) yield enveloped(e);
      cursor = page[page.length - 1].seq;
      initialized = true;
      // 短页 = 已到流尾，避免多发一次空查询
      if (page.length < QUERY_PAGE_SIZE) return;
    }
  }

  async #queryPage(sessionId, replyId, afterSeq, limit, allowFallbackScan) {
    // 下界钳到 0：XRANGE 的 ID 不能为负；上界防溢出（afterSeq = MAX_VALUE 时 +1 回绕）
    const from = afterSeq >= Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : Math.max(0, afterSeq + 1);
    if (isBlank(replyId)) return this.eventLog.range(sessionId, from, null, limit).then(es => es.map(enveloped));

    let boundaries = await this.eventLog.replies(sessionId);
    let idx = boundaries.findIndex(b => b.replyId === replyId);
    if (idx < 0) {
      // afterSeq <= 0：全新 turn 刚生成 replyId、还没写入任何事件——空是正解（热路径，必须 O(turns)）
      if (afterSeq <= 0 || !allowFallbackScan) return [];
      this.log.warn('SessionEventStore: reply %s 不在索引中但 afterSeq=%d > 0（索引可能丢失），尝试重建索引。session=%s',
        replyId, afterSeq, sessionId);
      if (await this.#tryRepairReplyIndex(sessionId)) {
        boundaries = await this.eventLog.replies(sessionId);
        idx = boundaries.findIndex(b => b.replyId === replyId);
      }
      if (idx < 0) {
        this.log.warn('SessionEventStore: 索引重建后仍未命中 reply %s，本次回放退化为全流扫描。session=%s', replyId, sessionId);
        return this.#scanFilteredByReply(sessionId, replyId, from, limit);
      }
    }
    const start = Math.max(boundaries[idx].firstSeq, from);
    const end = idx + 1 < boundaries.length ? boundaries[idx + 1].firstSeq - 1 : null;
    if (end != null && start > end) return [];
    return (await this.eventLog.range(sessionId, start, end, limit)).map(enveloped);
  }

  /** 尝试重建 reply 索引（同一进程按冷却周期，防每 300ms~2s 的轮询把 Redis/CPU 打满）。 */
  async #tryRepairReplyIndex(sessionId) {
    const now = Date.now();
    if (this.#lastIndexRepairAt.size >= 4096) this.#lastIndexRepairAt.clear();
    const prev = this.#lastIndexRepairAt.get(sessionId);
    if (prev != null && now - prev < INDEX_REPAIR_COOLDOWN_MS) return false;
    this.#lastIndexRepairAt.set(sessionId, now);
    try {
      const n = await this.eventLog.rebuildReplyIndex(sessionId, this.ttlSeconds());
      this.log.warn('SessionEventStore: reply 索引缺失，已重建 %d 条 boundary（session=%s）', n, sessionId);
      return n > 0;
    } catch (err) {
      this.log.warn('SessionEventStore: reply 索引重建失败（session=%s）: %s', sessionId, err?.message ?? err);
      return false;
    }
  }

  /** 仅在索引丢失时走的兜底路径：按页扫流、按 replyId 过滤，直到攒够 limit 条或流结束。 */
  async #scanFilteredByReply(sessionId, replyId, from, limit) {
    const out = [];
    let cursor = from;
    while (out.length < limit) {
      const page = await this.eventLog.range(sessionId, cursor, null, QUERY_PAGE_SIZE);
      if (page.length === 0) break;
      for (const e of page) {
        cursor = e.seq + 1;
        if (e.replyId === replyId) {
          out.push(enveloped(e));
          if (out.length >= limit) break;
        }
      }
      if (page.length < QUERY_PAGE_SIZE) break;
    }
    return out;
  }

  /** 最新事件（宽容版）：读不到返回 null——仅轮询路径用。 */
  async findLatest(sessionId) {
    try {
      return await this.findLatestStrict(sessionId);
    } catch (err) {
      this.log.warn('SessionEventStore: findLatest failed for %s: %s', sessionId, err?.message ?? err);
      return null;
    }
  }

  /** 最新事件，失败时**抛**：/status 必须把「没有事件」和「读不到」分开（后者 503）。 */
  async findLatestStrict(sessionId) {
    const e = await this.eventLog.latest(sessionId);
    return e ? enveloped(e) : null;
  }

  /** 流顶端 seq；读取失败返回 0（宽容）。 */
  async findMaxSeq(sessionId) {
    try {
      return await this.eventLog.tailSeq(sessionId);
    } catch (err) {
      this.log.warn('SessionEventStore: findMaxSeq failed for %s: %s', sessionId, err?.message ?? err);
      return 0;
    }
  }

  /** 该 session 出现过的 replyId，按首个事件 seq 升序。失败时抛。 */
  async findReplyIds(sessionId) {
    return (await this.eventLog.replies(sessionId)).map(b => b.replyId);
  }

  /** 删除该 session 的全部事件数据（级联删除用）。@returns 删除的 key 数；失败 -1 */
  async deleteSession(sessionId) {
    this.#pending.delete(sessionId);
    this.releaseSeq(sessionId);
    this.#lastIndexRepairAt.delete(sessionId);
    try {
      return await this.eventLog.deleteSession(sessionId);
    } catch (err) {
      this.log.warn('SessionEventStore: deleteSession failed for %s: %s', sessionId, err?.message ?? err);
      return -1;
    }
  }
}

/**
 * 按 AF 的 Redis 环境变量契约建连并打印启动摘要日志（AF RedisConnectionFacade.create 同款日志行——
 * 上游 e2e RD3 直证 `RedisClient configured (mode=standalone, …, prefix="…")`）。
 *
 *   AGENT_REDIS_URL（缺省 redis://127.0.0.1:6379）、AGENT_REDIS_MODE=standalone|cluster、
 *   AGENT_REDIS_PREFIX（不能含 `{ }`；非空时自动补冒号）、AGENT_REDIS_COMMAND_TIMEOUT_MS / _CONNECT_TIMEOUT_MS、
 *   AGENT_REDIS_MAX_LEN_PER_STREAM
 *
 * cluster 模式在多副本阶段接入；当前显式拒绝，不静默降级成 standalone。
 */
export function createEventLogFromEnv(env = process.env, log = console) {
  let prefix = String(env.AGENT_REDIS_PREFIX ?? '').trim();
  if (/[{}]/.test(prefix)) throw new Error('oaf-server: AGENT_REDIS_PREFIX 不能含 { }');
  if (prefix && !prefix.endsWith(':')) prefix += ':';
  const commandTimeoutMs = Number(env.AGENT_REDIS_COMMAND_TIMEOUT_MS ?? 2000);
  const connectTimeoutMs = Number(env.AGENT_REDIS_CONNECT_TIMEOUT_MS ?? 2000);
  const maxLenPerStream = Number(env.AGENT_REDIS_MAX_LEN_PER_STREAM ?? 250_000);

  if (String(env.AGENT_REDIS_MODE ?? 'standalone').trim().toLowerCase() === 'cluster') {
    const nodesRaw = String(env.AGENT_REDIS_CLUSTER_NODES ?? '').trim()
      || String(env.AGENT_REDIS_URL ?? 'redis://127.0.0.1:6379').trim();
    const nodes = parseClusterNodes(nodesRaw);
    if (nodes.length === 0) {
      throw new Error(`oaf-server: 非法 AGENT_REDIS_CLUSTER_NODES: ${env.AGENT_REDIS_CLUSTER_NODES}`);
    }
    const conn = new RedisClusterClient({ nodes, commandTimeoutMs, connectTimeoutMs, log });
    const eventLog = new RedisEventLog({ conn, prefix, clusterMode: true, maxLenPerStream, log });
    log.info('RedisClient configured (mode=cluster, nodes=%s, commandTimeout=%dms, connectTimeout=%dms, maxLenPerStream=%d, prefix="%s")',
      nodes.map(n => n.id).join(','), commandTimeoutMs, connectTimeoutMs, maxLenPerStream, prefix);
    return { conn, eventLog, prefix };
  }

  const parsed = parseRedisUrl(env.AGENT_REDIS_URL ?? 'redis://127.0.0.1:6379');
  if (!parsed) throw new Error(`oaf-server: 非法 AGENT_REDIS_URL: ${env.AGENT_REDIS_URL}`);
  const conn = new RespConnection({
    host: parsed.host, port: parsed.port, password: parsed.password, db: parsed.db, tls: parsed.tls,
    commandTimeoutMs, connectTimeoutMs,
  });
  const eventLog = new RedisEventLog({ conn, prefix, maxLenPerStream, log });
  log.info('RedisClient configured (mode=standalone, host=%s:%d, db=%d, commandTimeout=%dms, connectTimeout=%dms, maxLenPerStream=%d, prefix="%s")',
    parsed.host, parsed.port, parsed.db, commandTimeoutMs, connectTimeoutMs, maxLenPerStream, prefix);
  return { conn, eventLog, prefix };
}
