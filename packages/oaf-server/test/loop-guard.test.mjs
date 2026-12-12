import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_EXEMPT_TOOLS,
  LoopGuardSession,
  StreamingRepetitionDetector,
  computeToolFingerprint,
  createLoopGuard,
  isExemptTool,
  parseLoopGuardConfig,
  resolveLoopGuardMode,
} from '../lib/loop-guard.js';

test('parseLoopGuardConfig: defaults match all 15 AgentScope AGENT_GUARD_LOOP_* values', () => {
  const cfg = parseLoopGuardConfig({});
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.mode, 'enforce');
  assert.equal(cfg.windowChars, 2048);
  assert.equal(cfg.checkIntervalChars, 24);
  assert.equal(cfg.minWindowChars, 128);
  assert.equal(cfg.minSubstringLen, 16);
  assert.equal(cfg.maxSubstringLen, 128);
  assert.equal(cfg.substringRepeatThreshold, 3);
  assert.equal(cfg.sentenceRepeatThreshold, 5);
  assert.equal(cfg.maxRepetitionRetries, 1);
  assert.equal(cfg.toolSameArgsConsecutiveLimit, 3);
  assert.equal(cfg.toolSameArgsTotalLimit, 4);
  assert.equal(cfg.toolConsecutiveErrorLimit, 3);
  assert.equal(cfg.maxToolLoopInterventions, 2);
  assert.deepEqual(cfg.exemptTools, ['browser_snapshot', '*_status', 'get_*_status']);
  assert.equal(DEFAULT_EXEMPT_TOOLS, 'browser_snapshot,*_status,get_*_status');
});

test('parseLoopGuardConfig: overrides all 15 env vars and handles empty/invalid inputs', () => {
  const cfg = parseLoopGuardConfig({
    AGENT_GUARD_LOOP_ENABLED: 'false',
    AGENT_GUARD_LOOP_MODE: 'warn',
    AGENT_GUARD_LOOP_WINDOW_CHARS: '4096',
    AGENT_GUARD_LOOP_CHECK_INTERVAL_CHARS: '32',
    AGENT_GUARD_LOOP_MIN_WINDOW_CHARS: '256',
    AGENT_GUARD_LOOP_MIN_SUBSTRING_LEN: '20',
    AGENT_GUARD_LOOP_MAX_SUBSTRING_LEN: '200',
    AGENT_GUARD_LOOP_SUBSTRING_REPEAT_THRESHOLD: '4',
    AGENT_GUARD_LOOP_SENTENCE_REPEAT_THRESHOLD: '6',
    AGENT_GUARD_LOOP_MAX_REPETITION_RETRIES: '2',
    AGENT_GUARD_LOOP_TOOL_SAME_ARGS_CONSECUTIVE_LIMIT: '5',
    AGENT_GUARD_LOOP_TOOL_SAME_ARGS_TOTAL_LIMIT: '7',
    AGENT_GUARD_LOOP_TOOL_CONSECUTIVE_ERROR_LIMIT: '4',
    AGENT_GUARD_LOOP_MAX_TOOL_LOOP_INTERVENTIONS: '3',
    AGENT_GUARD_LOOP_EXEMPT_TOOLS: 'poll_*, custom_wait',
  });
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.mode, 'warn');
  assert.equal(cfg.windowChars, 4096);
  assert.equal(cfg.checkIntervalChars, 32);
  assert.equal(cfg.minWindowChars, 256);
  assert.equal(cfg.minSubstringLen, 20);
  assert.equal(cfg.maxSubstringLen, 200);
  assert.equal(cfg.substringRepeatThreshold, 4);
  assert.equal(cfg.sentenceRepeatThreshold, 6);
  assert.equal(cfg.maxRepetitionRetries, 2);
  assert.equal(cfg.toolSameArgsConsecutiveLimit, 5);
  assert.equal(cfg.toolSameArgsTotalLimit, 7);
  assert.equal(cfg.toolConsecutiveErrorLimit, 4);
  assert.equal(cfg.maxToolLoopInterventions, 3);
  assert.deepEqual(cfg.exemptTools, ['poll_*', 'custom_wait']);

  const emptyExempt = parseLoopGuardConfig({
    AGENT_GUARD_LOOP_EXEMPT_TOOLS: '',
    AGENT_GUARD_LOOP_WINDOW_CHARS: 'not-a-number',
  });
  assert.deepEqual(emptyExempt.exemptTools, []);
  assert.equal(emptyExempt.windowChars, 2048);
});

test('resolveLoopGuardMode maps AgentScope and explicit modes', () => {
  assert.equal(resolveLoopGuardMode({ enabled: false, mode: 'enforce' }), 'off');
  assert.equal(resolveLoopGuardMode({ enabled: true, mode: 'off' }), 'off');
  assert.equal(resolveLoopGuardMode({ enabled: true, mode: 'disabled' }), 'off');
  assert.equal(resolveLoopGuardMode({ enabled: true, mode: 'shadow' }), 'warn');
  assert.equal(resolveLoopGuardMode({ enabled: true, mode: 'warn' }), 'warn');
  assert.equal(resolveLoopGuardMode({ enabled: true, mode: 'enforce' }), 'intervene');
  assert.equal(resolveLoopGuardMode({ enabled: true, mode: 'intervene' }), 'intervene');
  assert.equal(resolveLoopGuardMode({ enabled: true, mode: 'block' }), 'block');
  assert.equal(resolveLoopGuardMode({ enabled: true, mode: 'unknown' }), 'intervene');
});

test('isExemptTool matches glob patterns case-insensitively', () => {
  const defaults = ['browser_snapshot', '*_status', 'get_*_status'];
  assert.equal(isExemptTool('browser_snapshot', defaults), true);
  assert.equal(isExemptTool('BROWSER_SNAPSHOT', defaults), true);
  assert.equal(isExemptTool('deploy_status', defaults), true);
  assert.equal(isExemptTool('get_job_status', defaults), true);
  assert.equal(isExemptTool('read_file', defaults), false);
  assert.equal(isExemptTool('foo_a_bar', 'foo_?_bar'), true);
  assert.equal(isExemptTool('foo_ab_bar', 'foo_?_bar'), false);
  assert.equal(isExemptTool('', defaults), false);
});

test('computeToolFingerprint canonicalizes object key order', () => {
  const fp1 = computeToolFingerprint('search', { b: 2, a: 1, nested: { y: true, x: false } });
  const fp2 = computeToolFingerprint('search', { nested: { x: false, y: true }, a: 1, b: 2 });
  const fp3 = computeToolFingerprint('search', { a: 1, b: 3 });
  assert.equal(fp1, fp2);
  assert.equal(fp1.length, 24);
  assert.notEqual(fp1, fp3);
});

test('checkTextChunk: detects trailing substring repetition and enforces retry/block progression', () => {
  const guard = createLoopGuard({
    enabled: true,
    mode: 'enforce',
    minWindowChars: 60,
    checkIntervalChars: 10,
    minSubstringLen: 16,
    maxSubstringLen: 64,
    substringRepeatThreshold: 3,
    maxRepetitionRetries: 1,
  });
  assert.ok(guard instanceof LoopGuardSession);

  // Normal prefix that does not repeat
  const normal = guard.checkTextChunk('Here is an initial analysis of the system logs and configuration. ');
  assert.equal(normal.action, 'allow');

  // Feed repeated substring (22 chars * 3 = 66 chars)
  const phrase = 'checking database now ';
  const hit1 = guard.checkTextChunk(phrase + phrase + phrase);
  assert.equal(hit1.action, 'intervene');
  assert.equal(hit1.reason, 'trailing_substring');
  assert.ok(hit1.message.includes('trailing_substring'));

  // Simulate retry: reset window, repeat again -> exceeds maxRepetitionRetries (1) -> block
  guard.resetTextWindow();
  guard.checkTextChunk('Second attempt after retry with some initial context text here. ');
  const hit2 = guard.checkTextChunk(phrase + phrase + phrase);
  assert.equal(hit2.action, 'block');
  assert.equal(hit2.reason, 'trailing_substring');
});

test('checkTextChunk: detects normalized sentence repetition and ignores code fences & structured lines', () => {
  const guard = createLoopGuard({
    enabled: true,
    mode: 'warn',
    sentenceRepeatThreshold: 4,
  });

  // Code fence content should be ignored even if repeated
  assert.equal(guard.checkTextChunk('```\n').action, 'allow');
  for (let i = 0; i < 6; i++) {
    assert.equal(guard.checkTextChunk(`processing item ${i} inside code block.\n`).action, 'allow');
  }
  assert.equal(guard.checkTextChunk('```\n').action, 'allow');

  // Structured key-value lines should be ignored
  for (let i = 0; i < 6; i++) {
    assert.equal(guard.checkTextChunk(`status_code: failed attempt number ${i}\n`).action, 'allow');
  }

  // Natural sentences with varying numbers normalize digits to '#' and trigger on 4th repeat
  for (let i = 1; i <= 3; i++) {
    const r = guard.checkTextChunk(`正在尝试第 ${i} 次重新连接远程服务器。`);
    assert.equal(r.action, 'allow');
  }
  const hit = guard.checkTextChunk('正在尝试第 4 次重新连接远程服务器。');
  assert.equal(hit.action, 'warn');
  assert.equal(hit.reason, 'sentence_repeat');
  assert.ok(hit.message.includes('sentence_repeat'));
});

test('StreamingRepetitionDetector: ignores low-entropy decoration strings', () => {
  const detector = new StreamingRepetitionDetector({
    minWindowChars: 48,
    checkIntervalChars: 8,
    minSubstringLen: 16,
    substringRepeatThreshold: 3,
  });
  const decor = '========================================';
  assert.equal(detector.feed(decor + decor + decor), null);
});

test('checkTextChunk: block mode blocks immediately and off mode always allows', () => {
  const blocker = createLoopGuard({
    enabled: true,
    mode: 'block',
    sentenceRepeatThreshold: 3,
  });
  assert.equal(blocker.checkTextChunk('The model is stuck repeating itself!\n').action, 'allow');
  assert.equal(blocker.checkTextChunk('The model is stuck repeating itself!\n').action, 'allow');
  const res = blocker.checkTextChunk('The model is stuck repeating itself!\n');
  assert.equal(res.action, 'block');
  assert.equal(res.reason, 'sentence_repeat');

  const disabled = createLoopGuard({ enabled: false, mode: 'block', sentenceRepeatThreshold: 3 });
  for (let i = 0; i < 5; i++) {
    assert.equal(disabled.checkTextChunk('The model is stuck repeating itself!\n').action, 'allow');
  }
});

test('checkToolCall: consecutive same-args, total same-args, and maxToolLoopInterventions -> block', () => {
  const guard = createLoopGuard({
    enabled: true,
    mode: 'intervene',
    toolSameArgsConsecutiveLimit: 3,
    toolSameArgsTotalLimit: 4,
    maxToolLoopInterventions: 2,
  });

  // 1st and 2nd identical calls (with different key order) -> allow
  assert.equal(guard.checkToolCall('read_file', { path: '/a.txt', line: 1 }).action, 'allow');
  assert.equal(guard.checkToolCall('read_file', { line: 1, path: '/a.txt' }).action, 'allow');

  // 3rd consecutive -> intervention #1
  const r3 = guard.checkToolCall('read_file', { path: '/a.txt', line: 1 });
  assert.equal(r3.action, 'intervene');
  assert.equal(r3.reason, 'tool_same_args_consecutive');

  // Interleave another tool call, then call read_file again -> total=4 -> intervention #2
  assert.equal(guard.checkToolCall('list_dir', { dir: '/' }).action, 'allow');
  const r4 = guard.checkToolCall('read_file', { path: '/a.txt', line: 1 });
  assert.equal(r4.action, 'intervene');
  assert.equal(r4.reason, 'tool_same_args_total');

  // One more -> intervention #3 > maxToolLoopInterventions (2) -> block
  const r5 = guard.checkToolCall('read_file', { path: '/a.txt', line: 1 });
  assert.equal(r5.action, 'block');
  assert.equal(r5.reason, 'tool_same_args_total');
});

test('checkToolCall: exempt tools bypass same-args and ping-pong checks', () => {
  const guard = createLoopGuard({
    enabled: true,
    mode: 'enforce',
    toolSameArgsConsecutiveLimit: 2,
    toolSameArgsTotalLimit: 2,
  });
  for (let i = 0; i < 5; i++) {
    assert.equal(guard.checkToolCall('browser_snapshot', { tab: 1 }).action, 'allow');
    assert.equal(guard.checkToolCall('get_deploy_status', { id: '42' }).action, 'allow');
  }
});

test('recordToolResult & checkToolCall: consecutive error limit triggers tool_error_loop and resets on success', () => {
  const guard = createLoopGuard({
    enabled: true,
    mode: 'enforce',
    toolConsecutiveErrorLimit: 3,
  });

  // 2 errors then success resets counter
  assert.equal(guard.recordToolResult('bash', true).action, 'allow');
  assert.equal(guard.recordToolResult('bash', true).action, 'allow');
  assert.equal(guard.recordToolResult('bash', false).action, 'allow');

  // Now 3 consecutive errors
  assert.equal(guard.recordToolResult('bash', true).action, 'allow');
  assert.equal(guard.recordToolResult('bash', true).action, 'allow');
  const err3 = guard.recordToolResult('bash', true);
  assert.equal(err3.action, 'intervene');
  assert.equal(err3.reason, 'tool_error_loop');

  // Next tool call for bash with different args is also caught by tool_error_loop
  const callAfterErrors = guard.checkToolCall('bash', { cmd: 'ls -la' });
  assert.equal(callAfterErrors.action, 'intervene');
  assert.equal(callAfterErrors.reason, 'tool_error_loop');

  // Error count was cleared after interception, so a fresh call is allowed
  assert.equal(guard.checkToolCall('bash', { cmd: 'pwd' }).action, 'allow');
});

test('checkToolCall: detects A-B-A-B-A-B ping-pong cycle', () => {
  const guard = createLoopGuard({
    enabled: true,
    mode: 'block',
    toolSameArgsConsecutiveLimit: 10,
    toolSameArgsTotalLimit: 10,
  });
  assert.equal(guard.checkToolCall('tool_a', { x: 1 }).action, 'allow');
  assert.equal(guard.checkToolCall('tool_b', { y: 2 }).action, 'allow');
  assert.equal(guard.checkToolCall('tool_a', { x: 1 }).action, 'allow');
  assert.equal(guard.checkToolCall('tool_b', { y: 2 }).action, 'allow');
  assert.equal(guard.checkToolCall('tool_a', { x: 1 }).action, 'allow');
  const res = guard.checkToolCall('tool_b', { y: 2 });
  assert.equal(res.action, 'block');
  assert.equal(res.reason, 'tool_ping_pong');
});
