/**
 * @oaf/dsh-exec-host-opensandbox — Reusable dsh ExecHost Cordis plugin for OpenSandbox.
 *
 * Exposes `ctx.execHostOpensandbox` wrapping the generic OpenSandbox HTTP/SSE client primitives
 * and lifecycle manager (`SandboxLifecycleManager`), decoupled from OAF server internals
 * so it can be upstreamed as `@deepseek-ai/dsh-exec-host-opensandbox`.
 *
 * @module @oaf/dsh-exec-host-opensandbox
 */
import { Service } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import * as clientApi from './opensandbox-client.js';
import { SandboxLifecycleManager } from './sandbox-world.js';

export * from './opensandbox-client.js';
export * from './sandbox-world.js';

export const name = 'exec-host-opensandbox';

export class OpenSandboxExecHostService extends Service {
  static Config = z.object({
    enabled: z.boolean().default(false),
    serverUrl: z.string().default(''),
    apiKey: z.string().default(''),
    execdPort: z.number().default(clientApi.EXECD_PORT_DEFAULT),
    timeoutMs: z.number().default(30000),
  });

  constructor(ctx, config = {}) {
    super(ctx, 'execHostOpensandbox');
    this.config = config;
    this.clientApi = clientApi;
  }

  /** Build a bound client config object for OpenSandbox HTTP calls. */
  getClientConfig(overrides = {}) {
    return {
      baseUrl: overrides.baseUrl ?? this.config.serverUrl ?? process.env.OPENSANDBOX_SERVER_URL ?? '',
      apiKey: overrides.apiKey ?? this.config.apiKey ?? process.env.OPENSANDBOX_API_KEY ?? '',
      execdPort: overrides.execdPort ?? this.config.execdPort ?? clientApi.EXECD_PORT_DEFAULT,
      timeoutMs: overrides.timeoutMs ?? this.config.timeoutMs ?? 30000,
    };
  }

  /** Execute a command in a bound OpenSandbox instance. */
  exec(sandboxId, command, overrides = {}) {
    return clientApi.execCommand({ ...this.getClientConfig(overrides), sandboxId, command });
  }

  /** Create a SandboxLifecycleManager instance. */
  createLifecycleManager(options) {
    return new SandboxLifecycleManager(options);
  }
}

export function apply(ctx, config) {
  new OpenSandboxExecHostService(ctx, config ?? {});
}

export default OpenSandboxExecHostService;
