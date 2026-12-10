/**
 * Stage S5 Upstream Delta (a98771a3 -> 2f6a81bb) TDD 契约单测。
 * 覆盖：
 * 1. 每轮动态 systemPrompt（AGENT_TURN_SYSTEM_PROMPT_ENABLED 开关、65536 上限、buildSystemPrompt 拼装顺序、confirm_context 快照）
 * 2. 复合伙伴身份 u-{uid}__{buddyKey}（isUserIdentity / isReservedSessionId / baseUserId）与 PathSafe / isValidUserId 128 字符上限
 * 3. POST /skills/batch 批量上传（数量/大小/格式/只读/保留名/重名原子校验、workspace/tmp 临时目录路由）
 * 4. maskSensitiveTextBounded 预截断脱敏与 SENSITIVE_KV 有界正则（防大 base64 ReDoS）
 * 5. MonitorService / DebugApi LIKE ESCAPE '!' 转义
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  baseUserId,
  buildZip,
  isReservedSessionId,
  isUserIdentity,
  pathSafe,
} from '@oaf/oaf-contract';
import { buildSystemPrompt } from '../../packages/oaf-server/lib/af-prompt.js';
import {
  maskSensitiveText,
  maskSensitiveTextBounded,
  stateOnlyView,
} from '../../packages/oaf-server/lib/history-view.js';
import { MonitorService, escapeLike } from '../../packages/oaf-server/lib/monitor.js';
import {
  MAX_TURN_SYSTEM_PROMPT_LENGTH,
  isReservedSkillName,
  processSkillBatchUpload,
  resolveTurnSystemPrompt,
  skillTempRootDir,
} from '../../packages/oaf-server/lib/skill-batch.js';
import { isValidUserId } from '../../packages/oaf-server/lib/user-skills.js';

// ── 1. Per-turn systemPrompt ────────────────────────────────────────────────

test('resolveTurnSystemPrompt：默认关闭忽略；开启时校验 65536 上限并返回原值', () => {
  assert.equal(MAX_TURN_SYSTEM_PROMPT_LENGTH, 65536);

  // 关闭时忽略（不报错）
  assert.deepEqual(resolveTurnSystemPrompt('你是发布评审专家', { enabled: false }), {
    ok: true, value: null, ignored: true,
  });
  // 关闭时超长也直接忽略（对齐 AF ChatStreamController 先判 !turnSystemPromptEnabled）
  assert.deepEqual(resolveTurnSystemPrompt('a'.repeat(70000), { enabled: false }), {
    ok: true, value: null, ignored: true,
  });
  // 空/空白一律 null
  assert.deepEqual(resolveTurnSystemPrompt('   \n  ', { enabled: true }), {
    ok: true, value: null, ignored: false,
  });
  assert.deepEqual(resolveTurnSystemPrompt(null, { enabled: true }), {
    ok: true, value: null, ignored: false,
  });
  // 开启且合法
  assert.deepEqual(resolveTurnSystemPrompt('你是发布评审专家', { enabled: true }), {
    ok: true, value: '你是发布评审专家', ignored: false,
  });
  assert.equal(resolveTurnSystemPrompt('x'.repeat(65536), { enabled: true }).ok, true);
  // 超限
  const over = resolveTurnSystemPrompt('x'.repeat(65537), { enabled: true });
  assert.equal(over.ok, false);
  assert.match(over.error, /^system_prompt_too_long:/);
  assert.match(over.error, /65536/);
});

test('buildSystemPrompt：turnSystemPrompt 追加在基础系统提示词/技能段之后、会话上下文注入之前', () => {
  const withoutTurn = buildSystemPrompt({
    systemPrompt: '# Base\nBody',
    agentName: 'demo',
    workspace: '/tmp/ws',
    threadId: 't1',
    skills: [],
    contextEntries: [{ key: 'ctx1', title: 'Context 1', content: 'ctx-body' }],
    stageEnabled: true,
  });
  const withTurn = buildSystemPrompt({
    systemPrompt: '# Base\nBody',
    agentName: 'demo',
    workspace: '/tmp/ws',
    threadId: 't1',
    skills: [],
    contextEntries: [{ key: 'ctx1', title: 'Context 1', content: 'ctx-body' }],
    stageEnabled: true,
    turnSystemPrompt: '  你是发布评审专家  ',
  });
  assert.equal(withoutTurn.includes('你是发布评审专家'), false);
  const idxPersona = withTurn.indexOf('\n\n你是发布评审专家');
  const idxCtx = withTurn.indexOf('## [ctx1] Context 1');
  assert.ok(idxPersona > 0, 'turnSystemPrompt 应以双换行追加');
  assert.ok(idxCtx > idxPersona, 'turnSystemPrompt 必须位于会话上下文注入之前');
});

// ── 2. Composite buddy userId & PathSafe 128-char limit ─────────────────────

test('SessionKeyNamespace：复合伙伴身份 u-{uid}__{buddyKey} 校验与 baseUserId 提取', () => {
  assert.equal(isUserIdentity('u-42__ui-designer'), true);
  assert.equal(isUserIdentity('u-42__ops_bot_01'), true);
  assert.equal(isUserIdentity('U-42__UI-Designer'), true);
  assert.equal(isReservedSessionId('u-42__ui-designer'), true);
  assert.equal(isUserIdentity('u-42__'), false);
  assert.equal(isUserIdentity('u-42__-bad'), false);
  assert.equal(isUserIdentity('u-42__bad/key'), false);
  assert.equal(isUserIdentity(`u-42__a${'b'.repeat(64)}`), false, 'buddyKey 超 64 字符拒绝');
  assert.equal(isUserIdentity(`u-42__a${'b'.repeat(63)}`), true, 'buddyKey 恰好 64 字符放行');

  assert.equal(baseUserId('u-42__ui-designer'), 'u-42');
  assert.equal(baseUserId('u-42'), 'u-42');
  assert.equal(baseUserId('debug-user'), 'debug-user');
  assert.equal(baseUserId('u-42__-bad'), 'u-42__-bad');
  assert.equal(baseUserId(null), null);
});

test('PathSafe & isValidUserId：长度上限提升至 128（适配复合伙伴身份）', () => {
  const longBuddy = `u-12345678__${'a'.repeat(60)}`;
  assert.ok(longBuddy.length > 64 && longBuddy.length <= 128);
  assert.equal(pathSafe(longBuddy), longBuddy);
  assert.equal(pathSafe('x'.repeat(129)).length, 128);
  assert.equal(isValidUserId(longBuddy), true);
  assert.equal(isValidUserId('x'.repeat(129)), false);
});

// ── 3. POST /skills/batch & workspace/tmp routing ───────────────────────────

test('POST /skills/batch：校验矩阵、保留名、重名原子回滚与 workspace/tmp 临时目录路由', () => {
  assert.equal(isReservedSkillName('_bundles'), true);
  assert.equal(isReservedSkillName('_manifest.json'), true);
  assert.equal(isReservedSkillName('.hidden'), true);
  assert.equal(isReservedSkillName('normal-skill'), false);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oaf-s5-batch-'));
  const skillsDir = path.join(root, 'skills');
  const workspaceDir = path.join(root, 'workspace');
  const tmpRoot = skillTempRootDir(workspaceDir);
  assert.equal(tmpRoot, path.join(workspaceDir, 'tmp'));

  try {
    const zipAlpha = buildZip([
      { name: 'alpha/SKILL.md', data: Buffer.from('---\nname: alpha\ndescription: Alpha skill\n---\n# Alpha\n') },
      { name: 'alpha/helper.txt', data: Buffer.from('hello alpha') },
    ]);
    const zipBeta = buildZip([
      { name: 'SKILL.md', data: Buffer.from('---\nname: beta\ndescription: Beta skill\n---\n# Beta\n') },
    ]);
    const zipDupAlpha = buildZip([
      { name: 'SKILL.md', data: Buffer.from('---\nname: alpha\n---\n# Dup\n') },
    ]);
    const zipReserved = buildZip([
      { name: 'SKILL.md', data: Buffer.from('---\nname: _bundles\n---\n# Bad\n') },
    ]);
    const zipNoSkillMd = buildZip([
      { name: 'README.md', data: Buffer.from('# No skill') },
    ]);

    // 只读 403
    assert.deepEqual(
      processSkillBatchUpload([{ fileName: 'a.zip', bytes: zipAlpha }], { skillsDir, readOnly: true, tmpRoot }),
      { ok: false, status: 403, error: 'read_only', message: '当前技能目录为只读挂载，不支持上传系统技能' },
    );

    // 空列表 400
    assert.equal(processSkillBatchUpload([], { skillsDir, readOnly: false, tmpRoot }).error, 'no_file');

    // 超 20 个 400
    const twentyOne = Array.from({ length: 21 }, (_, i) => ({ fileName: `s${i}.zip`, bytes: zipAlpha }));
    assert.equal(processSkillBatchUpload(twentyOne, { skillsDir, readOnly: false, tmpRoot }).error, 'too_many_files');

    // 非 zip 格式 400
    assert.equal(
      processSkillBatchUpload([{ fileName: 'bad.txt', bytes: zipAlpha }], { skillsDir, readOnly: false, tmpRoot }).error,
      'invalid_format',
    );

    // 单包超 20MB 413
    const huge = { fileName: 'huge.zip', bytes: zipAlpha, size: 20 * 1024 * 1024 + 1 };
    const hugeRes = processSkillBatchUpload([huge], { skillsDir, readOnly: false, tmpRoot });
    assert.equal(hugeRes.status, 413);
    assert.equal(hugeRes.error, 'file_too_large');

    // 缺少 SKILL.md 400
    assert.equal(
      processSkillBatchUpload([{ fileName: 'no.zip', bytes: zipNoSkillMd }], { skillsDir, readOnly: false, tmpRoot }).error,
      'upload_failed',
    );

    // 保留名 _bundles 拒绝
    assert.equal(
      processSkillBatchUpload([{ fileName: 'res.zip', bytes: zipReserved }], { skillsDir, readOnly: false, tmpRoot }).error,
      'upload_failed',
    );

    // 批量重名：整批原子拒绝，不落盘
    const dupRes = processSkillBatchUpload([
      { fileName: 'a1.zip', bytes: zipAlpha },
      { fileName: 'a2.zip', bytes: zipDupAlpha },
    ], { skillsDir, readOnly: false, tmpRoot });
    assert.equal(dupRes.ok, false);
    assert.equal(dupRes.status, 400);
    assert.equal(dupRes.error, 'upload_failed');
    assert.equal(fs.existsSync(path.join(skillsDir, 'alpha')), false, '重名整批失败不得落盘');

    // 成功批量上传
    const okRes = processSkillBatchUpload([
      { fileName: 'alpha.zip', bytes: zipAlpha },
      { fileName: 'beta.zip', bytes: zipBeta },
    ], { skillsDir, readOnly: false, tmpRoot });
    assert.deepEqual(okRes, { ok: true, names: ['alpha', 'beta'], count: 2, revision: 0 });
    assert.equal(fs.existsSync(path.join(skillsDir, 'alpha', 'SKILL.md')), true);
    assert.equal(fs.readFileSync(path.join(skillsDir, 'alpha', 'helper.txt'), 'utf8'), 'hello alpha');
    assert.equal(fs.existsSync(path.join(skillsDir, 'beta', 'SKILL.md')), true);
    // workspace/tmp 已创建且临时子目录已清理
    assert.equal(fs.existsSync(tmpRoot), true);
    assert.deepEqual(fs.readdirSync(tmpRoot), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ── 4. Pre-truncation before masking & bounded SENSITIVE_KV (ReDoS fix) ─────

test('maskSensitiveTextBounded：跨截断边界的密钥仍被脱敏且输出 ≤ maxChars', () => {
  const input = 'prefix_text_12345 api_key=sk-SecretToken9876543210 tail';
  const out = maskSensitiveTextBounded(input, 30);
  assert.equal(out.includes('sk-Secret'), false, out);
  assert.equal(out.includes('api_key='), true, out);
  assert.ok(out.length <= 30, `len=${out.length}`);
});

test('StateDataParser / history-view：大 base64 工具输出预截断与无界脱敏均线性耗时（防 ReDoS）', () => {
  const base64Chunk = 'UEsDBAoAAAAA'.repeat(200_000);
  const nodes = [
    { role: 'ASSISTANT', content: [{ type: 'tool_use', id: 'c1', name: 'read_file', input: {} }] },
    { role: 'TOOL', content: [{ type: 'tool_result', id: 'c1', name: 'read_file', output: [{ type: 'text', text: base64Chunk }], state: 'success' }] },
  ];

  const t0 = performance.now();
  const { messages: msgs } = stateOnlyView(nodes, { toolOutputMaxChars: 8000 });
  const elapsedBounded = performance.now() - t0;
  const call = msgs[0].tool_calls[0];
  assert.equal(call.output.length, 8000);
  assert.equal(call.output_truncated, true);
  assert.equal(call.output_full_length, base64Chunk.length);
  assert.ok(elapsedBounded < 2000, `bounded elapsedMs=${elapsedBounded}`);

  const t1 = performance.now();
  const unbounded = maskSensitiveText(base64Chunk);
  const elapsedUnbounded = performance.now() - t1;
  assert.equal(unbounded.length, base64Chunk.length);
  assert.ok(elapsedUnbounded < 2000, `unbounded elapsedMs=${elapsedUnbounded}`);
});

// ── 5. ESCAPE '!' LIKE escaping in MonitorService ───────────────────────────

test('MonitorService：escapeLike 与 sessions/messages 搜索 SQL 使用 ESCAPE \'!\'', async () => {
  assert.equal(escapeLike('100%_a!b'), '100!%!_a!!b');

  const calls = [];
  const conn = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes('COUNT(*)')) return [[{ c: 0 }]];
      return [[]];
    },
    release() {},
  };
  const pool = { async getConnection() { return conn; } };
  const svc = new MonitorService({ pool, confirmTtlSeconds: 1800, remoteConfirmTtlSeconds: 86400 });

  await svc.sessions({}, { keyword: '100%_a!b', limit: 10, offset: 0 });
  const sessCall = calls.find((c) => c.sql.includes('su.title LIKE ?'));
  assert.ok(sessCall, '应发出 sessions 关键词 SQL');
  assert.equal(sessCall.sql.includes("AND (su.title LIKE ? ESCAPE '!' OR su.session_id LIKE ? ESCAPE '!') "), true);
  assert.deepEqual(sessCall.params.slice(0, 2), ['%100!%!_a!!b%', '%100!%!_a!!b%']);

  calls.length = 0;
  await svc.messages({}, { keyword: '50%_test!', limit: 10, offset: 0 });
  const msgCall = calls.find((c) => c.sql.includes('sm.msg_data LIKE ?'));
  assert.ok(msgCall, '应发出 messages 关键词 SQL');
  assert.equal(msgCall.sql.includes("AND (sm.msg_data LIKE ? ESCAPE '!'"), true);
  assert.equal(msgCall.params.includes('%50!%!_test!!%'), true);
});
