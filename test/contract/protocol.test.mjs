/**
 * Stage S3b 契约单测：Agent Protocol（/tasks*）+ A2A 幂等 Job（/a2a/jobs*）+
 * 跨副本事件总线（ProtocolEventBus Redis Streams / 内存降级）+ TTL 清理 + 远程委派（agent_spawn）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PROTOCOL_TOKEN_HEADER,
  readProtocolConfig,
  validateProtocolConfig,
  agentProtocolStatus,
  verifyProtocolToken,
  ProtocolEventBus,
  ProtocolTaskStore,
  parseRemoteHeaders,
  extractRemoteSubagents,
  createAgentSpawnTool,
} from '../../packages/oaf-server/lib/agent-protocol.js';
import {
  A2A_JOB_TOKEN_HEADER,
  KEY_PATTERN,
  CLAIM_PREFIX,
  readA2aJobConfig,
  validateA2aJobConfig,
  A2aJobRedisStore,
  A2aJobService,
  JobInvalidException,
  JobConflictException,
  JobUnavailableException,
  SendRejectedException,
} from '../../packages/oaf-server/lib/a2a-job.js';
import { OpenAiChunkAssembler } from '../../packages/oaf-llm/lib/openai-wire.js';

/** 内存假 Redis RESP 连接：支持 INCR / SET NX EX / GET / DEL / EXPIRE / XADD / XRANGE / PING / EVAL（A2A Job Lua CAS）。 */
function createFakeRedis() {
  const kv = new Map();
  const streams = new Map();
  const ttl = new Map();
  let failNext = false;

  const conn = {
    kv,
    streams,
    ttl,
    setFail(v) { failNext = v; },
    async cmd(op, ...args) {
      if (failNext) throw new Error('redis connection refused');
      const upper = String(op).toUpperCase();
      if (upper === 'PING') return 'PONG';
      if (upper === 'INCR') {
        const k = args[0];
        const next = (Number(kv.get(k)) || 0) + 1;
        kv.set(k, String(next));
        return next;
      }
      if (upper === 'GET') {
        return kv.has(args[0]) ? kv.get(args[0]) : null;
      }
      if (upper === 'DEL') {
        const existed = kv.delete(args[0]) ? 1 : 0;
        ttl.delete(args[0]);
        return existed;
      }
      if (upper === 'EXPIRE') {
        ttl.set(args[0], Number(args[1]));
        return kv.has(args[0]) || streams.has(args[0]) ? 1 : 0;
      }
      if (upper === 'SET') {
        const [k, v, ...flags] = args;
        const hasNx = flags.some((f) => String(f).toUpperCase() === 'NX');
        if (hasNx && kv.has(k)) return null;
        kv.set(k, String(v));
        const exIdx = flags.findIndex((f) => String(f).toUpperCase() === 'EX');
        if (exIdx >= 0) ttl.set(k, Number(flags[exIdx + 1]));
        return 'OK';
      }
      if (upper === 'XADD') {
        const [k, id, ...pairs] = args;
        if (id === '*') throw new Error('explicit <seq>-0 ID required');
        const list = streams.get(k) ?? [];
        const seq = Number(String(id).split('-')[0]);
        const top = list.length ? Number(String(list[list.length - 1][0]).split('-')[0]) : 0;
        if (seq <= top) throw new Error('ERR The ID specified in XADD is equal or smaller than the target stream top item');
        list.push([id, pairs]);
        streams.set(k, list);
        return id;
      }
      if (upper === 'XRANGE') {
        const [k, start, end] = args;
        const list = streams.get(k) ?? [];
        const minSeq = start === '-' ? 0 : Number(String(start).split('-')[0]);
        const maxSeq = end === '+' ? Infinity : Number(String(end).split('-')[0]);
        return list.filter(([id]) => {
          const s = Number(String(id).split('-')[0]);
          return s >= minSeq && s <= maxSeq;
        });
      }
      if (upper === 'EVAL') {
        const [script, numKeys, key, expected, arg2, arg3] = args;
        assert.equal(Number(numKeys), 1);
        const cur = kv.get(key);
        if (cur !== expected) return 0;
        if (script.includes('DEL')) {
          kv.delete(key);
          ttl.delete(key);
          return 1;
        }
        if (script.includes('EXPIRE')) {
          ttl.set(key, Number(arg2));
          return 1;
        }
        if (script.includes('SET')) {
          kv.set(key, String(arg2));
          ttl.set(key, Number(arg3));
          return 1;
        }
        return 0;
      }
      throw new Error(`unsupported redis op: ${op}`);
    },
  };
  return conn;
}

// ── 1. Agent Protocol 配置、条件装配与认证 ──

test('Agent Protocol config: default disabled, enabled requires non-blank authToken', () => {
  const off = readProtocolConfig({});
  assert.equal(off.enabled, false);
  assert.deepEqual(agentProtocolStatus(off), {
    enabled: false, streaming: false, hitl: false, task_store: '',
  });
  assert.doesNotThrow(() => validateProtocolConfig(off));

  const missingToken = readProtocolConfig({ AGENT_PROTOCOL_ENABLED: 'true', AGENT_PROTOCOL_AUTH_TOKEN: '   ' });
  assert.throws(() => validateProtocolConfig(missingToken), /AGENT_PROTOCOL_AUTH_TOKEN/);

  const on = readProtocolConfig({
    AGENT_PROTOCOL_ENABLED: 'true',
    AGENT_PROTOCOL_AUTH_TOKEN: 'e2e-protocol-token',
  });
  assert.doesNotThrow(() => validateProtocolConfig(on));
  assert.deepEqual(agentProtocolStatus(on), {
    enabled: true, streaming: true, hitl: true, task_store: '',
  });
});

test('Agent Protocol token auth: constant-time check rejects missing, blank, wrong, and length-mismatch tokens', () => {
  assert.equal(PROTOCOL_TOKEN_HEADER, 'x-agent-protocol-token');
  assert.equal(verifyProtocolToken(undefined, 'secret'), false);
  assert.equal(verifyProtocolToken('', 'secret'), false);
  assert.equal(verifyProtocolToken('wrong', 'secret'), false);
  assert.equal(verifyProtocolToken('secret-longer', 'secret'), false);
  assert.equal(verifyProtocolToken('secret', ''), false);
  assert.equal(verifyProtocolToken('secret', 'secret'), true);
});

// ── 2. ProtocolEventBus：键布局、Redis Streams 跨副本回放、内存降级 ──

test('ProtocolEventBus: keys carry prefix and cluster hash tag', () => {
  const redis = createFakeRedis();
  const bus = new ProtocolEventBus({ conn: redis, prefix: 'svc:', clusterMode: false });
  assert.equal(bus.eventsKey('t-1'), 'svc:proto:task:t-1:events');
  assert.equal(bus.seqKey('t-1'), 'svc:proto:task:t-1:seq');
  assert.equal(bus.doneKey('t-1'), 'svc:proto:task:t-1:done');

  const clusterBus = new ProtocolEventBus({ conn: redis, prefix: '', clusterMode: true });
  assert.equal(clusterBus.eventsKey('t-1'), 'proto:task:{t-1}:events');
});

test('ProtocolEventBus: cross-replica Redis Streams publish on A and replay on B', async () => {
  const redis = createFakeRedis();
  const replicaA = new ProtocolEventBus({ conn: redis, mode: 'redis' });
  const replicaB = new ProtocolEventBus({ conn: redis, mode: 'redis' });

  const e1 = await replicaA.publish('task-42', { type: 'TEXT_DELTA', text: 'hello' });
  const e2 = await replicaA.publish('task-42', { type: 'TASK_COMPLETED', output: 'hello' });
  assert.equal(e1.seq, 1);
  assert.equal(e1.taskId, 'task-42');
  assert.equal(e2.seq, 2);
  await replicaA.complete('task-42');

  const replayed = [];
  await replicaB.replayAndTail('task-42', 0, {
    onEvent: (ev) => replayed.push(ev),
    pollIntervalMs: 10,
  });
  assert.equal(replayed.length, 2);
  assert.equal(replayed[0].text, 'hello');
  assert.equal(replayed[1].output, 'hello');

  // from_seq=1 only replays seq > 1
  const tailOnly = [];
  await replicaB.replayAndTail('task-42', 1, {
    onEvent: (ev) => tailOnly.push(ev),
    pollIntervalMs: 10,
  });
  assert.equal(tailOnly.length, 1);
  assert.equal(tailOnly[0].seq, 2);
});

test('ProtocolEventBus: fail-soft degrades to in-memory bus when Redis is unreachable', async () => {
  const redis = createFakeRedis();
  redis.setFail(true);
  const bus = new ProtocolEventBus({ conn: redis, mode: 'redis' });

  const ev = await bus.publish('t-degrade', { type: 'TEXT_DELTA', text: 'fallback' });
  assert.equal(ev.seq, 1);
  await bus.complete('t-degrade');

  const replayed = [];
  await bus.replayAndTail('t-degrade', 0, {
    onEvent: (e) => replayed.push(e),
    pollIntervalMs: 10,
  });
  assert.equal(replayed.length, 1);
  assert.equal(replayed[0].text, 'fallback');
});

// ── 3. ProtocolTaskStore & TTL 清理 ──

test('ProtocolTaskStore: CRUD and idempotent TTL sweep for expired awaiting tasks', async () => {
  const store = new ProtocolTaskStore();
  const t0 = 1_700_000_000_000;
  await store.create({
    task_id: 't-old', status: 'awaiting_confirm', input: 'confirm me',
    created_at_ms: t0, updated_at_ms: t0,
  });
  await store.create({
    task_id: 't-fresh', status: 'awaiting_confirm', input: 'fresh',
    created_at_ms: t0 + 50_000, updated_at_ms: t0 + 50_000,
  });

  const swept1 = await store.sweepExpired(30_000, t0 + 60_000);
  assert.deepEqual(swept1, ['t-old']);
  assert.equal((await store.get('t-old')).status, 'cancelled');
  assert.equal((await store.get('t-fresh')).status, 'awaiting_confirm');

  // Second sweep is idempotent (exactly-once)
  const swept2 = await store.sweepExpired(30_000, t0 + 60_000);
  assert.deepEqual(swept2, []);
});

// ── 4. Remote Subagent 声明与 agent_spawn 委派 ──

test('parseRemoteHeaders & extractRemoteSubagents handle valid and malformed configs fail-soft', () => {
  assert.deepEqual(parseRemoteHeaders('{"X-Agent-Protocol-Token":"tok"}'), { 'X-Agent-Protocol-Token': 'tok' });
  assert.deepEqual(parseRemoteHeaders('not-json'), {});
  assert.deepEqual(parseRemoteHeaders('[1,2]'), {});
  assert.deepEqual(parseRemoteHeaders('{"a":"ok","b":123,"c":null}'), { a: 'ok' });

  const subs = extractRemoteSubagents({
    agents: [
      { agent: 'e2e-agent', role: 'remote worker', endpoint: 'http://127.0.0.1:8101' },
      { agent: 'local-only', role: 'local worker' },
    ],
  });
  assert.equal(subs.length, 1);
  assert.equal(subs[0].name, 'e2e-agent');
  assert.equal(subs[0].endpoint, 'http://127.0.0.1:8101');
});

test('agent_spawn tool posts /tasks with remote headers and polls until completed', async () => {
  const calls = [];
  let pollCount = 0;
  const fakeFetch = async (url, opts) => {
    calls.push({ url, method: opts.method, headers: opts.headers, body: opts.body });
    if (opts.method === 'POST' && url.endsWith('/tasks')) {
      return {
        ok: true,
        status: 202,
        async json() { return { task_id: 'remote-t-1', status: 'running' }; },
        async text() { return JSON.stringify({ task_id: 'remote-t-1', status: 'running' }); },
      };
    }
    if (opts.method === 'GET' && url.endsWith('/tasks/remote-t-1')) {
      pollCount += 1;
      const body = pollCount < 2
        ? { task_id: 'remote-t-1', status: 'running' }
        : { task_id: 'remote-t-1', status: 'completed', output: 'echo 已执行完成。' };
      return {
        ok: true,
        status: 200,
        async json() { return body; },
        async text() { return JSON.stringify(body); },
      };
    }
    return { ok: false, status: 404, async text() { return 'not found'; } };
  };

  const tool = createAgentSpawnTool({
    subagents: [{ name: 'e2e-agent', role: 'remote', endpoint: 'http://127.0.0.1:8101' }],
    remoteHeaders: { 'X-Agent-Protocol-Token': 'e2e-protocol-token' },
    pollIntervalMs: 5,
    syncWait: true,
    syncWaitSeconds: 5,
    fetchImpl: fakeFetch,
  });

  const result = await tool.execute({
    agent_id: 'e2e-agent',
    task: '[E2E:proto:member-echo] echo',
    timeout_seconds: 5,
  });
  const text = typeof result === 'string' ? result : JSON.stringify(result);
  assert.match(text, /echo 已执行完成/);
  assert.equal(calls[0].headers['X-Agent-Protocol-Token'], 'e2e-protocol-token');
  assert.equal(pollCount, 2);
});

// ── 5. A2A 幂等 Job：配置、校验、幂等、失败分类、并发准入、跨副本收敛 ──

test('A2A Job config: default disabled, fail-fast on blank token or out-of-range limits', () => {
  assert.equal(A2A_JOB_TOKEN_HEADER, 'agent-a2a-job-token');
  assert.equal(readA2aJobConfig({}).enabled, false);
  assert.doesNotThrow(() => validateA2aJobConfig(readA2aJobConfig({})));

  assert.throws(() => validateA2aJobConfig(readA2aJobConfig({
    AGENT_A2A_JOB_ENABLED: 'true', AGENT_A2A_JOB_TOKEN: '',
  })), /AGENT_A2A_JOB_TOKEN/);

  assert.throws(() => validateA2aJobConfig(readA2aJobConfig({
    AGENT_A2A_JOB_ENABLED: 'true', AGENT_A2A_JOB_TOKEN: 'tok', AGENT_A2A_JOB_MAX_CONCURRENT: '97',
  })), /MAX_CONCURRENT/);

  assert.throws(() => validateA2aJobConfig(readA2aJobConfig({
    AGENT_A2A_JOB_ENABLED: 'true', AGENT_A2A_JOB_TOKEN: 'tok', AGENT_A2A_JOB_RETENTION_HOURS: '0',
  })), /RETENTION_HOURS/);
});

test('A2aJobService: validation, idempotent replay, cross-replica convergence, and failure classification', async () => {
  const redis = createFakeRedis();
  const storeA = new A2aJobRedisStore({ conn: redis });
  const storeB = new A2aJobRedisStore({ conn: redis });
  let sendCount = 0;
  const cfg = readA2aJobConfig({
    AGENT_A2A_JOB_ENABLED: 'true',
    AGENT_A2A_JOB_TOKEN: 'e2e-a2ajob-token',
    AGENT_A2A_JOB_MAX_CONCURRENT: '2',
  });

  const svcA = new A2aJobService({
    store: storeA,
    config: cfg,
    sendBlocking: async () => { sendCount += 1; return `task-${sendCount}`; },
  });
  const svcB = new A2aJobService({
    store: storeB,
    config: cfg,
    sendBlocking: async () => { sendCount += 1; return `task-${sendCount}`; },
  });

  // 400 validation
  await assert.rejects(() => svcA.submit('bad key!', 'hi'), JobInvalidException);
  await assert.rejects(() => svcA.submit('valid-key', '   '), JobInvalidException);
  await assert.rejects(() => svcA.submit('valid-key', 'a'.repeat(32 * 1024 + 1)), JobInvalidException);
  assert.equal(KEY_PATTERN.test('valid_key.1-2'), true);

  // Unknown status -> null (404)
  assert.equal(await svcA.status('no-such-key'), null);

  // Submit on replica A -> creates task-1
  const r1 = await svcA.submit('job-1', 'hello');
  assert.equal(r1.idempotent, false);
  assert.equal(r1.job.taskId, 'task-1');
  assert.equal(r1.job.state, 'done');

  // Replay same key on replica B -> idempotent hit, no second send
  const r2 = await svcB.submit('job-1', 'hello');
  assert.equal(r2.idempotent, true);
  assert.equal(r2.job.taskId, 'task-1');
  assert.equal(sendCount, 1);

  // Both replicas agree on GET status
  const stA = await svcA.status('job-1');
  const stB = await svcB.status('job-1');
  assert.equal(stA.job.state, 'done');
  assert.equal(stB.job.taskId, 'task-1');

  // SendRejectedException releases claim so same key can retry immediately
  const rejectingSvc = new A2aJobService({
    store: storeA,
    config: cfg,
    sendBlocking: async () => { throw new SendRejectedException('member HTTP 400'); },
  });
  await assert.rejects(() => rejectingSvc.submit('job-reject', 'hi'), SendRejectedException);
  assert.equal(await storeA.get('job-reject'), null);

  // In-flight claim -> 409 Conflict
  await redis.cmd('SET', storeA.key('job-inflight'), `${CLAIM_PREFIX}other-token`, 'EX', 60);
  await assert.rejects(() => svcA.submit('job-inflight', 'hi'), JobConflictException);
  assert.equal((await svcA.status('job-inflight')).job.state, 'in_progress');

  // Redis outage -> fail-closed 503
  redis.setFail(true);
  await assert.rejects(() => svcA.submit('job-redis-down', 'hi'), JobUnavailableException);
  await assert.rejects(() => svcA.status('job-1'), JobUnavailableException);
  redis.setFail(false);
});

test('OpenAiChunkAssembler: deduplicates repeated complete JSON tool_call argument chunks', () => {
  const asm = new OpenAiChunkAssembler('e2e-mock-model');
  const args = '{"agent_id": "e2e-agent", "task": "hello", "timeout_seconds": 60}';
  asm.push({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'agent_spawn', arguments: '' } }] } }] });
  asm.push({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args } }] } }] });
  asm.push({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args } }] } }] });
  asm.push({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
  const closed = asm.close();
  const toolBlock = closed.find((e) => e.type === 'block-end' && e.block.type === 'tool-call')?.block;
  assert.ok(toolBlock);
  assert.deepEqual(JSON.parse(toolBlock.arguments), {
    agent_id: 'e2e-agent', task: 'hello', timeout_seconds: 60,
  });
});
