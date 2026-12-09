/**
 * 子路径前缀契约单测——规范出处：AF `util/ExternalUrlSupport`
 * （subpath-routing-design §3.1；e2e X1–X5 / RT2 / RT8 的断言同款）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizePrefix, forwardedPrefix, safeLocationPrefix, externalBase, externalUrlAllowlisted } from '@oaf/oaf-contract/external-url';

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

test('externalUrlAllowlisted（AF ExternalUrlGuard.allowlisted）：scheme/端口/主机/路径段边界，userinfo 与穿越编码一律拒绝', () => {
  const P = ['https://bench.internal:18082/files', 'http://plain.host'];
  const ok = (url, prefixes = P) => assert.notEqual(externalUrlAllowlisted(url, prefixes), null, url);
  const no = (url, prefixes = P) => assert.equal(externalUrlAllowlisted(url, prefixes), null, url);
  // 命中：段边界前缀（/files 与 /files/... 命中，/files-x 不命中）
  ok('https://bench.internal:18082/files');
  ok('https://bench.internal:18082/files/a?name=1#frag');
  no('https://BENCH.INTERNAL:18082/FILES', P), '主机与 scheme 不分大小写，路径分';
  ok('https://bench.internal:18082/files/sub/../x');
  no('https://bench.internal:18082/files-x');
  no('https://bench.internal:18082/');
  // 前缀无路径（= 根）：任意路径放行
  ok('http://plain.host/whatever/deep');
  no('http://plain.host.evil/');
  no('https://plain.host/');
  // scheme / 端口必须一致
  no('http://bench.internal:18082/files');
  no('https://bench.internal:8083/files');
  no('https://bench.internal/files');
  // userinfo / 非 http(s) / 空白名单 / null
  no('https://user:pw@bench.internal:18082/files');
  no('https://@bench.internal:18082/files', P), '空 userinfo 也算 present';
  no('file://bench.internal/files');
  no('javascript:alert(1)');
  no('https://bench.internal:18082/files', []);
  no(null, P);
  // 路径穿越：.. 越界必拒；编码穿越与反斜杠显式拒绝
  no('https://bench.internal:18082/files/..');
  no('https://bench.internal:18082/files/%2e%2e/x');
  no('https://bench.internal:18082/files/a%2fb');
  no('https://bench.internal:18082/files/a\\b'), '反斜杠经 WHATWG 归一前的原样字符串拒绝';
  no('https://user:pw@BENCH.internal:18082/files', P), 'userinfo 拒绝不依赖大小写';
  no('https://bench.internal:18082/%2e/files');
  // 非法前缀跳过不炸；含穿越编码的前缀跳过
  assert.notEqual(externalUrlAllowlisted('https://bench.internal:18082/files', ['::not a url::', 'https://bench.internal:18082/files']), null);
  assert.equal(externalUrlAllowlisted('https://bench.internal:18082/files', ['https://bench.internal:18082/%2e']), null);
});
