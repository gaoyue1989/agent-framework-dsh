/**
 * 观察者事件流——AF `SessionEventTailer.tail` 的移植：从 afterSeq 回放，再按游标轮询追赶，直到
 * turn 终止。全程只读共享存储（事件流 + 租约/确认/意图快照），不依赖本进程是否执行过该会话
 * ——跨副本正确性正来源于此（被订阅的会话可能在另一个副本上执行）。
 *
 * 帧序：回放事件 → `: connected` 就绪注释 → 实时追赶事件 / `:hb` 心跳 → 终态补帧后关流。
 * 就绪帧排在回放之后：回放读失败时错误先于任何帧上抛（调用方可如实回 5xx）；回放正常后
 * 立即提交响应头与首字节，让「已连上但暂无增量」在客户端可观测。
 *
 * 终态补帧词表（native 渲染器）：正常结束 `done`；执行副本崩溃/被抢占 `interrupted`；排队 turn
 * 失败 `error`。
 *
 * @module oaf-server/tailer（经 @oaf/oaf-server 内部使用）
 */
import { isTerminalType } from './status.js';

/** 终止探测的基准间隔：空页时 ~2s 一次（每拍都查租约 + 确认上下文会放大库压力） */
const PROBE_INTERVAL_MS = 2000;
/** 持续无业务事件超过该时长后，终止探测降为 IDLE_PROBE_INTERVAL_MS */
const IDLE_PROBE_AFTER_MS = 60_000;
const IDLE_PROBE_INTERVAL_MS = 10_000;
/** 事件存储持续读失败超过该时长：补 error 帧收流（在此之前按空页重试） */
const TRANSIENT_ERROR_LIMIT_MS = 30_000;
/** 按距最后一个业务事件的时长选择探测间隔（包私有：表驱动测试） */
export const probeIntervalMs = idleMs => (idleMs >= IDLE_PROBE_AFTER_MS ? IDLE_PROBE_INTERVAL_MS : PROBE_INTERVAL_MS);

/** 连续 emptyStreak 次空页后的轮询间隔：600 → 1200 → 2000（封顶）；非空页归零回基频。 */
export const pollSleepMs = (baseMs, emptyStreak) => {
  if (emptyStreak <= 0) return baseMs;
  const backoff = baseMs * 2 ** Math.min(emptyStreak, 10);
  return Math.max(baseMs, Math.min(backoff, PROBE_INTERVAL_MS));
};

const sleep = (ms, signal) => new Promise((resolve) => {
  const timer = setTimeout(done, ms);
  function done() {
    clearTimeout(timer);
    resolve();
  }
  signal?.addEventListener('abort', done, { once: true });
});

/** 存储信封 → 线上帧：存量行缺 session_id / replyId 时兜底补上（新数据写路径已带）。 */
export function storedFrame(event, sessionId) {
  const payload = JSON.parse(event.payload);
  if (payload.session_id === undefined) payload.session_id = sessionId;
  if (payload.replyId === undefined && event.replyId) payload.replyId = event.replyId;
  return payload;
}

async function collect(iterable) {
  const out = [];
  for await (const item of iterable) out.push(item);
  return out;
}

/**
 * 观察者流主体。
 *
 * @param opts
 *   store       `{ queryAfter(sid, replyId, afterSeq, allowFallbackScan) }`（异步迭代；读失败必须抛）
 *   leaseHeld   `async (sessionId) => boolean`——租约是否被持有
 *   probe       `async (sessionId) => { running, finished, interrupted }`（见 status.js probeTurn）
 *   findIntent  `async (sessionId) => { replyId, failed, error } | null`
 *   openWriter  `() => SseWriter`——回放成功后才调用（此前失败由调用方回 5xx）
 *   signal      客户端断连的 AbortSignal
 *   sessionId / replyId / afterSeq   路径与查询参数（replyId 可空）
 *   pollMs      无新事件时的查询基频（AGENT_SSE_TAIL_POLL_MS，缺省 300）
 *   heartbeatMs 心跳间隔（缺省 20s）
 * @returns 收流原因：`done` / `error` / `interrupted` / `aborted`
 */
export async function tailStream(opts) {
  const { store, leaseHeld, probe, findIntent, openWriter, signal, sessionId } = opts;
  const replyId = opts.replyId ?? null;
  const afterSeq = Number.isInteger(opts.afterSeq) ? opts.afterSeq : 0;
  const pollMs = Number(opts.pollMs ?? 300);
  const heartbeatMs = Number(opts.heartbeatMs ?? 20_000);
  const renderer = opts.renderer ?? null;
  const scopedReply = replyId != null && replyId.trim() !== '';
  const isBlank = s => s == null || String(s).trim() === '';
  const emitEvent = (writer, e) => {
    if (renderer) writer.eventGroup(e.seq, renderer.render(e, sessionId));
    else writer.event(e.seq, storedFrame(e, sessionId));
  };

  // 订阅建立时先看一次排队意图：排队中的 turn 尚无事件，replyId 不在索引里是正常状态，
  // 不能让「索引缺失兜底」把长会话全量扫描一遍
  const startIntent = await findIntent(sessionId);
  const intentMatches = startIntent != null && replyId != null && replyId === startIntent.replyId;
  const st = {
    cursor: Math.max(afterSeq, -1),
    queuedReply: intentMatches && !startIntent.failed,
    errorPending: intentMatches && startIntent.failed
      ? (isBlank(startIntent.error) ? 'turn_failed' : startIntent.error)
      : null,
    buffer: [],
    emptyStreak: 0,
    lastProbeAt: 0,
    lastFrameAt: Date.now(),
    lastDataAt: Date.now(),
    donePending: false,
    interruptedPending: false,
    transientErrorSince: 0,
    lastErrorLogAt: 0,
  };

  // 回放（afterSeq < 0 不回放，直接进追赶——追赶查询对负游标同样从头取）
  const replay = [];
  if (afterSeq >= 0) {
    for await (const e of store.queryAfter(sessionId, replyId, afterSeq, !(st.queuedReply || st.errorPending != null))) {
      replay.push(e);
      st.cursor = e.seq;
      if (isTerminalType(e.type)) st.donePending = true;
    }
  }
  const writer = openWriter();
  for (const e of replay) emitEvent(writer, e);
  // 回放已见终态：按 replyId 收窄的订阅、或租约未被持有（上一 turn 已结束）→ 立即补 done 收流；
  // 租约仍被持有 = 持锁的是尚未产出事件的下一 turn，继续追赶
  if (st.donePending && !scopedReply && await leaseHeld(sessionId)) st.donePending = false;
  writer.comment('connected');

  while (!signal?.aborted && writer.alive) {
    // 缓冲里仍有事件：先发完（含竞态兜底补发的尾部事件），再收流
    if (st.buffer.length > 0) {
      const e = st.buffer.shift();
      emitEvent(writer, e);
      st.cursor = e.seq;
      st.lastFrameAt = Date.now();
      st.lastDataAt = st.lastFrameAt;
      if (isTerminalType(e.type)) st.donePending = true;
      continue;
    }
    // 终态补帧后立即关流（AF 的 Flux 完成即结束响应）：不关会让客户端停在 done 之后干等
    if (st.errorPending != null) {
      // 排队 turn 失败（超时/建立失败）：与对话流的 error 帧同词表
      const frames = renderer ? renderer.errorFrames(st.errorPending) : [{ type: 'error', error: st.errorPending }];
      for (const f of frames) writer.control(f);
      writer.end();
      return 'error';
    }
    if (st.donePending) {
      const frames = renderer ? renderer.doneFrames() : [{ type: 'done' }];
      for (const f of frames) writer.control(f);
      writer.end();
      return 'done';
    }
    if (st.interruptedPending) {
      const frames = renderer ? renderer.interruptedFrames() : [{ type: 'interrupted', reason: 'turn_interrupted' }];
      for (const f of frames) writer.control(f);
      writer.end();
      return 'interrupted';
    }

    let page;
    try {
      page = await collect(store.queryAfter(sessionId, replyId, st.cursor, !st.queuedReply));
      st.transientErrorSince = 0;
    } catch (err) {
      const nowErr = Date.now();
      if (st.transientErrorSince === 0) st.transientErrorSince = nowErr;
      if (nowErr - st.lastErrorLogAt >= 5000) {
        st.lastErrorLogAt = nowErr;
        console.warn(`[tailer] transient eventStore query failed (sid=${sessionId}, cursor=${st.cursor}): ${err?.message ?? err}`);
      }
      if (nowErr - st.transientErrorSince >= TRANSIENT_ERROR_LIMIT_MS) {
        st.errorPending = `event_store_unavailable: ${err?.message ?? err?.constructor?.name ?? 'error'}`;
        continue;
      }
      page = [];
    }
    st.emptyStreak = page.length === 0 ? st.emptyStreak + 1 : 0;
    if (page.length > 0) {
      st.buffer.push(...page);
      continue;
    }

    // 终止探测降频：空闲时 ~2s 一次，避免每轮轮询都查租约 + 确认
    const now = Date.now();
    if (now - st.lastProbeAt >= probeIntervalMs(now - st.lastDataAt)) {
      st.lastProbeAt = now;
      const intent = await findIntent(sessionId);
      const matches = intent != null && replyId != null && replyId === intent.replyId;
      st.queuedReply = matches && !intent.failed;
      if (matches && intent.failed) {
        st.errorPending = isBlank(intent.error) ? 'turn_failed' : intent.error;
        continue;
      }
      const turn = st.queuedReply ? { running: true, finished: false, interrupted: false } : await probe(sessionId);
      if (turn.interrupted) {
        st.interruptedPending = true;
        continue;
      }
      if (turn.finished) {
        // 竞态兜底：终止行可能恰好落在上面那次查询与本次探测之间——不补一次追赶查询，
        // 终止事件自身（尤其是 error）会被静默丢弃，客户端只会看到一个「正常完成」
        try {
          st.buffer.push(...await collect(store.queryAfter(sessionId, replyId, st.cursor)));
        } catch { /* 取不到就正常补终态帧 */ }
        st.donePending = true;
        continue;
      }
    }

    // 心跳：comment 帧不触发 onmessage，只重置入口代理的读超时（长静默的观察者流不被切断）
    if (now - st.lastFrameAt >= heartbeatMs) {
      writer.comment('hb');
      st.lastFrameAt = now;
      continue;
    }
    await sleep(pollSleepMs(pollMs, st.emptyStreak), signal);
  }
  // 客户端断连或写失败：只摘除本通道（停心跳），响应由断连侧收尾
  writer.detach();
  return 'aborted';
}
