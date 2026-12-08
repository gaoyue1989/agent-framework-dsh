/**
 * 最小 Redis RESP 客户端（无第三方依赖）——事件流存 Redis Streams 所需的命令集。
 *
 * AF 的 RedisEventLog 依赖 Lettuce；这里按同一 wire 协议（RESP2）自实现，覆盖
 * XADD / XRANGE / XREVRANGE / XLEN、ZADD / ZRANGE、SET NX、EXPIRE / DEL / EVAL 等。
 *
 * - cmd(name, ...args)：单命令，带超时；Redis 错误回复（-ERR …）以 RedisError 拒绝
 * - pipeline(cmds)：一次往返发多条命令，按序返回各自的回复——单条失败不吞掉其余结果
 *   （Redis 无回滚，「部分成功」必须如实地交还给调用方，AF RedisEventLog.appendBatch 同语义）
 * - 连接断开：在途命令以连接错误拒绝，下次命令时惰性重连
 *
 * @module @oaf/oaf-common/resp
 */

/** Redis 返回的错误回复（-ERR …）；message 为 Redis 原文，供调用方按原文分类。 */
export class RedisError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RedisError';
  }
}

/** 连接层错误（建连失败 / 断线 / 超时）。 */
export class RedisConnectionError extends Error {
  constructor(message, cause) {
    super(message, cause ? { cause } : undefined);
    this.name = 'RedisConnectionError';
  }
}

const CRLF = '\r\n';

/** 编码一条命令为 RESP 请求数组（参数按 UTF-8 字节串，二进制安全）。 */
export function encodeCommand(name, args = []) {
  const parts = [name, ...args.map(a => (a instanceof Uint8Array ? a : String(a)))];
  const chunks = [Buffer.from(`*${parts.length}${CRLF}`, 'utf8')];
  for (const p of parts) {
    const buf = typeof p === 'string' ? Buffer.from(p, 'utf8') : Buffer.from(p);
    chunks.push(Buffer.from(`$${buf.length}${CRLF}`, 'utf8'), buf, Buffer.from(CRLF, 'utf8'));
  }
  return Buffer.concat(chunks);
}

/**
 * 从 buf 的 offset 处解码一个 RESP 值。
 * @returns {{ value: any, next: number } | null} next = 该值之后的位置；数据不完整时返回 null
 */
export function decodeReply(buf, offset = 0) {
  if (offset >= buf.length) return null;
  const type = buf[offset];
  const eol = buf.indexOf('\r\n', offset);
  if (eol < 0) return null;
  const line = buf.toString('utf8', offset + 1, eol);
  switch (type) {
    case 0x2b: // + simple string
      return { value: line, next: eol + 2 };
    case 0x2d: // - error
      return { value: new RedisError(line), next: eol + 2 };
    case 0x3a: // : integer
      return { value: Number(line), next: eol + 2 };
    case 0x24: { // $ bulk string（-1 → null）
      const len = Number(line);
      if (len === -1) return { value: null, next: eol + 2 };
      const start = eol + 2;
      if (buf.length < start + len + 2) return null;
      return { value: buf.toString('utf8', start, start + len), next: start + len + 2 };
    }
    case 0x2a: { // * array（-1 → null）
      const len = Number(line);
      if (len === -1) return { value: null, next: eol + 2 };
      const items = [];
      let pos = eol + 2;
      for (let i = 0; i < len; i++) {
        const item = decodeReply(buf, pos);
        if (!item) return null;
        items.push(item.value);
        pos = item.next;
      }
      return { value: items, next: pos };
    }
    default:
      throw new RedisConnectionError(`oaf-common/resp: 未知回复类型前缀 "${String.fromCharCode(type)}"`);
  }
}

/** 解析 `redis://[:password@]host[:port][/db]`；不合法返回 null。 */
export function parseRedisUrl(url) {
  let u;
  try {
    u = new URL(String(url ?? ''));
  } catch {
    return null;
  }
  if (u.protocol !== 'redis:' && u.protocol !== 'rediss:') return null;
  return {
    host: u.hostname || '127.0.0.1',
    port: Number(u.port || 6379),
    password: u.password ? decodeURIComponent(u.password) : undefined,
    db: u.pathname && u.pathname !== '/' ? Number(u.pathname.slice(1)) : 0,
    tls: u.protocol === 'rediss:',
  };
}

/** 一条 RESP 连接。 */
export class RespConnection {
  /**
   * @param opts `{ host, port, password?, db?, connectTimeoutMs?=2000, commandTimeoutMs?=2000, tls? }`
   */
  constructor(opts = {}) {
    this.opts = {
      host: opts.host ?? '127.0.0.1',
      port: Number(opts.port ?? 6379),
      password: opts.password,
      db: Number(opts.db ?? 0),
      connectTimeoutMs: opts.connectTimeoutMs ?? 2000,
      commandTimeoutMs: opts.commandTimeoutMs ?? 2000,
      tls: Boolean(opts.tls),
    };
    this.socket = null;
    this.pending = []; // { resolve, reject, timer }
    this.buffer = Buffer.alloc(0);
    this.connecting = null;
    this.closed = false;
    this.onerror = null;
  }

  /** 建连（幂等：已连接直接返回）。 */
  async connect() {
    if (this.socket && !this.socket.destroyed && this.socket.readable && this.socket.writable) return this;
    if (this.connecting) return this.connecting;
    this.connecting = this.#open().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  async #open() {
    const { host, port, tls, connectTimeoutMs, password, db } = this.opts;
    let socket;
    if (tls) {
      const tlsMod = await import('node:tls');
      socket = tlsMod.connect({ host, port, servername: host });
    } else {
      const netMod = await import('node:net');
      socket = netMod.connect({ host, port });
    }
    this.socket = socket;
    socket.setNoDelay(true);
    this.buffer = Buffer.alloc(0);
    socket.on('data', chunk => this.#onData(chunk));
    socket.on('error', err => this.#onClose(err));
    socket.on('close', () => this.#onClose(new RedisConnectionError('Redis 连接已关闭')));
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new RedisConnectionError(`Redis 建连超时（${host}:${port}，${connectTimeoutMs}ms）`));
      }, connectTimeoutMs);
      const fail = err => { clearTimeout(timer); reject(new RedisConnectionError(`Redis 建连失败（${host}:${port}）：${err.message}`, err)); };
      socket.once('error', fail);
      socket.once('connect', () => {
        socket.off('error', fail);
        clearTimeout(timer);
        resolve();
      });
      socket.once('close', () => { clearTimeout(timer); reject(new RedisConnectionError(`Redis 建连失败（${host}:${port}）`)); });
    });
    if (password) await this.cmd('AUTH', password);
    if (db) await this.cmd('SELECT', db);
    return this;
  }

  #onData(chunk) {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    // 逐个完整回复出队（在途命令与回复一一对应）
    let pos = 0;
    while (this.pending.length > 0) {
      let decoded;
      try {
        decoded = decodeReply(this.buffer, pos);
      } catch (err) {
        this.#failAll(err);
        this.socket?.destroy();
        return;
      }
      if (!decoded) break;
      pos = decoded.next;
      const head = this.pending.shift();
      clearTimeout(head.timer);
      if (decoded.value instanceof RedisError) head.reject(decoded.value);
      else head.resolve(decoded.value);
    }
    this.buffer = pos === 0 ? this.buffer : this.buffer.subarray(pos);
    if (this.pending.length === 0 && this.buffer.length > 0) {
      // 没有在途命令却收到数据（如 out-of-band 通知）：无法归属，视为协议错误断线重连
      this.socket?.destroy();
      this.buffer = Buffer.alloc(0);
    }
  }

  #onClose(err) {
    if (this.socket && !this.socket.destroyed) this.socket.destroy();
    this.socket = null;
    this.#failAll(err instanceof Error ? err : new RedisConnectionError(String(err)));
    this.buffer = Buffer.alloc(0);
    if (this.onerror) this.onerror(err);
  }

  #failAll(err) {
    const connErr = err instanceof RedisConnectionError ? err : new RedisConnectionError(err?.message ?? String(err), err);
    while (this.pending.length > 0) {
      const head = this.pending.shift();
      clearTimeout(head.timer);
      head.reject(connErr);
    }
  }

  /** 发送若干命令（不等待），按序登记等待者。返回与 cmds 等长的 Promise。 */
  #send(cmds) {
    const payload = Buffer.concat(cmds.map(([name, ...args]) => encodeCommand(name, args)));
    const waiters = cmds.map(() => {
      let resolve;
      let reject;
      const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
      return { promise, resolve, reject };
    });
    for (const w of waiters) {
      const timer = setTimeout(() => {
        const idx = this.pending.indexOf(w);
        if (idx >= 0) this.pending.splice(idx, 1);
        w.reject(new RedisConnectionError(`Redis 命令超时（${this.opts.commandTimeoutMs}ms）`));
        this.socket?.destroy(); // 超时后流上的回复归属已不可信，断线重连
      }, this.opts.commandTimeoutMs);
      this.pending.push({ resolve: w.resolve, reject: w.reject, timer });
    }
    this.socket.write(payload);
    return waiters.map(w => w.promise);
  }

  /**
   * 单命令。
   * @example await conn.cmd('XADD', 'sess:s1:events', '5-0', 't', 'TEXT_BLOCK_DELTA', 'r', 'r1', 'p', '{}')
   */
  async cmd(name, ...args) {
    const [promise] = await this.pipeline([[name, ...args]]);
    return promise;
  }

  /**
   * 管道：cmds = [[name, ...args], …]；一次往返，按序返回各命令的 Promise（不会因单条失败而整体拒绝）。
   */
  async pipeline(cmds) {
    if (cmds.length === 0) return [];
    await this.connect();
    return this.#send(cmds);
  }

  /** 关闭连接（在途命令以连接错误拒绝）。 */
  close() {
    this.closed = true;
    if (this.socket) this.#onClose(new RedisConnectionError('Redis 连接已主动关闭'));
  }
}
