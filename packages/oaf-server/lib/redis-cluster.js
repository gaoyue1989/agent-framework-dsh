/**
 * 最小 Redis Cluster 客户端（零第三方依赖），复用 `@oaf/oaf-common/resp` 的 RESP2 编解码与连接管理。
 *
 * - 实现 CRC-16/XMODEM 与 Redis Cluster hash slot 计算（支持 `{hashTag}` 规范）。
 * - 维护 per-node `RespConnection` 连接池与 `slot -> node` 路由缓存。
 * - 自动处理 `MOVED <slot> <host:port>`（刷新槽位缓存并重试）与 `ASK <slot> <host:port>`（向目标节点发 `ASKING` 后重试，不污染槽位缓存）。
 * - 提供与 `RespConnection` 同形的 `cmd(...args)` / `exec(args)` / `pipeline(cmds)` / `close()` 接口，可直接注入 `RedisEventLog`。
 *
 * @module oaf-server/redis-cluster
 */
import {
  encodeCommand,
  decodeReply,
  parseRedisUrl,
  RespConnection,
  RedisError,
  RedisConnectionError,
} from '@oaf/oaf-common/resp';

export { encodeCommand, decodeReply, parseRedisUrl, RespConnection, RedisError, RedisConnectionError };

const SLOT_COUNT = 16384;
const noopLog = { debug() {}, info() {}, warn() {}, error() {} };

// 预计算 CRC-16/XMODEM 查表（多项式 0x1021，初始值 0x0000）
const CRC16_TABLE = new Uint16Array(256);
for (let i = 0; i < 256; i++) {
  let crc = i << 8;
  for (let bit = 0; bit < 8; bit++) {
    crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  CRC16_TABLE[i] = crc;
}

/**
 * CRC-16/XMODEM（Redis Cluster 槽位哈希算法）。
 * @param {Buffer | Uint8Array | string} buf
 * @returns {number} 16-bit 无符号整数
 */
export function crc16Xmodem(buf) {
  const bytes = typeof buf === 'string' ? Buffer.from(buf, 'utf8') : buf;
  let crc = 0x0000;
  for (let i = 0; i < bytes.length; i++) {
    crc = ((crc << 8) ^ CRC16_TABLE[((crc >> 8) ^ bytes[i]) & 0xff]) & 0xffff;
  }
  return crc;
}

/**
 * 按 Redis Cluster 规范计算 key 所属槽位（0..16383）。
 * 规则：若 key 中存在 `{` 且其后存在 `}` 且两者之间非空，则仅对首个 `{...}` 内的子串求 CRC16；否则对整个 key 求 CRC16。
 * @param {string | Buffer} key
 * @returns {number}
 */
export function keyHashSlot(key) {
  const str = Buffer.isBuffer(key) ? key.toString('utf8') : String(key ?? '');
  const s = str.indexOf('{');
  if (s !== -1) {
    const e = str.indexOf('}', s + 1);
    if (e !== -1 && e > s + 1) {
      return crc16Xmodem(str.slice(s + 1, e)) % SLOT_COUNT;
    }
  }
  return crc16Xmodem(str) % SLOT_COUNT;
}

function parseHostPort(addr) {
  const raw = String(addr ?? '').trim();
  if (!raw) return null;
  // IPv6: [::1]:6379
  if (raw.startsWith('[')) {
    const close = raw.indexOf(']');
    if (close < 0) return null;
    const host = raw.slice(1, close);
    const rest = raw.slice(close + 1);
    const port = rest.startsWith(':') ? Number(rest.slice(1)) : 6379;
    if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
    return { host, port };
  }
  const colon = raw.lastIndexOf(':');
  if (colon < 0) {
    return { host: raw, port: 6379 };
  }
  const host = raw.slice(0, colon);
  const port = Number(raw.slice(colon + 1));
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host, port };
}

function formatAddr(host, port) {
  return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
}

/**
 * 解析逗号分隔的 Cluster 种子节点列表，支持 `host1:port1,host2:port2` 或 `redis[s]://[:pass@]host[:port]`。
 * @param {string} nodesStr
 * @returns {Array<{ host: string, port: number, password?: string, tls: boolean, id: string }>}
 */
export function parseClusterNodes(nodesStr) {
  const raw = String(nodesStr ?? '').trim();
  if (!raw) return [];
  const seen = new Set();
  const out = [];
  for (const token of raw.split(',')) {
    const entry = token.trim();
    if (!entry) continue;
    let node;
    if (entry.startsWith('redis://') || entry.startsWith('rediss://')) {
      const parsed = parseRedisUrl(entry);
      if (!parsed) throw new Error(`redis-cluster: 非法节点 URL: ${entry}`);
      node = {
        host: parsed.host,
        port: parsed.port,
        password: parsed.password,
        tls: parsed.tls,
        id: formatAddr(parsed.host, parsed.port),
      };
    } else {
      const hp = parseHostPort(entry);
      if (!hp) throw new Error(`redis-cluster: 非法节点地址: ${entry}`);
      node = {
        host: hp.host,
        port: hp.port,
        password: undefined,
        tls: false,
        id: formatAddr(hp.host, hp.port),
      };
    }
    if (!seen.has(node.id)) {
      seen.add(node.id);
      out.push(node);
    }
  }
  return out;
}

const KEYLESS_COMMANDS = new Set([
  'PING', 'CONFIG', 'INFO', 'CLUSTER', 'AUTH', 'HELLO', 'COMMAND',
  'TIME', 'QUIT', 'ASKING', 'READONLY', 'READWRITE', 'ECHO', 'CLIENT',
]);

function extractKey(name, args) {
  const upper = String(name ?? '').toUpperCase();
  if (KEYLESS_COMMANDS.has(upper)) return null;
  if (upper === 'EVAL' || upper === 'EVALSHA') {
    const numKeys = Number(args[1] ?? 0);
    return numKeys > 0 && args.length > 2 ? args[2] : null;
  }
  if (args.length === 0) return null;
  return args[0];
}

function parseRedirect(err) {
  if (!(err instanceof RedisError)) return null;
  const msg = String(err.message ?? '');
  const moved = /^MOVED\s+(\d+)\s+(\S+)$/.exec(msg);
  if (moved) {
    return { type: 'MOVED', slot: Number(moved[1]), addr: moved[2] };
  }
  const ask = /^ASK\s+(\d+)\s+(\S+)$/.exec(msg);
  if (ask) {
    return { type: 'ASK', slot: Number(ask[1]), addr: ask[2] };
  }
  return null;
}

/**
 * Redis Cluster 客户端。
 */
export class RedisClusterClient {
  /**
   * @param {{
   *   nodes: string | Array<{ host: string, port: number, password?: string, tls?: boolean }>,
   *   password?: string,
   *   tls?: boolean,
   *   commandTimeoutMs?: number,
   *   connectTimeoutMs?: number,
   *   maxRedirects?: number,
   *   log?: typeof noopLog,
   * }} opts
   */
  constructor(opts = {}) {
    const parsedNodes = typeof opts.nodes === 'string'
      ? parseClusterNodes(opts.nodes)
      : (Array.isArray(opts.nodes) ? opts.nodes.map(n => ({
          host: n.host,
          port: Number(n.port ?? 6379),
          password: n.password ?? opts.password,
          tls: Boolean(n.tls ?? opts.tls),
          id: formatAddr(n.host, Number(n.port ?? 6379)),
        })) : []);

    if (parsedNodes.length === 0) {
      throw new Error('redis-cluster: 至少需要一个有效的 cluster 节点');
    }

    this.seedNodes = parsedNodes;
    this.defaultPassword = opts.password ?? parsedNodes.find(n => n.password)?.password;
    this.defaultTls = Boolean(opts.tls ?? parsedNodes.some(n => n.tls));
    this.commandTimeoutMs = opts.commandTimeoutMs ?? 2000;
    this.connectTimeoutMs = opts.connectTimeoutMs ?? 2000;
    this.maxRedirects = opts.maxRedirects ?? 5;
    this.log = opts.log ?? noopLog;

    /** @type {Map<string, RespConnection>} */
    this.pool = new Map();
    /** @type {Map<number, string>} */
    this.slotCache = new Map();
    this.#rrIndex = 0;
  }

  #rrIndex = 0;

  #nextSeedAddr() {
    const node = this.seedNodes[this.#rrIndex % this.seedNodes.length];
    this.#rrIndex = (this.#rrIndex + 1) % this.seedNodes.length;
    return node.id;
  }

  #getConnection(addr) {
    let conn = this.pool.get(addr);
    if (conn && !conn.closed) return conn;
    const hp = parseHostPort(addr);
    if (!hp) {
      throw new RedisConnectionError(`redis-cluster: 非法重定向目标地址 ${addr}`);
    }
    const seed = this.seedNodes.find(n => n.id === addr);
    conn = new RespConnection({
      host: hp.host,
      port: hp.port,
      password: seed?.password ?? this.defaultPassword,
      db: 0, // Redis Cluster 仅支持 db 0
      tls: seed?.tls ?? this.defaultTls,
      commandTimeoutMs: this.commandTimeoutMs,
      connectTimeoutMs: this.connectTimeoutMs,
    });
    this.pool.set(addr, conn);
    return conn;
  }

  #targetAddrFor(name, args) {
    const key = extractKey(name, args);
    if (key == null) return { addr: this.#nextSeedAddr(), slot: null };
    const slot = keyHashSlot(key);
    const cached = this.slotCache.get(slot);
    return { addr: cached ?? this.#nextSeedAddr(), slot };
  }

  /**
   * 执行单条 Redis 命令，自动处理 MOVED / ASK 重定向。
   */
  async cmd(name, ...args) {
    let { addr, slot } = this.#targetAddrFor(name, args);
    let asking = false;

    for (let attempt = 0; attempt <= this.maxRedirects; attempt++) {
      const conn = this.#getConnection(addr);
      try {
        if (asking) {
          const [askPromise, cmdPromise] = await conn.pipeline([
            ['ASKING'],
            [name, ...args],
          ]);
          await askPromise;
          return await cmdPromise;
        }
        return await conn.cmd(name, ...args);
      } catch (err) {
        const redirect = parseRedirect(err);
        if (!redirect || attempt === this.maxRedirects) {
          throw err;
        }
        if (redirect.type === 'MOVED') {
          this.slotCache.set(redirect.slot, redirect.addr);
          addr = redirect.addr;
          asking = false;
        } else {
          // ASK 重定向不得覆盖 slotCache
          addr = redirect.addr;
          asking = true;
        }
      }
    }
    throw new RedisConnectionError(`redis-cluster: 超过最大重定向次数 (${this.maxRedirects})`);
  }

  /**
   * `cmd` 的数组参数别名：`exec(['GET', 'k'])` 或 `exec('GET', 'k')`。
   */
  async exec(argsOrName, ...rest) {
    if (Array.isArray(argsOrName)) {
      const [name, ...args] = argsOrName;
      return this.cmd(name, ...args);
    }
    return this.cmd(argsOrName, ...rest);
  }

  /**
   * 管道批量执行：按当前槽位缓存将命令分组到对应节点一次发送；
   * 返回与 `cmds` 等长的 Promise 数组，单条遇到 MOVED/ASK 时自动重定向重试且不影响同批其它命令。
   */
  async pipeline(cmds) {
    if (cmds.length === 0) return [];

    /** @type {Map<string, Array<{ index: number, cmd: any[] }>>} */
    const groups = new Map();
    for (let i = 0; i < cmds.length; i++) {
      const [name, ...args] = cmds[i];
      const { addr } = this.#targetAddrFor(name, args);
      let list = groups.get(addr);
      if (!list) {
        list = [];
        groups.set(addr, list);
      }
      list.push({ index: i, cmd: cmds[i] });
    }

    const results = new Array(cmds.length);

    await Promise.all(
      Array.from(groups.entries()).map(async ([addr, items]) => {
        const conn = this.#getConnection(addr);
        let promises;
        try {
          promises = await conn.pipeline(items.map(it => it.cmd));
        } catch (err) {
          for (const it of items) {
            results[it.index] = Promise.reject(err);
          }
          return;
        }

        for (let i = 0; i < items.length; i++) {
          const { index, cmd } = items[i];
          results[index] = promises[i].catch(async err => {
            const redirect = parseRedirect(err);
            if (!redirect) throw err;
            if (redirect.type === 'MOVED') {
              this.slotCache.set(redirect.slot, redirect.addr);
              return this.cmd(...cmd);
            }
            // ASK 重定向：直接在目标节点发 ASKING + 命令（不污染 slotCache）
            const targetConn = this.#getConnection(redirect.addr);
            const [askP, cmdP] = await targetConn.pipeline([['ASKING'], cmd]);
            await askP;
            return cmdP;
          });
        }
      }),
    );

    return results;
  }

  /** 关闭连接池内所有节点连接。 */
  close() {
    for (const conn of this.pool.values()) {
      conn.close();
    }
    this.pool.clear();
  }
}
