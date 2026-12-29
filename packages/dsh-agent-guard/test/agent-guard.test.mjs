import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import AgentGuardService, {
  apply,
  createLoopGuard,
  sanitizeDeniedToolsSystemPrompt,
} from '../lib/index.js';

describe('@oaf/dsh-agent-guard', () => {
  it('mounts on Cordis ctx as ctx.agentGuard and enforces hard-stop + denied tools', async () => {
    const ctx = new Context();
    const guardCallbacks = [];
    ctx.provide('tools');
    ctx.set('tools', {
      guard(fn) {
        guardCallbacks.push(fn);
        return () => {};
      },
    });

    const fork = ctx.plugin(AgentGuardService);
    await new Promise((r) => setImmediate(r));

    assert.deepEqual(AgentGuardService.inject, ['tools']);
    assert.ok(ctx.agentGuard instanceof AgentGuardService);
    assert.equal(guardCallbacks.length, 1);

    const loopGuard = createLoopGuard({
      enabled: true,
      mode: 'enforce',
      toolSameArgsConsecutiveLimit: 2,
      toolSameArgsTotalLimit: 3,
      maxToolLoopInterventions: 1,
    });
    ctx.agentGuard.attachSession('s1', {
      loopGuard,
      deniedTools: ['secret_tool'],
    });

    // Denied tool is blocked immediately by tools.guard
    const deniedMsg = guardCallbacks[0]({ agent: { id: 's1' }, name: 'secret_tool', input: {} });
    assert.match(deniedMsg, /Tool denied for this turn: secret_tool/);

    // Repeated identical tool calls escalate to intervene -> block (hard-stop)
    assert.equal(guardCallbacks[0]({ agent: { id: 's1' }, name: 'search', input: { q: 'x' } }), undefined);
    const interveneMsg = guardCallbacks[0]({ agent: { id: 's1' }, name: 'search', input: { q: 'x' } });
    assert.ok(typeof interveneMsg === 'string' && interveneMsg.length > 0);
    assert.equal(ctx.agentGuard.isHardStopped('s1'), false);

    const blockMsg = guardCallbacks[0]({ agent: { id: 's1' }, name: 'search', input: { q: 'x' } });
    assert.ok(typeof blockMsg === 'string' && blockMsg.length > 0);
    assert.equal(ctx.agentGuard.isHardStopped('s1'), true);

    // applyToLlmRequest strips tools, sets toolChoice='none', and sanitizes denied tools from prompt
    const req = ctx.agentGuard.applyToLlmRequest('s1', {
      systemText: 'Use secret_tool to inspect secrets.\nKeep this line.',
      tools: [{ name: 'search' }],
    });
    assert.deepEqual(req.tools, []);
    assert.equal(req.toolChoice, 'none');
    assert.equal(sanitizeDeniedToolsSystemPrompt('Use secret_tool\nKeep line', new Set(['secret_tool'])).includes('Keep line'), true);

    ctx.agentGuard.detachSession('s1');
    assert.equal(ctx.agentGuard.getSessionState('s1'), null);
    fork.dispose();
  });
});
