/**
 * Unit tests for model-catalog systemLlmFromEnv AgentScope parity defaults & LLM_TIMEOUT fallback.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { systemLlmFromEnv } from '../lib/model-catalog.js';

test('systemLlmFromEnv: defaults match AgentScope application.yml (temperature=0.3, maxTokens=16384, timeout=120)', () => {
  const cfg = systemLlmFromEnv({});
  assert.equal(cfg.temperature, 0.3);
  assert.equal(cfg.maxTokens, 16384);
  assert.equal(cfg.timeout, 120);
  assert.equal(cfg.provider, 'openai');
});

test('systemLlmFromEnv: LLM_TIMEOUT takes precedence over LLM_TIMEOUT_SECONDS with fallback', () => {
  const fromPrimary = systemLlmFromEnv({ LLM_TIMEOUT: '45', LLM_TIMEOUT_SECONDS: '90' });
  assert.equal(fromPrimary.timeout, 45);

  const fromFallback = systemLlmFromEnv({ LLM_TIMEOUT: '   ', LLM_TIMEOUT_SECONDS: '90' });
  assert.equal(fromFallback.timeout, 90);

  const fromSecondsOnly = systemLlmFromEnv({ LLM_TIMEOUT_SECONDS: '75' });
  assert.equal(fromSecondsOnly.timeout, 75);

  const zeroTemp = systemLlmFromEnv({ LLM_TEMPERATURE: '0', LLM_MAX_TOKENS: '8192' });
  assert.equal(zeroTemp.temperature, 0);
  assert.equal(zeroTemp.maxTokens, 8192);
});
