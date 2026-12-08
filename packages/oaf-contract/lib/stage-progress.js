/**
 * 阶段进度（AF StageProgressParser + StageProgressTracker 的逐条对位，纯函数 / 无 IO）：
 * 模型按提示词规范在正文里输出 `<stage>…</stage>` / `<summary>…</summary>` 标签，对外把它剥成
 * `stage_progress` / `turn_progress_summary` 合成帧，正文只留干净文本；没有标签的迭代按工具种类
 * 给兜底阶段文案；history 读取时对已存文本做同一套解析。
 *
 * 字符口径跟 Java：`\s` 只认 ASCII 空白，trim 只削 ≤ U+0020。
 *
 * @module stage-progress
 */

export const STAGE_OPEN = '<stage>';
export const STAGE_CLOSE = '</stage>';
export const SUMMARY_OPEN = '<summary>';
export const SUMMARY_CLOSE = '</summary>';
/** 标签内容的最大长度（字符）：超长的不当标签处理，原样留在正文里。 */
export const MAX_TAG_CONTENT_LEN = 160;
/** 阶段 / 小结单行上限（超出以 … 结尾）。 */
export const MAX_STAGE_LEN = 60;

const javaTrim = (s) => s.replace(/^[\x00-\x20]+/, '').replace(/[\x00-\x20]+$/, '');

/** StageProgressParser.normalizeLine：空白压缩为单空格、去首尾空白、超长截断。 */
export function normalizeLine(raw) {
  if (raw == null) return '';
  const collapsed = javaTrim(String(raw).replace(/[ \t\n\x0B\f\r]+/g, ' '));
  return collapsed.length > MAX_STAGE_LEN ? `${collapsed.slice(0, MAX_STAGE_LEN)}…` : collapsed;
}

function matchesDetailsOpen(lower, idx) {
  if (!lower.startsWith('<details', idx)) return false;
  const next = idx + 8;
  if (next >= lower.length) return false;
  const ch = lower[next];
  return ch === '>' || /[ \t\n\x0B\f\r]/.test(ch);
}

/**
 * 解析一段完整文本（StageProgressParser.parse）：剥标签、收集阶段与小结。
 * 代码围栏（``` / ~~~）内的内容原样保留；`<details>` 内不识别 summary。
 * @param {string} text
 * @returns {{ cleanText: string, stages: string[], turnSummary: string|null }}
 */
export function parseStageContent(text) {
  if (text == null || text === '') return { cleanText: '', stages: [], turnSummary: null };
  if (!text.includes('<')) return { cleanText: text, stages: [], turnSummary: null };
  const len = text.length;
  const lower = text.toLowerCase();
  const stages = [];
  let summary = null;
  const clean = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let detailsDepth = 0;
  let atLineStart = true;
  let i = 0;
  while (i < len) {
    if (atLineStart) {
      let ws = i;
      while (ws < len && (text[ws] === ' ' || text[ws] === '\t')) ws += 1;
      if (ws < len && (text[ws] === '`' || text[ws] === '~')) {
        const ch = text[ws];
        let run = 0;
        while (ws + run < len && text[ws + run] === ch) run += 1;
        if (run >= 3) {
          if (!inFence) {
            inFence = true;
            fenceChar = ch;
            fenceLen = run;
          } else if (ch === fenceChar && run >= fenceLen) {
            inFence = false;
            fenceChar = '';
            fenceLen = 0;
          }
          const lineEnd = text.indexOf('\n', ws + run);
          const copyEnd = lineEnd >= 0 ? lineEnd + 1 : len;
          clean.push(text.slice(i, copyEnd));
          i = copyEnd;
          atLineStart = true;
          continue;
        }
      }
    }
    const c = text[i];
    if (inFence) {
      clean.push(c);
      atLineStart = c === '\n';
      i += 1;
      continue;
    }
    if (c === '<') {
      if (matchesDetailsOpen(lower, i)) {
        const gt = text.indexOf('>', i);
        if (gt > i) {
          detailsDepth += 1;
          clean.push(text.slice(i, gt + 1));
          i = gt + 1;
          atLineStart = false;
          continue;
        }
      } else if (lower.startsWith('</details>', i)) {
        if (detailsDepth > 0) detailsDepth -= 1;
        clean.push(text.slice(i, i + 10));
        i += 10;
        atLineStart = false;
        continue;
      }
      let tagName = null;
      let openLen = 0;
      if (lower.startsWith(STAGE_OPEN, i)) {
        tagName = 'stage';
        openLen = STAGE_OPEN.length;
      } else if (detailsDepth === 0 && lower.startsWith(SUMMARY_OPEN, i)) {
        tagName = 'summary';
        openLen = SUMMARY_OPEN.length;
      }
      if (tagName != null) {
        const closeTag = tagName === 'stage' ? STAGE_CLOSE : SUMMARY_CLOSE;
        const contentStart = i + openLen;
        const searchLimit = Math.min(len, contentStart + MAX_TAG_CONTENT_LEN + closeTag.length);
        const closeIdx = lower.indexOf(closeTag, contentStart);
        if (closeIdx >= 0 && closeIdx - contentStart <= MAX_TAG_CONTENT_LEN && closeIdx + closeTag.length <= searchLimit) {
          const value = normalizeLine(text.slice(contentStart, closeIdx));
          if (value !== '') {
            if (tagName === 'stage') {
              if (stages.length === 0 || stages[stages.length - 1] !== value) stages.push(value);
            } else summary = value;
          }
          i = closeIdx + closeTag.length;
          while (i < len && (text[i] === '\r' || text[i] === '\n')) i += 1;
          atLineStart = true;
          continue;
        }
      }
    }
    clean.push(c);
    atLineStart = c === '\n';
    i += 1;
  }
  if (stages.length === 0 && summary == null) return { cleanText: text, stages: [], turnSummary: null };
  return { cleanText: clean.join('').replace(/^[\r\n]+/, ''), stages: [...stages], turnSummary: summary };
}

/**
 * 一次模型调用只有工具调用、没有阶段标签时的兜底阶段文案（按工具种类；MCP 优先按 server 名）。
 * @param {string[]} toolNames 本次调用涉及的工具名（帧面全名）
 * @returns {string} 空串 = 无工具
 */
export function fallbackStageForTools(toolNames) {
  if (toolNames == null || toolNames.length === 0) return '';
  let hasRead = false;
  let hasWrite = false;
  let hasExec = false;
  let hasWeb = false;
  let hasMemory = false;
  let hasSubagent = false;
  const mcpServers = [];
  for (const raw of toolNames) {
    if (raw == null || raw.trim() === '') continue;
    if (raw.startsWith('mcp__')) {
      const second = raw.indexOf('__', 5);
      if (second > 5) {
        const server = raw.slice(5, second);
        if (!mcpServers.includes(server)) mcpServers.push(server);
        continue;
      }
    }
    const name = raw.includes('__') ? raw.slice(raw.lastIndexOf('__') + 2) : raw;
    switch (name) {
      case 'read_file':
      case 'list_files':
      case 'glob_files':
      case 'grep_files': hasRead = true; break;
      case 'write_file':
      case 'edit_file': hasWrite = true; break;
      case 'execute': hasExec = true; break;
      case 'web_search':
      case 'web_fetch': hasWeb = true; break;
      case 'memory_search':
      case 'memory_get':
      case 'memory_save':
      case 'session_search': hasMemory = true; break;
      case 'agent_spawn':
      case 'agent_send':
      case 'wait_async_results': hasSubagent = true; break;
      default: break;
    }
  }
  if (mcpServers.length > 0) return normalizeLine(`正在调用 ${mcpServers.join('、')} 处理请求`);
  if (hasSubagent) return '正在协同子智能体处理任务';
  if (hasWrite && hasExec) return '正在修改文件并运行验证命令';
  if (hasWrite) return '正在更新工作区文件内容';
  if (hasExec) return '正在执行命令并检查结果';
  if (hasRead && hasWeb) return '正在检索资料并核对本地文件';
  if (hasRead) return '正在查阅并分析相关文件';
  if (hasWeb) return '正在检索外部信息';
  if (hasMemory) return '正在检索历史上下文与记忆';
  return '正在执行相关工具操作';
}

function toCompletedPhrase(phrase) {
  const s = normalizeLine(phrase);
  if (s.startsWith('正在为你')) return `已为你${s.slice(4)}`;
  if (s.startsWith('正在')) return `已${s.slice(2)}`;
  if (s.startsWith('已')) return s;
  return `已完成${s}`;
}

/** 模型没给 `<summary>` 时的兜底小结：取最后一个阶段改成完成态；多个阶段前缀「已完成 N 个阶段：」。 */
export function fallbackTurnSummary(stages) {
  if (stages == null || stages.length === 0) return '';
  const last = toCompletedPhrase(stages[stages.length - 1]);
  if (stages.length === 1) return normalizeLine(last);
  return normalizeLine(`已完成 ${stages.length} 个阶段：${last}`);
}

function endsWithDetailsOpen(pLower) {
  const lt = pLower.lastIndexOf('<');
  if (lt < 0 || !pLower.endsWith('>')) return false;
  const tag = pLower.slice(lt);
  if (!tag.startsWith('<details')) return false;
  return tag.length === 9 || /[ \t\n\x0B\f\r]/.test(tag[8]);
}

/** 可能是标签开头的尾部前缀长度（留在 pending 里等后续分片）。 */
function trailingPrefixLength(pLower) {
  const lt = pLower.lastIndexOf('<');
  if (lt >= 0 && pLower.indexOf('>', lt) < 0) {
    const tail = pLower.slice(lt);
    if (tail.length <= 256 && tail.startsWith('<details') && tail.length > 8 && /[ \t\n\x0B\f\r]/.test(tail[8])) return tail.length;
  }
  const maxCheck = Math.min(pLower.length, 10);
  for (let len = maxCheck; len >= 1; len -= 1) {
    const suffix = pLower.slice(pLower.length - len);
    if (STAGE_OPEN.startsWith(suffix) || SUMMARY_OPEN.startsWith(suffix) || '<details'.startsWith(suffix) || '</details>'.startsWith(suffix)) return len;
  }
  return 0;
}

/**
 * 流式剥离器（StageProgressTracker.consumeText）：逐片喂文本，返回该片对用户可见的部分；
 * 标签闭合时把阶段 / 小结排进 queue（调用方取走成帧）。跨分片的半截标签留在 pending 里。
 */
export class StageTracker {
  constructor() {
    this.pending = '';
    this.tagBuffer = '';
    this.linePrefix = '';
    this.stages = [];
    this.iterTools = [];
    /** 待成帧的进度事件：{ kind: 'stage'|'summary', text, stageIndex?, stageCount? } */
    this.queue = [];
    this.activeTag = null;
    this.activeOpenLiteral = null;
    this.stripLeadingNewlines = false;
    this.stageEmittedInIter = false;
    this.summaryEmitted = false;
    this.inFence = false;
    this.fenceChar = '';
    this.fenceLen = 0;
    this.atLineStart = true;
    this.detailsDepth = 0;
  }

  /** 新的一次模型调用开始（MODEL_CALL_START）。 */
  beginIteration() {
    this.stageEmittedInIter = false;
    this.iterTools = [];
  }

  /** 登记本次调用里出现的工具（TOOL_CALL_START）。 */
  addTool(name) {
    if (name != null && String(name).trim() !== '') this.iterTools.push(String(name));
  }

  /** 模型调用结束：本迭代有工具调用却没有任何阶段 → 兜底阶段。返回是否补发。 */
  endIteration() {
    if (this.iterTools.length > 0 && !this.stageEmittedInIter) {
      const fallback = fallbackStageForTools(this.iterTools);
      if (this.emitStage(fallback)) {
        this.iterTools = [];
        return true;
      }
    }
    this.iterTools = [];
    return false;
  }

  /** turn 收尾：没有小结且有阶段时补兜底小结。 */
  endTurn() {
    if (!this.summaryEmitted && this.stages.length > 0) {
      this.emitSummary(fallbackTurnSummary(this.stages));
    }
  }

  /** 取走并清空待成帧的进度事件。 */
  takeEvents() {
    const out = this.queue;
    this.queue = [];
    return out;
  }

  appendVisible(out, text) {
    if (text == null || text === '') return out;
    if (this.stripLeadingNewlines) {
      let start = 0;
      while (start < text.length && (text[start] === '\r' || text[start] === '\n')) start += 1;
      if (start === text.length) return out;
      this.stripLeadingNewlines = false;
      return out + text.slice(start);
    }
    return out + text;
  }

  trackFenceChar(ch) {
    if (ch === '\n') {
      const line = this.linePrefix.trimStart();
      if (line.length >= 3 && (line[0] === '`' || line[0] === '~')) {
        const fc = line[0];
        let run = 0;
        while (run < line.length && line[run] === fc) run += 1;
        if (run >= 3) {
          if (!this.inFence) {
            this.inFence = true;
            this.fenceChar = fc;
            this.fenceLen = run;
          } else if (fc === this.fenceChar && run >= this.fenceLen) {
            this.inFence = false;
            this.fenceChar = '';
            this.fenceLen = 0;
          }
        }
      }
      this.linePrefix = '';
      this.atLineStart = true;
      return;
    }
    if (this.atLineStart || this.linePrefix.length < 16) {
      this.linePrefix += ch;
      if (ch !== ' ' && ch !== '\t') this.atLineStart = false;
    }
  }

  /**
   * 喂一片文本增量，返回对用户可见的部分（可能为空串：整片都是标签或半截标签前缀）。
   * @param {string} chunk
   * @returns {string}
   */
  consumeText(chunk) {
    let out = '';
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];
      if (this.activeTag == null) {
        this.trackFenceChar(ch);
        if (this.inFence) {
          if (this.pending.length > 0) {
            out = this.appendVisible(out, this.pending);
            this.pending = '';
          }
          out = this.appendVisible(out, ch);
          continue;
        }
        this.pending += ch;
        const p = this.pending;
        const pLower = p.toLowerCase();
        if (endsWithDetailsOpen(pLower)) {
          this.detailsDepth += 1;
          out = this.appendVisible(out, p);
          this.pending = '';
        } else if (pLower.endsWith('</details>')) {
          if (this.detailsDepth > 0) this.detailsDepth -= 1;
          out = this.appendVisible(out, p);
          this.pending = '';
        } else if (pLower.endsWith(STAGE_OPEN)) {
          out = this.appendVisible(out, p.slice(0, p.length - STAGE_OPEN.length));
          this.activeOpenLiteral = p.slice(p.length - STAGE_OPEN.length);
          this.pending = '';
          this.activeTag = 'stage';
          this.tagBuffer = '';
        } else if (this.detailsDepth === 0 && pLower.endsWith(SUMMARY_OPEN)) {
          out = this.appendVisible(out, p.slice(0, p.length - SUMMARY_OPEN.length));
          this.activeOpenLiteral = p.slice(p.length - SUMMARY_OPEN.length);
          this.pending = '';
          this.activeTag = 'summary';
          this.tagBuffer = '';
        } else {
          const keep = trailingPrefixLength(pLower);
          if (p.length > keep) {
            out = this.appendVisible(out, p.slice(0, p.length - keep));
            this.pending = p.slice(p.length - keep);
          }
        }
      } else {
        this.tagBuffer += ch;
        const closeTag = this.activeTag === 'stage' ? STAGE_CLOSE : SUMMARY_CLOSE;
        const content = this.tagBuffer;
        if (content.toLowerCase().endsWith(closeTag)) {
          const inner = content.slice(0, content.length - closeTag.length);
          if (inner.length <= MAX_TAG_CONTENT_LEN) {
            if (this.activeTag === 'stage') this.emitStage(inner);
            else this.emitSummary(inner);
            this.stripLeadingNewlines = true;
          } else {
            out = this.appendVisible(out, this.openTag() + content);
          }
          this.activeTag = null;
          this.activeOpenLiteral = null;
          this.tagBuffer = '';
        } else if (this.tagBuffer.length >= MAX_TAG_CONTENT_LEN + closeTag.length) {
          // 迟迟等不到闭合标签：不当标签处理，原样吐回正文
          out = this.appendVisible(out, this.openTag() + content);
          this.activeTag = null;
          this.activeOpenLiteral = null;
          this.tagBuffer = '';
        }
      }
    }
    return out;
  }

  /** 模型调用 / 文本块结束时：半截标签与未判定前缀都按正文吐出。 */
  flushPending() {
    let out = '';
    if (this.activeTag != null) {
      out = this.appendVisible(out, this.openTag() + this.tagBuffer);
      this.activeTag = null;
      this.activeOpenLiteral = null;
      this.tagBuffer = '';
    }
    if (this.pending.length > 0) {
      out = this.appendVisible(out, this.pending);
      this.pending = '';
    }
    return out;
  }

  openTag() {
    if (this.activeOpenLiteral != null) return this.activeOpenLiteral;
    return this.activeTag === 'stage' ? STAGE_OPEN : SUMMARY_OPEN;
  }

  /** 登记一个阶段（已归一化后为空则忽略）；与上一阶段相同不重复登记。返回是否产生了帧事件。 */
  emitStage(rawText) {
    const normalized = normalizeLine(rawText);
    if (normalized === '') return false;
    this.stageEmittedInIter = true;
    if (this.stages.length > 0 && this.stages[this.stages.length - 1] === normalized) return false;
    this.stages.push(normalized);
    this.queue.push({ kind: 'stage', text: normalized, stageIndex: this.stages.length });
    return true;
  }

  emitSummary(rawSummary) {
    const normalized = normalizeLine(rawSummary);
    if (normalized === '') return false;
    this.summaryEmitted = true;
    this.queue.push({ kind: 'summary', text: normalized, stageCount: this.stages.length });
    return true;
  }
}
