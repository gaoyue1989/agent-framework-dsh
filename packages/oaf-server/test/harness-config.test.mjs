import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import {
  EVICTED_OUTPUTS_DIRNAME,
  evictToolOutput,
  parseHarnessConfig,
} from '../lib/harness-config.js';

test('parseHarnessConfig: defaults match all 17 AgentScope harness/compaction/eviction/plan/skill-manage env vars', () => {
  const cfg = parseHarnessConfig({});
  assert.equal(cfg.react.maxIters, 20);
  assert.equal(cfg.http.connectTimeoutSeconds, 30);
  assert.equal(cfg.http.readTimeoutSeconds, 180);
  assert.equal(cfg.http.writeTimeoutSeconds, 30);

  assert.equal(cfg.compaction.triggerMessages, 30);
  assert.equal(cfg.compaction.triggerTokens, 80000);
  assert.equal(cfg.compaction.reservedTokens, 20000);
  assert.equal(cfg.compaction.keepMessages, 10);
  assert.equal(cfg.compaction.flushBeforeCompact, true);
  assert.equal(cfg.compaction.offloadBeforeCompact, true);
  assert.equal(cfg.compaction.softCapTokens, 240000);
  assert.equal(cfg.compaction.modelId, '');
  assert.equal(cfg.compaction.summaryPrompt, '');

  assert.equal(cfg.toolEviction.enabled, true);
  assert.equal(cfg.toolEviction.maxChars, 80000);
  assert.equal(cfg.toolEviction.previewChars, 2000);

  assert.equal(cfg.planMode.enabled, true);
  assert.equal(cfg.skillManage.enabled, true);
});

test('parseHarnessConfig: overrides all env vars, preserves explicit zeros, and clamps previewChars <= maxChars', () => {
  const cfg = parseHarnessConfig({
    AGENT_REACT_MAX_ITERS: '35',
    AGENT_HTTP_CONNECT_TIMEOUT_SECONDS: '15',
    AGENT_HTTP_READ_TIMEOUT_SECONDS: '240',
    AGENT_HTTP_WRITE_TIMEOUT_SECONDS: '45',
    AGENT_COMPACTION_TRIGGER_MESSAGES: '0',
    AGENT_COMPACTION_TRIGGER_TOKENS: '0',
    AGENT_COMPACTION_RESERVED_TOKENS: '16000',
    AGENT_COMPACTION_KEEP_MESSAGES: '6',
    AGENT_COMPACTION_FLUSH_BEFORE_COMPACT: 'false',
    AGENT_COMPACTION_OFFLOAD_BEFORE_COMPACT: '0',
    AGENT_COMPACTION_SOFT_CAP_TOKENS: '120000',
    AGENT_COMPACTION_MODEL_ID: 'deepseek-chat',
    AGENT_COMPACTION_SUMMARY_PROMPT: 'Summarize concisely.',
    AGENT_TOOL_EVICTION_ENABLED: 'false',
    AGENT_TOOL_EVICTION_MAX_CHARS: '1000',
    AGENT_TOOL_EVICTION_PREVIEW_CHARS: '5000',
    AGENT_PLAN_MODE_ENABLED: 'no',
    AGENT_SKILL_MANAGE_ENABLED: 'false',
  });

  assert.equal(cfg.react.maxIters, 35);
  assert.equal(cfg.http.connectTimeoutSeconds, 15);
  assert.equal(cfg.http.readTimeoutSeconds, 240);
  assert.equal(cfg.http.writeTimeoutSeconds, 45);

  assert.equal(cfg.compaction.triggerMessages, 0);
  assert.equal(cfg.compaction.triggerTokens, 0);
  assert.equal(cfg.compaction.reservedTokens, 16000);
  assert.equal(cfg.compaction.keepMessages, 6);
  assert.equal(cfg.compaction.flushBeforeCompact, false);
  assert.equal(cfg.compaction.offloadBeforeCompact, false);
  assert.equal(cfg.compaction.softCapTokens, 120000);
  assert.equal(cfg.compaction.modelId, 'deepseek-chat');
  assert.equal(cfg.compaction.summaryPrompt, 'Summarize concisely.');

  assert.equal(cfg.toolEviction.enabled, false);
  assert.equal(cfg.toolEviction.maxChars, 1000);
  assert.equal(cfg.toolEviction.previewChars, 1000); // clamped to maxChars

  assert.equal(cfg.planMode.enabled, false);
  assert.equal(cfg.skillManage.enabled, false);
});

test('parseHarnessConfig: falls back to defaults for invalid or non-positive values', () => {
  const cfg = parseHarnessConfig({
    AGENT_REACT_MAX_ITERS: '0',
    AGENT_HTTP_CONNECT_TIMEOUT_SECONDS: '-5',
    AGENT_COMPACTION_TRIGGER_TOKENS: 'abc',
    AGENT_TOOL_EVICTION_MAX_CHARS: '0',
    AGENT_TOOL_EVICTION_PREVIEW_CHARS: '-10',
  });
  assert.equal(cfg.react.maxIters, 20);
  assert.equal(cfg.http.connectTimeoutSeconds, 30);
  assert.equal(cfg.compaction.triggerTokens, 80000);
  assert.equal(cfg.toolEviction.maxChars, 80000);
  assert.equal(cfg.toolEviction.previewChars, 2000);
});

test('evictToolOutput: passes through when disabled or within maxChars', () => {
  const cfg = parseHarnessConfig({
    AGENT_TOOL_EVICTION_ENABLED: 'true',
    AGENT_TOOL_EVICTION_MAX_CHARS: '100',
    AGENT_TOOL_EVICTION_PREVIEW_CHARS: '20',
  });
  const shortText = 'a'.repeat(100);
  const res1 = evictToolOutput(shortText, cfg);
  assert.equal(res1.evicted, false);
  assert.equal(res1.text, shortText);
  assert.equal(res1.filePath, null);
  assert.equal(res1.originalChars, 100);

  const disabledCfg = parseHarnessConfig({
    AGENT_TOOL_EVICTION_ENABLED: 'false',
    AGENT_TOOL_EVICTION_MAX_CHARS: '10',
    AGENT_TOOL_EVICTION_PREVIEW_CHARS: '5',
  });
  const longText = 'b'.repeat(200);
  const res2 = evictToolOutput(longText, disabledCfg);
  assert.equal(res2.evicted, false);
  assert.equal(res2.text, longText);
  assert.equal(res2.filePath, null);
});

test('evictToolOutput: writes full output to workspaceDir and returns preview with file path hint', () => {
  const tmpWorkspace = mkdtempSync(join(tmpdir(), 'oaf-evict-test-'));
  try {
    const cfg = parseHarnessConfig({
      AGENT_TOOL_EVICTION_ENABLED: 'true',
      AGENT_TOOL_EVICTION_MAX_CHARS: '100',
      AGENT_TOOL_EVICTION_PREVIEW_CHARS: '25',
    });
    const fullText = 'PREFIX_0123456789_PAYLOAD_' + 'X'.repeat(250);
    const res = evictToolOutput(fullText, cfg, {
      workspaceDir: tmpWorkspace,
      callId: 'call_abc-123',
    });

    assert.equal(res.evicted, true);
    assert.equal(res.originalChars, fullText.length);
    assert.equal(res.previewChars, 25);
    assert.equal(res.filePath, join(tmpWorkspace, EVICTED_OUTPUTS_DIRNAME, 'call_abc-123.txt'));
    assert.equal(readFileSync(res.filePath, 'utf8'), fullText);
    assert.ok(res.text.startsWith(fullText.slice(0, 25)));
    assert.ok(res.text.includes(res.filePath));
    assert.ok(res.text.includes('read_file'));
  } finally {
    rmSync(tmpWorkspace, { recursive: true, force: true });
  }
});

test('evictToolOutput: sanitizes callId against path traversal and handles missing workspaceDir', () => {
  const tmpWorkspace = mkdtempSync(join(tmpdir(), 'oaf-evict-safe-'));
  try {
    const evictionOnly = { enabled: true, maxChars: 50, previewChars: 15 };
    const fullText = '0123456789ABCDEF'.repeat(10);

    const safeRes = evictToolOutput(fullText, evictionOnly, {
      workspaceDir: tmpWorkspace,
      callId: '../../etc/passwd',
    });
    assert.equal(safeRes.evicted, true);
    assert.equal(dirname(safeRes.filePath), join(tmpWorkspace, EVICTED_OUTPUTS_DIRNAME));
    assert.equal(readFileSync(safeRes.filePath, 'utf8'), fullText);

    const noWsRes = evictToolOutput(fullText, evictionOnly, { callId: 'no-ws' });
    assert.equal(noWsRes.evicted, true);
    assert.equal(noWsRes.filePath, null);
    assert.ok(noWsRes.text.startsWith(fullText.slice(0, 15)));
    assert.ok(noWsRes.text.includes('Tool output truncated'));
    assert.ok(!noWsRes.text.includes('Full output saved to'));
  } finally {
    rmSync(tmpWorkspace, { recursive: true, force: true });
  }
});
