import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MetricsRegistry } from '../lib/actuator-server.js';
import OafServerService from '../lib/index.js';

describe('P0 dsh native bridges (otel + spill-policy)', () => {
  it('MetricsRegistry.attachOtelBridge forwards tool & llm call events to dsh-otel reporter and shuts down cleanly', () => {
    const registry = new MetricsRegistry();
    const events = [];
    let shutdownCalled = false;
    const mockOtel = {
      createEventReporter(opts) {
        assert.equal(opts.url, 'http://127.0.0.1:4318/v1/logs');
        return {
          emit(name, attrs) { events.push({ name, attrs }); },
          shutdown() { shutdownCalled = true; },
        };
      },
    };

    const dispose = registry.attachOtelBridge(mockOtel, { url: 'http://127.0.0.1:4318/v1/logs' });
    registry.incToolCall('read_file', 'ok', 1);
    registry.incLlmCall('gpt-4o', 'ok', 1);

    assert.equal(events.length, 2);
    assert.deepEqual(events[0], { name: 'oaf.tool.call', attrs: { tool: 'read_file', status: 'ok', delta: 1 } });
    assert.deepEqual(events[1], { name: 'oaf.llm.call', attrs: { model: 'gpt-4o', status: 'ok', delta: 1 } });

    dispose();
    assert.equal(shutdownCalled, true);
    // Further increments do not emit after disposal
    registry.incToolCall('echo', 'ok', 1);
    assert.equal(events.length, 2);
  });

  it('applyToolPostHooks delegates oversized output to dsh-spill-policy when ctx.get("spill") is active', () => {
    const bigText = 'x'.repeat(200);
    const fakeService = {
      metricsRegistry: null,
      runtimes: new Map(),
      harnessConfig: { toolEviction: { enabled: true, maxChars: 50, previewChars: 20 } },
      ctx: { get: (k) => (k === 'spill' ? { active: true } : undefined) },
    };
    const decision = { kind: 'accept', content: [{ type: 'text', text: bigText }] };

    // When ctx.get('spill') is active, oaf-server leaves eviction to dsh-spill-policy
    const delegated = OafServerService.prototype.applyToolPostHooks.call(
      fakeService,
      { name: 'read_file', callId: 'c1' },
      { isError: false, content: decision.content },
      decision,
    );
    assert.equal(delegated.content[0].text, bigText);

    // When ctx.get('spill') is absent (headless/unit mode), evictToolOutput fallback runs
    fakeService.ctx = { get: () => undefined };
    const fallback = OafServerService.prototype.applyToolPostHooks.call(
      fakeService,
      { name: 'read_file', callId: 'c1' },
      { isError: false, content: decision.content },
      decision,
    );
    assert.match(fallback.content[0].text, /Tool output truncated: 200 chars exceeds limit of 50 chars/);
  });
});
