/**
 * @oaf/dsh-agent-guard — Reusable dsh Cordis plugin providing:
 * 1. Loop Guard (identical calls, ping-pong, consecutive errors, text repetition, hard-stop stripTools + tool_choice='none')
 * 2. Per-turn tool whitelist / denied-tools guard via `ctx.tools.guard`
 * 3. Missing-Tool Guard (`MissingToolGuard` + `JevMissingToolJudgeClient`)
 * 4. Standard Cordis lifecycle (`tools/post-execute`, `llm/stream`, `ctx.agentGuard`)
 *
 * Designed with zero OAF-server coupling so it can be upstreamed directly as `@deepseek-ai/dsh-agent-guard`.
 *
 * @module @oaf/dsh-agent-guard
 */
import { Service } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import {
  createLoopGuard,
  parseLoopGuardConfig,
  sanitizeDeniedToolsSystemPrompt,
} from './loop-guard.js';

export * from './loop-guard.js';
export * from './missing-tool-guard.js';
export * from './guard-judge-client.js';

export const name = 'agent-guard';

export class AgentGuardService extends Service {
  static inject = {
    tools: { required: false },
  };

  static Config = z.object({
    enabled: z.boolean().default(true),
  });

  constructor(ctx, config = {}) {
    super(ctx, 'agentGuard');
    this.config = config;
    this.loopGuardConfig = parseLoopGuardConfig(process.env);
    /** @type {Map<string, { loopGuard: ReturnType<typeof createLoopGuard>, deniedTools: Set<string>, hardStopped: boolean, lastVerdict: object | null }>} */
    this.sessions = new Map();
  }

  async [Service.init]() {
    if (this.config.enabled === false) return;
    const disposers = [];

    const tools = this.ctx.tools ?? this.ctx.get?.('tools');
    if (tools && typeof tools.guard === 'function') {
      disposers.push(tools.guard((exec) => this.onToolGuard(exec)));
    }

    if (typeof this.ctx.on === 'function') {
      disposers.push(this.ctx.on('tools/post-execute', async (exec, result, next) => {
        const decision = await next();
        this.onToolPostExecute(exec, result);
        return decision;
      }));
    }

    this.ctx.effect(() => () => {
      for (const dispose of disposers) {
        try { dispose?.(); } catch { /* ignore */ }
      }
      this.sessions.clear();
    });
  }

  /**
   * Attach or reset guard state for a session turn.
   * @param {string} sessionId
   * @param {{ loopGuard?: ReturnType<typeof createLoopGuard>, loopGuardConfig?: object, deniedTools?: Iterable<string> }} [opts]
   */
  attachSession(sessionId, opts = {}) {
    const sid = String(sessionId ?? '');
    const loopGuard = opts.loopGuard ?? createLoopGuard(opts.loopGuardConfig ?? this.loopGuardConfig);
    const state = {
      loopGuard,
      deniedTools: new Set(opts.deniedTools ?? []),
      hardStopped: false,
      lastVerdict: null,
    };
    this.sessions.set(sid, state);
    return state;
  }

  /** Remove session state on turn completion or session disposal. */
  detachSession(sessionId) {
    this.sessions.delete(String(sessionId ?? ''));
  }

  /** Inspect current guard state for a session. */
  getSessionState(sessionId) {
    return this.sessions.get(String(sessionId ?? '')) ?? null;
  }

  /** Whether a session has triggered a Loop Guard hard-stop (stripTools + tool_choice='none'). */
  isHardStopped(sessionId) {
    return Boolean(this.sessions.get(String(sessionId ?? ''))?.hardStopped);
  }

  /** Record a tool call against the session's Loop Guard and return its verdict. */
  checkToolCall(sessionId, toolName, args) {
    const state = this.sessions.get(String(sessionId ?? ''));
    if (!state?.loopGuard) return { action: 'allow' };
    const verdict = state.loopGuard.checkToolCall(toolName, args);
    state.lastVerdict = verdict;
    if (verdict.action === 'block' || verdict.stripTools) {
      state.hardStopped = true;
    }
    if (verdict.action !== 'allow') {
      this.ctx?.emit?.('agent-guard/verdict', { sessionId: String(sessionId), phase: 'pre-execute', toolName, verdict });
    }
    return verdict;
  }

  /** Record a tool execution outcome against the session's Loop Guard. */
  recordToolResult(sessionId, toolName, isError) {
    const state = this.sessions.get(String(sessionId ?? ''));
    if (!state?.loopGuard) return { action: 'allow' };
    const verdict = state.loopGuard.recordToolResult(toolName, Boolean(isError));
    state.lastVerdict = verdict;
    if (verdict.action === 'block' || verdict.stripTools) {
      state.hardStopped = true;
    }
    if (verdict.action !== 'allow') {
      this.ctx?.emit?.('agent-guard/verdict', { sessionId: String(sessionId), phase: 'post-execute', toolName, verdict });
    }
    return verdict;
  }

  /**
   * Apply hard-stop and denied-tool prompt sanitization to an outgoing LLM request payload.
   * Safe no-op when the session is not hard-stopped and has no denied tools.
   */
  applyToLlmRequest(sessionId, { systemText, tools }) {
    const state = this.sessions.get(String(sessionId ?? ''));
    if (!state) return { systemText, tools, toolChoice: undefined };
    let nextSystem = systemText;
    if (state.deniedTools.size > 0 && typeof nextSystem === 'string') {
      nextSystem = sanitizeDeniedToolsSystemPrompt(nextSystem, state.deniedTools);
    }
    if (state.hardStopped) {
      return { systemText: nextSystem, tools: [], toolChoice: 'none' };
    }
    return { systemText: nextSystem, tools, toolChoice: undefined };
  }

  onToolGuard(exec) {
    const sid = exec?.agent ? String(exec.agent.id) : '';
    if (!sid) return undefined;
    const state = this.sessions.get(sid);
    if (!state) return undefined;
    const toolName = String(exec.name ?? '');
    if (state.hardStopped) {
      return 'Loop guard hard-stopped further tool calls for this turn. Provide your final answer directly.';
    }
    if (state.deniedTools.has(toolName)) {
      return `Tool denied for this turn: ${toolName}`;
    }
    const verdict = this.checkToolCall(sid, toolName, exec.input ?? exec.arguments);
    if (verdict.action === 'intervene' || verdict.action === 'block') {
      return verdict.message;
    }
    return undefined;
  }

  onToolPostExecute(exec, result) {
    const sid = exec?.agent ? String(exec.agent.id) : '';
    if (!sid || !exec?.name) return;
    if (!this.sessions.has(sid)) return;
    this.recordToolResult(sid, String(exec.name), Boolean(result?.isError));
  }
}

export function apply(ctx, config) {
  new AgentGuardService(ctx, config ?? {});
}

export default AgentGuardService;
