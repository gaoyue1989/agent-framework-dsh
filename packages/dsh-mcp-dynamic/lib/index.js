/**
 * @oaf/dsh-mcp-dynamic — Reusable dsh MCP plugin complementing `@deepseek-ai/dsh-mcp-manager`:
 * 1. Per-request dynamic header forwarding (`AsyncLocalStorage` context + header injection)
 * 2. Streamable HTTP / SSE fetch compatibility wrapper
 * 3. TTL + ETag (`If-None-Match` 304) remote connector catalog & per-turn dynamic tool filtering
 *
 * Designed with zero OAF-server coupling so it can be upstreamed into `@deepseek-ai/dsh-mcp-manager`.
 *
 * @module @oaf/dsh-mcp-dynamic
 */
import { Service } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import {
  DynamicConnectorService,
  parseDynamicConnectorConfig,
} from './dynamic-connectors.js';

export * from './mcp-headers.js';
export * from './mcp-fetch-compat.js';
export * from './dynamic-connectors.js';

export const name = 'mcp-dynamic';

export class McpDynamicService extends Service {
  static Config = z.object({
    enabled: z.boolean(),
    registryBaseUrl: z.string(),
    internalToken: z.string(),
    cacheTtlSeconds: z.number(),
  });

  constructor(ctx, config = {}) {
    super(ctx, 'mcpDynamic');
    this.config = config;
    const envCfg = parseDynamicConnectorConfig(process.env);
    this.connectorService = new DynamicConnectorService({
      ...envCfg,
      ...(config.enabled !== undefined ? { enabled: config.enabled } : {}),
      ...(config.registryBaseUrl ? { registryBaseUrl: config.registryBaseUrl } : {}),
      ...(config.internalToken ? { internalToken: config.internalToken } : {}),
      ...(config.cacheTtlSeconds !== undefined ? { cacheTtlSeconds: config.cacheTtlSeconds } : {}),
    });
  }

  get enabled() {
    return Boolean(this.connectorService.enabled);
  }

  listDynamicTools(connectors) {
    return this.connectorService.listDynamicTools(connectors);
  }

  filterToolsForTurn(tools, connectorNames) {
    return this.connectorService.filterToolsForTurn(tools, connectorNames);
  }

  resolveForTurn(requestMetadata) {
    return this.connectorService.resolveForTurn(requestMetadata);
  }
}

export function apply(ctx, config) {
  new McpDynamicService(ctx, config ?? {});
}

export default McpDynamicService;
