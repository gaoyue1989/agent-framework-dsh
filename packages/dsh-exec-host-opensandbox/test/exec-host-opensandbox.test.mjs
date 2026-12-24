import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import OpenSandboxExecHostService, {
  apply,
  EXECD_PORT_DEFAULT,
  SandboxLifecycleManager,
} from '../lib/index.js';

describe('@oaf/dsh-exec-host-opensandbox', () => {
  it('mounts on Cordis ctx as ctx.execHostOpensandbox and exposes client config & lifecycle manager', async () => {
    const ctx = new Context();
    const fork = ctx.plugin({ name: 'exec-host-opensandbox', apply }, {
      enabled: true,
      serverUrl: 'http://127.0.0.1:9999',
      apiKey: 'test-key',
    });
    await new Promise((r) => setImmediate(r));

    assert.ok(ctx.execHostOpensandbox instanceof OpenSandboxExecHostService);
    const cfg = ctx.execHostOpensandbox.getClientConfig();
    assert.equal(cfg.baseUrl, 'http://127.0.0.1:9999');
    assert.equal(cfg.apiKey, 'test-key');
    assert.equal(cfg.execdPort, EXECD_PORT_DEFAULT);
    assert.equal(typeof ctx.execHostOpensandbox.createLifecycleManager, 'function');
    assert.equal(typeof SandboxLifecycleManager, 'function');

    fork.dispose();
  });
});
