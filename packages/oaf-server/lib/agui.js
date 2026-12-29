/**
 * AG-UI 协议编解码、续传渲染与 resume 翻译层
 * （对齐 AF `AguiEventCodec`、`AguiTailRenderer`、`AguiRunController` 钉版基线 a98771a3）。
 *
 * 架构要点：
 * - 单一事件流（Redis Stream `sess:{sid}:events`）同时存 native `p` 与 AG-UI `pa`（JSON 数组）；
 *   实时流与 `/agui/threads/{sid}/events` 续传共用同一套 `pa` 字节与 `seq` 空间，天然零漂移。
 * - `permission_ask` 不直接产 AG-UI 帧，而是登记到 codec 的 pendingInterrupts，由 `AGENT_END`
 *   产出的唯一 `RUN_FINISHED.outcome.interrupts` 统一携带（避免双终态违反协议）。
 *
 * @module @oaf/oaf-server/agui
 */
import { randomUUID } from 'node:crypto';

const newMessageId = () => randomUUID().replaceAll('-', '');

const TRUTHY = new Set(['true', '1', 'yes', 'on']);
const FALSY = new Set(['false', '0', 'no', 'off']);

/**
 * AGENT_AGUI_ENABLED 开关（AF 7737a6b7 起缺省开启；显式 false/0/no/off 关闭并返回 404）。
 */
export function isAguiEnabled(env = process.env) {
  const raw = env?.AGENT_AGUI_ENABLED;
  if (raw == null || String(raw).trim() === '') return true;
  const s = String(raw).trim().toLowerCase();
  if (FALSY.has(s)) return false;
  return TRUTHY.has(s);
}

/**
 * AGENT_DEBUG_AGUI_ENABLED 开关（AF 92d9052a / application.yml 缺省关闭）。
 */
export function isDebugAguiEnabled(env = process.env) {
  const raw = env?.AGENT_DEBUG_AGUI_ENABLED;
  if (raw == null || String(raw).trim() === '') return false;
  return TRUTHY.has(String(raw).trim().toLowerCase());
}

/** 构造 RUN_ERROR 帧。 */
export function runErrorFrame(threadId, runId, message, code = 'PLATFORM_ERROR') {
  return {
    type: 'RUN_ERROR',
    threadId,
    runId,
    message: message != null && String(message).trim() !== '' ? String(message) : 'stream_error',
    code: code != null && String(code).trim() !== '' ? String(code) : 'PLATFORM_ERROR',
  };
}

/** 构造 CUSTOM 帧。 */
export function customFrame(threadId, runId, name, value) {
  return {
    type: 'CUSTOM',
    threadId,
    runId,
    name,
    value: value ?? null,
  };
}

/** 构造 RUN_STARTED 帧。 */
export function runStartedFrame(threadId, runId) {
  return { type: 'RUN_STARTED', threadId, runId };
}

/** 构造 RUN_FINISHED 帧。 */
export function runFinishedFrame(threadId, runId, interrupts = null) {
  const frame = { type: 'RUN_FINISHED', threadId, runId };
  if (Array.isArray(interrupts) && interrupts.length > 0) {
    frame.outcome = { type: 'interrupt', interrupts };
  }
  return frame;
}

/**
 * 创建单次 run 的 AG-UI 编码状态机（AF `AguiEventCodec` + `AguiStreamContext` 对位）。
 * 将平台 native 帧转为 0..n 条 AG-UI 协议事件；返回 null 表示该事件无对应 AG-UI 帧。
 */
export function createAguiCodec(threadId, runId) {
  let textMessageId = null;
  let thinkingOpen = false;
  const pendingInterrupts = [];
  const toolResultBuffers = new Map();

  function closeTextIfOpen(out) {
    if (textMessageId != null) {
      out.push({ type: 'TEXT_MESSAGE_END', threadId, runId, messageId: textMessageId });
      textMessageId = null;
    }
  }

  function closeThinkingIfOpen(out) {
    if (thinkingOpen) {
      out.push({ type: 'THINKING_TEXT_MESSAGE_END', threadId, runId });
      out.push({ type: 'THINKING_END', threadId, runId });
      thinkingOpen = false;
    }
  }

  return {
    threadId,
    runId,
    encode(frame) {
      if (!frame || typeof frame !== 'object') return null;
      const out = [];
      switch (frame.type) {
        case 'AGENT_START':
          return [runStartedFrame(threadId, runId)];

        case 'TEXT_BLOCK_START':
          // 官方 SDK TextBlockEventConverter：空 START 延迟发帧，首个 DELTA 才成对产出 START+CONTENT
          return null;

        case 'TEXT_BLOCK_DELTA': {
          const delta = frame.delta != null ? String(frame.delta) : '';
          if (delta === '') return null;
          closeThinkingIfOpen(out);
          if (textMessageId == null) {
            textMessageId = newMessageId();
            out.push({ type: 'TEXT_MESSAGE_START', threadId, runId, messageId: textMessageId, role: 'assistant' });
          }
          out.push({ type: 'TEXT_MESSAGE_CONTENT', threadId, runId, messageId: textMessageId, delta });
          return out;
        }

        case 'TEXT_BLOCK_END':
          closeTextIfOpen(out);
          return out.length > 0 ? out : null;

        case 'THINKING_BLOCK_START':
          return null;

        case 'THINKING_BLOCK_DELTA': {
          const delta = frame.delta != null ? String(frame.delta) : '';
          if (delta === '') return null;
          if (!thinkingOpen) {
            thinkingOpen = true;
            out.push({ type: 'THINKING_START', threadId, runId });
            out.push({ type: 'THINKING_TEXT_MESSAGE_START', threadId, runId });
          }
          out.push({ type: 'THINKING_TEXT_MESSAGE_CONTENT', threadId, runId, delta });
          return out;
        }

        case 'THINKING_BLOCK_END':
          closeThinkingIfOpen(out);
          return out.length > 0 ? out : null;

        case 'TOOL_CALL_START': {
          closeThinkingIfOpen(out);
          closeTextIfOpen(out);
          out.push({
            type: 'TOOL_CALL_START',
            threadId,
            runId,
            toolCallId: String(frame.toolCallId ?? ''),
            toolCallName: String(frame.toolName ?? 'tool'),
          });
          if (frame.ui && typeof frame.ui === 'object' && frame.ui.resourceUri) {
            out.push(customFrame(threadId, runId, 'mcp_app_ui', {
              type: 'mcp_app_ui',
              toolCallId: frame.toolCallId,
              toolName: frame.toolName,
              server: frame.ui.server,
              resourceUri: frame.ui.resourceUri,
            }));
          }
          return out;
        }

        case 'TOOL_CALL_DELTA':
          return [{
            type: 'TOOL_CALL_ARGS',
            threadId,
            runId,
            toolCallId: String(frame.toolCallId ?? ''),
            delta: String(frame.delta ?? ''),
          }];

        case 'TOOL_CALL_END':
          return [{
            type: 'TOOL_CALL_END',
            threadId,
            runId,
            toolCallId: String(frame.toolCallId ?? ''),
          }];

        case 'TOOL_RESULT_START':
          if (frame.toolCallId != null) toolResultBuffers.set(String(frame.toolCallId), '');
          return null;

        case 'TOOL_RESULT_TEXT_DELTA':
          if (frame.toolCallId != null) {
            const id = String(frame.toolCallId);
            toolResultBuffers.set(id, (toolResultBuffers.get(id) ?? '') + String(frame.delta ?? ''));
          }
          return null;

        case 'TOOL_RESULT_END': {
          const id = String(frame.toolCallId ?? '');
          const content = toolResultBuffers.get(id) ?? '';
          toolResultBuffers.delete(id);
          return [{
            type: 'TOOL_CALL_RESULT',
            threadId,
            runId,
            messageId: newMessageId(),
            toolCallId: id,
            content,
            role: 'tool',
          }];
        }

        case 'permission_ask': {
          // AG3 契约：interrupt 不单独出帧，登记到 context，由 AGENT_END 的 RUN_FINISHED 统一携带
          const calls = Array.isArray(frame.tool_calls) ? frame.tool_calls : [];
          const replyId = String(frame.reply_id ?? frame.replyId ?? runId);
          for (const tc of calls) {
            const toolCallId = String(tc?.tool_call_id ?? '');
            const toolName = String(tc?.name ?? 'tool');
            pendingInterrupts.push({
              id: `${runId}:${toolCallId}`,
              reason: 'tool_call',
              message: `等待人工审批：${toolName}`,
              toolCallId,
              responseSchema: {
                properties: { approved: { type: 'boolean' } },
                required: ['approved'],
              },
              expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
              metadata: {
                'agentscope.interruptKind': 'permission_confirm',
                toolName,
                toolInput: tc?.input && typeof tc.input === 'object' ? tc.input : {},
                replyId,
              },
            });
          }
          return null;
        }

        case 'AGENT_END': {
          closeThinkingIfOpen(out);
          closeTextIfOpen(out);
          const interrupts = pendingInterrupts.splice(0, pendingInterrupts.length);
          out.push(runFinishedFrame(threadId, runId, interrupts));
          return out;
        }

        case 'error':
          return [runErrorFrame(threadId, runId, frame.error ?? frame.message ?? 'stream_error', 'PLATFORM_ERROR')];

        case 'cancelled':
          return [customFrame(threadId, runId, 'platform.control', {
            kind: 'cancelled',
            reason: frame.reason ?? 'user_stopped',
          })];

        case 'tool_call_summary':
        case 'tool_result_preview':
        case 'stage_progress':
        case 'turn_progress_summary':
        case 'file_ready':
        case 'sandbox_rebuilt':
          return [customFrame(threadId, runId, frame.type, frame)];

        default:
          // MODEL_CALL_START / MODEL_CALL_END / AGENT_RESULT / REQUEST_STOP / USER_CONFIRM_RESULT 等无直接映射
          return null;
      }
    },
  };
}

/** 提取 messages[] 中最后一条 role=user 的纯文本（支持 string 与 text 块数组）。 */
export function extractLatestUserText(messages) {
  if (!Array.isArray(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m || String(m.role ?? '').toLowerCase() !== 'user') continue;
    const c = m.content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) {
      let text = '';
      for (const b of c) {
        if (b && typeof b === 'object' && String(b.type) === 'text' && b.text != null) {
          text += String(b.text);
        }
      }
      return text;
    }
    return c == null ? null : String(c);
  }
  return null;
}

/**
 * 翻译 AG-UI `resume[]` 为平台 confirm results（AF `AguiRunController.translateResumes` 对位）。
 * 严格布尔判定：仅 `status === 'resolved'`（不区分大小写）且 `payload.approved === true` 为批准。
 */
export function translateResumes(resumes) {
  if (!Array.isArray(resumes) || resumes.length === 0) {
    throw new Error('resume array is required');
  }
  const results = [];
  for (const r of resumes) {
    if (!r || typeof r.interruptId !== 'string' || r.interruptId.trim() === '') {
      throw new Error('resume.interruptId is required');
    }
    const interruptId = r.interruptId;
    const sep = interruptId.lastIndexOf(':');
    if (sep <= 0 || sep === interruptId.length - 1) {
      throw new Error(`resume.interruptId must be '<runId>:<toolCallId>': ${interruptId}`);
    }
    const toolCallId = interruptId.slice(sep + 1);
    const payload = r.payload && typeof r.payload === 'object' ? r.payload : null;
    const approved = String(r.status ?? '').toLowerCase() === 'resolved' && payload?.approved === true;
    const acceptRule = payload?.acceptRule === true;
    results.push({
      tool_call_id: toolCallId,
      confirmed: approved,
      accept_rule: acceptRule,
    });
  }
  return results;
}

/** 拆 pa JSON 数组为对象数组；解析失败返回空数组（外层降级处理）。 */
export function splitAguiArray(pa) {
  if (typeof pa !== 'string' || pa.trim() === '') return [];
  try {
    const parsed = JSON.parse(pa);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseJsonOrString(raw) {
  if (raw == null) return null;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/**
 * AG-UI 续传/实时渲染器（AF `AguiTailRenderer` 对位）：
 * - `aguiPayload` 存在：拆 JSON 数组逐帧下发（同 seq 共享游标）
 * - `aguiPayload` 缺失（native-only 行）：降级为 `CUSTOM(platform.native_event, <p 原文>)`
 * - `done`：空数组（RUN_FINISHED 已是数据事件，不补双终态）
 * - `interrupted`：`CUSTOM(platform.control, { kind: 'interrupted', reason: 'turn_interrupted' })`
 * - `error`：`RUN_ERROR`
 */
export function createAguiTailRenderer(threadId, runId = '') {
  return {
    render(envelopedEvent) {
      const rid = runId || envelopedEvent.replyId || '';
      if (envelopedEvent.aguiPayload) {
        const list = splitAguiArray(envelopedEvent.aguiPayload);
        if (list.length > 0) return list;
      }
      return [customFrame(threadId, rid, 'platform.native_event', parseJsonOrString(envelopedEvent.payload))];
    },
    doneFrames() {
      return [];
    },
    interruptedFrames() {
      return [customFrame(threadId, runId, 'platform.control', { kind: 'interrupted', reason: 'turn_interrupted' })];
    },
    errorFrames(error) {
      return [runErrorFrame(threadId, runId, error, 'PLATFORM_TURN_ERROR')];
    },
  };
}

/** 从 forwardedProps 或顶层回退读取字符串字段。 */
export function resolveForwardedString(forwardedProps, key, fallback) {
  if (forwardedProps && typeof forwardedProps === 'object' && Object.prototype.hasOwnProperty.call(forwardedProps, key)) {
    const v = forwardedProps[key];
    return v == null ? null : String(v);
  }
  return fallback ?? null;
}

/** 从 forwardedProps 或顶层回退读取字符串列表字段。 */
export function resolveForwardedList(forwardedProps, key, fallback) {
  if (forwardedProps && typeof forwardedProps === 'object' && Object.prototype.hasOwnProperty.call(forwardedProps, key)) {
    const v = forwardedProps[key];
    if (v == null) return null;
    if (Array.isArray(v)) return v.filter((x) => x != null).map(String);
  }
  return Array.isArray(fallback) ? fallback.filter((x) => x != null).map(String) : null;
}

/**
 * 解析 AG-UI 的 tools 字段（AF AguiRunController.resolveTools 92d9052a）：
 * - forwardedProps 显式包含 tools 时，按字符串白名单解析（允许 [] 清空业务工具，null 表示不限）；
 * - 否则回退顶层 body.tools：空数组 [] 或包含客户端 Tool schema 对象（非字符串元素）均视为
 *   AG-UI 协议字段而非服务端白名单，返回 null（不限制）；
 * - 仅当顶层 body.tools 为非空纯字符串数组时作为工具白名单。
 */
export function resolveAguiTools(forwardedProps, fallbackTools) {
  if (forwardedProps && typeof forwardedProps === 'object' && Object.prototype.hasOwnProperty.call(forwardedProps, 'tools')) {
    return resolveForwardedList(forwardedProps, 'tools', null);
  }
  if (!Array.isArray(fallbackTools) || fallbackTools.length === 0) return null;
  if (!fallbackTools.every((item) => typeof item === 'string')) return null;
  return fallbackTools;
}
