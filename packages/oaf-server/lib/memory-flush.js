/**
 * 记忆抽取（AF 所用 SDK 的 MemoryFlushMiddleware + MemoryFlushManager 的对位，纯函数 + 可注入的落盘）：
 * turn 结束后按会话节流（默认 10 分钟）向模型发一次辅助调用，把对话窗口里的新事实写进当天的
 * 记忆流水 memory/YYYY-MM-DD.md（追加写）；MEMORY.md 是只读的长期记忆上下文。
 *
 * 提示词与对话窗口的文本形态取自钉版 AF 的模型侧录制（e2e/af/golden/llm-wire-raw.json 的抽取调用）。
 *
 * @module @oaf/oaf-server/memory-flush
 */
import { mkdirSync, readFileSync, appendFileSync } from 'node:fs';
import path from 'node:path';
import { localDate, toInstantString } from '@oaf/oaf-contract/time';
import { DIRECT_RETURN_PLACEHOLDER } from './model-wire.js';

/** SDK MemoryFlushManager.DEFAULT_FLUSH_PROMPT（逐字）。 */
export const DEFAULT_FLUSH_PROMPT = "You are a memory extraction assistant. Analyze the conversation below and extract important facts, decisions, preferences, and contextual information that should be remembered for future conversations.\n\nOutput ONLY the extracted memories as a markdown bullet list. Each item should be a concise, self-contained fact. Include dates, names, and specifics when available.\n\nIf there is nothing worth remembering, respond with exactly: NO_REPLY\n\nGuidelines:\n- Extract user preferences, personal information, project decisions\n- Capture important technical decisions and their rationale\n- Note any commitments, deadlines, or action items\n- Record relationship context (who works on what, team structure)\n- Ignore routine greetings, tool invocations, and ephemeral status updates\n\nIMPORTANT — write target and append-only rules:\n- You are writing to TODAY'S daily memory ledger (memory/YYYY-MM-DD.md), NOT to MEMORY.md. The daily ledger is append-only — your output will be appended after the entries already shown below.\n- MEMORY.md is the curated long-term memory and is shown ONLY as read-only context. Do NOT restate facts already covered by MEMORY.md or by today's earlier entries; a separate consolidation step periodically merges new daily entries into MEMORY.md.\n- Keep each bullet point independent and self-contained so entries can be searched individually.";

/** 抽取模型回这个（或空白）= 没有值得记的内容。 */
export const NO_REPLY = 'NO_REPLY';

/** 节流间隔（AF AGENT_MEMORY_FLUSH_THROTTLE_MINUTES，缺省 10 分钟）。 */
export function flushMinGapMinutes(env = process.env) {
  const n = Number(String(env.AGENT_MEMORY_FLUSH_THROTTLE_MINUTES ?? '').trim());
  return Number.isFinite(n) && n > 0 ? n : 10;
}

/**
 * 会话消息 → 抽取提示里的对话窗口（MemoryFlushManager.serializeMessages）：
 * `[USER]: 文本` / `[ASSISTANT]: 文本[换行][tool_call: 名(紧凑 JSON 参数)]…` / `[TOOL]: [tool_result: 名] 输出`，
 * 逐条换行，末尾不带换行。
 * @param {Array<{ role: 'user'|'assistant'|'tool', text?: string, calls?: Array<{ name: string, arguments: string }>,
 *   name?: string, output?: string }>} items
 */
export function serializeConversation(items) {
  const lines = [];
  for (const item of items ?? []) {
    if (item.role === 'user') {
      lines.push(`[USER]: ${item.text ?? ''}`);
    } else if (item.role === 'assistant') {
      // 一条助手消息一行：文本在前，工具调用逐个换行接在后面（不再重复 [ASSISTANT] 前缀）
      const parts = [];
      if (item.text && item.text.trim() !== '') parts.push(item.text);
      for (const call of item.calls ?? []) {
        let args = call.arguments ?? '';
        try { args = JSON.stringify(JSON.parse(args)); } catch { /* 非法 JSON 原样保留 */ }
        parts.push(`[tool_call: ${call.name}(${args})]`);
      }
      if (parts.length > 0) lines.push(`[ASSISTANT]: ${parts.join('\n')}`);
    } else if (item.role === 'tool') {
      lines.push(`[TOOL]: [tool_result: ${item.name ?? ''}] ${item.output ?? ''}`);
    }
  }
  return lines.join('\n');
}

/**
 * 抽取调用的用户消息：已有的 MEMORY.md 与当天流水作为「已覆盖」上下文放前面（非空才带），后接固定指令与对话窗口。
 * @param {{ memoryMd?: string|null, ledger?: string|null, conversation: string }} p
 */
export function buildFlushInput({ memoryMd = null, ledger = null, conversation }) {
  let head = '';
  if (memoryMd && memoryMd.trim() !== '') head += `MEMORY.md (read-only curated long-term memory — do NOT restate):\n${memoryMd}\n\n`;
  if (ledger && ledger.trim() !== '') head += `Today's daily ledger so far (your output will be appended after):\n${ledger}\n\n`;
  return `${head}Extract NEW memories from this conversation window (skip anything already covered above):\n\n${conversation}`;
}

/** 模型输出是否表示「没有新内容」。 */
export function isNoReply(text) {
  const t = String(text ?? '').trim();
  return t === '' || t === NO_REPLY;
}

/** 写进当天流水的条目（MemoryFlushManager.writeMemoryFiles：`\n## Memory Flush — <时间>\n<内容>\n`）。 */
export function flushEntry(content, date = new Date()) {
  // 模型原文不裁剪：`\n## Memory Flush — %s\n%s\n`，%s = Instant.now().toString()
  return `\n## Memory Flush — ${toInstantString(date)}\n${String(content ?? '')}\n`;
}

/** 当天流水文件路径（用户记忆目录下的 memory/YYYY-MM-DD.md，日期取本地日）。 */
export function ledgerPath(memoryDir, date = new Date()) {
  return path.join(memoryDir, 'memory', `${localDate(date)}.md`);
}

/** 读文本文件（不存在 / 读失败回 null）。 */
export function readTextOrNull(file) {
  try { return readFileSync(file, 'utf8'); } catch { return null; }
}

/** 追加写当天流水（目录不存在则建）。 */
export function appendLedger(memoryDir, content, date = new Date()) {
  const file = ledgerPath(memoryDir, date);
  mkdirSync(path.dirname(file), { recursive: true });
  appendFileSync(file, flushEntry(content, date), 'utf8');
  return file;
}

/**
 * 节流（SDK FlushTrigger.throttled + PeriodicGate，键 `memory-flush:USER:<键>`）：同一会话 minGap
 * （AGENT_MEMORY_FLUSH_THROTTLE_MINUTES，缺省 10 分钟）内只放行一次。键是会话键——AF 的 /threads/chat 经
 * Channel 网关后 SDK 的 ctx.userId 即前端会话键（钉版实例的 coordination/periodic 行与录制件均如此）：
 * 同一用户的不同会话首轮各抽取一次，同会话的下一轮不再抽取。
 */
/**
 * 会话事件 → 抽取窗口的转录（SDK 把 agent 记忆里的消息交给 flushMemories：用户 / 助手 / 工具结果按序）。
 * 用户消息取文本块（多块以换行拼接）；助手消息取文本 + 工具调用；工具结果按 callId 回查工具名。
 * dsh 的运行时上下文快照（`Current runtime context…`）不是用户说的话，不入转录。
 * 结果直返（SDK returnDirect）在记忆里的形态：那笔工具结果是占位文案，整批原文另成一条助手消息跟在
 * 批内最后一个结果之后——按 directReturns 留痕（与服务器共用同一张表，引用实时更新）改写。
 * @param {{ cleanAssistantText?: (text: string) => string, directReturns?: Map<string, {blocks: object[], lastCallId: string}> | null }} [options]
 *   cleanAssistantText 助手文本清洗（阶段进度开时剥 <stage>/<summary>）；directReturns 本会话的直返留痕
 */
export function createTranscript({ cleanAssistantText = null, directReturns = null } = {}) {
  const items = [];
  const names = new Map();
  const blocksOf = (list) => (Array.isArray(list) ? list : []);
  const textOf = (blocks) => blocksOf(blocks)
    .filter((b) => b?.type === 'text' && typeof b.text === 'string' && b.text !== '')
    .map((b) => b.text).join('\n');
  return {
    items,
    push(event) {
      const d = event?.data ?? {};
      if (event?.type === 'user/message') {
        const text = textOf(d.content);
        if (text === '' || text.startsWith('Current runtime context')) return;
        items.push({ role: 'user', text });
      } else if (event.type === 'assistant/message') {
        const blocks = blocksOf(d.message?.content);
        const calls = blocks.filter((b) => b?.type === 'tool-call').map((b) => ({
          id: b.id,
          name: b.name ?? names.get(b.id) ?? '',
          arguments: typeof b.arguments === 'string' ? b.arguments : JSON.stringify(b.arguments ?? ''),
        }));
        for (const call of calls) if (call.name) names.set(call.id, call.name);
        const raw = textOf(blocks);
        items.push({ role: 'assistant', text: cleanAssistantText ? cleanAssistantText(raw) : raw, calls });
      } else if (event.type === 'tool/call') {
        // 块里没带名字时由 tool/call 事件补登，并回填到已入转录的那条助手消息
        if (!d.name) return;
        names.set(d.callId, d.name);
        for (let i = items.length - 1; i >= 0; i -= 1) {
          const item = items[i];
          if (item.role !== 'assistant') continue;
          for (const call of item.calls) if (call.id === d.callId && !call.name) call.name = d.name;
          break;
        }
      } else if (event.type === 'tool/result') {
        const callId = d.message?.toolCallId;
        const name = names.get(callId) ?? '';
        const direct = directReturns?.get(callId);
        if (direct) {
          items.push({ role: 'tool', name, output: DIRECT_RETURN_PLACEHOLDER });
          if (direct.lastCallId === callId) {
            items.push({ role: 'assistant', text: textOf(direct.blocks), calls: [] });
          }
          return;
        }
        items.push({ role: 'tool', name, output: textOf(d.message?.content) });
      }
    },
  };
}

export class MemoryFlushThrottle {
  constructor() { this.last = new Map(); }

  /** 到点则登记本次并返回 true。 */
  tryClaim(key, now = Date.now(), minGapMs = flushMinGapMinutes() * 60_000) {
    const prev = this.last.get(key);
    if (prev !== undefined && now - prev < minGapMs) return false;
    this.last.set(key, now);
    return true;
  }
}
