/**
 * OAF 配置热重载纯逻辑（指纹扫描、变更分流、HTTP 参数解析与响应格式化）。
 * 规范出处：AF AdminReloadController.java / OafReloadService.java。
 *
 * @module @oaf/oaf-loader/reload
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const VALID_SCOPES = new Set(['auto', 'mcp', 'agent']);

function statToken(filePath) {
  try {
    const st = statSync(filePath, { bigint: true });
    if (!st.isFile()) return null;
    return `${st.mtimeNs}:${st.size}`;
  } catch {
    return null;
  }
}

function walkRegularFiles(dir, files) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkRegularFiles(full, files);
    } else if (entry.isFile()) {
      const token = statToken(full);
      if (token != null) files[full] = token;
    }
  }
}

/**
 * 指纹扫描（AF OafReloadService.scanFingerprint 1:1）：
 * AGENTS.md + configDir 下所有非 skills 子目录的逐文件 mtime+size。
 */
export function scanConfigFingerprint(configDir) {
  const files = {};
  const agentsMdPath = join(configDir, 'AGENTS.md');
  const agentsToken = statToken(agentsMdPath);
  if (agentsToken != null) files[agentsMdPath] = agentsToken;
  const agentsMd = agentsToken ?? 'missing';

  if (existsSync(configDir)) {
    let entries = [];
    try {
      entries = readdirSync(configDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch { /* 忽略不可读目录 */ }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      // 跳过 skills（skills 动态加载有自己的每轮重扫，指纹不含它避免高频触发）
      if (entry.name === 'skills') continue;
      walkRegularFiles(join(configDir, entry.name), files);
    }
  }
  return { agentsMd, files };
}

/** 两个指纹快照是否完全一致（AGENTS.md 状态 + 全部文件路径与 mtime:size）。 */
export function fingerprintsEqual(a, b) {
  if (!a || !b) return false;
  if (a.agentsMd !== b.agentsMd) return false;
  const aKeys = Object.keys(a.files ?? {});
  const bKeys = Object.keys(b.files ?? {});
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (a.files[k] !== b.files[k]) return false;
  }
  return true;
}

/** 比对新旧指纹，判定变更类型（不变 / 仅 MCP 配置变 / AGENTS.md 变）。 */
export function detectConfigChanges(oldFp, curFp) {
  if (!oldFp) return { changed: true, agentsMdChanged: true, mcpChanged: true };
  if (fingerprintsEqual(oldFp, curFp)) {
    return { changed: false, agentsMdChanged: false, mcpChanged: false };
  }
  const agentsMdChanged = oldFp.agentsMd !== curFp.agentsMd;
  return { changed: true, agentsMdChanged, mcpChanged: !agentsMdChanged };
}

/** 解析 POST /admin/reload 查询参数（scope 缺省 auto，校验合法枚举；server 可选去空白）。 */
export function parseReloadRequest(reqUrl) {
  const url = new URL(reqUrl || '/admin/reload', 'http://x');
  const rawScope = url.searchParams.get('scope');
  const scope = rawScope === null || rawScope === '' ? 'auto' : rawScope;
  if (!VALID_SCOPES.has(scope)) {
    return {
      ok: false,
      status: 400,
      body: { error: `invalid scope: ${scope} (expected auto|mcp|agent)` },
    };
  }
  const rawServer = url.searchParams.get('server');
  const server = rawServer && rawServer.trim() ? rawServer.trim() : null;
  return { ok: true, scope, server };
}

/** 格式化 GET /admin/reload 响应体（AF AdminReloadController.status）。 */
export function formatReloadStatus(registeredServers) {
  return {
    scope: 'status',
    registeredServers: Array.isArray(registeredServers) ? registeredServers : [],
  };
}

/** 格式化 POST /admin/reload 响应体（AF AdminReloadController.toMap）。 */
export function formatReloadResult(result) {
  const out = {
    scope: result.scope,
    fingerprint_changed: Boolean(result.fingerprintChanged),
    agent_rebuilt: Boolean(result.agentRebuilt),
    mcp_servers: Array.isArray(result.mcpServers) ? result.mcpServers : [],
  };
  if (result.error != null) out.error = result.error;
  return out;
}
