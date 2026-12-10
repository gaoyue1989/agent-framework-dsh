/**
 * 身份与会话键命名空间契约单测——规范出处：AF `service/SessionAccessGuard`、
 * `service/SessionKeyNamespace`、`util/PathSafe`（issue #158 / #558）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  pathSafe,
  normalizeRequester,
  isUserIdentity,
  isGatewaySessionId,
  isReservedSessionId,
  isOwner,
  ownedBy,
  establishedOwner,
  ANONYMOUS_USER,
  PLACEHOLDER_USER,
} from '@oaf/oaf-contract/identity';

/** 可编程的 session_user 存储桩：users 集合模拟 existsAsUserId，owners 映射模拟 findUserIdBySession。 */
function storeOf({ users = [], owners = {} } = {}) {
  return {
    existsAsUserId: async sid => users.includes(sid),
    findUserIdBySession: async sid => owners[sid] ?? null,
  };
}

test('PathSafe.sanitize：null/blank → unknown；非法字符与 .. → 下划线；trim、折叠空白、截断 128', () => {
  assert.equal(pathSafe(null), 'unknown');
  assert.equal(pathSafe(undefined), 'unknown');
  assert.equal(pathSafe(''), 'unknown');
  assert.equal(pathSafe('   '), 'unknown');
  assert.equal(pathSafe('acme:thread-1'), 'acme_thread-1', '冒号等 Windows 非法字符 → 下划线');
  // 注意：AF 的非法字符集不含 `/`（斜杠原样保留）——与 AF 一致，不「顺手」多替换
  assert.equal(pathSafe('a/b\\c?d*e"f<g>h|i%j'), 'a/b_c_d_e_f_g_h_i_j');
  assert.equal(pathSafe('..'), 'unknown', '路径遍历 .. → 下划线后只剩下划线 → unknown（AF 的「清空」判定紧跟其后）');
  assert.equal(pathSafe('...'), '_.', '非重叠替换：... → _.（与 Java String.replace 一致）');
  assert.equal(pathSafe('  hello   world  '), 'hello world', '首尾空白去除、连续空白折叠');
  assert.equal(pathSafe('\u0001'), 'unknown', '全部被清理后 → unknown');
  assert.equal(pathSafe('___'), 'unknown');
  assert.equal(pathSafe('x\u007f'), 'x_', '控制字符 DEL → 下划线');
  assert.equal(pathSafe('x'.repeat(129)).length, 128, '超 128 字符截断');
  assert.equal(pathSafe('e2e_run-1_case'), 'e2e_run-1_case', 'e2e 的下划线形态不变形');
});

test('normalizeRequester：头缺失/空白 → debug-user；占位值 → debug-user；其余 pathSafe', () => {
  assert.equal(normalizeRequester(undefined), ANONYMOUS_USER);
  assert.equal(normalizeRequester(''), ANONYMOUS_USER);
  assert.equal(normalizeRequester('  '), ANONYMOUS_USER);
  assert.equal(normalizeRequester('unknown'), ANONYMOUS_USER, '占位归属不构成身份');
  assert.equal(normalizeRequester('UNKNOWN'), 'UNKNOWN', '占位判定大小写敏感（与 AF 一致）');
  assert.equal(normalizeRequester('u-123'), 'u-123');
  assert.equal(normalizeRequester('alice:x'), 'alice_x');
});

test('命名空间判定：用户身份 u-{digits}/debug-user、网关键 gw-{12hex}，均大小写不敏感（网关 hex 除外）', () => {
  assert.equal(isUserIdentity('u-123'), true);
  assert.equal(isUserIdentity('U-123'), true);
  assert.equal(isUserIdentity('u-12a'), false);
  assert.equal(isUserIdentity('u-'), false);
  assert.equal(isUserIdentity('debug-user'), true);
  assert.equal(isUserIdentity('DEBUG-USER'), true);
  assert.equal(isUserIdentity(null), false);

  assert.equal(isGatewaySessionId('gw-0123456789ab'), true);
  assert.equal(isGatewaySessionId('gw-0123456789AB'), false, '严格形态只认小写 hex');
  assert.equal(isGatewaySessionId('gw-0123456789a'), false);

  assert.equal(isReservedSessionId('gw-abc'), true, 'gw- 前缀整体保留');
  assert.equal(isReservedSessionId('GW-abc'), true);
  assert.equal(isReservedSessionId('u-5'), true);
  assert.equal(isReservedSessionId('U-5'), true);
  assert.equal(isReservedSessionId('Debug-User'), true);
  assert.equal(isReservedSessionId('e2e_run-1'), false);
  assert.equal(isReservedSessionId(null), false);
});

test('isOwner：无映射行放行；占位行不构成归属；其余严格相等', () => {
  assert.equal(isOwner(null, 'alice'), true);
  assert.equal(isOwner(PLACEHOLDER_USER, 'alice'), true);
  assert.equal(isOwner('alice', 'alice'), true);
  assert.equal(isOwner('bob', 'alice'), false);
});

test('ownedBy：保留命名空间拒绝；无映射行放行；有映射且 owner ≠ 请求者 → 拒绝', async () => {
  // 保留命名空间：客户端不得以受害者 userId / 网关键认领会话
  assert.equal(await ownedBy(storeOf(), 'u-42', 'u-42'), false);
  assert.equal(await ownedBy(storeOf(), 'gw-0123456789ab', 'alice'), false);

  // 无映射行（存量会话）：任何请求者放行
  assert.equal(await ownedBy(storeOf(), 'sess-1', 'alice'), true);
  assert.equal(await ownedBy(storeOf(), 'sess-1', undefined), true, '匿名请求者同理');

  // 有映射：owner 相同放行，不同拒绝
  const store = storeOf({ owners: { 'sess-a': 'alice', 'sess-b': 'bob', 'sess-p': 'unknown' } });
  assert.equal(await ownedBy(store, 'sess-a', 'alice'), true);
  assert.equal(await ownedBy(store, 'sess-a', 'bob'), false);
  assert.equal(await ownedBy(store, 'sess-a', undefined), false, '匿名不能触碰真实用户会话（fail-closed）');
  assert.equal(await ownedBy(store, 'sess-p', 'carol'), true, '占位行不构成归属主张');

  // sessionId 撞上已有用户身份：仅当它就是请求者自己的 id 才放行
  const clash = storeOf({ users: ['victim'], owners: {} });
  assert.equal(await ownedBy(clash, 'victim', 'attacker'), false);
  assert.equal(await ownedBy(clash, 'victim', 'victim'), true);
});

test('establishedOwner：fail-closed——无映射/占位/不匹配一律 null', async () => {
  const store = storeOf({ owners: { 'sess-a': 'alice', 'sess-p': 'unknown' } });
  assert.equal(await establishedOwner(store, 'sess-a', 'alice'), 'alice');
  assert.equal(await establishedOwner(store, 'sess-a', 'bob'), null);
  assert.equal(await establishedOwner(store, 'sess-none', 'alice'), null);
  assert.equal(await establishedOwner(store, 'sess-p', 'carol'), null);
  assert.equal(await establishedOwner(store, 'u-1', 'u-1'), null, '保留命名空间同样拒绝');
});
