/**
 * RESP 客户端单测：编解码纯函数逐形态钉死；连接部分对真实 Redis 跑（不可达时跳过）。
 * Redis 侧行为以 AF RedisEventLog 依赖的两条为准：显式 ID 的 XADD、非单调 ID 被原子拒绝。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RespConnection,
  RedisError,
  RedisConnectionError,
  encodeCommand,
  decodeReply,
  parseRedisUrl,
} from '@oaf/oaf-common/resp';

test('encodeCommand：RESP 请求数组，UTF-8 字节串二进制安全', () => {
  assert.equal(encodeCommand('PING').toString(), '*1\r\n$4\r\nPING\r\n');
  assert.equal(encodeCommand('SET', ['k', 'v']).toString(), '*3\r\n$3\r\nSET\r\n$1\r\nk\r\n$1\r\nv\r\n');
  // 多字节字符按字节长度计（"你" = 3 字节），内容原样往返
  assert.equal(encodeCommand('ECHO', ['你']).toString(), '*2\r\n$4\r\nECHO\r\n$3\r\n你\r\n');
  assert.equal(encodeCommand('ECHO', ['你']).length, Buffer.byteLength('*2\r\n$4\r\nECHO\r\n$3\r\n你\r\n'));
});

test('decodeReply：五种 RESP2 类型 + 空值哨兵 + 嵌套数组', () => {
  const dec = s => decodeReply(Buffer.from(s, 'latin1'));
  assert.deepEqual(dec('+OK\r\n'), { value: 'OK', next: 5 });
  assert.deepEqual(dec(':42\r\n'), { value: 42, next: 5 });
  const errText = '-ERR The ID specified in XADD is equal or smaller than the target stream top item\r\n';
  const err = decodeReply(Buffer.from(errText, 'latin1'));
  assert.ok(err.value instanceof RedisError);
  assert.equal(err.value.message, 'ERR The ID specified in XADD is equal or smaller than the target stream top item');
  assert.equal(err.next, errText.length);
  assert.deepEqual(dec('$-1\r\n'), { value: null, next: 5 });
  assert.deepEqual(dec('*-1\r\n'), { value: null, next: 5 });
  assert.deepEqual(dec('$5\r\nhello\r\n'), { value: 'hello', next: 11 });
  assert.deepEqual(dec('*2\r\n$3\r\nabc\r\n:7\r\n').value, ['abc', 7]);
  // XRANGE 的返回形态：[[id, [f1, v1, f2, v2]], …]
  assert.deepEqual(dec('*1\r\n*2\r\n$3\r\n1-0\r\n*4\r\n$1\r\nt\r\n$3\r\nfoo\r\n$1\r\np\r\n$2\r\n{}\r\n').value,
    [['1-0', ['t', 'foo', 'p', '{}']]]);
  // 多字节内容按字节长度切，不被截断
  assert.equal(decodeReply(Buffer.from('$3\r\n你\r\n', 'utf8')).value, '你');
});

test('decodeReply：数据不完整返回 null（半包、缺尾部 CRLF、数组未齐）', () => {
  const partial = s => decodeReply(Buffer.from(s, 'latin1'));
  assert.equal(partial(''), null);
  assert.equal(partial('+OK'), null);
  assert.equal(partial('$5\r\nhel'), null);
  assert.equal(partial('$5\r\nhello\r'), null);
  assert.equal(partial('*2\r\n$3\r\nabc\r\n'), null);
  assert.equal(partial('*2\r\n$3\r\nabc\r\n:7\r\n').value.length, 2);
});

test('decodeReply：同一缓冲里连续多个回复，next 指向下一个回复起点', () => {
  const buf = Buffer.from('+OK\r\n:1\r\n-ERR x\r\n', 'latin1');
  const a = decodeReply(buf, 0);
  const b = decodeReply(buf, a.next);
  const c = decodeReply(buf, b.next);
  assert.deepEqual([a.value, b.value, c.next], ['OK', 1, buf.length]);
  assert.ok(c.value instanceof RedisError);
});

test('decodeReply：未知类型前缀是协议错误（不让它静默当成成功）', () => {
  assert.throws(() => decodeReply(Buffer.from('?x\r\n', 'latin1')), RedisConnectionError);
});

test('parseRedisUrl：redis:// 与 rediss://，带/不带口令与 db；不合法 → null', () => {
  assert.deepEqual(parseRedisUrl('redis://127.0.0.1:16379'), {
    host: '127.0.0.1', port: 16379, password: undefined, db: 0, tls: false,
  });
  assert.deepEqual(parseRedisUrl('redis://:p%40ss@redis.example:6379/2'), {
    host: 'redis.example', port: 6379, password: 'p@ss', db: 2, tls: false,
  });
  assert.equal(parseRedisUrl('rediss://cache.internal:6380').tls, true);
  assert.equal(parseRedisUrl('redis://localhost').port, 6379);
  assert.equal(parseRedisUrl('http://127.0.0.1:6379'), null);
  assert.equal(parseRedisUrl(''), null);
});

/** 真实 Redis 上的行为验证；REDIS_URL 缺省指向本地 e2e 容器（e2e-redis :16379）。 */
async function withRedis(t) {
  const url = process.env.REDIS_URL ?? 'redis://127.0.0.1:16379';
  const conn = new RespConnection(parseRedisUrl(url));
  try {
    await conn.connect();
  } catch {
    t.diagnostic(`Redis 不可达（${url}），跳过连接级用例`);
    t.skip('Redis 不可达');
    return null;
  }
  t.after(() => conn.close());
  return conn;
}

test('连接：PING / 字符串命令 / 管道按序返回且单条失败不吞其余结果', async t => {
  const conn = await withRedis(t);
  if (!conn) return;
  const key = `oaf-resp-test:${process.pid}:${Date.now()}`;
  assert.equal(await conn.cmd('PING'), 'PONG');
  assert.equal(await conn.cmd('SET', key, '1'), 'OK');
  // pipeline 返回与命令等长的 Promise 数组：单条失败只拒绝自己那一条
  const replies = await conn.pipeline([
    ['GET', key],
    ['INCR', `${key}:n`],        // 成功
    ['INCRBY', key, 'x'],        // ERR：value 不是整数
    ['GET', `${key}:n`],
  ]);
  assert.equal(await replies[0], '1');
  assert.equal(await replies[1], 1);
  await assert.rejects(replies[2], RedisError);
  assert.equal(await replies[3], '1');
  await conn.cmd('DEL', key, `${key}:n`);
});

test('Streams：显式 ID 的 XADD 可回放；ID ≤ 流顶端被 Redis 原子拒绝（单写者兜底）', async t => {
  const conn = await withRedis(t);
  if (!conn) return;
  const key = `oaf-resp-test:stream:${process.pid}:${Date.now()}`;
  assert.equal(await conn.cmd('XADD', key, '1-0', 't', 'A', 'r', 'r1', 'p', '{"a":1}'), '1-0');
  assert.equal(await conn.cmd('XADD', key, '2-0', 't', 'B', 'r', '', 'p', '{}'), '2-0');
  await assert.rejects(
    conn.cmd('XADD', key, '2-0', 't', 'C', 'r', '', 'p', '{}'),
    err => err instanceof RedisError && err.message.includes('equal or smaller than the target stream top item'),
  );
  assert.deepEqual(await conn.cmd('XRANGE', key, '2-0', '+'), [
    ['2-0', ['t', 'B', 'r', '', 'p', '{}']],
  ]);
  assert.deepEqual(await conn.cmd('XREVRANGE', key, '+', '-', 'COUNT', 1), [
    ['2-0', ['t', 'B', 'r', '', 'p', '{}']],
  ]);
  assert.equal(await conn.cmd('XLEN', key), 2);
  // ZSET 索引：NX 保留首个 score（重复写入 no-op）
  assert.equal(await conn.cmd('ZADD', `${key}:replies`, 'NX', '2', 'r1'), 1);
  assert.equal(await conn.cmd('ZADD', `${key}:replies`, 'NX', '9', 'r1'), 0);
  assert.deepEqual(await conn.cmd('ZRANGE', `${key}:replies`, '0', '-1', 'WITHSCORES'), ['r1', '2']);
  await conn.cmd('DEL', key, `${key}:replies`);
});

test('连接层：不可达地址以连接错误拒绝，而不是挂起', async t => {
  const conn = new RespConnection({ host: '127.0.0.1', port: 1, connectTimeoutMs: 1500 });
  t.after(() => conn.close());
  await assert.rejects(conn.cmd('PING'), RedisConnectionError);
});
