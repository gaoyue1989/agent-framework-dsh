/**
 * Harness Runtime Configuration & Tool Result Eviction — AgentScope
 * `AgentManagerProperties.HarnessConfig` + `ToolResultEvictionConfig` parity module.
 *
 * Pure ESM, Node 22, zero external dependencies.
 *
 * @module harness-config
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const DEFAULT_TOOL_EVICTION_MAX_CHARS = 80000;
export const DEFAULT_TOOL_EVICTION_PREVIEW_CHARS = 2000;
export const EVICTED_OUTPUTS_DIRNAME = '.evicted-tool-outputs';

function boolFromEnv(env, key, dflt) {
  const raw = env?.[key];
  if (raw == null || String(raw).trim() === '') return dflt;
  const s = String(raw).trim().toLowerCase();
  if (s === 'true' || s === '1' || s === 'yes') return true;
  if (s === 'false' || s === '0' || s === 'no') return false;
  return dflt;
}

function intFromEnv(env, key, dflt, { min = Number.MIN_SAFE_INTEGER } = {}) {
  const raw = env?.[key];
  if (raw == null || String(raw).trim() === '') return dflt;
  const n = Number(String(raw).trim());
  return Number.isInteger(n) && n >= min ? n : dflt;
}

function strFromEnv(env, key, dflt = '') {
  const raw = env?.[key];
  if (raw == null) return dflt;
  return String(raw).trim();
}

/**
 * Parse all 17 harness/compaction/eviction/plan/skill-manage env vars (plus
 * `AGENT_HTTP_READ_TIMEOUT_SECONDS`) with exact AgentScope `application.yml` /
 * `HarnessConfig` defaults.
 *
 * @param {Record<string, string | undefined>} [env=process.env]
 */
export function parseHarnessConfig(env = process.env) {
  const maxChars = intFromEnv(env, 'AGENT_TOOL_EVICTION_MAX_CHARS', DEFAULT_TOOL_EVICTION_MAX_CHARS, { min: 1 });
  const rawPreviewChars = intFromEnv(
    env,
    'AGENT_TOOL_EVICTION_PREVIEW_CHARS',
    DEFAULT_TOOL_EVICTION_PREVIEW_CHARS,
    { min: 1 },
  );
  const previewChars = Math.min(rawPreviewChars, maxChars);

  return {
    react: {
      maxIters: intFromEnv(env, 'AGENT_REACT_MAX_ITERS', 20, { min: 1 }),
    },
    http: {
      connectTimeoutSeconds: intFromEnv(env, 'AGENT_HTTP_CONNECT_TIMEOUT_SECONDS', 30, { min: 1 }),
      readTimeoutSeconds: intFromEnv(env, 'AGENT_HTTP_READ_TIMEOUT_SECONDS', 180, { min: 1 }),
      writeTimeoutSeconds: intFromEnv(env, 'AGENT_HTTP_WRITE_TIMEOUT_SECONDS', 30, { min: 1 }),
    },
    compaction: {
      triggerMessages: intFromEnv(env, 'AGENT_COMPACTION_TRIGGER_MESSAGES', 30, { min: 0 }),
      triggerTokens: intFromEnv(env, 'AGENT_COMPACTION_TRIGGER_TOKENS', 80000, { min: 0 }),
      reservedTokens: intFromEnv(env, 'AGENT_COMPACTION_RESERVED_TOKENS', 20000, { min: 0 }),
      keepMessages: intFromEnv(env, 'AGENT_COMPACTION_KEEP_MESSAGES', 10, { min: 0 }),
      flushBeforeCompact: boolFromEnv(env, 'AGENT_COMPACTION_FLUSH_BEFORE_COMPACT', true),
      offloadBeforeCompact: boolFromEnv(env, 'AGENT_COMPACTION_OFFLOAD_BEFORE_COMPACT', true),
      softCapTokens: intFromEnv(env, 'AGENT_COMPACTION_SOFT_CAP_TOKENS', 240000, { min: 0 }),
      modelId: strFromEnv(env, 'AGENT_COMPACTION_MODEL_ID', ''),
      summaryPrompt: strFromEnv(env, 'AGENT_COMPACTION_SUMMARY_PROMPT', ''),
    },
    toolEviction: {
      enabled: boolFromEnv(env, 'AGENT_TOOL_EVICTION_ENABLED', true),
      maxChars,
      previewChars,
    },
    planMode: {
      enabled: boolFromEnv(env, 'AGENT_PLAN_MODE_ENABLED', true),
    },
    skillManage: {
      enabled: boolFromEnv(env, 'AGENT_SKILL_MANAGE_ENABLED', true),
    },
    webSearch: {
      enabled: boolFromEnv(env, 'AGENT_WEB_SEARCH_ENABLED', false),
    },
  };
}

function resolveToolEvictionConfig(config) {
  const src = config && typeof config === 'object'
    ? (config.toolEviction ?? config)
    : null;
  const enabled = typeof src?.enabled === 'boolean' ? src.enabled : true;
  const maxChars = Number.isInteger(src?.maxChars) && src.maxChars > 0
    ? src.maxChars
    : DEFAULT_TOOL_EVICTION_MAX_CHARS;
  const rawPreview = Number.isInteger(src?.previewChars) && src.previewChars > 0
    ? src.previewChars
    : DEFAULT_TOOL_EVICTION_PREVIEW_CHARS;
  const previewChars = Math.min(rawPreview, maxChars);
  return { enabled, maxChars, previewChars };
}

function sanitizeCallId(callId) {
  const raw = callId == null ? '' : String(callId).trim();
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '');
  if (!cleaned) {
    return `call_${randomBytes(6).toString('hex')}`;
  }
  return cleaned.slice(0, 120);
}

/**
 * Evict oversized tool output to disk (when `workspaceDir` is provided) and return
 * a truncated preview with a file-path hint matching AgentScope's `ToolResultEvictionConfig`.
 *
 * @param {string} text
 * @param {ReturnType<typeof parseHarnessConfig> | { enabled?: boolean, maxChars?: number, previewChars?: number }} [config]
 * @param {{ workspaceDir?: string, callId?: string }} [options]
 * @returns {{ evicted: boolean, text: string, filePath: string | null, originalChars: number, previewChars: number }}
 */
export function evictToolOutput(text, config = parseHarnessConfig(), { workspaceDir, callId } = {}) {
  const fullText = text == null ? '' : String(text);
  const eviction = resolveToolEvictionConfig(config);

  if (!eviction.enabled || fullText.length <= eviction.maxChars) {
    return {
      evicted: false,
      text: fullText,
      filePath: null,
      originalChars: fullText.length,
      previewChars: fullText.length,
    };
  }

  const preview = fullText.slice(0, eviction.previewChars);
  let filePath = null;

  if (typeof workspaceDir === 'string' && workspaceDir.trim() !== '') {
    const outDir = join(workspaceDir.trim(), EVICTED_OUTPUTS_DIRNAME);
    mkdirSync(outDir, { recursive: true });
    const fileName = `${sanitizeCallId(callId)}.txt`;
    filePath = join(outDir, fileName);
    writeFileSync(filePath, fullText, 'utf8');
  }

  const hint = filePath
    ? `\n\n... [Tool output truncated: ${fullText.length} chars exceeds limit of ${eviction.maxChars} chars. Full output saved to ${filePath}. Use read_file to inspect the complete content.]`
    : `\n\n... [Tool output truncated: ${fullText.length} chars exceeds limit of ${eviction.maxChars} chars (showing first ${eviction.previewChars} chars).]`;

  return {
    evicted: true,
    text: `${preview}${hint}`,
    filePath,
    originalChars: fullText.length,
    previewChars: eviction.previewChars,
  };
}
