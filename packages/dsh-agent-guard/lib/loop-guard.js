/**
 * Loop Guard — AgentScope `GuardConfig.LoopGuardConfig`, `StreamingRepetitionDetector`,
 * `ModelOutputLoopGuardMiddleware`, and `ToolCallLoopGuardMiddleware` parity module.
 *
 * Pure ESM, Node 22, zero external dependencies.
 *
 * @module loop-guard
 */
import { createHash } from 'node:crypto';

export const DEFAULT_EXEMPT_TOOLS = 'browser_snapshot,*_status,get_*_status';

const MAX_RECENT_SENTENCES = 20;
const MIN_SENTENCE_LEN = 12;
const MAX_SENTENCE_BUFFER_LEN = 256;
const MAX_TOOL_HISTORY_SIZE = 12;

function boolFromEnv(env, key, dflt) {
  const raw = env?.[key];
  if (raw == null || String(raw).trim() === '') return dflt;
  const s = String(raw).trim().toLowerCase();
  if (s === 'true' || s === '1' || s === 'yes') return true;
  if (s === 'false' || s === '0' || s === 'no') return false;
  return dflt;
}

function intFromEnv(env, key, dflt) {
  const raw = env?.[key];
  if (raw == null || String(raw).trim() === '') return dflt;
  const n = Number(String(raw).trim());
  return Number.isInteger(n) ? n : dflt;
}

function strFromEnv(env, key, dflt) {
  const raw = env?.[key];
  if (raw == null || String(raw).trim() === '') return dflt;
  return String(raw).trim();
}

function parseExemptTools(raw) {
  if (Array.isArray(raw)) {
    return raw.map((s) => String(s ?? '').trim()).filter(Boolean);
  }
  if (raw == null) {
    return DEFAULT_EXEMPT_TOOLS.split(',').map((s) => s.trim()).filter(Boolean);
  }
  return String(raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Parse all 15 `AGENT_GUARD_LOOP_*` env vars with exact AgentScope defaults.
 *
 * @param {Record<string, string | undefined>} [env=process.env]
 */
export function parseLoopGuardConfig(env = process.env) {
  const hasExempt = env != null && Object.prototype.hasOwnProperty.call(env, 'AGENT_GUARD_LOOP_EXEMPT_TOOLS')
    && env.AGENT_GUARD_LOOP_EXEMPT_TOOLS !== undefined;
  return {
    enabled: boolFromEnv(env, 'AGENT_GUARD_LOOP_ENABLED', true),
    mode: strFromEnv(env, 'AGENT_GUARD_LOOP_MODE', 'enforce'),
    windowChars: intFromEnv(env, 'AGENT_GUARD_LOOP_WINDOW_CHARS', 2048),
    checkIntervalChars: intFromEnv(env, 'AGENT_GUARD_LOOP_CHECK_INTERVAL_CHARS', 24),
    minWindowChars: intFromEnv(env, 'AGENT_GUARD_LOOP_MIN_WINDOW_CHARS', 128),
    minSubstringLen: intFromEnv(env, 'AGENT_GUARD_LOOP_MIN_SUBSTRING_LEN', 16),
    maxSubstringLen: intFromEnv(env, 'AGENT_GUARD_LOOP_MAX_SUBSTRING_LEN', 128),
    substringRepeatThreshold: intFromEnv(env, 'AGENT_GUARD_LOOP_SUBSTRING_REPEAT_THRESHOLD', 3),
    sentenceRepeatThreshold: intFromEnv(env, 'AGENT_GUARD_LOOP_SENTENCE_REPEAT_THRESHOLD', 5),
    maxRepetitionRetries: intFromEnv(env, 'AGENT_GUARD_LOOP_MAX_REPETITION_RETRIES', 1),
    toolSameArgsConsecutiveLimit: intFromEnv(env, 'AGENT_GUARD_LOOP_TOOL_SAME_ARGS_CONSECUTIVE_LIMIT', 3),
    toolSameArgsTotalLimit: intFromEnv(env, 'AGENT_GUARD_LOOP_TOOL_SAME_ARGS_TOTAL_LIMIT', 4),
    toolConsecutiveErrorLimit: intFromEnv(env, 'AGENT_GUARD_LOOP_TOOL_CONSECUTIVE_ERROR_LIMIT', 3),
    maxToolLoopInterventions: intFromEnv(env, 'AGENT_GUARD_LOOP_MAX_TOOL_LOOP_INTERVENTIONS', 2),
    exemptTools: parseExemptTools(hasExempt ? env.AGENT_GUARD_LOOP_EXEMPT_TOOLS : DEFAULT_EXEMPT_TOOLS),
  };
}

/**
 * Resolve effective loop guard mode.
 * Maps AgentScope modes (`off`, `shadow`, `enforce`) and explicit action modes
 * (`warn`, `intervene`, `block`) onto `'off' | 'warn' | 'intervene' | 'block'`.
 *
 * @param {{ enabled?: boolean, mode?: string } | null | undefined} config
 * @returns {'off' | 'warn' | 'intervene' | 'block'}
 */
export function resolveLoopGuardMode(config) {
  if (!config?.enabled) return 'off';
  const raw = String(config.mode ?? '').trim().toLowerCase();
  if (raw === 'off' || raw === 'disabled' || raw === 'false') return 'off';
  if (raw === 'warn' || raw === 'shadow') return 'warn';
  if (raw === 'block') return 'block';
  if (raw === 'intervene' || raw === 'enforce') return 'intervene';
  return 'intervene';
}

function matchesGlob(text, pattern) {
  let t = 0;
  let p = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (t < text.length) {
    if (p < pattern.length && (pattern[p] === '?' || pattern[p] === text[t])) {
      t++;
      p++;
    } else if (p < pattern.length && pattern[p] === '*') {
      starIdx = p++;
      matchIdx = t;
    } else if (starIdx !== -1) {
      p = starIdx + 1;
      t = ++matchIdx;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === '*') {
    p++;
  }
  return p === pattern.length;
}

/**
 * Check whether a tool name matches any exempt glob pattern (case-insensitive).
 *
 * @param {string} toolName
 * @param {string | string[] | null | undefined} exemptSpec
 * @returns {boolean}
 */
export function isExemptTool(toolName, exemptSpec) {
  if (!toolName || String(toolName).trim() === '') return false;
  const patterns = Array.isArray(exemptSpec)
    ? exemptSpec
    : (typeof exemptSpec === 'string' && exemptSpec.trim() !== ''
      ? exemptSpec.split(',')
      : []);
  if (patterns.length === 0) return false;
  const lower = String(toolName).trim().toLowerCase();
  for (const raw of patterns) {
    const pat = String(raw ?? '').trim().toLowerCase();
    if (!pat) continue;
    if (matchesGlob(lower, pat)) return true;
  }
  return false;
}

function canonicalizeValue(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  const sorted = {};
  for (const key of Object.keys(value).sort()) {
    const v = value[key];
    if (v !== undefined) {
      sorted[key] = canonicalizeValue(v);
    }
  }
  return sorted;
}

/**
 * Compute a deterministic 24-hex-char SHA-256 fingerprint for a tool call,
 * canonicalizing object key order to match AgentScope's Jackson ORDER_MAP_ENTRIES_BY_KEYS.
 *
 * @param {string} toolName
 * @param {unknown} args
 * @returns {string}
 */
export function computeToolFingerprint(toolName, args) {
  const name = toolName == null ? '' : String(toolName);
  let argsPayload = '';
  if (args == null) {
    argsPayload = '';
  } else if (typeof args === 'string') {
    argsPayload = args.trim();
  } else {
    try {
      argsPayload = JSON.stringify(canonicalizeValue(args));
    } catch {
      argsPayload = String(args);
    }
  }
  const digest = createHash('sha256')
    .update(`${name}:${argsPayload}`, 'utf8')
    .digest();
  return digest.subarray(0, 12).toString('hex');
}

function isSentenceDelimiter(c) {
  return c === '\n' || c === '。' || c === '!' || c === '?' || c === '！' || c === '？' || c === ';' || c === '；';
}

function isWhitespace(c) {
  return /\s/.test(c);
}

function isLetterOrDigit(c) {
  return /[\p{L}\p{N}]/u.test(c);
}

function isStructuredDataLine(trimmed) {
  if (trimmed.length === 0) return true;
  const first = trimmed[0];
  if (first === '"' || first === '{' || first === '}' || first === '[' || first === ']' || first === '|') {
    return true;
  }
  if (trimmed.startsWith('- ') && trimmed.includes(': ')) {
    return true;
  }
  const colon = trimmed.indexOf(': ');
  if (colon > 0 && colon < 40) {
    let keyOk = true;
    for (let i = 0; i < colon; i++) {
      const k = trimmed[i];
      if (!isLetterOrDigit(k) && k !== '_' && k !== '-' && k !== '.') {
        keyOk = false;
        break;
      }
    }
    if (keyOk) return true;
  }
  return false;
}

function normalizeSentence(raw) {
  let out = '';
  let prevSpace = false;
  let prevDigit = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (isWhitespace(c)) {
      if (!prevSpace && out.length > 0) {
        out += ' ';
        prevSpace = true;
      }
      prevDigit = false;
    } else if (c >= '0' && c <= '9') {
      if (!prevDigit) {
        out += '#';
        prevDigit = true;
      }
      prevSpace = false;
    } else {
      out += c.toLowerCase();
      prevSpace = false;
      prevDigit = false;
    }
  }
  return out.endsWith(' ') ? out.slice(0, -1) : out;
}

function isLowEntropyDecoration(seq, start, len) {
  let meaningful = 0;
  for (let i = 0; i < len; i++) {
    const c = seq[start + i];
    if (
      !isWhitespace(c) &&
      c !== '-' && c !== '=' && c !== '|' && c !== '*' && c !== '`' &&
      c !== '#' && c !== '_' && c !== '.' && c !== ',' && c !== ':'
    ) {
      meaningful++;
    }
  }
  return meaningful * 10 < len * 4;
}

/**
 * Sliding-window trailing substring and normalized sentence repetition detector.
 * Direct port of AgentScope's `StreamingRepetitionDetector`.
 */
export class StreamingRepetitionDetector {
  constructor({
    windowChars = 2048,
    checkIntervalChars = 24,
    minWindowChars = 128,
    minSubstringLen = 16,
    maxSubstringLen = 128,
    substringRepeatThreshold = 3,
    sentenceRepeatThreshold = 5,
  } = {}) {
    this.windowChars = Math.max(256, windowChars);
    this.checkIntervalChars = Math.max(1, checkIntervalChars);
    this.minWindowChars = Math.max(48, minWindowChars);
    this.minSubstringLen = Math.max(8, minSubstringLen);
    this.maxSubstringLen = Math.max(this.minSubstringLen, maxSubstringLen);
    this.substringRepeatThreshold = Math.max(2, substringRepeatThreshold);
    this.sentenceRepeatThreshold = Math.max(3, sentenceRepeatThreshold);

    this.window = '';
    this.currentSentence = '';
    this.recentSentences = [];
    this.sentenceCounts = new Map();
    this.charsSinceLastCheck = 0;
    this.totalChars = 0;
    this.inCodeFence = false;
  }

  /**
   * Feed a streaming text chunk into the detector.
   *
   * @param {string} delta
   * @returns {{ kind: 'sentence_repeat' | 'trailing_substring', snippet: string, totalChars: number } | null}
   */
  feed(delta) {
    if (delta == null || delta === '') return null;
    const chunk = String(delta);
    this.window += chunk;
    this.totalChars += chunk.length;
    this.charsSinceLastCheck += chunk.length;

    if (this.window.length >= this.windowChars * 2) {
      this.window = this.window.slice(this.window.length - this.windowChars);
    }

    const sentenceHit = this._feedSentences(chunk);
    if (sentenceHit) return sentenceHit;

    if (this.window.length >= this.minWindowChars && this.charsSinceLastCheck >= this.checkIntervalChars) {
      this.charsSinceLastCheck = 0;
      const subHit = this._detectTrailingSubstringRepeat();
      if (subHit) return subHit;
    }

    return null;
  }

  _detectTrailingSubstringRepeat() {
    const end = this.window.length;
    const maxPossibleL = Math.min(this.maxSubstringLen, Math.floor(end / this.substringRepeatThreshold));
    if (maxPossibleL < this.minSubstringLen) return null;

    const lastChar = this.window[end - 1];
    for (let len = this.minSubstringLen; len <= maxPossibleL; len++) {
      if (this.window[end - 1 - len] !== lastChar) continue;
      if (this._matchesRepeatedTrailing(end, len)) {
        const start = end - len;
        if (!isLowEntropyDecoration(this.window, start, len)) {
          const snippet = this.window.slice(start, Math.min(end, start + 80));
          return { kind: 'trailing_substring', snippet, totalChars: this.totalChars };
        }
      }
    }
    return null;
  }

  _matchesRepeatedTrailing(end, len) {
    const baseStart = end - len;
    for (let rep = 1; rep < this.substringRepeatThreshold; rep++) {
      const compareStart = end - (rep + 1) * len;
      for (let i = 0; i < len; i++) {
        if (this.window[compareStart + i] !== this.window[baseStart + i]) {
          return false;
        }
      }
    }
    return true;
  }

  _feedSentences(delta) {
    for (let i = 0; i < delta.length; i++) {
      const c = delta[i];
      if (isSentenceDelimiter(c)) {
        const rawLine = this.currentSentence.trim();
        if (rawLine.startsWith('```')) {
          this.inCodeFence = !this.inCodeFence;
        } else if (
          !this.inCodeFence &&
          this.currentSentence.length >= MIN_SENTENCE_LEN &&
          !isStructuredDataLine(rawLine)
        ) {
          const normalized = normalizeSentence(this.currentSentence);
          if (
            normalized.length >= MIN_SENTENCE_LEN &&
            !isLowEntropyDecoration(normalized, 0, normalized.length)
          ) {
            const count = this._recordSentence(normalized);
            if (count >= this.sentenceRepeatThreshold) {
              const snippet = normalized.length > 80 ? normalized.slice(0, 80) : normalized;
              return { kind: 'sentence_repeat', snippet, totalChars: this.totalChars };
            }
          }
        }
        this.currentSentence = '';
      } else if (this.currentSentence.length < MAX_SENTENCE_BUFFER_LEN) {
        this.currentSentence += c;
      }
    }
    return null;
  }

  _recordSentence(normalized) {
    if (this.recentSentences.length >= MAX_RECENT_SENTENCES) {
      const evicted = this.recentSentences.shift();
      if (evicted !== undefined) {
        const prev = this.sentenceCounts.get(evicted) ?? 0;
        if (prev <= 1) {
          this.sentenceCounts.delete(evicted);
        } else {
          this.sentenceCounts.set(evicted, prev - 1);
        }
      }
    }
    this.recentSentences.push(normalized);
    const next = (this.sentenceCounts.get(normalized) ?? 0) + 1;
    this.sentenceCounts.set(normalized, next);
    return next;
  }
}

function buildTextRepetitionMessage(kind, snippet, action) {
  if (action === 'block') {
    return `[Guard] 检测到模型输出陷入重复循环（${kind}），已达到最大重试次数并中止本次输出。片段：${snippet}`;
  }
  if (action === 'warn') {
    return `[Guard][warn] 检测到模型输出重复（${kind}）。片段：${snippet}`;
  }
  return `[Guard] 检测到模型输出重复（${kind}），将触发重试纠偏。片段：${snippet}`;
}

function buildToolInterventionMessage(toolName, loopType, action) {
  if (action === 'block') {
    return `[Guard] 工具 ${toolName} 多次触发死循环拦截（${loopType}），已达到本轮最大纠偏次数。请立即停止重试该工具，直接基于已有上下文向用户给出当前结论或说明阻塞原因。`;
  }
  if (action === 'warn') {
    return `[Guard][warn] 检测到工具 ${toolName} 疑似陷入重复调用循环（${loopType}）。`;
  }
  return `[Guard] 检测到工具 ${toolName} 陷入重复调用循环（${loopType}），本次调用已被拦截。请检查已有结果、更换参数或改用其他工具；若信息已足够或遇到外部阻塞，请直接向用户说明情况并结束本轮。`;
}

const ALLOW_RESULT = Object.freeze({ action: 'allow', reason: null, message: null });

/**
 * Per-turn / per-session Loop Guard combining streaming text repetition detection
 * and tool-call loop detection (same-args consecutive/total, consecutive errors, ping-pong).
 */
export class LoopGuardSession {
  constructor(config = parseLoopGuardConfig()) {
    this.config = { ...parseLoopGuardConfig({}), ...config };
    this.mode = resolveLoopGuardMode(this.config);
    this._detector = this._createDetector();
    this.repetitionRetries = 0;

    this._recentFingerprints = [];
    this._totalFingerprintCounts = new Map();
    this._consecutiveErrorCounts = new Map();
    this._lastFingerprint = null;
    this._consecutiveSameCount = 0;
    this.toolLoopInterventions = 0;
  }

  _createDetector() {
    return new StreamingRepetitionDetector({
      windowChars: this.config.windowChars,
      checkIntervalChars: this.config.checkIntervalChars,
      minWindowChars: this.config.minWindowChars,
      minSubstringLen: this.config.minSubstringLen,
      maxSubstringLen: this.config.maxSubstringLen,
      substringRepeatThreshold: this.config.substringRepeatThreshold,
      sentenceRepeatThreshold: this.config.sentenceRepeatThreshold,
    });
  }

  /** Reset the streaming text sliding window (e.g. before a repetition retry attempt). */
  resetTextWindow() {
    this._detector = this._createDetector();
  }

  /**
   * Check a streaming text chunk for sliding-window substring or sentence repetition.
   *
   * @param {string} chunk
   * @returns {{ action: 'allow' | 'warn' | 'intervene' | 'block', reason: string | null, message: string | null }}
   */
  checkTextChunk(chunk) {
    if (this.mode === 'off') return { ...ALLOW_RESULT };
    const hit = this._detector.feed(chunk);
    if (!hit) return { ...ALLOW_RESULT };

    if (this.mode === 'warn') {
      return {
        action: 'warn',
        reason: hit.kind,
        message: buildTextRepetitionMessage(hit.kind, hit.snippet, 'warn'),
      };
    }

    if (this.mode === 'block') {
      return {
        action: 'block',
        reason: hit.kind,
        message: buildTextRepetitionMessage(hit.kind, hit.snippet, 'block'),
      };
    }

    // mode === 'intervene' (from 'enforce' or 'intervene')
    if (this.repetitionRetries < this.config.maxRepetitionRetries) {
      this.repetitionRetries++;
      return {
        action: 'intervene',
        reason: hit.kind,
        message: buildTextRepetitionMessage(hit.kind, hit.snippet, 'intervene'),
      };
    }

    return {
      action: 'block',
      reason: hit.kind,
      message: buildTextRepetitionMessage(hit.kind, hit.snippet, 'block'),
    };
  }

  /**
   * Check a tool call for consecutive same-args, total same-args, consecutive error loop,
   * or A-B-A-B-A-B ping-pong cycle.
   *
   * @param {string} toolName
   * @param {unknown} [args]
   * @returns {{ action: 'allow' | 'warn' | 'intervene' | 'block', reason: string | null, message: string | null }}
   */
  checkToolCall(toolName, args) {
    if (this.mode === 'off') return { ...ALLOW_RESULT };
    const name = toolName == null ? '' : String(toolName);
    const fingerprint = computeToolFingerprint(name, args);

    if (fingerprint === this._lastFingerprint) {
      this._consecutiveSameCount++;
    } else {
      this._lastFingerprint = fingerprint;
      this._consecutiveSameCount = 1;
    }

    const total = (this._totalFingerprintCounts.get(fingerprint) ?? 0) + 1;
    this._totalFingerprintCounts.set(fingerprint, total);

    if (this._recentFingerprints.length >= MAX_TOOL_HISTORY_SIZE) {
      this._recentFingerprints.shift();
    }
    this._recentFingerprints.push(fingerprint);

    const exempt = isExemptTool(name, this.config.exemptTools);
    let reason = null;
    if (!exempt && this._consecutiveSameCount >= this.config.toolSameArgsConsecutiveLimit) {
      reason = 'tool_same_args_consecutive';
    } else if (!exempt && total >= this.config.toolSameArgsTotalLimit) {
      reason = 'tool_same_args_total';
    } else if ((this._consecutiveErrorCounts.get(name) ?? 0) >= this.config.toolConsecutiveErrorLimit) {
      this._consecutiveErrorCounts.delete(name);
      reason = 'tool_error_loop';
    } else if (!exempt && this._isPingPongCycle()) {
      reason = 'tool_ping_pong';
    }

    if (!reason) return { ...ALLOW_RESULT };

    if (this.mode === 'warn') {
      return {
        action: 'warn',
        reason,
        message: buildToolInterventionMessage(name, reason, 'warn'),
      };
    }

    if (this.mode === 'block') {
      return {
        action: 'block',
        reason,
        message: buildToolInterventionMessage(name, reason, 'block'),
        stripTools: true,
        toolChoice: 'none',
      };
    }

    // mode === 'intervene' (from 'enforce' or 'intervene')
    const interventionCount = ++this.toolLoopInterventions;
    const hardStop = interventionCount > this.config.maxToolLoopInterventions;
    const action = hardStop ? 'block' : 'intervene';
    return {
      action,
      reason,
      message: buildToolInterventionMessage(name, reason, action),
      ...(hardStop ? { stripTools: true, toolChoice: 'none' } : {}),
    };
  }

  /**
   * Record the outcome of a tool call to track consecutive error limits per tool.
   *
   * @param {string} toolName
   * @param {boolean} isError
   * @returns {{ action: 'allow' | 'warn' | 'intervene' | 'block', reason: string | null, message: string | null }}
   */
  recordToolResult(toolName, isError) {
    if (!toolName || String(toolName).trim() === '') return { ...ALLOW_RESULT };
    const name = String(toolName);
    if (!isError) {
      this._consecutiveErrorCounts.delete(name);
      return { ...ALLOW_RESULT };
    }
    const count = (this._consecutiveErrorCounts.get(name) ?? 0) + 1;
    this._consecutiveErrorCounts.set(name, count);

    if (this.mode === 'off' || count < this.config.toolConsecutiveErrorLimit) {
      return { ...ALLOW_RESULT };
    }

    const reason = 'tool_error_loop';
    if (this.mode === 'warn') {
      return {
        action: 'warn',
        reason,
        message: buildToolInterventionMessage(name, reason, 'warn'),
      };
    }
    if (this.mode === 'block') {
      return {
        action: 'block',
        reason,
        message: buildToolInterventionMessage(name, reason, 'block'),
        stripTools: true,
        toolChoice: 'none',
      };
    }
    const hardStop = this.toolLoopInterventions >= this.config.maxToolLoopInterventions;
    const action = hardStop ? 'block' : 'intervene';
    return {
      action,
      reason,
      message: buildToolInterventionMessage(name, reason, action),
      ...(hardStop ? { stripTools: true, toolChoice: 'none' } : {}),
    };
  }

  _isPingPongCycle() {
    const n = this._recentFingerprints.length;
    if (n < 6) return false;
    const a = this._recentFingerprints[n - 6];
    const b = this._recentFingerprints[n - 5];
    if (a === b) return false;
    return (
      a === this._recentFingerprints[n - 4] &&
      b === this._recentFingerprints[n - 3] &&
      a === this._recentFingerprints[n - 2] &&
      b === this._recentFingerprints[n - 1]
    );
  }
}

/**
 * Factory helper creating a new `LoopGuardSession`.
 *
 * @param {ReturnType<typeof parseLoopGuardConfig>} [config]
 * @returns {LoopGuardSession}
 */
export function createLoopGuard(config = parseLoopGuardConfig()) {
  return new LoopGuardSession(config);
}

const DOMAIN_KNOWLEDGE_SECTION_RE = /^## Domain Knowledge\r?\n[\s\S]*?(?=\r?\n## |$)/m;
const DOMAIN_KNOWLEDGE_TOOL_PHRASE = 'with read_file, grep, or glob';

/**
 * Sanitize system prompt references to denied built-in filesystem tools
 * (AF `DeniedToolsMiddleware.sanitizeSystemPrompt` parity, commit eb00d69d).
 *
 * @param {string} prompt
 * @param {Iterable<string> | null | undefined} deniedTools
 * @returns {string}
 */
export function sanitizeDeniedToolsSystemPrompt(prompt, deniedTools) {
  if (!prompt || typeof prompt !== 'string') return prompt ?? '';
  const denied = new Set(Array.from(deniedTools ?? [], (s) => String(s ?? '').trim().toLowerCase()).filter(Boolean));
  const readDenied = denied.has('read_file');
  const grepDenied = denied.has('grep') || denied.has('grep_search');
  const globDenied = denied.has('glob') || denied.has('glob_files');
  if (!readDenied && !grepDenied && !globDenied) return prompt;

  const allowedTools = [];
  if (!readDenied) allowedTools.push('read_file');
  if (!grepDenied) allowedTools.push('grep');
  if (!globDenied) allowedTools.push('glob');

  return prompt.replace(DOMAIN_KNOWLEDGE_SECTION_RE, (section) => {
    if (!section.includes(DOMAIN_KNOWLEDGE_TOOL_PHRASE)) return section;
    if (allowedTools.length === 0) {
      return section.replace(DOMAIN_KNOWLEDGE_TOOL_PHRASE, 'using available tools');
    }
    const phrase = allowedTools.length === 1
      ? `with ${allowedTools[0]}`
      : `with ${allowedTools.slice(0, -1).join(', ')} or ${allowedTools[allowedTools.length - 1]}`;
    return section.replace(DOMAIN_KNOWLEDGE_TOOL_PHRASE, phrase);
  });
}
