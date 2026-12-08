/**
 * MCP 工具的模型可见性（AF McpToolRegistrar 手动注册路径）：ui.app_only 与 ActiveMCP.json 子集过滤。
 * 依据：AF McpToolRegistrar.loadActiveMcpConfig / registerReadOnly；e2e 夹具 mcp-configs/{cards,denied}。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isMcpToolHidden, loadActiveMcp, summarizeMcpServer } from '../../packages/oaf-loader/lib/index.js';

test('loadActiveMcp：无文件 = 不限制（null）；selectedTools → name→enabled（缺 enabled 视为 true）；解析失败回 null', () => {
  const dir = mkdtempSync(join(tmpdir(), 'oaf-activemcp-'));
  assert.equal(loadActiveMcp(dir), null);
  mkdirSync(join(dir, 'srv'));
  const srv = join(dir, 'srv');
  writeFileSync(join(srv, 'ActiveMCP.json'), JSON.stringify({
    selectedTools: [
      { name: 'get_application', enabled: true },
      { name: 'create_application', enabled: false },
      { name: 'confirm_application' },
    ],
  }));
  assert.deepEqual(loadActiveMcp(srv), new Map([['get_application', true], ['create_application', false], ['confirm_application', true]]));
  writeFileSync(join(srv, 'ActiveMCP.json'), '{ not json');
  assert.equal(loadActiveMcp(srv), null);
});

test('isMcpToolHidden：app_only 与 enabled=false 不对模型暴露；未列出的工具照常注册', () => {
  const meta = summarizeMcpServer({
    server: 'denied',
    ui: { app_only: { confirm_application: 'ui://approval/application-form.html' } },
  }, { activeMcp: new Map([['get_application', true], ['create_application', false]]) });
  assert.equal(isMcpToolHidden(meta, 'get_application'), false);
  assert.equal(isMcpToolHidden(meta, 'create_application'), true);
  assert.equal(isMcpToolHidden(meta, 'confirm_application'), true);
  assert.equal(isMcpToolHidden(meta, 'unlisted_tool'), false);
  assert.equal(isMcpToolHidden(summarizeMcpServer({ server: 's' }), 'x'), false);
  assert.equal(isMcpToolHidden(summarizeMcpServer({ server: 's', ui: { app_only: true } }), 'x'), true);
});
