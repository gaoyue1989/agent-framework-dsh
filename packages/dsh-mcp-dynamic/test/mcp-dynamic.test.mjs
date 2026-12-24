import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import McpDynamicService, {
  apply,
  captureChatHeaders,
  isDeniedHeader,
} from '../lib/index.js';

describe('@oaf/dsh-mcp-dynamic', () => {
  it('mounts on Cordis ctx as ctx.mcpDynamic and supports header capture + dynamic tool filtering', async () => {
    const ctx = new Context();
    const fork = ctx.plugin({ name: 'mcp-dynamic', apply }, { enabled: true });
    await new Promise((r) => setImmediate(r));

    assert.ok(ctx.mcpDynamic instanceof McpDynamicService);
    assert.equal(ctx.mcpDynamic.enabled, true);

    assert.equal(isDeniedHeader('host'), true);
    assert.equal(isDeniedHeader('x-tenant-id'), false);
    const captured = captureChatHeaders({ 'x-tenant-id': 'acme', host: 'evil' }, ['X-Tenant-Id', 'Host']);
    assert.equal(captured['x-tenant-id'], 'acme');
    assert.equal(captured.host, undefined);

    const githubMat = {
      connectorKey: 'github',
      version: '1.0.0',
      tools: [{ name: 'list_issues', fullName: 'mcp__github__list_issues', server: 'github' }],
    };
    const jiraMat = {
      connectorKey: 'jira',
      version: '1.0.0',
      tools: [{ name: 'search', fullName: 'mcp__jira__search', server: 'jira' }],
    };
    ctx.mcpDynamic.connectorService.registered.set('github@1.0.0', githubMat);
    ctx.mcpDynamic.connectorService.registered.set('jira@1.0.0', jiraMat);

    const tools = [
      { name: 'echo' },
      { name: 'mcp__github__list_issues' },
      { name: 'mcp__jira__search' },
    ];
    const filtered = ctx.mcpDynamic.filterToolsForTurn(tools, [githubMat]);
    assert.deepEqual(filtered.map((t) => t.name), ['echo', 'mcp__github__list_issues']);

    fork.dispose();
  });
});
