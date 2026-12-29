/**
 * OAF 包加载插件（设计 §5.4）：AGENTS.md frontmatter → 系统提示词段；mcp-configs →
 * dsh-mcp-client 桥（fail-soft）；权限三态 / ui.resources / skills 目录 → 元数据服务
 * （oafLoader）供 oaf-server 的 API 面与 HITL 桥消费。
 *
 * @module @oaf/oaf-loader
 */
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Service } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import yaml from 'js-yaml';
import { defineTool } from '@deepseek-ai/dsh-tools';
import * as McpClient from '@deepseek-ai/dsh-mcp-client';
import { parseUserHeaderRule } from './mcp-headers.js';
import { registerMcpCompatUrl } from './mcp-fetch-compat.js';
import {
  scanConfigFingerprint,
  fingerprintsEqual,
  detectConfigChanges,
  parseReloadRequest,
  formatReloadStatus,
  formatReloadResult,
} from './reload.js';

/** 单个 MCP server 启动挂载默认超时（ms），避免远端挂起阻塞 Pod 就绪。 */
export const DEFAULT_MCP_STARTUP_TIMEOUT_MS = 15_000;

/** Cordis 插件名（Loader 诊断用）。 */
export const name = 'oaf-loader';

export { isMcpToolHidden } from '@oaf/oaf-contract/mcp-visibility';
export {
  scanConfigFingerprint,
  fingerprintsEqual,
  detectConfigChanges,
  parseReloadRequest,
  formatReloadStatus,
  formatReloadResult,
};

/** 解析 AGENTS.md：`---` frontmatter + body 提示词。无 frontmatter 时整体视为提示词。 */
export function parseAgentsMarkdown(raw) {
  const text = String(raw ?? '');
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return { frontmatter: {}, body: text.trim() };
  const loaded = yaml.load(m[1]);
  if (loaded != null && (typeof loaded !== 'object' || Array.isArray(loaded))) {
    throw new Error('Invalid AGENTS.md frontmatter: expected YAML mapping');
  }
  return { frontmatter: loaded ?? {}, body: m[2].trim() };
}

/** 解析 SKILL.md frontmatter（宽松：取 name/displayName/description/version；displayName 为 AF 的中文显示名键，缺省空串）。 */
export function parseSkillMarkdown(raw, fallbackName) {
  const { frontmatter } = parseAgentsMarkdown(raw);
  return {
    name: String(frontmatter.name ?? fallbackName),
    displayName: String(frontmatter.displayName ?? ''),
    description: String(frontmatter.description ?? ''),
    version: String(frontmatter.version ?? ''),
  };
}

/** 将字符串中的 `${ENV_VAR}` 或 `${ENV_VAR:-default}` 替换为环境变量值。 */
export function interpolateEnv(value, env = process.env) {
  if (value == null) return '';
  return String(value).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-(.*?))?\}/g, (_m, varName, fallback) => {
    const resolved = env[varName];
    if (resolved !== undefined && resolved !== '') return String(resolved);
    return fallback !== undefined ? fallback : '';
  });
}

/**
 * 解析 MCP 静态请求头：对 `connection.headers` 做 `${ENV_VAR}` 插值，
 * 并支持 `auth.token`（插值后若未显式设置 Authorization 头则注入 `Bearer <token>`）。
 */
export function resolveMcpStaticHeaders(oafConfig, env = process.env) {
  const headers = {};
  const rawHeaders = oafConfig?.connection?.headers;
  if (rawHeaders && typeof rawHeaders === 'object' && !Array.isArray(rawHeaders)) {
    for (const [key, val] of Object.entries(rawHeaders)) {
      if (val == null) continue;
      headers[key] = interpolateEnv(val, env);
    }
  }
  const rawToken = oafConfig?.auth?.token;
  if (rawToken != null) {
    const token = interpolateEnv(rawToken, env).trim();
    if (token) {
      const hasAuth = Object.keys(headers).some(
        (k) => k.toLowerCase() === 'authorization' && String(headers[k]).trim() !== '',
      );
      if (!hasAuth) {
        headers.Authorization = /^Bearer\s+/i.test(token) ? token : `Bearer ${token}`;
      }
    }
  }
  return headers;
}

/** OAF mcp-configs/connection.type → dsh-mcp-client transport 映射。 */
export function toMcpClientConfig(serverName, oafConfig, { failOnStartupError = false, env = process.env } = {}) {
  const connection = oafConfig?.connection ?? {};
  const type = String(connection.type ?? '').toLowerCase();
  const server = oafConfig?.server ?? serverName;
  if (type === 'streamablehttp' || type === 'streamable_http' || type === 'streamable-http' || type === 'sse' || type === 'http') {
    return {
      transport: 'streamable-http',
      serverName: server,
      url: String(connection.url ?? ''),
      headers: resolveMcpStaticHeaders(oafConfig, env),
      failOnStartupError,
    };
  }
  throw new Error(`oaf-loader: 暂不支持的 MCP connection.type: ${connection.type}（server=${server}）`);
}

/**
 * OAF permissions.tools 三态收集（AF 语义：allow | ask | deny；MCP 显式规则 > frontmatter 声明 > 自动放行；
 * 同时合并 frontmatter.deniedTools 到 deny 集合）。
 */
export function parsePermissionTools(frontmatter, oafMcpConfigs = []) {
  const allow = new Set();
  const ask = new Set();
  const deny = new Set();
  const applyState = (tool, rawState) => {
    const name = String(tool ?? '').trim();
    const state = String(rawState ?? '').trim().toLowerCase();
    if (!name || (state !== 'allow' && state !== 'ask' && state !== 'deny')) return;
    allow.delete(name);
    ask.delete(name);
    deny.delete(name);
    if (state === 'allow') allow.add(name);
    else if (state === 'ask') ask.add(name);
    else deny.add(name);
  };
  const collect = (tools) => {
    for (const [tool, state] of Object.entries(tools ?? {})) {
      applyState(tool, state);
    }
  };
  collect(frontmatter?.config?.permission?.tools);
  for (const cfg of oafMcpConfigs) collect(cfg?.permissions?.tools);
  const fmDenied = Array.isArray(frontmatter?.deniedTools) ? frontmatter.deniedTools : [];
  for (const tool of fmDenied) {
    applyState(tool, 'deny');
  }
  return { allow, ask, deny };
}

/** 解析 AGENTS.md frontmatter 中的配置标志（permissionMode / requireConfirmation / sandboxEnabled / deniedTools）。 */
export function parseOafConfigFlags(frontmatter, permission = { allow: new Set(), ask: new Set(), deny: new Set() }) {
  const cfg = frontmatter?.config ?? {};
  const rawMode = cfg?.permission?.mode;
  const permissionMode = rawMode != null && String(rawMode).trim() !== '' ? String(rawMode).trim() : null;
  const rawConfirm = cfg?.require_confirmation ?? cfg?.requireConfirmation;
  const requireConfirmation = rawConfirm === true || String(rawConfirm ?? '').trim().toLowerCase() === 'true';
  const rawSandbox = cfg?.sandbox?.enabled;
  const sandboxEnabled = rawSandbox === true || String(rawSandbox ?? '').trim().toLowerCase() === 'true';
  const deniedTools = new Set(permission?.deny ?? []);
  if (Array.isArray(frontmatter?.deniedTools)) {
    for (const t of frontmatter.deniedTools) {
      const name = String(t ?? '').trim();
      if (name) deniedTools.add(name);
    }
  }
  return { permissionMode, requireConfirmation, sandboxEnabled, deniedTools };
}

/**
 * ActiveMCP.json 子集声明（AF McpToolRegistrar.loadActiveMcpConfig）：selectedTools → 工具名→enabled
 * （缺 enabled 视为 true）。无文件或解析失败回 null = 不限制。
 * @param {string} serverDir mcp-configs/<server>/
 * @returns {Map<string, boolean>|null}
 */
export function loadActiveMcp(serverDir) {
  const file = join(serverDir, 'ActiveMCP.json');
  if (!existsSync(file)) return null;
  try {
    const node = JSON.parse(readFileSync(file, 'utf8'));
    const result = new Map();
    for (const tool of Array.isArray(node?.selectedTools) ? node.selectedTools : []) {
      result.set(String(tool?.name ?? ''), tool?.enabled === undefined ? true : tool.enabled === true);
    }
    return result;
  } catch (err) {
    console.warn(`oaf-loader: ActiveMCP.json 解析失败（不限制）: ${file}: ${err?.message ?? err}`);
    return null;
  }
}

/** 每个 MCP server 的展示元数据（/mcp、/tools、ui 元数据来源）。
 *  ui.app_only 三形态：true（整 server）/ {tool: uiRef}（逐工具）/ 缺省。 */
export function summarizeMcpServer(oafConfig, { activeMcp = null, env = process.env } = {}) {
  const uiTools = oafConfig?.ui?.tools ?? {};
  const uiMap = {};
  for (const [tool, ref] of Object.entries(uiTools)) {
    uiMap[tool] = typeof ref === 'string' ? ref : String(ref?.resource_uri ?? ref?.resourceUri ?? '');
  }
  const appOnlyRaw = oafConfig?.ui?.app_only;
  const appOnlySet = new Set();
  let appOnlyAll = false;
  if (appOnlyRaw === true) appOnlyAll = true;
  else if (appOnlyRaw && typeof appOnlyRaw === 'object') {
    for (const [tool, ref] of Object.entries(appOnlyRaw)) {
      appOnlySet.add(tool);
      if (!uiMap[tool]) uiMap[tool] = typeof ref === 'string' ? ref : String(ref?.resource_uri ?? ref?.resourceUri ?? '');
    }
  }
  // userHeaders 双通道统一解析（headers / arguments 两节；AF parseUserHeaderRule 同口径）
  const userHeaders = parseUserHeaderRule(oafConfig?.userHeaders);
  const csp = oafConfig?.ui?.csp ?? {};
  const rawConnectDomains = Array.isArray(csp.connectDomains)
    ? csp.connectDomains
    : (Array.isArray(csp.connect_domains) ? csp.connect_domains : []);
  const rawResourceDomains = Array.isArray(csp.resourceDomains)
    ? csp.resourceDomains
    : (Array.isArray(csp.resource_domains) ? csp.resource_domains : []);
  return {
    server: String(oafConfig?.server ?? ''),
    vendor: String(oafConfig?.vendor ?? ''),
    version: String(oafConfig?.version ?? ''),
    connectionType: String(oafConfig?.connection?.type ?? ''),
    url: String(oafConfig?.connection?.url ?? ''),
    uiMap,
    appOnlyAll,
    appOnlySet,
    /** 工具名 → enabled（ActiveMCP.json；null = 不限制） */
    activeMcp,
    /** 结果直返的工具（config.yaml direct_return.tools）：输出直接呈现给用户，本轮不再调模型 */
    directReturn: new Set((Array.isArray(oafConfig?.direct_return?.tools) ? oafConfig.direct_return.tools : []).map(String)),
    userHeaders,
    /** 连接静态凭据（config connection.headers + auth.token，含 ${ENV_VAR} 插值；仅发现/连接，调用期被用户级值覆盖） */
    staticHeaders: resolveMcpStaticHeaders(oafConfig, env),
    /** 卡片资源 CSP 域名白名单（兼容 camelCase connectDomains/resourceDomains 与 snake_case connect_domains/resource_domains；AF UiCsp） */
    uiCsp: {
      connectDomains: rawConnectDomains.map(String),
      resourceDomains: rawResourceDomains.map(String),
    },
  };
}

/**
 * 全部 server 声明的透传头名并集（getForwardHeaderNames）：chat 入口捕获名单。
 * 已 lowercase、已过解析期 denylist（parseUserHeaderRule 剔除非法取值源时同步）。
 */
export function collectForwardHeaderNames(mcpMeta) {
  const names = new Set();
  for (const meta of mcpMeta.values()) {
    // headers 与 arguments 两节均可声明 reqHeader:*（AF getForwardHeaderNames 同口径）
    for (const section of [meta?.userHeaders?.headers, meta?.userHeaders?.arguments]) {
      for (const metaKey of Object.values(section ?? {})) {
        if (String(metaKey).startsWith('reqHeader:')) names.add(String(metaKey).slice('reqHeader:'.length));
      }
    }
  }
  return names;
}

/**
 * 直连 MCP streamable-http 工具调用（S5 userHeaders per-call 注入的执行路径）：
 * initialize → initialized → tools/call（params._meta 协议双通道 + 动态 HTTP header）。
 * 每次调用独立会话；响应兼容 application/json 与 text/event-stream 两种回包。
 */
export async function directMcpToolCall(url, rawName, args, { dynamicHeaders = {}, staticHeaders = {}, meta, timeoutMs = 60_000 } = {}) {
  const baseHeaders = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...staticHeaders,
  };
  // tools/call 段才带用户级动态头（AF：静态 header 仅用于连接初始化与 tools/list 发现）
  const callHeaders = { ...baseHeaders, ...dynamicHeaders };
  const call = async (payload, headers = baseHeaders) => {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const sid = res.headers.get('mcp-session-id');
    const ct = res.headers.get('content-type') ?? '';
    const text = await res.text();
    let json;
    if (ct.includes('text/event-stream')) {
      for (const line of text.split('\n')) {
        if (line.startsWith('data:')) {
          try {
            const evt = JSON.parse(line.slice(5).trim());
            if (evt.id !== undefined || evt.result || evt.error) { json = evt; break; }
          } catch { /* 跳过坏行 */ }
        }
      }
    } else {
      try { json = JSON.parse(text); } catch { /* 下面统一报错 */ }
    }
    if (!json) throw new Error(`MCP 响应不可解析（http ${res.status}）`);
    return { json, sid };
  };
  const init = await call({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'oaf-runtime', version: '1.0.0' } },
  });
  if (init.json.error) throw new Error(`MCP initialize 失败: ${init.json.error.message ?? ''}`);
  const sessionHeaders = init.sid ? { 'Mcp-Session-Id': init.sid } : {};
  await fetch(url, {
    method: 'POST',
    headers: { ...baseHeaders, ...sessionHeaders },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    signal: AbortSignal.timeout(timeoutMs),
  }).catch(() => {});
  const result = await call({
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: rawName, arguments: args ?? {}, ...(meta ? { _meta: meta } : {}) },
  }, { ...callHeaders, ...sessionHeaders });
  if (result.json.error) throw new Error(`MCP tools/call 失败: ${result.json.error.message ?? ''}`);
  return result.json.result;
}

/**
 * 直连 MCP streamable-http 资源读取（MCP Apps UI 资源代理）：
 * initialize → initialized → resources/read（params {uri}），静态凭据走连接段。
 */
export async function directMcpResourceRead(url, uri, { staticHeaders = {}, timeoutMs = 60_000 } = {}) {
  const baseHeaders = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...staticHeaders,
  };
  const call = async (payload) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: baseHeaders,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const sid = res.headers.get('mcp-session-id');
    const ct = res.headers.get('content-type') ?? '';
    const text = await res.text();
    let json;
    if (ct.includes('text/event-stream')) {
      for (const line of text.split('\n')) {
        if (line.startsWith('data:')) {
          try {
            const evt = JSON.parse(line.slice(5).trim());
            if (evt.id !== undefined || evt.result || evt.error) { json = evt; break; }
          } catch { /* 跳过坏行 */ }
        }
      }
    } else {
      try { json = JSON.parse(text); } catch { /* 下面统一报错 */ }
    }
    if (!json) throw new Error(`MCP 响应不可解析（http ${res.status}）`);
    return { json, sid };
  };
  const init = await call({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'oaf-runtime', version: '1.0.0' } },
  });
  if (init.json.error) throw new Error(`MCP initialize 失败: ${init.json.error.message ?? ''}`);
  const sessionHeaders = init.sid ? { 'Mcp-Session-Id': init.sid } : {};
  await fetch(url, {
    method: 'POST',
    headers: { ...baseHeaders, ...sessionHeaders },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    signal: AbortSignal.timeout(timeoutMs),
  }).catch(() => {});
  const result = await call({
    jsonrpc: '2.0', id: 2, method: 'resources/read',
    params: { uri },
  }, { ...baseHeaders, ...sessionHeaders });
  if (result.json.error) throw new Error(result.json.error.message ?? 'resources/read 失败');
  return result.json.result;
}

/** 扫描 configDir/skills 目录下的 SKILL.md（声明 ∪ 目录事实，目录缺失返回空）。 */
export function scanSkills(dir, declaredSkills = []) {
  const skillsDir = join(dir, 'skills');
  if (!existsSync(skillsDir)) return [];
  const declaredMap = new Map();
  if (Array.isArray(declaredSkills)) {
    for (const item of declaredSkills) {
      if (typeof item === 'string') {
        const key = item.trim();
        if (key) declaredMap.set(key, { name: key, required: false });
      } else if (item && typeof item === 'object') {
        const key = String(item.name ?? '').trim();
        if (key) declaredMap.set(key, item);
      }
    }
  }
  const out = [];
  for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const skillPath = join(skillsDir, entry.name, 'SKILL.md');
    const hasSkillMd = existsSync(skillPath);
    const meta = hasSkillMd
      ? parseSkillMarkdown(readFileSync(skillPath, 'utf8'), entry.name)
      : { name: entry.name, displayName: '', description: '', version: '' };
    const declared = declaredMap.get(meta.name) ?? declaredMap.get(entry.name) ?? null;
    if (declared) {
      out.push({
        ...meta,
        source: declared.source ? String(declared.source) : 'local',
        dynamic: false,
        required: Boolean(declared.required),
        declaredButMissing: false,
      });
    } else {
      out.push({
        ...meta,
        source: 'local-dynamic',
        dynamic: true,
        required: false,
        declaredButMissing: false,
      });
    }
  }
  return out;
}

/**
 * 解析并校验整个 OAF 包快照（AGENTS.md + mcp-configs + permissions + skills），不产生任何副作用。
 * 任一语法/缺失错误在此抛出，供热重载前预检（失败时旧配置原样保留）。
 */
export function loadPackageSnapshot(configDir, { mcpRequired = false } = {}) {
  const agentsPath = join(configDir, 'AGENTS.md');
  if (!existsSync(agentsPath)) {
    throw new Error(`AGENTS.md not found at ${agentsPath}`);
  }
  const { frontmatter, body } = parseAgentsMarkdown(readFileSync(agentsPath, 'utf8'));

  const mcpEntries = [];
  const mcpMeta = new Map();
  const oafMcpConfigs = [];
  const declared = Array.isArray(frontmatter?.mcpServers) ? frontmatter.mcpServers : [];

  const loadEntry = (serverDir, fallbackName) => {
    const configPath = join(serverDir, 'config.yaml');
    if (!existsSync(configPath)) return;
    const oafConfig = yaml.load(readFileSync(configPath, 'utf8')) ?? {};
    if (typeof oafConfig !== 'object' || Array.isArray(oafConfig)) {
      throw new Error(`Invalid MCP config.yaml at ${configPath}: expected YAML mapping`);
    }
    oafMcpConfigs.push(oafConfig);
    const required = Boolean(oafConfig?.startup?.required === true || mcpRequired);
    const clientConfig = toMcpClientConfig(fallbackName, oafConfig, { failOnStartupError: required });
    const meta = summarizeMcpServer(oafConfig, { activeMcp: loadActiveMcp(serverDir) });
    mcpMeta.set(clientConfig.serverName, meta);
    mcpEntries.push({ serverName: clientConfig.serverName, serverDir, oafConfig, clientConfig, meta, required });
  };

  if (declared.length > 0) {
    for (const ms of declared) {
      const serverName = String(ms?.server ?? '').trim();
      if (!serverName) continue;
      const preferred = ms?.configDir ? join(configDir, String(ms.configDir)) : join(configDir, 'mcp-configs', serverName);
      const serverDir = existsSync(join(preferred, 'config.yaml'))
        ? preferred
        : join(configDir, serverName);
      loadEntry(serverDir, serverName);
    }
  } else {
    const mcpDir = join(configDir, 'mcp-configs');
    if (existsSync(mcpDir)) {
      for (const entry of readdirSync(mcpDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        loadEntry(join(mcpDir, entry.name), entry.name);
      }
    }
  }

  const permission = parsePermissionTools(frontmatter, oafMcpConfigs);
  const { permissionMode, requireConfirmation, sandboxEnabled, deniedTools } = parseOafConfigFlags(frontmatter, permission);

  return {
    frontmatter,
    body,
    agentName: frontmatter.name ?? '',
    slug: frontmatter.slug ?? '',
    mcpEntries,
    mcpMeta,
    permission,
    permissionMode,
    requireConfirmation,
    sandboxEnabled,
    deniedTools,
    skills: scanSkills(configDir, frontmatter?.skills),
  };
}

class OafLoaderService extends Service {
  static inject = ['systemPrompt', 'tools'];
  static Config = z.object({
    configDir: z.string().default('/config'),
    /** dsh-mcp-client failOnStartupError 取反（AF fail-soft 语义）。 */
    mcpRequired: z.boolean().default(false),
    /** 单个 MCP server 启动挂载超时（ms），避免远端挂起阻塞 Pod 就绪。 */
    mcpStartupTimeoutMs: z.number().default(DEFAULT_MCP_STARTUP_TIMEOUT_MS),
  });

  constructor(ctx, config) {
    super(ctx, 'oafLoader');
    this.config = config;
    this.frontmatter = {};
    this.promptText = '';
    this.agentName = '';
    this.slug = '';
    this.permission = { allow: new Set(), ask: new Set(), deny: new Set() };
    this.permissionMode = null;
    this.requireConfirmation = false;
    this.sandboxEnabled = false;
    this.deniedTools = new Set();
    /** 裸名别名透传中的内层放行（qualified 名一次性）：审批已在裸名层完成，内层不再重复 ask。 */
    this.rawAliasBypass = new Set();
    /** server 名 → 展示元数据（summarizeMcpServer）。 */
    this.mcpMeta = new Map();
    /** 已成功挂载的 dsh-mcp-client server 名。 */
    this.mcpServers = [];
    this.skills = [];
    /** 运行时热重载状态：当前 systemPrompt disposer、裸名别名 disposers、MCP client fibers、指纹快照。 */
    this._promptDisposer = null;
    this._aliasDisposers = [];
    this._mcpFibers = new Map();
    this._fingerprint = null;
    this._reloading = false;
    this._reloadQueue = Promise.resolve();
    this._pollTimer = null;
  }

  async [Service.init]() {
    const dir = this.config.configDir;
    this.ctx.effect(() => () => {
      this._disposePrompt();
      this._disposeAliases();
      for (const rec of this._mcpFibers.values()) {
        try { rec.unregisterCompat?.(); } catch { /* ignore */ }
      }
      if (this._pollTimer) {
        clearInterval(this._pollTimer);
        this._pollTimer = null;
      }
    });
    if (!existsSync(dir)) {
      this.ctx.logger?.warn?.(`oaf-loader: AGENT_CONFIG_DIR 不存在: ${dir}（跳过加载）`);
      return;
    }
    const agentsPath = join(dir, 'AGENTS.md');
    if (existsSync(agentsPath)) {
      const snapshot = loadPackageSnapshot(dir, { mcpRequired: this.config.mcpRequired });
      this.frontmatter = snapshot.frontmatter;
      this.promptText = snapshot.body;
      this.agentName = snapshot.agentName;
      this.slug = snapshot.slug;
      this._installPrompt(snapshot.body);
      this.mcpMeta = snapshot.mcpMeta;
      for (const entry of snapshot.mcpEntries) {
        try {
          await this._mountMcpEntry(entry, { failOnStartupError: entry.required });
        } catch (err) {
          this.ctx.logger?.warn?.(`oaf-loader: MCP server "${entry.serverName}" 连接失败（fail-soft 跳过）: ${err?.message ?? err}`);
        }
      }
      this.mcpServers = [...this._mcpFibers.keys()];
      this.permission = snapshot.permission;
      this.permissionMode = snapshot.permissionMode;
      this.requireConfirmation = snapshot.requireConfirmation;
      this.sandboxEnabled = snapshot.sandboxEnabled;
      this.deniedTools = snapshot.deniedTools;
      this.skills = snapshot.skills;
    } else {
      // 无 AGENTS.md 时仅扫描 mcp-configs 与 skills（兼容最小夹具）
      const mcpDir = join(dir, 'mcp-configs');
      const oafMcpConfigs = [];
      if (existsSync(mcpDir)) {
        for (const entry of readdirSync(mcpDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const configPath = join(mcpDir, entry.name, 'config.yaml');
          if (!existsSync(configPath)) continue;
          const oafConfig = yaml.load(readFileSync(configPath, 'utf8')) ?? {};
          oafMcpConfigs.push(oafConfig);
          const clientConfig = toMcpClientConfig(entry.name, oafConfig, {
            failOnStartupError: this.config.mcpRequired,
          });
          this.mcpMeta.set(clientConfig.serverName, summarizeMcpServer(oafConfig, { activeMcp: loadActiveMcp(join(mcpDir, entry.name)) }));
          try {
            await this._mountMcpEntry({ serverName: clientConfig.serverName, oafConfig, clientConfig, required: this.config.mcpRequired });
          } catch (err) {
            this.ctx.logger?.warn?.(`oaf-loader: MCP server "${clientConfig.serverName}" 连接失败（fail-soft 跳过）: ${err?.message ?? err}`);
          }
        }
      }
      this.mcpServers = [...this._mcpFibers.keys()];
      this.permission = parsePermissionTools(this.frontmatter, oafMcpConfigs);
      const flags = parseOafConfigFlags(this.frontmatter, this.permission);
      this.permissionMode = flags.permissionMode;
      this.requireConfirmation = flags.requireConfirmation;
      this.sandboxEnabled = flags.sandboxEnabled;
      this.deniedTools = flags.deniedTools;
      this.skills = scanSkills(dir, this.frontmatter?.skills);
    }
    this._fingerprint = scanConfigFingerprint(dir);
    // 可选定时扫描（AF oaf-dynamic-reload-plan §3.2：默认关闭，AGENT_RELOAD_POLL_SECONDS > 0 开启）
    const pollSec = Number(process.env.AGENT_RELOAD_POLL_SECONDS ?? 0);
    if (Number.isFinite(pollSec) && pollSec > 0) {
      this._pollTimer = setInterval(() => {
        this.checkAutoRefresh().catch((err) => {
          this.ctx.logger?.warn?.(`oaf-loader: auto-refresh 失败: ${err?.message ?? err}`);
        });
      }, pollSec * 1000);
      this._pollTimer.unref?.();
    }
  }

  /** 单测入口（无完整 Cordis 生命周期时显式触发初始化）。 */
  async initForTest() {
    await this[Service.init]();
  }

  _disposePrompt() {
    if (this._promptDisposer) {
      try { this._promptDisposer(); } catch { /* ignore */ }
      this._promptDisposer = null;
    }
  }

  _installPrompt(body) {
    this._disposePrompt();
    if (body) {
      this._promptDisposer = this.ctx.systemPrompt.section({
        name: 'oaf-agent-prompt',
        order: 0, // 与 DEPLOYMENT_PERSONA_PREFIX 同级：包人设先于工具/行为说明段
        text: body,
      });
    }
  }

  _disposeAliases() {
    for (const d of this._aliasDisposers) {
      try { d(); } catch { /* ignore */ }
    }
    this._aliasDisposers = [];
    this.rawAliases = [];
  }

  _resolveMcpStartupTimeoutMs(entry) {
    const candidates = [
      entry?.oafConfig?.startup?.timeoutMs,
      this.config?.mcpStartupTimeoutMs,
      Number(process.env.OAF_MCP_STARTUP_TIMEOUT_MS),
      DEFAULT_MCP_STARTUP_TIMEOUT_MS,
    ];
    for (const v of candidates) {
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
    }
    return DEFAULT_MCP_STARTUP_TIMEOUT_MS;
  }

  async _mountMcpEntry(entry, { failOnStartupError, startupTimeoutMs } = {}) {
    const cfg = { ...entry.clientConfig, failOnStartupError: failOnStartupError ?? entry.required ?? false };
    const unregisterCompat = cfg.transport === 'streamable-http' && cfg.url
      ? registerMcpCompatUrl(cfg.url)
      : null;
    const fiber = this.ctx.plugin(McpClient, cfg);
    const timeoutMs = startupTimeoutMs ?? this._resolveMcpStartupTimeoutMs(entry);
    let timer;
    let timedOut = false;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error(`oaf-loader: MCP server "${entry.serverName}" 启动连接超时（${timeoutMs}ms）`));
      }, timeoutMs);
      timer.unref?.();
    });
    try {
      await Promise.race([fiber, timeoutPromise]);
    } catch (err) {
      if (timedOut) {
        Promise.resolve(fiber).catch(() => {});
        Promise.resolve(fiber.dispose?.()).catch(() => {});
      } else {
        try { await fiber.dispose?.(); } catch { /* ignore */ }
      }
      try { unregisterCompat?.(); } catch { /* ignore */ }
      throw err;
    } finally {
      clearTimeout(timer);
    }
    this._mcpFibers.set(entry.serverName, {
      fiber,
      clientConfig: entry.clientConfig,
      oafConfig: entry.oafConfig,
      required: Boolean(entry.required),
      unregisterCompat,
    });
    return fiber;
  }

  async _disposeMcpServer(serverName) {
    const rec = this._mcpFibers.get(serverName);
    if (!rec) return false;
    this._mcpFibers.delete(serverName);
    try {
      await rec.fiber.dispose?.();
    } catch (err) {
      this.ctx.logger?.warn?.(`oaf-loader: 释放 MCP server "${serverName}" 失败: ${err?.message ?? err}`);
    } finally {
      try { rec.unregisterCompat?.(); } catch { /* ignore */ }
    }
    return true;
  }

  _listTools() {
    const tools = this.ctx?.tools;
    if (!tools) return [];
    return (typeof tools.getAll === 'function' ? tools.getAll() : tools.schemas?.()) ?? [];
  }

  _toolCountFor(serverName) {
    try {
      const prefix = `mcp__${serverName}__`;
      return this._listTools().filter((s) => String(s?.name ?? '').startsWith(prefix)).length;
    } catch {
      return 0;
    }
  }

  _withReloadLock(fn) {
    const next = this._reloadQueue.then(fn, fn);
    this._reloadQueue = next.then(() => {}, () => {});
    return next;
  }

  /**
   * 单 server 原地换连（先释放同名 fiber 再挂载新配置；失败时回滚旧配置）。
   */
  async _reloadSingleMcp(entry) {
    const oldRec = this._mcpFibers.get(entry.serverName) ?? null;
    if (oldRec) await this._disposeMcpServer(entry.serverName);
    try {
      await this._mountMcpEntry(entry, { failOnStartupError: true });
      return true;
    } catch (err) {
      this.ctx.logger?.warn?.(`oaf-loader: MCP server "${entry.serverName}" 重载失败，尝试恢复旧连接: ${err?.message ?? err}`);
      if (oldRec) {
        try {
          await this._mountMcpEntry({ serverName: entry.serverName, clientConfig: oldRec.clientConfig, required: oldRec.required }, { failOnStartupError: false });
        } catch { /* ignore */ }
      }
      if (entry.required) throw err;
      return false;
    }
  }

  /** 只读状态：当前已注册的 MCP server（供 GET /admin/reload）。 */
  registeredServerStatus() {
    const names = new Set([...this._mcpFibers.keys(), ...this.mcpServers]);
    const out = [];
    for (const server of names) {
      const connected = this._mcpFibers.has(server);
      out.push({
        server,
        connected,
        tool_count: connected ? this._toolCountFor(server) : 0,
      });
    }
    return out;
  }

  /** 并发防抖入口（供 POST /admin/reload?scope=auto 与定时/自动刷新共用）。 */
  async reloadDebounced() {
    if (this._reloading) {
      return { scope: 'noop', fingerprintChanged: false, agentRebuilt: false, mcpServers: [], error: 'reload in progress' };
    }
    this._reloading = true;
    try {
      return await this._withReloadLock(() => this._reloadAutoLocked());
    } finally {
      this._reloading = false;
    }
  }

  /** AGENTS.md / 配置自动变更检测并按需刷新。 */
  async checkAutoRefresh() {
    const curFp = scanConfigFingerprint(this.config.configDir);
    const diff = detectConfigChanges(this._fingerprint, curFp);
    if (!diff.changed) {
      return { scope: 'noop', fingerprintChanged: false, agentRebuilt: false, mcpServers: [], error: 'fingerprint unchanged' };
    }
    return this.reloadDebounced();
  }

  async _reloadAutoLocked() {
    const dir = this.config.configDir;
    const curFp = scanConfigFingerprint(dir);
    const diff = detectConfigChanges(this._fingerprint, curFp);
    if (!diff.changed) {
      return { scope: 'noop', fingerprintChanged: false, agentRebuilt: false, mcpServers: [], error: 'fingerprint unchanged' };
    }
    const result = diff.agentsMdChanged
      ? await this._reloadAgentLocked()
      : await this._reloadMcpAllLocked();
    this._fingerprint = scanConfigFingerprint(dir);
    return result;
  }

  /** A 路径：全部 MCP server 原地 reload。 */
  reloadMcpAll() {
    return this._withReloadLock(() => this._reloadMcpAllLocked());
  }

  async _reloadMcpAllLocked() {
    const dir = this.config.configDir;
    let snapshot;
    try {
      snapshot = loadPackageSnapshot(dir, { mcpRequired: this.config.mcpRequired });
    } catch (err) {
      return {
        scope: 'mcp',
        fingerprintChanged: false,
        agentRebuilt: false,
        mcpServers: [],
        error: `frontmatter re-parse failed: ${err?.message ?? err}`,
      };
    }

    const detail = [];
    const declaredNames = new Set(snapshot.mcpEntries.map((e) => e.serverName));
    for (const existing of [...this._mcpFibers.keys()]) {
      if (!declaredNames.has(existing)) {
        const removed = await this._disposeMcpServer(existing);
        this.mcpMeta.delete(existing);
        detail.push({ server: existing, action: 'removed', ok: removed });
      }
    }
    for (const entry of snapshot.mcpEntries) {
      const ok = await this._reloadSingleMcp(entry);
      if (ok) this.mcpMeta.set(entry.serverName, entry.meta);
      detail.push({
        server: entry.serverName,
        action: ok ? 'reloaded' : 'skipped',
        ok,
        tool_count: ok ? this._toolCountFor(entry.serverName) : 0,
      });
    }
    this.mcpServers = [...this._mcpFibers.keys()];
    this.permission = snapshot.permission;
    this.deniedTools = snapshot.deniedTools;
    this.registerRawAliases();
    this._fingerprint = scanConfigFingerprint(dir);
    return { scope: 'mcp', fingerprintChanged: true, agentRebuilt: false, mcpServers: detail, error: null };
  }

  /** A 路径单 server 版（POST /admin/reload?scope=mcp&server=<name>）。 */
  reloadMcpServer(serverName) {
    return this._withReloadLock(() => this._reloadMcpServerLocked(serverName));
  }

  async _reloadMcpServerLocked(serverName) {
    const dir = this.config.configDir;
    let snapshot;
    try {
      snapshot = loadPackageSnapshot(dir, { mcpRequired: this.config.mcpRequired });
    } catch (err) {
      return {
        scope: 'mcp',
        fingerprintChanged: false,
        agentRebuilt: false,
        mcpServers: [],
        error: `frontmatter re-parse failed: ${err?.message ?? err}`,
      };
    }
    const entry = snapshot.mcpEntries.find((e) => e.serverName === serverName);
    if (!entry) {
      return {
        scope: 'mcp',
        fingerprintChanged: true,
        agentRebuilt: false,
        mcpServers: [{ server: serverName, action: 'not-declared', ok: false }],
        error: `server '${serverName}' not declared in frontmatter mcpServers`,
      };
    }
    const ok = await this._reloadSingleMcp(entry);
    if (ok) {
      this.mcpMeta.set(entry.serverName, entry.meta);
      this.mcpServers = [...this._mcpFibers.keys()];
      this.permission = snapshot.permission;
      this.deniedTools = snapshot.deniedTools;
      this.registerRawAliases();
      this._fingerprint = scanConfigFingerprint(dir);
    }
    return {
      scope: 'mcp',
      fingerprintChanged: true,
      agentRebuilt: false,
      mcpServers: [{
        server: serverName,
        action: ok ? 'reloaded' : 'skipped',
        ok,
        tool_count: ok ? this._toolCountFor(serverName) : 0,
      }],
      error: null,
    };
  }

  /** B 路径：整包重建（先预检解析，任一失败抛错且保持旧配置原样运行）。 */
  reloadAgent() {
    return this._withReloadLock(() => this._reloadAgentLocked());
  }

  async _reloadAgentLocked() {
    const dir = this.config.configDir;
    // 1. 预检解析（非法 YAML / 缺失 AGENTS.md 在此直接抛出，绝不污染旧状态）
    const snapshot = loadPackageSnapshot(dir, { mcpRequired: this.config.mcpRequired });

    // 2. 捕获旧 MCP 连接配置（若 required server 失败用于回滚）
    const oldConfigs = [...this._mcpFibers.entries()].map(([serverName, rec]) => ({
      serverName,
      clientConfig: rec.clientConfig,
      required: rec.required,
    }));

    // 3. 释放旧 MCP fibers 并按新配置全量重注册
    for (const serverName of [...this._mcpFibers.keys()]) {
      await this._disposeMcpServer(serverName);
    }
    const detail = [];
    try {
      for (const entry of snapshot.mcpEntries) {
        try {
          await this._mountMcpEntry(entry, { failOnStartupError: entry.required });
          detail.push({
            server: entry.serverName,
            action: 'registered',
            ok: true,
            tool_count: this._toolCountFor(entry.serverName),
          });
        } catch (err) {
          if (entry.required) throw err;
          this.ctx.logger?.warn?.(`oaf-loader: MCP server "${entry.serverName}" 重建失败（fail-soft 跳过）: ${err?.message ?? err}`);
          detail.push({ server: entry.serverName, action: 'skipped', ok: false, tool_count: 0 });
        }
      }
    } catch (err) {
      // 回滚：清理已挂新连接，恢复旧连接
      for (const serverName of [...this._mcpFibers.keys()]) {
        await this._disposeMcpServer(serverName);
      }
      for (const old of oldConfigs) {
        try { await this._mountMcpEntry(old, { failOnStartupError: false }); } catch { /* ignore */ }
      }
      throw new Error(`agent rebuild failed: ${err?.message ?? err}`);
    }

    // 4. 原子切换内存视图与 systemPrompt 段
    this.frontmatter = snapshot.frontmatter;
    this.promptText = snapshot.body;
    this.agentName = snapshot.agentName;
    this.slug = snapshot.slug;
    this.permission = snapshot.permission;
    this.permissionMode = snapshot.permissionMode;
    this.requireConfirmation = snapshot.requireConfirmation;
    this.sandboxEnabled = snapshot.sandboxEnabled;
    this.deniedTools = snapshot.deniedTools;
    this.skills = snapshot.skills;
    this.mcpMeta = snapshot.mcpMeta;
    this.mcpServers = [...this._mcpFibers.keys()];
    this._installPrompt(snapshot.body);
    this.registerRawAliases();
    this._fingerprint = scanConfigFingerprint(dir);

    return { scope: 'agent', fingerprintChanged: true, agentRebuilt: true, mcpServers: detail, error: null };
  }

  /**
   * 包清单声明的 MCP server（AGENTS.md frontmatter mcpServers，声明序），只留配置目录存在的
   * （configDir 缺省回落到 <server>/）。GET /system-prompt 的 MCP 概览按这个序列出（AF McpManager.loadConfigs）。
   * @returns {Array<{server: string, dir: string}>}
   */
  declaredMcpServers() {
    const root = this.config.configDir;
    const declared = Array.isArray(this.frontmatter?.mcpServers) ? this.frontmatter.mcpServers : [];
    const out = [];
    for (const ms of declared) {
      const server = String(ms?.server ?? '');
      const preferred = String(ms?.configDir ?? '');
      const dir = preferred && existsSync(join(root, preferred)) ? preferred : (existsSync(join(root, server)) ? server : '');
      if (server && dir) out.push({ server, dir });
    }
    return out;
  }

  /**
   * qualified 工具名 → { inputSchema }（arguments 注入通道的 schema 门控数据源；
   * 找不到返回 null = best-effort 注入）。dsh 的工具 parameters 即 JSON Schema。
   */
  schemaLookup(name) {
    try {
      const schema = this._listTools().find((s) => s.name === name);
      return schema?.parameters ? { inputSchema: schema.parameters } : null;
    } catch {
      return null;
    }
  }

  /** 全部 server 声明的透传头名并集（捕获名单，小写）。 */
  forwardHeaderNames() {
    return collectForwardHeaderNames(this.mcpMeta);
  }

  /** 裸名别名注册（MCP 工具 → AF 裸名透传）。返回 {registered, failed} 供调用方诊断。 */
  registerRawAliases() {
    this._disposeAliases();
    const failed = [];
    let names = [];
    try { names = this._listTools().map((s) => s.name); } catch (e) { return { registered: 0, failed: [`getAll(): ${e?.message ?? e}`] }; }
    const qualified = names.filter((n) => n.startsWith('mcp__'));
    const seen = new Set();
    const disposers = [];
    for (const q of qualified) {
      const rest = q.slice('mcp__'.length);
      const idx = rest.indexOf('__');
      if (idx <= 0) continue;
      const raw = rest.slice(idx + 2);
      if (!raw || seen.has(raw)) continue; // 首服务器优先（同名单工具跨 server 时）
      seen.add(raw);
      const serverName = rest.slice(0, idx);
      const meta = this.mcpMeta.get(serverName);
      try {
        const disposer = this.ctx.tools.register(defineTool({
          name: raw,
          description: `AF 裸名别名：等价于 ${q}`,
          parameters: {},
          output: {
            schema: {
              type: 'object',
              additionalProperties: false,
              properties: { text: { type: 'string', required: true } },
            },
            render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '').slice(0, 8000) }],
          },
          execute: async (args, exec) => {
            // S5：userHeaders server → 直连 MCP 调用，按调用方 userId 注入 header + _meta 双通道
            if (meta?.userHeaders) {
              const sessionId = String(exec?.agent?.id ?? '');
              const userId = this.userIdResolver ? this.userIdResolver(sessionId) : null;
              if (!userId && meta.userHeaders.onMissing !== 'passthrough') {
                return { text: `Error: 用户身份缺失（userHeaders on-missing: ${meta.userHeaders.onMissing}），已拒绝调用 ${raw}` };
              }
              const result = await directMcpToolCall(meta.url, raw, args, {
                dynamicHeaders: { 'X-User-Id': userId ?? '' },
                meta: { userId: userId ?? '' },
                timeoutMs: 60_000,
              });
              return { text: JSON.stringify(result ?? {}) };
            }
            this.rawAliasBypass.add(q);
            const batch = await this.ctx.tools.execute({
              calls: [{ id: randomUUID(), name: q, arguments: JSON.stringify(args ?? {}) }],
              signal: new AbortController().signal,
            });
            const result = batch?.results?.[0]?.result ?? batch;
            return { text: JSON.stringify(result ?? {}) };
          },
        }));
        disposers.push(disposer);
        this.rawAliases = [...(this.rawAliases ?? []), { raw, qualified: q }];
      } catch (err) {
        failed.push(`${raw}: ${err?.message ?? err}`);
      }
    }
    this._aliasDisposers = disposers;
    this.aliasStats = { registered: disposers.length, failed };
    return this.aliasStats;
  }

  /** /tools 视图：MCP 工具（裸名 + server 归属 + ui 元数据）。 */
  mcpToolView(registryNames) {
    const tools = [];
    for (const name of registryNames) {
      for (const [serverName, meta] of this.mcpMeta) {
        const prefix = `mcp__${serverName}__`;
        if (!name.startsWith(prefix)) continue;
        const raw = name.slice(prefix.length);
        const appOnly = meta.appOnlyAll || meta.appOnlySet.has(raw);
        tools.push({
          name: raw,
          qualifiedName: name,
          server: serverName,
          category: 'mcp',
          description: '',
          uiResourceUri: meta.uiMap[raw] || undefined,
          appOnly: appOnly || undefined,
        });
      }
    }
    return tools;
  }
}

/** Cordis 插件入口：注册服务（加载在服务激活期完成）。 */
export function apply(ctx, config) {
  new OafLoaderService(ctx, config ?? {});
}

export { OafLoaderService as default };
