/**
 * 会话消息轨（session_message 表）——AF `service/SessionMessageStore` 的对位：压缩后会话历史可查设计的
 * 消息级归档存储。与模型上下文轨分离的用户可见历史权威源：append-only 语义，写入只新增 / 合并消息内容，
 * 从不因压缩删除行。history 的归档合并视图（history-view.js mergeHistory）与运营监控都读这条轨。
 *
 * 行形态与 AF 同构：`(session_id, msg_id)` 幂等唯一键；同消息多次落库按 mergeMsgJson 合并
 * （文本取最长版本、状态取最新版本），重复归档 / 多副本重放零重复。
 * 会话匹配谓词是 5 形 LIKE（AgentStateReader.loadFragments 同款）：归档行的 session_id 可能是
 * `{user}:{sid}` 复合键，而调用方传入的可能是任一分量。
 *
 * @module session-archive
 */
import { KIND_MESSAGE, archiveRecords, turnErrorNode, turnStoppedNode } from './history-nodes.js';

const isBlank = (value) => value == null || String(value).trim() === '';

/** LIKE 通配转义（`!` 为转义符，配合 SQL 里的 ESCAPE '!'）。 */
export const escapeLike = (raw) => String(raw).replaceAll('!', '!!').replaceAll('%', '!%').replaceAll('_', '!_');

/** 会话匹配谓词（5 形）：session_id 含 LIKE 通配时先转义——它们在 sid 里是数据不是模式。 */
const FIVE_FORM = "WHERE (session_id = ? "
  + "OR session_id LIKE CONCAT(?, ':%') ESCAPE '!' "
  + "OR session_id LIKE CONCAT(?, '!_!_%') ESCAPE '!' "
  + "OR session_id LIKE CONCAT('%:', ?) ESCAPE '!' "
  + "OR session_id LIKE CONCAT('%!_!_', ?) ESCAPE '!') ";
const fiveFormParams = (sessionId) => [sessionId, escapeLike(sessionId), escapeLike(sessionId), escapeLike(sessionId), escapeLike(sessionId)];

const compact = (value) => (value === undefined ? '' : JSON.stringify(value));
const textOf = (value) => (typeof value === 'string' ? value : '');

/** 文本载荷总长度（递归）：text/thinking 正文 + tool_use.input（与 content 镜像）+ tool_result.output（嵌套块数组）。 */
function blockPayloadLength(blocks) {
  if (!Array.isArray(blocks)) return 0;
  let len = 0;
  for (const block of blocks) {
    if (block == null || typeof block !== 'object') continue;
    switch (textOf(block.type)) {
      case 'text': len += textOf(block.text).length; break;
      case 'thinking': len += textOf(block.thinking).length; break;
      case 'tool_use':
        len += compact(block.input).length;
        len += textOf(block.content).length;
        break;
      // ToolResultBlock.getOutput() 是嵌套 ContentBlock 数组（output 文本在其中的 text 块）
      case 'tool_result': len += blockPayloadLength(block.output); break;
      default: break;
    }
  }
  return len;
}

const payloadLength = (msg) => (typeof msg.content === 'string' ? msg.content.length : blockPayloadLength(msg.content));

/**
 * 收缩版覆盖：块级按 id 对齐，仅取「状态类」字段（state / metadata；tool_use.content 为参数镜像随新），
 * 文本载荷字段（text / thinking / input / output）保持旧版。
 */
function overlayContentStates(merged, newNode) {
  if (!Array.isArray(merged.content) || !Array.isArray(newNode.content)) return;
  const newById = new Map();
  const oldIds = new Set();
  for (const block of newNode.content) {
    const id = textOf(block?.id);
    if (!isBlank(id)) newById.set(id, block);
  }
  for (const block of merged.content) {
    const id = textOf(block?.id);
    if (!isBlank(id)) oldIds.add(id);
  }
  // 新增块（新版有而旧版无此块 id）在 overlay 后并入：收缩场景不得静默丢弃
  const newOnly = newNode.content.filter((block) => {
    const id = textOf(block?.id);
    return !isBlank(id) && !oldIds.has(id);
  });
  for (const oldBlock of merged.content) {
    if (oldBlock == null || typeof oldBlock !== 'object') continue;
    const id = textOf(oldBlock.id);
    const newBlock = isBlank(id) ? undefined : newById.get(id);
    if (newBlock == null || typeof newBlock !== 'object') continue;
    for (const field of ['state', 'metadata']) {
      if (newBlock[field] != null) oldBlock[field] = newBlock[field];
    }
    // tool_use.content 是 input 的 JSON 镜像（ASKING 回填产物），属状态类，随新
    if (textOf(oldBlock.type) === 'tool_use' && newBlock.content != null) oldBlock.content = newBlock.content;
  }
  // 幂等：合并结果落库后再重放，这些块已在旧数组里（newOnly 为空），不会重复追加
  for (const block of newOnly) merged.content.push(structuredClone(block));
}

/**
 * 合并同一条 Msg 的两版 JSON：
 * - 新版本文本载荷不短（流式扩展、状态迁移）→ 整体取新，状态天然最新；
 * - 新版本是被裁剪 / 截断的收缩版（compaction truncateArgs / pruneToolResults）→ 旧文本保底，
 *   状态类字段（块 state / metadata、顶层 metadata / usage / timestamp）取新。
 * 解析失败按新版本落库（fail-soft，宁新勿丢）。
 */
export function mergeMsgJson(oldJson, newJson) {
  if (isBlank(oldJson)) return newJson;
  if (isBlank(newJson)) return oldJson;
  try {
    const oldNode = JSON.parse(oldJson);
    const newNode = JSON.parse(newJson);
    if (oldNode == null || typeof oldNode !== 'object' || Array.isArray(oldNode)) return newJson;
    if (newNode == null || typeof newNode !== 'object' || Array.isArray(newNode)) return newJson;
    if (payloadLength(newNode) >= payloadLength(oldNode)) return newJson;
    const merged = structuredClone(oldNode);
    for (const field of ['metadata', 'usage', 'timestamp', 'name', 'role']) {
      if (newNode[field] != null) merged[field] = structuredClone(newNode[field]);
    }
    overlayContentStates(merged, newNode);
    return JSON.stringify(merged);
  } catch {
    return newJson;
  }
}

/** 归档行 → 查询结果行（time 为 UTC 的 Date；msg_data 原样）。 */
const toRow = (row) => ({
  id: Number(row.id), msgId: row.msg_id, kind: row.kind, role: row.role, replyId: row.reply_id,
  traceId: row.trace_id, msgJson: row.msg_data, createdAt: row.created_at,
});

/**
 * session_message 表的读写（fail-soft：读失败返回空、写失败仅告警，绝不影响对话主链路）。
 */
export class SessionMessageStore {
  constructor(pool) {
    this.pool = pool;
    /** 同键写链：事件监听链并发时保住落库顺序（先到的事件先拿自增 id），见 archiveBatch */
    this.writeChains = new Map();
  }

  /** 把写操作排到该会话键的写链尾（调用序即执行序）；链项失败不断链，链尾落定后清表项。 */
  enqueueWrite(sessionId, fn) {
    const previous = this.writeChains.get(sessionId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(fn);
    this.writeChains.set(sessionId, next);
    next.finally(() => {
      if (this.writeChains.get(sessionId) === next) this.writeChains.delete(sessionId);
    });
    return next;
  }

  /**
   * 读-合并-写批量归档。同 (session_id, msg_id) 已有行时按 mergeMsgJson 合并后整体覆盖 msg_data；
   * reply_id / trace_id 均保持首个非空值（首轮盖戳不被后续轮次的 save 覆盖）。
   * @param {string} sessionId 归档行的会话键
   * @param {Array<{msgId: string, kind?: string, role: string, replyId?: string|null, msgJson: string}>} records
   * @param {string|null} [traceId] 本批的链路 trace（同一批都属于当前 turn）；无活跃 span 时为 null，绝不伪造
   */
  async archiveBatch(sessionId, records, { traceId = null } = {}) {
    if (isBlank(sessionId) || !Array.isArray(records) || records.length === 0) return;
    // 同键串行：用户消息的「立即可见」刷出与后续消息的合并刷出是两条并发链（SELECT→await→INSERT
    // 两段之间会让位），不串行则池繁忙时 INSERT 乱序，归档行序（= 自增 id 序）不再等于事件序
    await this.enqueueWrite(sessionId, () => this.archiveBatchNow(sessionId, records, traceId));
  }

  async archiveBatchNow(sessionId, records, traceId) {
    try {
      const batch = records.filter((r) => !isBlank(r?.msgId) && r.msgJson != null);
      if (batch.length === 0) return;
      // 1. 读旧值：一条 IN 查询取全批已存在的 msg_data
      const existing = new Map();
      const [rows] = await this.pool.query(
        `SELECT msg_id, msg_data FROM session_message WHERE session_id = ? AND msg_id IN (${batch.map(() => '?').join(', ')})`,
        [sessionId, ...batch.map((r) => r.msgId)],
      );
      for (const row of rows ?? []) existing.set(row.msg_id, row.msg_data);
      // 2. 合并 + 3. 批量 upsert
      const upsertSql = 'INSERT INTO session_message '
        + '(session_id, msg_id, kind, role, reply_id, trace_id, msg_data, created_at, updated_at) VALUES '
        + (batch.map(() => '(?, ?, ?, ?, ?, ?, ?, NOW(3), NOW(3))').join(', ') + ' ')
        + 'ON DUPLICATE KEY UPDATE '
        + "kind = VALUES(kind), role = VALUES(role), "
        + "reply_id = IF(reply_id IS NULL OR reply_id = '', VALUES(reply_id), reply_id), "
        + "trace_id = IF(trace_id IS NULL OR trace_id = '', VALUES(trace_id), trace_id), "
        + 'msg_data = VALUES(msg_data), updated_at = NOW(3)';
      const params = [];
      for (const r of batch) {
        params.push(sessionId, r.msgId, r.kind ?? KIND_MESSAGE, r.role, r.replyId ?? null, traceId, mergeMsgJson(existing.get(r.msgId), r.msgJson));
      }
      await this.pool.query(upsertSql, params);
    } catch (err) {
      console.warn(`[SessionMessageStore] archiveBatch failed for ${sessionId} (${records.length} msgs): ${err?.message ?? err}`);
    }
  }

  /**
   * turn 失败留痕：把一条 assistant 消息写入会话消息轨，刷新后 history 可见「本次执行失败：…」。
   * msg_id 固定 `__turn_error__:{turnId}`（同一回合重复收尾不产生重复行）；fail-soft。
   */
  async archiveTurnError(sessionId, turnId, message) {
    if (isBlank(sessionId) || isBlank(message)) return;
    // 失败留痕可能先于该会话仍在排队的消息刷出：同样进写链，保证留痕行在消息行之后
    await this.enqueueWrite(sessionId, () => this.archiveBatchNow(sessionId, archiveRecords([turnErrorNode(turnId, message)]), null));
  }

  /** turn 被用户停止留痕（AF INTERRUPTED 恢复消息对位）；同写链串行，幂等 msg_id。 */
  async archiveTurnStopped(sessionId, turnId) {
    if (isBlank(sessionId)) return;
    await this.enqueueWrite(sessionId, () => this.archiveBatchNow(sessionId, archiveRecords([turnStoppedNode(turnId)], turnId ?? null), null));
  }

  /**
   * 查询会话归档消息：id 小于 beforeId（null = 最新页）中最新的至多 limit 条，按 id 升序返回。
   * @param {number} limit 最大行数；<= 0 不限
   */
  async findPage(sessionId, beforeId = null, limit = 0) {
    const result = [];
    if (isBlank(sessionId)) return result;
    try {
      const sql = 'SELECT id, msg_id, kind, role, reply_id, trace_id, msg_data, created_at FROM session_message '
        + FIVE_FORM
        + (beforeId != null ? 'AND id < ? ' : '')
        + 'ORDER BY id DESC'
        + (limit > 0 ? ' LIMIT ?' : '');
      const params = fiveFormParams(sessionId);
      if (beforeId != null) params.push(beforeId);
      if (limit > 0) params.push(limit);
      const [rows] = await this.pool.query(sql, params);
      for (const row of rows ?? []) result.push(toRow(row));
    } catch (err) {
      console.warn(`[SessionMessageStore] findPage failed for ${sessionId}: ${err?.message ?? err}`);
    }
    // DESC 取数后翻转为时间序（id 升序）
    return result.reverse();
  }

  /** 本会话是否已有归档行（精确键，走索引；存量会话补档的判据）；fail-soft：查询失败按「已有」处理。 */
  async hasArchive(sessionId) {
    if (isBlank(sessionId)) return false;
    try {
      const [rows] = await this.pool.query('SELECT 1 FROM session_message WHERE session_id = ? LIMIT 1', [sessionId]);
      return (rows ?? []).length > 0;
    } catch (err) {
      console.warn(`[SessionMessageStore] hasArchive failed for ${sessionId}: ${err?.message ?? err}`);
      return true;
    }
  }

  /** 全会话已归档 msg_id 集合（history 首页判定 state 独有消息）；fail-soft：查询失败返回空集。 */
  async findAllMsgIds(sessionId) {
    const ids = new Set();
    if (isBlank(sessionId)) return ids;
    try {
      const [rows] = await this.pool.query(`SELECT DISTINCT msg_id FROM session_message ${FIVE_FORM}`, fiveFormParams(sessionId));
      for (const row of rows ?? []) ids.add(row.msg_id);
    } catch (err) {
      console.warn(`[SessionMessageStore] findAllMsgIds failed for ${sessionId}: ${err?.message ?? err}`);
    }
    return ids;
  }

  /** 会话删除级联：按 5 形谓词删除该会话全部归档（fail-soft，返回删除行数）。 */
  async deleteBySession(sessionId) {
    if (isBlank(sessionId)) return 0;
    // 等该会话键的在途写链落完再删（DELETE 走 5 形谓词，覆盖全部键形态）
    const keys = [...this.writeChains.keys()];
    await Promise.all(keys.map((key) => (this.writeChains.get(key) ?? Promise.resolve()).catch(() => {})));
    try {
      const [result] = await this.pool.query(`DELETE FROM session_message ${FIVE_FORM}`, fiveFormParams(sessionId));
      return Number(result?.affectedRows ?? 0);
    } catch (err) {
      console.warn(`[SessionMessageStore] deleteBySession failed for ${sessionId}: ${err?.message ?? err}`);
      return 0;
    }
  }

  /** 保留期清理：删除 updated_at 早于 cutoff 的归档（与会话保留期同语义）。 */
  async deleteBefore(cutoff) {
    try {
      const [result] = await this.pool.query('DELETE FROM session_message WHERE updated_at < ?', [cutoff]);
      return Number(result?.affectedRows ?? 0);
    } catch (err) {
      console.warn(`[SessionMessageStore] deleteBefore failed: ${err?.message ?? err}`);
      return 0;
    }
  }
}
