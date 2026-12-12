import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { JevMissingToolJudgeClient } from '../lib/guard-judge-client.js';
import { GUARD_JUDGE_LOG_DDL, GuardJudgeLogStore } from '../lib/guard-judge-log.js';
import { MissingToolGuard, readMissingToolGuardConfig } from '../lib/missing-tool-guard.js';
import { MonitorService } from '../lib/monitor.js';
import { SessionCleanupService } from '../lib/session-cleanup.js';
import { maskSensitiveText, maskSensitiveTextBounded } from '../lib/history-view.js';
import { RedisEventLog, SessionEventStore } from '../lib/event-store.js';
import { cleanupStaleSkillTempEntries, processSkillBatchUpload } from '../lib/skill-batch.js';

const silentLog = { debug() {}, info() {}, warn() {}, error() {} };

/** 构造最小 Stored(method=0) zip Buffer，供 SkillBatch 测试使用。 */
function buildStoredZip(files) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt32LE(dataBuf.length, 18);
    localHeader.writeUInt32LE(dataBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBuf, dataBuf);

    const cdHeader = Buffer.alloc(46);
    cdHeader.writeUInt32LE(0x02014b50, 0);
    cdHeader.writeUInt16LE(20, 4);
    cdHeader.writeUInt16LE(20, 6);
    cdHeader.writeUInt16LE(0, 8);
    cdHeader.writeUInt16LE(0, 10);
    cdHeader.writeUInt32LE(dataBuf.length, 20);
    cdHeader.writeUInt32LE(dataBuf.length, 24);
    cdHeader.writeUInt16LE(nameBuf.length, 28);
    cdHeader.writeUInt16LE(0, 30);
    cdHeader.writeUInt16LE(0, 32);
    cdHeader.writeUInt32LE(offset, 42);
    cdParts.push(cdHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + dataBuf.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

// ── 1. JevMissingToolJudgeClient ──

test('JevMissingToolJudgeClient: wire contract, decisions, concurrency cap & fail-open', async () => {
  let lastReq = null;
  let handler = (_body, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      answers: {
        missing_tool_call: { noul: 0.91 },
        needs_user_clarification: { noul: 0.1 },
        promised_without_execution: { noul: 0.85 },
        suggested_tool: { choice: 'search_docs', confidence: 0.72 },
      },
    }));
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      lastReq = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: JSON.parse(raw),
      };
      handler(lastReq.body, res);
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const endpoint = `http://127.0.0.1:${port}/v1/systemone`;

  try {
    const client = new JevMissingToolJudgeClient({
      endpoint,
      apiKey: 'sk-jev-test',
      modelId: 'Kev-4b',
      timeoutMs: 5000,
      minConfidence: 0.75,
      clarifySuppressThreshold: 0.65,
      choiceMinConfidence: 0.30,
      maxConcurrentJudges: 1,
    }, { log: silentLog });

    // (a) MISSING_TOOL_CALL + promised_without_execution + truncation checks
    const longGoal = 'G'.repeat(700);
    const longReply = 'R'.repeat(800);
    const r1 = await client.evaluate({
      userGoal: longGoal,
      executedToolsThisTurn: ['t1', 't2', 't3', 't4', 't5', 't6'],
      availableTools: ['search_docs: Search documentation', 'run_sql'],
      assistantReply: longReply,
    });
    assert.equal(r1.errorFailOpen, false, `unexpected fail-open: ${JSON.stringify(r1)}`);
    assert.equal(lastReq.method, 'POST');
    assert.equal(lastReq.headers.authorization, 'Bearer sk-jev-test');
    assert.equal(lastReq.headers['content-type'], 'application/json');
    assert.equal(lastReq.body.model, 'Kev-4b');
    assert.equal(lastReq.body.state.user_goal.length, 500);
    assert.equal(lastReq.body.state.assistant_reply.length, 600);
    assert.deepEqual(lastReq.body.state.executed_tools_this_turn, ['t1', 't2', 't3', 't4', 't5']);
    assert.equal(lastReq.body.questions.missing_tool_call.type, 'noul');
    assert.equal(lastReq.body.questions.suggested_tool.type, 'choice');
    assert.equal(lastReq.body.questions.suggested_tool.criteria.search_docs, 'Search documentation');
    assert.equal(lastReq.body.questions.suggested_tool.criteria.run_sql, 'run_sql');
    assert.equal(lastReq.body.questions.suggested_tool.criteria.NONE, '无需调用任何工具');
    assert.equal(r1.verdict, 'MISSING_TOOL_CALL');
    assert.equal(r1.reason, 'promised_without_execution');
    assert.equal(r1.suggestedTool, 'search_docs');
    assert.equal(r1.errorFailOpen, false);

    // (b) clarify_suppressed
    handler = (_b, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        answers: {
          missing_tool_call: { noul: 0.88 },
          needs_user_clarification: { noul: 0.70 },
          promised_without_execution: { noul: 0.1 },
        },
      }));
    };
    const rClarify = await client.evaluate({ userGoal: 'check', availableTools: ['t1'], assistantReply: 'Which env?' });
    assert.equal(rClarify.verdict, 'COMPLETED');
    assert.equal(rClarify.reason, 'clarify_suppressed');
    assert.equal(rClarify.errorFailOpen, false);

    // (c) below_threshold
    handler = (_b, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        answers: {
          missing_tool_call: { noul: 0.40 },
          needs_user_clarification: { noul: 0.10 },
          promised_without_execution: { noul: 0.05 },
        },
      }));
    };
    const rBelow = await client.evaluate({ userGoal: 'hi', availableTools: ['t1'], assistantReply: 'hello' });
    assert.equal(rBelow.verdict, 'COMPLETED');
    assert.equal(rBelow.reason, 'below_threshold');
    assert.equal(rBelow.errorFailOpen, false);

    // (d) HTTP 500 fail-open
    handler = (_b, res) => {
      res.writeHead(500);
      res.end('boom');
    };
    const r500 = await client.evaluate({ userGoal: 'x', availableTools: ['t1'], assistantReply: 'y' });
    assert.equal(r500.verdict, 'COMPLETED');
    assert.equal(r500.errorFailOpen, true);
    assert.equal(r500.reason, 'http_500');

    // (e) invalid JSON fail-open
    handler = (_b, res) => {
      res.writeHead(200);
      res.end('not-json');
    };
    const rBadJson = await client.evaluate({ userGoal: 'x', availableTools: ['t1'], assistantReply: 'y' });
    assert.equal(rBadJson.verdict, 'COMPLETED');
    assert.equal(rBadJson.errorFailOpen, true);
    assert.equal(rBadJson.reason, 'invalid_json');

    // (f) concurrency cap + timeout fail-open
    let releaseSlow;
    handler = (_b, res) => {
      releaseSlow = () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ answers: { missing_tool_call: { noul: 0.1 } } }));
      };
    };
    const slowClient = new JevMissingToolJudgeClient({
      endpoint,
      apiKey: 'sk-jev-test',
      timeoutMs: 120,
      maxConcurrentJudges: 1,
    }, { log: silentLog });
    const pSlow = slowClient.evaluate({ userGoal: 'x', availableTools: ['t1'], assistantReply: 'y' });
    const rCapped = await slowClient.evaluate({ userGoal: 'x', availableTools: ['t1'], assistantReply: 'y' });
    assert.equal(rCapped.errorFailOpen, true);
    assert.equal(rCapped.reason, 'concurrency_limit_exceeded');
    const rTimeout = await pSlow;
    assert.equal(rTimeout.errorFailOpen, true);
    assert.equal(rTimeout.verdict, 'COMPLETED');
    releaseSlow?.();

    // (g) missing config fail-open
    const noKeyClient = new JevMissingToolJudgeClient({ endpoint, apiKey: '' }, { log: silentLog });
    const rNoKey = await noKeyClient.evaluate({ userGoal: 'x', assistantReply: 'y' });
    assert.equal(rNoKey.errorFailOpen, true);
    assert.equal(rNoKey.reason, 'missing_api_key');
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

// ── 2. GuardJudgeLogStore ──

test('GuardJudgeLogStore: DDL, ring queue cap, batch flush, shutdown drain & deleteBefore', async () => {
  assert.match(GUARD_JUDGE_LOG_DDL, /CREATE TABLE IF NOT EXISTS guard_judge_log/i);
  assert.match(GUARD_JUDGE_LOG_DDL, /INDEX idx_created_cover/);
  assert.match(GUARD_JUDGE_LOG_DDL, /INDEX idx_session_id/);

  const executed = [];
  let deleteCall = 0;
  const mockPool = {
    async query(sql, params) {
      executed.push({ sql, params });
      if (sql.startsWith('DELETE')) {
        deleteCall += 1;
        // First batch deletes full 2000, second deletes 123 -> stops
        return [{ affectedRows: deleteCall === 1 ? 2000 : 123 }];
      }
      return [{ affectedRows: 1 }];
    },
  };

  const store = new GuardJudgeLogStore(mockPool, {
    maxQueueSize: 3,
    batchSize: 2,
    autoFlush: false,
    log: silentLog,
  });

  // Ring queue cap=3 -> oldest ('s1') dropped
  for (const sid of ['s1', 's2', 's3', 's4']) {
    store.enqueue({
      sessionId: sid,
      turnId: 't1',
      mode: 'shadow',
      model: 'Kev-4b',
      verdict: 'COMPLETED',
      confidence: 0.9,
      suggestedTool: '',
      nudgeTriggered: false,
      errorFailOpen: false,
      latencyMs: 120,
      probsJson: '{}',
      requestJson: '{}',
      reason: 'below_threshold',
    });
  }
  assert.equal(store.queueSize(), 3);

  const flushed = await store.flush();
  assert.equal(flushed, 2);
  assert.equal(store.queueSize(), 1);
  assert.equal(executed[0].params[0], 's2');
  assert.equal(executed[0].params[14], 's3');

  const drained = await store.shutdown();
  assert.equal(drained, 1);
  assert.equal(store.queueSize(), 0);
  assert.equal(executed[1].params[0], 's4');

  const deleted = await store.deleteBefore(new Date('2026-12-01T00:00:00Z'));
  assert.equal(deleted, 2123);
  assert.equal(deleteCall, 2);
});

// ── 3. MissingToolGuard & Config ──

test('readMissingToolGuardConfig & MissingToolGuard: defaults, shouldJudge & evaluateTurn', async () => {
  const defaults = readMissingToolGuardConfig({});
  assert.deepEqual(defaults, {
    enabled: false,
    mode: 'shadow',
    endpoint: 'https://api.siliconflow.cn/v1/systemone',
    apiKey: '',
    modelId: 'Kev-4b',
    timeoutMs: 5000,
    minConfidence: 0.75,
    clarifySuppressThreshold: 0.65,
    choiceMinConfidence: 0.30,
    maxNudges: 2,
    judgeAll: false,
    shortReplyMaxChars: 400,
    maxConcurrentJudges: 16,
    logRetentionDays: 14,
  });

  const cfg = readMissingToolGuardConfig({
    AGENT_GUARD_MISSING_TOOL_ENABLED: 'true',
    AGENT_GUARD_MISSING_TOOL_MODE: 'enforce',
    AGENT_GUARD_MISSING_TOOL_SHORT_REPLY_MAX_CHARS: '20',
    AGENT_GUARD_MISSING_TOOL_MAX_NUDGES: '2',
  });

  const logged = [];
  const fakeClient = {
    async evaluate() {
      return {
        verdict: 'MISSING_TOOL_CALL',
        confidence: 0.92,
        suggestedTool: 'query_db',
        reason: 'promised_without_execution',
        latencyMs: 88,
        model: 'Kev-4b',
        errorFailOpen: false,
        probs: { missing_tool_call: 0.92 },
      };
    },
  };
  const guard = new MissingToolGuard({
    config: cfg,
    client: fakeClient,
    logStore: { enqueue: (e) => logged.push(e) },
    log: silentLog,
  });

  // Short reply triggers judge
  assert.equal(guard.shouldJudge({ assistantReply: 'ok', availableTools: ['query_db'], nudgesUsed: 0 }), true);
  // Long reply without promise cue skips
  assert.equal(guard.shouldJudge({ assistantReply: 'A'.repeat(100), availableTools: ['query_db'], nudgesUsed: 0 }), false);
  // Long reply with promise cue in tail triggers
  assert.equal(guard.shouldJudge({ assistantReply: `${'A'.repeat(100)} 我来查一下结果`, availableTools: ['query_db'], nudgesUsed: 0 }), true);
  // Reached maxNudges skips
  assert.equal(guard.shouldJudge({ assistantReply: 'ok', availableTools: ['query_db'], nudgesUsed: 2 }), false);

  const res = await guard.evaluateTurn({
    sessionId: 'sess-1',
    turnId: 'turn-1',
    userGoal: '查一下库存',
    executedTools: [],
    availableTools: ['query_db'],
    assistantReply: '我来查一下',
    nudgesUsed: 0,
  });
  assert.equal(res.shouldNudge, true);
  assert.equal(res.verdict, 'MISSING_TOOL_CALL');
  assert.equal(res.suggestedTool, 'query_db');
  assert.equal(logged.length, 1);
  assert.equal(logged[0].nudgeTriggered, true);
  assert.equal(logged[0].mode, 'enforce');

  // Shadow mode never nudges
  const shadowGuard = new MissingToolGuard({
    config: { ...cfg, mode: 'shadow' },
    client: fakeClient,
    logStore: { enqueue: (e) => logged.push(e) },
    log: silentLog,
  });
  const sRes = await shadowGuard.evaluateTurn({
    sessionId: 'sess-2',
    turnId: 'turn-2',
    userGoal: '查库存',
    availableTools: ['query_db'],
    assistantReply: '我来查一下',
  });
  assert.equal(sRes.shouldNudge, false);
  assert.equal(sRes.verdict, 'MISSING_TOOL_CALL');
  assert.equal(logged[1].nudgeTriggered, false);
  assert.equal(logged[1].mode, 'shadow');
});

// ── 4. MonitorService.guard & SessionCleanupService ──

test('MonitorService.guard: 30-day window clamping, summary, by_model, cursor pagination & includeRequest', async () => {
  const queries = [];
  const mockPool = {
    async query(sql, params) {
      queries.push({ sql, params });
      if (sql.includes('lt_500')) {
        return [[{
          total: 4,
          missing_count: 1,
          nudge_count: 1,
          fail_open_count: 1,
          avg_latency_ms: 425.66,
          max_latency_ms: 1200,
          lt_500: 2,
          b_500_1000: 1,
          b_1000_2000: 1,
          ge_2000: 0,
        }]];
      }
      if (sql.includes('GROUP BY g.model')) {
        return [[{
          model: 'Kev-4b',
          total: 4,
          missing_count: 1,
          fail_open_count: 1,
          avg_latency_ms: 425.66,
        }]];
      }
      // items (limit=2 -> return 3 rows to trigger has_more=true)
      return [[
        { id: 103, session_id: 's1', turn_id: 't3', mode: 'enforce', model: 'Kev-4b', verdict: 'MISSING_TOOL_CALL', confidence: 0.9, suggested_tool: 'sql', nudge_triggered: 1, error_fail_open: 0, latency_ms: 300, probs_json: '{}', reason: 'missing_tool_call', human_label: null, created_at: new Date('2026-12-10T01:00:00Z'), request_json: '{"a":1}' },
        { id: 102, session_id: 's1', turn_id: 't2', mode: 'enforce', model: 'Kev-4b', verdict: 'COMPLETED', confidence: 0.8, suggested_tool: '', nudge_triggered: 0, error_fail_open: 0, latency_ms: 200, probs_json: '{}', reason: 'below_threshold', human_label: null, created_at: new Date('2026-12-10T00:30:00Z'), request_json: '{"a":2}' },
        { id: 101, session_id: 's1', turn_id: 't1', mode: 'enforce', model: 'Kev-4b', verdict: 'COMPLETED', confidence: 0.0, suggested_tool: '', nudge_triggered: 0, error_fail_open: 1, latency_ms: 1200, probs_json: '{}', reason: 'timeout', human_label: null, created_at: new Date('2026-12-10T00:00:00Z'), request_json: '{"a":3}' },
      ]];
    },
  };

  const svc = new MonitorService({
    pool: mockPool,
    log: silentLog,
    now: () => new Date('2026-12-12T00:00:00Z'),
  });

  const res = await svc.guard({
    from: '2026-01-01',
    to: '2026-12-12',
    model: 'Kev-4b',
    limit: 2,
    includeSummary: true,
    includeRequest: true,
  });

  assert.equal(res.connected, true);
  assert.equal(res.window_clamped, true);
  assert.equal(res.summary.total, 4);
  assert.equal(res.summary.missing_rate, 0.25);
  assert.equal(res.summary.fail_open_rate, 0.25);
  assert.equal(res.summary.avg_latency_ms, 425.7);
  assert.equal(res.summary.latency_buckets.lt_500, 2);
  assert.equal(res.by_model.length, 1);
  assert.equal(res.by_model[0].model, 'Kev-4b');
  assert.equal(res.items.length, 2);
  assert.equal(res.items[0].request_json, '{"a":1}');
  assert.equal(res.has_more, true);
  assert.equal(res.next_before_id, 102);
});

test('SessionCleanupService: invokes guardJudgeLogStore.deleteBefore with retention cutoff', async () => {
  const fixedNow = Date.parse('2026-12-12T03:00:00Z');
  let capturedCutoff = null;
  const mockPool = {
    async query() {
      return [[], { affectedRows: 0 }];
    },
  };
  const cleanup = new SessionCleanupService({
    pool: mockPool,
    guardJudgeLogStore: {
      retentionDays: 14,
      async deleteBefore(cutoff) {
        capturedCutoff = cutoff;
        return 5;
      },
    },
    config: { confirmTtlMinutes: 30, auditRetentionDays: 30, sessionRetentionDays: 0 },
    log: silentLog,
    now: () => fixedNow,
  });

  await cleanup.cleanup();
  assert.ok(capturedCutoff instanceof Date);
  assert.equal(capturedCutoff.getTime(), fixedNow - 14 * 86_400_000);
});

// ── 5. O(n) maskSensitiveText & maskSensitiveTextBounded ──

test('maskSensitiveText & maskSensitiveTextBounded: long keys, tokens, bounded boundary & linear speed', () => {
  const MASKED = '••••••（已遮掩）';
  const longPrefix = 'CI_GITHUB_ACTIONS_DEPLOY_BOT_ORGANIZATION_WIDE_PERSONAL_ACCESS_TOKEN=ghp_AAAABBBBCCCCDDDD1234';
  const longSuffix = 'password_for_the_legacy_payment_gateway_integration_service_account_v2=Sup3rS3cretValue';
  const longJson = '{"spring_datasource_hikari_primary_cluster_readwrite_connection_password": "Pa55w0rdLong"}';

  assert.equal(
    maskSensitiveText(longPrefix),
    `CI_GITHUB_ACTIONS_DEPLOY_BOT_ORGANIZATION_WIDE_PERSONAL_ACCESS_TOKEN=${MASKED}`,
  );
  assert.equal(
    maskSensitiveText(longSuffix),
    `password_for_the_legacy_payment_gateway_integration_service_account_v2=${MASKED}`,
  );
  assert.equal(
    maskSensitiveText(longJson),
    `{"spring_datasource_hikari_primary_cluster_readwrite_connection_password": ${MASKED}}`,
  );

  // tp- token & Bearer token
  assert.equal(maskSensitiveText('key tp-AbCdEfGh1234567890 ok'), `key ${MASKED} ok`);
  assert.equal(maskSensitiveText('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload'), `Authorization: Bearer ${MASKED}`);
  assert.equal(maskSensitiveText('Bearer eyJhbGciOiJIUzI1NiJ9.payload'), `Bearer ${MASKED}`);
  // Pure digits not masked
  assert.equal(maskSensitiveText('total_tokens=123456789'), 'total_tokens=123456789');

  // Bounded window boundary: secret near cutoff must not leak
  const boundaryInput = `token=${'A'.repeat(400)} ${'x'.repeat(333)} password=S3CRET7TAILPART99`;
  const bounded = maskSensitiveTextBounded(boundaryInput, 500);
  assert.ok(!bounded.includes('S3CRET7'));
  assert.ok(bounded.includes(`password=${MASKED}`));
  assert.ok(bounded.length <= 500);

  // Linear O(n) check on large base64 chunk
  const big = 'UEsDBAoAAAAA'.repeat(50_000);
  const t0 = Date.now();
  const out = maskSensitiveText(big);
  assert.equal(out.length, big.length);
  assert.ok(Date.now() - t0 < 2000);
});

// ── 6. EventStore retentionDays <= 0 ──

test('SessionEventStore & RedisEventLog: retentionDays <= 0 skips all EXPIRE commands', async () => {
  const piped = [];
  const fakeConn = {
    async cmd(name) {
      if (name === 'XREVRANGE') return [];
      if (name === 'XRANGE') {
        return [['1-0', ['t', 'AGENT_END', 'r', 'rep-1', 'p', '{}']]];
      }
      return [];
    },
    async pipeline(cmds) {
      piped.push(cmds);
      return cmds.map(() => 'OK');
    },
  };

  const eventLog = new RedisEventLog({ conn: fakeConn, log: silentLog });
  const storeNoTtl = new SessionEventStore({ eventLog, retentionDays: 0, log: silentLog });
  assert.equal(storeNoTtl.ttlSeconds(), 0);

  const storeNegTtl = new SessionEventStore({ eventLog, retentionDays: -5, log: silentLog });
  assert.equal(storeNegTtl.ttlSeconds(), 0);

  await storeNoTtl.append('s1', 'rep-1', 'AGENT_END', '{}');
  assert.equal(piped.length, 1);
  assert.ok(piped[0].every((c) => c[0] !== 'EXPIRE'), 'appendBatch must not send EXPIRE when ttlSeconds <= 0');

  await eventLog.rebuildReplyIndex('s1', 0);
  assert.equal(piped.length, 2);
  assert.ok(piped[1].every((c) => c[0] !== 'EXPIRE'), 'rebuildReplyIndex must not send EXPIRE when ttlSeconds <= 0');

  // Positive retentionDays still sends EXPIRE
  const storeWithTtl = new SessionEventStore({ eventLog, retentionDays: 7, log: silentLog });
  assert.equal(storeWithTtl.ttlSeconds(), 7 * 86_400);
  await storeWithTtl.append('s2', 'rep-2', 'AGENT_END', '{}');
  assert.ok(piped[2].some((c) => c[0] === 'EXPIRE'));
});

// ── 7. SkillBatch collision & temp GC ──

test('processSkillBatchUpload: rejects dirsToReplace collision across batch entries', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oaf-skill-batch-test-'));
  const skillsDir = path.join(root, 'skills');
  const tmpRoot = path.join(root, 'tmp');
  try {
    // Existing directory "beta" actually declares canonical frontmatter name "alpha"
    fs.mkdirSync(path.join(skillsDir, 'beta'), { recursive: true });
    fs.writeFileSync(path.join(skillsDir, 'beta', 'SKILL.md'), '---\nname: alpha\n---\nold alpha\n');

    const zipAlpha = buildStoredZip({ 'SKILL.md': '---\nname: alpha\n---\nnew alpha\n' });
    const zipBeta = buildStoredZip({ 'SKILL.md': '---\nname: beta\n---\nnew beta\n' });

    const res = processSkillBatchUpload(
      [
        { fileName: 'alpha.zip', bytes: zipAlpha, size: zipAlpha.length },
        { fileName: 'beta.zip', bytes: zipBeta, size: zipBeta.length },
      ],
      { skillsDir, tmpRoot },
    );

    assert.equal(res.ok, false);
    assert.equal(res.status, 400);
    assert.match(res.message, /目录替换冲突/);
    // Existing directory must remain untouched
    assert.ok(fs.existsSync(path.join(skillsDir, 'beta', 'SKILL.md')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cleanupStaleSkillTempEntries: removes stale matching prefixes and keeps fresh/unrelated entries', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oaf-skill-gc-test-'));
  try {
    const now = Date.now();
    const oldTime = new Date(now - 3 * 3600_000);
    const freshTime = new Date(now - 10 * 60_000);

    const staleDirs = [
      'skill-batch-old',
      'skill-upload-old',
      's3-skill-rollback-old',
      'skill-zip-check-old',
      'user-skill-validate-old',
    ];
    for (const d of staleDirs) {
      const p = path.join(tmpRoot, d);
      fs.mkdirSync(p);
      fs.writeFileSync(path.join(p, 'a.txt'), 'x');
      fs.utimesSync(p, oldTime, oldTime);
    }

    const freshDir = path.join(tmpRoot, 'skill-batch-fresh');
    fs.mkdirSync(freshDir);
    fs.utimesSync(freshDir, freshTime, freshTime);

    const unrelatedDir = path.join(tmpRoot, 'other-stale-dir');
    fs.mkdirSync(unrelatedDir);
    fs.utimesSync(unrelatedDir, oldTime, oldTime);

    const removed = cleanupStaleSkillTempEntries(tmpRoot, 2 * 3600_000, { now, log: silentLog });
    assert.equal(removed, 5);
    for (const d of staleDirs) {
      assert.equal(fs.existsSync(path.join(tmpRoot, d)), false);
    }
    assert.equal(fs.existsSync(freshDir), true);
    assert.equal(fs.existsSync(unrelatedDir), true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
