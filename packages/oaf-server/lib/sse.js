/**
 * SSE 写通道——AF（Spring `ServerSentEvent` 写出）的线上格式对位。
 *
 *   事件帧：`id:<seq>\ndata:<json>\n\n`（冒号后无空格；seq 是回放游标）
 *   控制帧：`data:<json>\n\n`（session_created / waiting / error / done / interrupted——无 id 行、不落库）
 *   注释帧：`:hb` / `:connected`（不触发 onmessage，只重置代理超时、标记连接就绪）
 *
 * 响应头只有 Content-Type: text/event-stream（AF 不发 cache-control / x-accel-buffering）。
 * 断连只摘除本通道（alive=false），不终止 turn——事件照常落库，客户端可 /subscribe 续传。
 *
 * @module oaf-server/sse（经 @oaf/oaf-server 内部使用）
 */

export class SseWriter {
  /**
   * @param res      Node ServerResponse（响应头已写）
   * @param heartbeatMs 心跳间隔；<= 0 关闭
   */
  constructor(res, heartbeatMs) {
    this.res = res;
    this.alive = true;
    this.tail = false;
    this.lastWrittenSeq = 0;
    this.heartbeat = heartbeatMs > 0 ? setInterval(() => this.comment('hb'), heartbeatMs) : null;
    this.heartbeat?.unref?.();
  }

  /** 写 SSE 响应头并创建通道。 */
  static open(res, heartbeatMs) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    return new SseWriter(res, heartbeatMs);
  }

  detach() {
    this.alive = false;
    if (this.heartbeat) clearInterval(this.heartbeat);
  }

  raw(text) {
    if (!this.alive) return;
    try { this.res.write(text); } catch { this.alive = false; }
  }

  /** 注释帧（:hb 心跳、:connected 就绪） */
  comment(text) {
    this.raw(`:${text}\n\n`);
  }

  /** 控制帧：无 id 行、不落库 */
  control(frame) {
    this.raw(`data:${JSON.stringify(frame)}\n\n`);
  }

  /** 事件帧：id = seq（同一连接内 seq 不回退） */
  event(seq, payload) {
    if (seq <= this.lastWrittenSeq) return;
    this.lastWrittenSeq = seq;
    this.raw(`id:${seq}\ndata:${JSON.stringify(payload)}\n\n`);
  }

  /** 同 seq 多帧（AG-UI pa 数组拆帧：组内共享同一个 id:<seq>，仅在组入口做单调去重） */
  eventGroup(seq, payloads) {
    if (!Array.isArray(payloads) || payloads.length === 0) return;
    if (seq <= this.lastWrittenSeq) return;
    this.lastWrittenSeq = seq;
    for (const payload of payloads) {
      this.raw(`id:${seq}\ndata:${JSON.stringify(payload)}\n\n`);
    }
  }

  end() {
    if (!this.alive) return;
    this.detach();
    try { this.res.end(); } catch { /* 客户端已断开 */ }
  }
}

/** 控制帧词表（AF ChatStreamController / SessionEventTailer 的 SSE 工厂方法）。 */
export const controlFrames = {
  sessionCreated: (sessionId) => ({ type: 'session_created', session_id: sessionId }),
  waiting: (sessionId) => ({ type: 'waiting', session_id: sessionId }),
  done: () => ({ type: 'done' }),
  error: (message, sessionId) => (sessionId === undefined
    ? { type: 'error', error: String(message) }
    : { type: 'error', error: String(message), session_id: sessionId }),
  interrupted: (reason = 'turn_interrupted') => ({ type: 'interrupted', reason }),
  cancelled: (sessionId, reason) => ({ type: 'cancelled', reason, session_id: sessionId }),
  // 换代提示帧（AF §4.4 T4 / V6⑧）：沙箱被懒删重建 / LRU 改绑后，对旧会话的首个 turn 提示
  sandboxRebuilt: (sessionId) => ({
    type: 'sandbox_rebuilt',
    message: '沙箱已重建，未保存的工作区文件可能丢失',
    session_id: sessionId,
  }),
};
