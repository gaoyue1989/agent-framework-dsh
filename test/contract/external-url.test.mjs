/**
 * 子路径前缀契约单测——规范出处：AF `util/ExternalUrlSupport`
 * （subpath-routing-design §3.1；e2e X1–X5 / RT2 / RT8 的断言同款）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizePrefix, forwardedPrefix, safeLocationPrefix, externalBase } from '@oaf/oaf-contract/external-url';

test('normalizePrefix：去空白、多值取首、剥全部尾斜杠；"/" 与空值归一为 null', () => {
  assert.equal(normalizePrefix(null), null);
  assert.equal(normalizePrefix(''), null);
  assert.equal(normalizePrefix('   '), null);
  assert.equal(normalizePrefix('/'), null);
  assert.equal(normalizePrefix('///'), null);
  assert.equal(normalizePrefix(' /agent/e2e-x/ '), '/agent/e2e-x', 'X1：尾斜杠归一');
  assert.equal(normalizePrefix('/agent/e2e-x///'), '/agent/e2e-x');
  assert.equal(normalizePrefix('/agent/a, /agent/b'), '/agent/a', '多值头取首');
});

test('forwardedPrefix：读 x-forwarded-prefix；无头 → null', () => {
  assert.equal(forwardedPrefix({}), null);
  assert.equal(forwardedPrefix({ 'x-forwarded-prefix': '/agent/e2e-x' }), '/agent/e2e-x');
  assert.equal(forwardedPrefix({ 'x-forwarded-prefix': '/' }), null);
});

test('safeLocationPrefix：302 出口只认以单个 / 开头的前缀（防开放重定向，issue #116）', () => {
  const of = value => safeLocationPrefix({ 'x-forwarded-prefix': value });
  assert.equal(of('/agent/e2e-x'), '/agent/e2e-x');
  assert.equal(of('//evil.com'), null, '协议相对 → 拒绝');
  assert.equal(of('http://evil.com'), null, '绝对 URL → 拒绝');
  assert.equal(of('/agent/\\evil'), null, '反斜杠 → 拒绝');
  assert.equal(of('/agent /x'), null, '空白 → 拒绝');
  assert.equal(of('/agent/\u0001x'), null, '控制字符 → 拒绝');
  assert.equal(of(null), null);
});

test('externalBase：scheme/host 优先取代理声明（多值取首），缺失回落本跳观察值；无前缀头 → null', () => {
  // X2：X-Forwarded-Proto + X-Forwarded-Host 还原外部源
  assert.equal(externalBase({
    'x-forwarded-prefix': '/agent/e2e-x/',
    'x-forwarded-proto': 'https',
    'x-forwarded-host': 'e2e-entry.example',
  }), 'https://e2e-entry.example/agent/e2e-x');
  // 多值取首
  assert.equal(externalBase({
    'x-forwarded-prefix': '/agent/x',
    'x-forwarded-proto': 'https, http',
    'x-forwarded-host': 'a.example, b.example',
  }), 'https://a.example/agent/x');
  // 缺失回落：scheme 观察值、host 头
  assert.equal(externalBase({ 'x-forwarded-prefix': '/agent/x', host: 'h:8100' }, { scheme: 'http' }), 'http://h:8100/agent/x');
  assert.equal(externalBase({ 'x-forwarded-prefix': '/agent/x' }, { scheme: 'https', serverNamePort: 'srv:9091' }), 'https://srv:9091/agent/x');
  // X5：无前缀头 → null（响应体不带 base_url 键）
  assert.equal(externalBase({ 'x-forwarded-proto': 'https', host: 'h' }), null);
});
