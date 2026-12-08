/**
 * 观察者事件流（/subscribe）契约单测——规范出处：AF `service/SessionEventTailer.tail`
 * 与 `controller/SessionStreamController.subscribe`（钉版基线）。
 *
 * 帧序：回放事件 → `: connected` → 实时追赶事件 / `:hb` 心跳 → 终态补帧（done / interrupted / error）后关流。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { tailStream, pollSleepMs, probeIntervalMs, storedFrame } from '@oaf/oaf-server/tailer';
import { SseWriter } from '@oaf/oaf-server/sse';

/** 存储信封：payload 即落库的线上帧（replyId 在末位，与新写路径的键序一致） */
const ev = (seq, type, { replyId = 'r1', ...fields } = {}) => ({
  seq, type, payload: JSON.stringify({ type, session_id: 'sid-1', ...fields, replyId }), replyId, aguiPayload: null,
});

/** 内存事件存储：events 可在轮询间追加；onCall(n) 在第 n 次查询前回调；failTimes > 0 时读失败。 */
function memoryStore(events = []) {
  const store = { events: [...events], calls: 0, failTimes: 0, onCall: null };
  store.queryAfter = async function* (sessionId, replyId, afterSeq) {
    store.calls += 1;
    store.onCall?.(store.calls);
    if (store.failTimes > 0) {
      store.failTimes -= 1;
      throw new Error('connection refused');
    }
    for (const e of store.events) {
      if (e.seq > afterSeq && (replyId == null || e.replyId === replyId)) yield e;
    }
  };
  return store;
}

/** 写通道替身：收集线上文本；onWrite 可在首个匹配文本写出后触发（用于中止/断言心跳）。 */
function fakeChannel({ onWrite } = {}) {
  const out = [];
  const res = {
    write: (text) => {
      out.push(text);
      onWrite?.(text, out);
    },
    end: () => out.push('<end>'),
  };
  const writer = new SseWriter(res, 0);
  return { writer, out };
}

const noIntent = async () => null;
const noLease = async () => false;
const idleProbe = async () => ({ running: false, finished: true, interrupted: false });
const runningProbe = async () => ({ running: true, finished: false, interrupted: false });

async function run(store, overrides = {}) {
  const channel = fakeChannel(overrides.channel);
  const controller = new AbortController();
  const reason = await tailStream({
    store,
    leaseHeld: noLease,
    probe: idleProbe,
    findIntent: noIntent,
    openWriter: () => channel.writer,
    signal: controller.signal,
    sessionId: 'sid-1',
    afterSeq: 0,
    pollMs: 1,
    heartbeatMs: 0,
    ...overrides,
    signal: controller.signal,
  });
  return { reason, out: channel.out };
}

test('退避与探测间隔（AF 表驱动纯函数）：600 → 1200 → 2000 封顶；非空页回基频', () => {
  assert.equal(pollSleepMs(300, 0), 300);
  assert.equal(pollSleepMs(300, 1), 600);
  assert.equal(pollSleepMs(300, 2), 1200);
  assert.equal(pollSleepMs(300, 3), 2000);
  assert.equal(pollSleepMs(300, 40), 2000);
  // base 超过封顶值时不「反而提速」
  assert.equal(pollSleepMs(5000, 3), 5000);
  assert.equal(probeIntervalMs(0), 2000);
  assert.equal(probeIntervalMs(59_999), 2000);
  assert.equal(probeIntervalMs(60_000), 10_000);
});

test('storedFrame：存量行缺 session_id / replyId 时兜底补上', () => {
  assert.deepEqual(storedFrame({ seq: 1, type: 'AGENT_START', payload: '{"type":"AGENT_START"}', replyId: 'r9' }, 'sid-1'),
    { type: 'AGENT_START', session_id: 'sid-1', replyId: 'r9' });
  assert.deepEqual(storedFrame({ seq: 1, type: 'AGENT_START', payload: '{"type":"AGENT_START","session_id":"x","replyId":"r1"}', replyId: 'r9' }, 'sid-1'),
    { type: 'AGENT_START', session_id: 'x', replyId: 'r1' });
});

test('回放含终态：事件 → connected → done 关流（afterSeq=0 回放全部）', async () => {
  const store = memoryStore([ev(1, 'AGENT_START'), ev(2, 'TEXT_BLOCK_DELTA'), ev(3, 'AGENT_END')]);
  const { reason, out } = await run(store);
  assert.equal(reason, 'done');
  assert.deepEqual(out, [
    'id:1\ndata:{"type":"AGENT_START","session_id":"sid-1","replyId":"r1"}\n\n',
    'id:2\ndata:{"type":"TEXT_BLOCK_DELTA","session_id":"sid-1","replyId":"r1"}\n\n',
    'id:3\ndata:{"type":"AGENT_END","session_id":"sid-1","replyId":"r1"}\n\n',
    ':connected\n\n',
    'data:{"type":"done"}\n\n',
    '<end>',
  ]);
});

test('afterSeq 游标：只回放游标之后的事件（断连续传）', async () => {
  const store = memoryStore([ev(1, 'AGENT_START'), ev(2, 'AGENT_END')]);
  const { reason, out } = await run(store, { afterSeq: 1 });
  assert.equal(reason, 'done');
  assert.deepEqual(out, [
    'id:2\ndata:{"type":"AGENT_END","session_id":"sid-1","replyId":"r1"}\n\n',
    ':connected\n\n',
    'data:{"type":"done"}\n\n',
    '<end>',
  ]);
});

test('afterSeq<0：跳过回放，connected 先到；追赶查询对负游标同样从头取', async () => {
  const store = memoryStore([ev(1, 'AGENT_START'), ev(2, 'AGENT_END')]);
  const { reason, out } = await run(store, { afterSeq: -1 });
  assert.equal(reason, 'done');
  assert.deepEqual(out, [
    ':connected\n\n',
    'id:1\ndata:{"type":"AGENT_START","session_id":"sid-1","replyId":"r1"}\n\n',
    'id:2\ndata:{"type":"AGENT_END","session_id":"sid-1","replyId":"r1"}\n\n',
    'data:{"type":"done"}\n\n',
    '<end>',
  ]);
});

test('未知会话：无事件即终态——connected 后补 done', async () => {
  const { reason, out } = await run(memoryStore());
  assert.equal(reason, 'done');
  assert.deepEqual(out, [':connected\n\n', 'data:{"type":"done"}\n\n', '<end>']);
});

test('实时追赶：回放未见终态，后续轮询取到新事件后补 done', async () => {
  const store = memoryStore([ev(1, 'AGENT_START')]);
  store.onCall = (n) => {
    if (n === 2) store.events.push(ev(2, 'TEXT_BLOCK_END'), ev(3, 'AGENT_END'));
  };
  const { reason, out } = await run(store);
  assert.equal(reason, 'done');
  assert.deepEqual(out, [
    'id:1\ndata:{"type":"AGENT_START","session_id":"sid-1","replyId":"r1"}\n\n',
    ':connected\n\n',
    'id:2\ndata:{"type":"TEXT_BLOCK_END","session_id":"sid-1","replyId":"r1"}\n\n',
    'id:3\ndata:{"type":"AGENT_END","session_id":"sid-1","replyId":"r1"}\n\n',
    'data:{"type":"done"}\n\n',
    '<end>',
  ]);
});

test('interrupted：有非终态事件、租约不在、无待确认 → interrupted 帧关流', async () => {
  const store = memoryStore([ev(1, 'TEXT_BLOCK_START')]);
  const probe = async () => ({ running: false, finished: false, interrupted: true });
  const { reason, out } = await run(store, { probe });
  assert.equal(reason, 'interrupted');
  assert.deepEqual(out.slice(1), [
    ':connected\n\n',
    'data:{"type":"interrupted","reason":"turn_interrupted"}\n\n',
    '<end>',
  ]);
});

test('竞态兜底：探测报 finished 时终态行恰落在查询之后——先补一次追赶查询，终态事件不得被静默丢弃', async () => {
  const store = memoryStore([ev(1, 'TEXT_BLOCK_START')]);
  const probe = async () => {
    // 落库的 error 帧 = 对话流 error 控制帧 + 信封字段（{type, error, session_id, …}）
    store.events.push({
      seq: 2, type: 'error', replyId: 'r1', aguiPayload: null,
      payload: JSON.stringify({ type: 'error', error: 'boom', session_id: 'sid-1', replyId: 'r1' }),
    });
    return { running: false, finished: true, interrupted: false };
  };
  const { reason, out } = await run(store, { probe });
  assert.equal(reason, 'done');
  assert.deepEqual(out, [
    'id:1\ndata:{"type":"TEXT_BLOCK_START","session_id":"sid-1","replyId":"r1"}\n\n',
    ':connected\n\n',
    'id:2\ndata:{"type":"error","error":"boom","session_id":"sid-1","replyId":"r1"}\n\n',
    'data:{"type":"done"}\n\n',
    '<end>',
  ]);
});

test('排队 turn 失败：与对话流同词表的 error 帧（意图行带的原因；空原因回落 turn_failed）', async () => {
  for (const [intentError, expected] of [['turn_in_progress: session \'sid-1\' has an active turn and queue timeout reached', 'turn_in_progress: session \'sid-1\' has an active turn and queue timeout reached'], ['  ', 'turn_failed']]) {
    const findIntent = async () => ({ replyId: 'r9', failed: true, error: intentError });
    const { reason, out } = await run(memoryStore(), { findIntent, replyId: 'r9' });
    assert.equal(reason, 'error');
    assert.deepEqual(out, [':connected\n\n', `data:{"type":"error","error":${JSON.stringify(expected)}}\n\n`, '<end>']);
  }
});

test('租约仍被持有：不关流、持续追赶；空闲超时补 :hb 心跳', async () => {
  const store = memoryStore([ev(1, 'AGENT_START')]);
  const controller = new AbortController();
  const made = fakeChannel({
    onWrite: (text) => {
      if (text === ':hb\n\n') controller.abort();
    },
  });
  const reason = await tailStream({
    store,
    leaseHeld: async () => true,
    probe: runningProbe,
    findIntent: noIntent,
    openWriter: () => made.writer,
    signal: controller.signal,
    sessionId: 'sid-1',
    afterSeq: 0,
    pollMs: 1,
    heartbeatMs: 5,
  });
  assert.equal(reason, 'aborted');
  assert.deepEqual(made.out, [
    'id:1\ndata:{"type":"AGENT_START","session_id":"sid-1","replyId":"r1"}\n\n',
    ':connected\n\n',
    ':hb\n\n',
  ]);
});

test('回放读失败：错误先于任何帧上抛（调用方回 5xx，不写响应头）', async () => {
  const store = memoryStore([ev(1, 'AGENT_START')]);
  store.failTimes = 1;
  let opened = 0;
  await assert.rejects(
    tailStream({
      store,
      leaseHeld: noLease,
      probe: idleProbe,
      findIntent: noIntent,
      openWriter: () => { opened += 1; return fakeChannel().writer; },
      sessionId: 'sid-1',
      afterSeq: 0,
      pollMs: 1,
      heartbeatMs: 0,
    }),
    /connection refused/,
  );
  assert.equal(opened, 0, '回放失败不得打开写通道');
});

test('回放已见终态但租约仍被持有：持锁的是尚未产出事件的下一 turn——不提前关流', async () => {
  const store = memoryStore([ev(1, 'AGENT_END')]);
  store.onCall = (n) => {
    if (n === 2) store.events.push(ev(2, 'AGENT_START', { replyId: 'r2' }));
  };
  const controller = new AbortController();
  const made = fakeChannel({
    onWrite: (text) => {
      if (text.startsWith('id:2')) controller.abort();
    },
  });
  const reason = await tailStream({
    store,
    leaseHeld: async () => true,
    probe: runningProbe,
    findIntent: noIntent,
    openWriter: () => made.writer,
    signal: controller.signal,
    sessionId: 'sid-1',
    afterSeq: 0,
    pollMs: 1,
    heartbeatMs: 0,
  });
  assert.equal(reason, 'aborted');
  assert.deepEqual(made.out, [
    'id:1\ndata:{"type":"AGENT_END","session_id":"sid-1","replyId":"r1"}\n\n',
    ':connected\n\n',
    'id:2\ndata:{"type":"AGENT_START","session_id":"sid-1","replyId":"r2"}\n\n',
  ]);
});

test('replyId 过滤：只回放/追赶该 turn 的事件', async () => {
  const store = memoryStore([ev(1, 'AGENT_START', { replyId: 'r1' }), ev(2, 'AGENT_END', { replyId: 'r1' }), ev(3, 'AGENT_START', { replyId: 'r2' })]);
  const { reason, out } = await run(store, { replyId: 'r1' });
  assert.equal(reason, 'done');
  assert.deepEqual(out, [
    'id:1\ndata:{"type":"AGENT_START","session_id":"sid-1","replyId":"r1"}\n\n',
    'id:2\ndata:{"type":"AGENT_END","session_id":"sid-1","replyId":"r1"}\n\n',
    ':connected\n\n',
    'data:{"type":"done"}\n\n',
    '<end>',
  ]);
});
