import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {
  RedisClusterClient,
  crc16Xmodem,
  keyHashSlot,
  parseClusterNodes,
  decodeReply,
} from '../lib/redis-cluster.js';
import { createEventLogFromEnv } from '../lib/event-store.js';

function encodeSimpleString(s) {
  return Buffer.from(`+${s}\r\n`, 'utf8');
}

function encodeBulkString(s) {
  if (s == null) return Buffer.from('$-1\r\n', 'utf8');
  const b = Buffer.from(String(s), 'utf8');
  return Buffer.concat([Buffer.from(`$${b.length}\r\n`, 'utf8'), b, Buffer.from('\r\n', 'utf8')]);
}

function encodeError(msg) {
  return Buffer.from(`-${msg}\r\n`, 'utf8');
}

function encodeInt(n) {
  return Buffer.from(`:${n}\r\n`, 'utf8');
}

function startMockRedisNode(onCommand) {
  return new Promise((resolve, reject) => {
    const sockets = new Set();
    const server = net.createServer(socket => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      let buf = Buffer.alloc(0);
      const state = { asking: false };

      socket.on('data', chunk => {
        buf = Buffer.concat([buf, chunk]);
        for (;;) {
          const decoded = decodeReply(buf, 0);
          if (!decoded) break;
          buf = buf.subarray(decoded.next);
          const cmd = decoded.value;
          const reply = onCommand(cmd, state);
          socket.write(reply);
        }
      });
    });

    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        host: '127.0.0.1',
        port,
        addr: `127.0.0.1:${port}`,
        close: () => new Promise(r => {
          for (const s of sockets) s.destroy();
          server.close(() => r());
        }),
      });
    });
  });
}

test('crc16Xmodem & keyHashSlot: matches Redis Cluster spec and {hashTag} rules', () => {
  // Standard CRC-16/XMODEM check value for "123456789" is 0x31C3 (12739)
  assert.equal(crc16Xmodem('123456789'), 0x31c3);
  assert.equal(crc16Xmodem(Buffer.from('123456789', 'utf8')), 0x31c3);
  assert.equal(keyHashSlot('123456789'), 0x31c3 % 16384);
  assert.equal(keyHashSlot('foo'), 12182);

  // Hash tags: same tag => identical slot
  assert.equal(keyHashSlot('{user1000}.following'), keyHashSlot('{user1000}.followers'));
  assert.equal(keyHashSlot('sess:{abc-123}:events'), keyHashSlot('sess:{abc-123}:replies'));
  assert.equal(keyHashSlot('foo{bar}baz'), keyHashSlot('bar'));

  // Only first non-empty {...} is used
  assert.equal(keyHashSlot('foo{bar}{baz}'), keyHashSlot('bar'));

  // Empty {} hashes the whole key
  assert.equal(keyHashSlot('foo{}bar'), crc16Xmodem('foo{}bar') % 16384);
  // Missing closing } hashes the whole key
  assert.equal(keyHashSlot('foo{bar'), crc16Xmodem('foo{bar') % 16384);
});

test('parseClusterNodes: parses host:port, redis://, rediss://, IPv6, and deduplicates', () => {
  const nodes = parseClusterNodes(
    '127.0.0.1:7000, redis://:secret@127.0.0.1:7001, rediss://10.0.0.2:6380, [::1]:7002, 127.0.0.1:7000',
  );
  assert.equal(nodes.length, 4);
  assert.deepEqual(nodes[0], { host: '127.0.0.1', port: 7000, password: undefined, tls: false, id: '127.0.0.1:7000' });
  assert.deepEqual(nodes[1], { host: '127.0.0.1', port: 7001, password: 'secret', tls: false, id: '127.0.0.1:7001' });
  assert.deepEqual(nodes[2], { host: '10.0.0.2', port: 6380, password: undefined, tls: true, id: '10.0.0.2:6380' });
  assert.deepEqual(nodes[3], { host: '::1', port: 7002, password: undefined, tls: false, id: '[::1]:7002' });
});

test('RedisClusterClient: handles MOVED redirect, updates slotCache, and serves subsequent calls directly', async () => {
  const store = new Map();
  let node1Hits = 0;
  let node2Hits = 0;

  let node2Addr = '';
  const node1 = await startMockRedisNode(cmd => {
    node1Hits += 1;
    const key = cmd[1];
    const slot = keyHashSlot(key);
    return encodeError(`MOVED ${slot} ${node2Addr}`);
  });

  const node2 = await startMockRedisNode(cmd => {
    node2Hits += 1;
    const [name, key, val] = cmd;
    if (name === 'SET') {
      store.set(key, val);
      return encodeSimpleString('OK');
    }
    if (name === 'GET') {
      return encodeBulkString(store.get(key) ?? null);
    }
    return encodeError(`ERR unknown ${name}`);
  });
  node2Addr = node2.addr;

  const client = new RedisClusterClient({ nodes: node1.addr });
  try {
    // First call hits node1 -> MOVED -> retries on node2 and caches slot
    assert.equal(await client.cmd('SET', '{s1}:k', 'hello'), 'OK');
    assert.equal(node1Hits, 1);
    assert.equal(node2Hits, 1);
    assert.equal(client.slotCache.get(keyHashSlot('{s1}:k')), node2.addr);

    // Second call with same hash tag goes directly to node2 (0 extra hits on node1)
    assert.equal(await client.exec(['GET', '{s1}:k']), 'hello');
    assert.equal(node1Hits, 1);
    assert.equal(node2Hits, 2);
  } finally {
    client.close();
    await Promise.all([node1.close(), node2.close()]);
  }
});

test('RedisClusterClient: handles ASK redirect by sending ASKING without polluting slotCache', async () => {
  let sawAskingBeforeGet = false;
  let node2Addr = '';

  const node1 = await startMockRedisNode(cmd => {
    const slot = keyHashSlot(cmd[1]);
    return encodeError(`ASK ${slot} ${node2Addr}`);
  });

  const node2 = await startMockRedisNode((cmd, state) => {
    if (cmd[0] === 'ASKING') {
      state.asking = true;
      return encodeSimpleString('OK');
    }
    if (cmd[0] === 'GET') {
      if (!state.asking) return encodeError('MOVED 0 127.0.0.1:1');
      sawAskingBeforeGet = true;
      state.asking = false;
      return encodeBulkString('migrating-value');
    }
    return encodeError('ERR unexpected');
  });
  node2Addr = node2.addr;

  const client = new RedisClusterClient({ nodes: node1.addr });
  try {
    const val = await client.cmd('GET', 'migrating:key');
    assert.equal(val, 'migrating-value');
    assert.equal(sawAskingBeforeGet, true);
    // ASK must NOT update slotCache
    assert.equal(client.slotCache.has(keyHashSlot('migrating:key')), false);
  } finally {
    client.close();
    await Promise.all([node1.close(), node2.close()]);
  }
});

test('createEventLogFromEnv: AGENT_REDIS_MODE=cluster wires RedisClusterClient with hash-tagged keys', async () => {
  const logLines = [];
  const log = {
    debug() {},
    info: (...args) => logLines.push(args.join(' ')),
    warn() {},
    error() {},
  };

  let received = [];
  const node = await startMockRedisNode(cmd => {
    received.push(cmd);
    if (cmd[0] === 'ZADD') return encodeInt(1);
    if (cmd[0] === 'XADD') return encodeBulkString(cmd[4] === '~' ? cmd[5] : cmd[2]);
    if (cmd[0] === 'EXPIRE') return encodeInt(1);
    if (cmd[0] === 'DEL') return encodeInt(1);
    return encodeSimpleString('OK');
  });

  const { conn, eventLog, prefix } = createEventLogFromEnv({
    AGENT_REDIS_MODE: 'cluster',
    AGENT_REDIS_CLUSTER_NODES: node.addr,
    AGENT_REDIS_PREFIX: 'app1',
  }, log);

  try {
    assert.ok(conn instanceof RedisClusterClient);
    assert.equal(eventLog.clusterMode, true);
    assert.equal(prefix, 'app1:');
    assert.equal(eventLog.eventsKey('sid-42'), 'app1:sess:{sid-42}:events');
    assert.equal(eventLog.repliesKey('sid-42'), 'app1:sess:{sid-42}:replies');
    assert.equal(keyHashSlot(eventLog.eventsKey('sid-42')), keyHashSlot(eventLog.repliesKey('sid-42')));
    assert.ok(logLines.some(l => l.includes('mode=cluster')));

    const written = await eventLog.appendBatch('sid-42', [
      { seq: 1, replyId: 'r1', type: 'AGENT_START', payload: '{}' },
    ], 60);
    assert.equal(written, 1);
    assert.ok(received.some(c => c[0] === 'XADD' && c[1] === 'app1:sess:{sid-42}:events'));
  } finally {
    conn.close();
    await node.close();
  }
});
