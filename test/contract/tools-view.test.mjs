/**
 * GET /tools 视图（AF ToolController.listTools 的对位）。依据：AF ToolController.java；金标准
 * e2e/af/golden/af/tools.json、tools-internal.json（e2e 夹具：mcp-configs 的 approval / bench / cards / denied / order）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildToolsView } from '../../packages/oaf-server/lib/tools-view.js';

const GOLDEN = (name) => JSON.parse(readFileSync(new URL(`../../e2e/af/golden/af/${name}.json`, import.meta.url), 'utf8')).body;
const byName = (tools) => [...tools].sort((a, b) => a.name.localeCompare(b.name));

const meta = (server, extra = {}) => ({ server, uiMap: {}, appOnlyAll: false, appOnlySet: new Set(), activeMcp: null, directReturn: new Set(), ...extra });
/** e2e 夹具的五个 MCP 注册（.af-e2e …/fixtures/agent-config/mcp-configs）。 */
const SERVERS = [
  meta('approval', { uiMap: { show_application_form: 'ui://approval/application-form.html' } }),
  meta('bench'),
  meta('cards', { appOnlySet: new Set(['confirm_application']), uiMap: { confirm_application: 'ui://approval/application-form.html' }, activeMcp: new Map([['create_application', false], ['get_application', false], ['show_application_form', false], ['submit_application', false]]) }),
  meta('denied', { activeMcp: new Map([['get_application', true], ['create_application', false], ['show_application_form', false], ['confirm_application', false], ['submit_application', false]]) }),
  meta('order', { directReturn: new Set(['render_confirm_card', 'submit_order', 'broken_render', 'empty_render', 'render_chart_png', 'render_two_part_card']) }),
];
const mcp = (server, tool) => `mcp__${server}__${tool}`;
const registry = [
  mcp('approval', 'create_application'), mcp('approval', 'get_application'), mcp('approval', 'show_application_form'), mcp('approval', 'confirm_application'), mcp('approval', 'submit_application'),
  mcp('bench', 'bench_echo'), mcp('bench', 'check_oaf_package'), mcp('bench', 'create_oaf_zip'),
  mcp('cards', 'create_application'), mcp('cards', 'get_application'), mcp('cards', 'show_application_form'), mcp('cards', 'submit_application'), mcp('cards', 'confirm_application'),
  mcp('denied', 'get_application'), mcp('denied', 'create_application'), mcp('denied', 'show_application_form'), mcp('denied', 'confirm_application'), mcp('denied', 'submit_application'),
  ...['broken_render', 'empty_render', 'lookup_order', 'notify_warehouse', 'render_chart_png', 'render_confirm_card', 'render_two_part_card', 'submit_order'].map((t) => mcp('order', t)),
  ...['echo', 'get_current_time', 'present_file', 'present_files', 'present_url', 'read_file', 'write_file', 'memory_search', 'bench_echo'],
];
const descriptions = new Map(GOLDEN('tools-internal').tools.filter((t) => t.category === 'mcp').map((t) => [t.fullName, t.description]));
const INTERNAL = ['echo', 'get_current_time', 'present_file', 'present_files', 'present_url'];
const view = (extra = {}) => buildToolsView({
  registryNames: registry, mcpServers: SERVERS, mcpSchemaOf: (name) => ({ description: descriptions.get(name) ?? '' }),
  internalTools: INTERNAL, sdkVisible: () => true, includeInternal: false, ...extra,
});

test('/tools（公开）：MCP 条目含 appOnly 标记与 sessionControllable=false；ActiveMCP 关闭的不列；计数与 sessionTools 汇总', () => {
  // 条目先后不是契约（AF 取配置目录迭代序）：两侧都按名排序后比
  const golden = { ...GOLDEN('tools'), tools: byName(GOLDEN('tools').tools) };
  const body = { ...view(), tools: byName(view().tools) };
  assert.equal(body.totalCount, 18);
  assert.equal(body.mcpCount, 18);
  assert.equal(body.internalCount, 0);
  assert.equal(body.sdkInternalCount, 0);
  assert.equal(body.sessionTools.count, 22);
  assert.deepEqual(body.tools.find((t) => t.name === 'confirm_application' && t.server === 'cards'),
    { name: 'confirm_application', fullName: 'mcp__cards__confirm_application', server: 'cards', category: 'mcp', sessionControllable: false, description: descriptions.get('mcp__cards__confirm_application'), appOnly: true, uiResourceUri: 'ui://approval/application-form.html' });
  assert.equal(body.tools.find((t) => t.fullName === 'mcp__order__submit_order').directReturn, true);
  assert.equal(body.tools.some((t) => t.server === 'cards' && t.name !== 'confirm_application'), false, 'ActiveMCP enabled=false 的工具未注册');
});

test('/tools?includeInternal=true：自定义工具进 tools 尾部（declared/category/source/sessionControllable），SDK 内置单列且恒不可控', () => {
  const raw = GOLDEN('tools-internal');
  const golden = { ...raw, tools: byName(raw.tools) };
  const view1 = view({ includeInternal: true });
  const body = { ...view1, tools: byName(view1.tools) };
  assert.deepEqual(body.tools.filter((t) => t.category === 'internal')[0], { declared: false, category: 'internal', source: 'builtin', name: 'echo', sessionControllable: true });
  assert.equal(body.sdkInternal.length, 21);
  assert.deepEqual(body.sdkInternal[0], { category: 'sdk', source: 'sdk', name: 'edit_file', sessionControllable: false });
});

test('记忆关断（AGENT_MEMORY_ENABLED=false）：sdkInternal 无 memory_*（上游 e2e MEM1）；?tools= 白名单只裁视图', () => {
  const off = view({ includeInternal: true, sdkVisible: (name) => !name.startsWith('memory_') });
  assert.deepEqual(off.sdkInternal.filter((t) => t.name.startsWith('memory_')), []);
  assert.equal(off.sdkInternalCount, 18);
  assert.deepEqual(view({ includeInternal: true }).sdkInternal.filter((t) => t.name.startsWith('memory_')).map((t) => t.name), ['memory_get', 'memory_save', 'memory_search']);
  const filtered = view({ whitelist: ['bench_echo'] });
  assert.deepEqual(filtered.tools.map((t) => t.fullName), ['mcp__bench__bench_echo', 'mcp__cards__confirm_application'], '白名单外的 MCP 被裁掉，appOnly 条目保留（仅卡片可调，不进白名单解析集）');
  assert.equal(filtered.mcpCount, 2);
  assert.equal(filtered.sessionTools.count, 22, 'sessionTools 汇总不受 ?tools= 裁剪');
});
