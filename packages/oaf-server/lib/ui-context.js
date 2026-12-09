/**
 * UI 交互上下文（MCP Apps 4.7）——AF `service/UiContextStore` + `controller/UiContextController`
 * 的对位：卡片侧 `POST /mcp/ui-context` 覆盖式落库（ui_context 表），下次 agent 调用时注入为
 * system context（不触发新回复）。「最后一次更新覆盖之前内容」。
 *
 * @module ui-context
 */
import { formatUtcDateTime } from '@oaf/oaf-contract/time';

/** 注入文本的固定引导行（AF renderInjectText）。 */
const INJECT_HEADER = '[UI 交互上下文] 来自 MCP 卡片交互，最后一次更新覆盖之前内容，供后续对话参考：';

/**
 * 校验 sessionId 格式（tenant:thread 或 tenant_thread，分隔符两端非空）。
 * @throws {Error} 格式非法（400）
 */
export function validateSessionId(sessionId) {
  if (sessionId == null || String(sessionId).trim() === '') {
    throw new Error('sessionId is required');
  }
  const text = String(sessionId);
  let sep = text.indexOf(':');
  // 同时接受下划线分隔（Windows 兼容格式：debug-user_xxx）
  if (sep < 0) sep = text.indexOf('_');
  if (sep <= 0 || sep === text.length - 1) {
    throw new Error(`invalid sessionId format, expected 'tenant:thread' or 'tenant_thread': ${text}`);
  }
  return text;
}

/**
 * 渲染为注入用 system 消息文本（AF renderInjectText）；content / structured 皆空返回 null（不发消息）。
 */
export function renderInjectText(ctx) {
  if (ctx == null) return null;
  const content = (ctx.content ?? '').trim();
  const structured = (ctx.structuredContext ?? '').trim();
  if (content === '' && structured === '') return null;
  let text = INJECT_HEADER;
  if (content !== '') text += `\n${content}`;
  if (structured !== '') text += `\n\n结构化数据：\n${structured}`;
  return text;
}

/** 覆盖式写入的入参（UiContextController.UiContextRequest 同构）。 */
export function validateUpsertBody(body) {
  const sessionId = body?.sessionId;
  if (sessionId == null || String(sessionId).trim() === '') {
    throw new Error('sessionId is required');
  }
  validateSessionId(sessionId);
  if ((body.content == null || String(body.content).trim() === '') && body.structuredContent == null) {
    throw new Error('content or structuredContent is required');
  }
  return { sessionId: String(sessionId), content: body.content, structuredContent: body.structuredContent };
}

/** 一条 UI 交互上下文（含更新时间）。 */
export const toUiContext = (row) => ({
  content: row.content ?? null,
  structuredContext: row.structured_context ?? null,
  updatedAt: row.updated_at,
});

/**
 * ui_context 表的读写（AF UiContextStore）：upsert 覆盖式、findBySession 注入读取。
 * 失败 fail-soft（读空 / 写告警——注入与卡片回执不阻断对话）。
 */
export class UiContextStore {
  constructor(pool) {
    this.pool = pool;
  }

  /** 覆盖式写入（content / structuredContext 至少一个非空，调用方已校验）。 */
  async upsert(sessionId, content, structuredContent) {
    const structuredJson = structuredContent == null ? null : JSON.stringify(structuredContent);
    try {
      await this.pool.query(
        'INSERT INTO ui_context (session_id, content, structured_context, updated_at) VALUES (?, ?, ?, NOW(3)) '
        + 'ON DUPLICATE KEY UPDATE content = VALUES(content), structured_context = VALUES(structured_context), updated_at = NOW(3)',
        [sessionId, content == null || String(content).trim() === '' ? null : content, structuredJson],
      );
    } catch (err) {
      console.error(`UiContextStore: upsert failed for ${sessionId}: ${err?.message ?? err}`);
      throw err;
    }
  }

  /** 读取会话最新 UI 交互上下文（注入用）；无记录 / 查询失败返回 null。 */
  async findBySession(sessionId) {
    try {
      const [rows] = await this.pool.query(
        'SELECT content, structured_context, updated_at FROM ui_context WHERE session_id = ?', [sessionId]);
      return rows[0] ? toUiContext(rows[0]) : null;
    } catch (err) {
      console.error(`UiContextStore: read failed for ${sessionId}: ${err?.message ?? err}`);
      return null;
    }
  }

  /** 注入文本（findBySession + renderInjectText 的合并便捷式）；无内容返回 ''。 */
  async injectTextOf(sessionId) {
    const text = renderInjectText(await this.findBySession(sessionId));
    return text ?? '';
  }

  /** 删除会话上下文（级联删除用）；返回受影响行数。 */
  async deleteBySession(sessionId) {
    try {
      const [result] = await this.pool.query('DELETE FROM ui_context WHERE session_id = ?', [sessionId]);
      return Number(result?.affectedRows ?? 0);
    } catch (err) {
      console.warn(`UiContextStore: delete failed for ${sessionId}: ${err?.message ?? err}`);
      return 0;
    }
  }
}

/** 展示行（updatedAt → 显示时区）；调试页后续阶段用。 */
export const formatUiContextUpdatedAt = (ctx) => formatUtcDateTime(ctx?.updatedAt);
