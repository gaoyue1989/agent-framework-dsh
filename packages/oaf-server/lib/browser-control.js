import crypto from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';

export const DEFAULT_BROWSER_CONFIG = Object.freeze({
  enabled: false,
  takeoverTtlMinutes: 60,
  viewPort: 6080,
  viewPath: '/websockify',
  vncTicketTtlSeconds: 60,
  allowedOriginPatterns: Object.freeze([]),
  trustedProxyCidrs: Object.freeze([]),
});

export const RESUME_MESSAGE =
  '【控制权交还】人工操作已完成，浏览器控制权已交还给你。' +
  '页面可能已经跳转、打开新标签页或写入了新的 Cookie。请先重新采样浏览器现场' +
  '（chrome-devtools list_pages / take_snapshot），确认当前状态后再继续未完成的任务；' +
  '不要重复人工已经完成的步骤。';

const VIEW_PATH_RE = /^(?:.*\/)?threads\/([^/]+)\/browser\/vnc\/?$/;

function parseBoolean(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return fallback;
  }
  const normalized = String(raw).trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') {
    return true;
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'no') {
    return false;
  }
  return fallback;
}

function parseInteger(raw, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return fallback;
  }
  const parsed = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    return fallback;
  }
  return parsed;
}

function parseCsvList(raw) {
  if (raw === undefined || raw === null) {
    return [];
  }
  if (Array.isArray(raw)) {
    return raw.map((item) => String(item ?? '').trim()).filter(Boolean);
  }
  return String(raw)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

export function isUnconstrainedWildcard(pattern) {
  const s = String(pattern ?? '').trim();
  if (!s || s === '*') {
    return true;
  }
  const schemeSep = s.indexOf('://');
  let hostPort = schemeSep >= 0 ? s.slice(schemeSep + 3) : s;
  const slash = hostPort.indexOf('/');
  if (slash >= 0) {
    hostPort = hostPort.slice(0, slash);
  }
  let host = hostPort;
  if (hostPort.startsWith('[')) {
    const closeBracket = hostPort.indexOf(']');
    host = closeBracket >= 0 ? hostPort.slice(1, closeBracket) : hostPort;
  } else {
    const colon = hostPort.indexOf(':');
    host = colon >= 0 ? hostPort.slice(0, colon) : hostPort;
  }
  return host.length === 0 || host.replaceAll('*', '').replaceAll('.', '').length === 0;
}

/**
 * Parses all 7 AGENT_BROWSER_* environment variables with exact AgentScope defaults.
 */
export function parseBrowserConfig(env = process.env) {
  const src = env ?? {};
  const enabled = parseBoolean(src.AGENT_BROWSER_ENABLED, DEFAULT_BROWSER_CONFIG.enabled);
  const takeoverTtlMinutes = parseInteger(
    src.AGENT_BROWSER_TAKEOVER_TTL_MINUTES,
    DEFAULT_BROWSER_CONFIG.takeoverTtlMinutes,
    { min: 1 },
  );
  const viewPort = parseInteger(src.AGENT_BROWSER_VIEW_PORT, DEFAULT_BROWSER_CONFIG.viewPort, {
    min: 1,
    max: 65535,
  });
  const rawViewPath =
    src.AGENT_BROWSER_VIEW_PATH !== undefined && String(src.AGENT_BROWSER_VIEW_PATH).trim() !== ''
      ? String(src.AGENT_BROWSER_VIEW_PATH).trim()
      : DEFAULT_BROWSER_CONFIG.viewPath;
  const viewPath = rawViewPath.startsWith('/') ? rawViewPath : `/${rawViewPath}`;
  const vncTicketTtlSeconds = parseInteger(
    src.AGENT_BROWSER_VNC_TICKET_TTL_SECONDS,
    DEFAULT_BROWSER_CONFIG.vncTicketTtlSeconds,
    { min: 1 },
  );
  const allowedOriginPatterns = parseCsvList(src.AGENT_BROWSER_ALLOWED_ORIGIN_PATTERNS);
  for (const pattern of allowedOriginPatterns) {
    if (isUnconstrainedWildcard(pattern)) {
      throw new Error(
        `Wildcard browser origin pattern without host constraint is not allowed: ${pattern}`,
      );
    }
  }
  const trustedProxyCidrs = parseCsvList(src.AGENT_BROWSER_TRUSTED_PROXY_CIDRS);

  return {
    enabled,
    takeoverTtlMinutes,
    takeoverTtlSeconds: takeoverTtlMinutes * 60,
    viewPort,
    viewPath,
    vncTicketTtlSeconds,
    allowedOriginPatterns,
    trustedProxyCidrs,
  };
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function globToRegex(pattern) {
  const parts = pattern.split('*').map(escapeRegex);
  return new RegExp(`^${parts.join('.*')}$`, 'i');
}

function normalizeOriginString(raw) {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'null') {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return {
      scheme: parsed.protocol.slice(0, -1).toLowerCase(),
      hostname: parsed.hostname.toLowerCase(),
      port: parsed.port || '',
      origin: parsed.origin.toLowerCase(),
    };
  } catch {
    return null;
  }
}

function parseOriginPattern(raw) {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) {
    return null;
  }
  const schemeSep = trimmed.indexOf('://');
  if (schemeSep <= 0) {
    return null;
  }
  const schemePattern = trimmed.slice(0, schemeSep).toLowerCase();
  const rest = trimmed.slice(schemeSep + 3);
  if (!rest || rest.includes('/')) {
    return null;
  }
  let hostPattern = rest;
  let portPattern = null;
  if (rest.startsWith('[')) {
    const closeBracket = rest.indexOf(']');
    if (closeBracket < 0) {
      return null;
    }
    hostPattern = rest.slice(0, closeBracket + 1).toLowerCase();
    const afterBracket = rest.slice(closeBracket + 1);
    if (afterBracket.startsWith(':')) {
      portPattern = afterBracket.slice(1);
    } else if (afterBracket.length > 0) {
      return null;
    }
  } else {
    const colon = rest.lastIndexOf(':');
    if (colon >= 0) {
      hostPattern = rest.slice(0, colon).toLowerCase();
      portPattern = rest.slice(colon + 1);
    } else {
      hostPattern = rest.toLowerCase();
    }
  }
  if (!hostPattern) {
    return null;
  }
  return { schemePattern, hostPattern, portPattern };
}

/**
 * Validates an HTTP Origin header against a list of Spring-style origin patterns
 * (e.g. "https://*.example.com", "http://localhost:*", "https://app.example.com:8443").
 */
export function isOriginAllowed(origin, patterns) {
  const parsedOrigin = normalizeOriginString(origin);
  if (!parsedOrigin || !Array.isArray(patterns) || patterns.length === 0) {
    return false;
  }
  const defaultPort = parsedOrigin.scheme === 'https' ? '443' : '80';
  const effectivePort = parsedOrigin.port || defaultPort;

  for (const rawPattern of patterns) {
    if (typeof rawPattern !== 'string' || !rawPattern.trim()) {
      continue;
    }
    if (isUnconstrainedWildcard(rawPattern)) {
      continue;
    }
    const parsedPattern = parseOriginPattern(rawPattern);
    if (!parsedPattern) {
      continue;
    }
    if (!globToRegex(parsedPattern.schemePattern).test(parsedOrigin.scheme)) {
      continue;
    }
    const originHost = parsedOrigin.hostname.includes(':')
      ? `[${parsedOrigin.hostname}]`
      : parsedOrigin.hostname;
    if (!globToRegex(parsedPattern.hostPattern).test(originHost)) {
      continue;
    }
    if (parsedPattern.portPattern === null) {
      if (parsedOrigin.port && parsedOrigin.port !== defaultPort) {
        continue;
      }
      return true;
    }
    if (parsedPattern.portPattern === '*') {
      return true;
    }
    if (
      globToRegex(parsedPattern.portPattern).test(effectivePort) ||
      (parsedOrigin.port && globToRegex(parsedPattern.portPattern).test(parsedOrigin.port))
    ) {
      return true;
    }
  }
  return false;
}

function parseIpv4ToBigInt(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) {
    return null;
  }
  let value = 0n;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const octet = Number(part);
    if (octet < 0 || octet > 255) {
      return null;
    }
    value = (value << 8n) | BigInt(octet);
  }
  return value;
}

function parseIpv6ToBigInt(rawIp) {
  const zoneIndex = rawIp.indexOf('%');
  let ip = zoneIndex >= 0 ? rawIp.slice(0, zoneIndex) : rawIp;
  if (ip.startsWith('[') && ip.endsWith(']')) {
    ip = ip.slice(1, -1);
  }
  if (!ip.includes(':')) {
    return null;
  }
  // Handle embedded IPv4 suffix (e.g. ::ffff:127.0.0.1)
  const lastColon = ip.lastIndexOf(':');
  const tail = ip.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIpv4ToBigInt(tail);
    if (v4 === null) {
      return null;
    }
    const high = Number((v4 >> 16n) & 0xffffn).toString(16);
    const low = Number(v4 & 0xffffn).toString(16);
    ip = `${ip.slice(0, lastColon)}:${high}:${low}`;
  }

  const halves = ip.split('::');
  if (halves.length > 2) {
    return null;
  }
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && left.length !== 8) {
    return null;
  }
  const missing = 8 - (left.length + right.length);
  if (missing < 0) {
    return null;
  }
  const groups = halves.length === 2 ? [...left, ...Array(missing).fill('0'), ...right] : left;
  if (groups.length !== 8) {
    return null;
  }
  let value = 0n;
  for (const group of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) {
      return null;
    }
    value = (value << 16n) | BigInt(Number.parseInt(group, 16));
  }
  return value;
}

function parseIpAddress(rawIp) {
  if (typeof rawIp !== 'string') {
    return null;
  }
  const trimmed = rawIp.trim();
  if (!trimmed) {
    return null;
  }
  const family = net.isIP(trimmed.replace(/^\[|\]$/g, '').split('%')[0]);
  if (family === 4) {
    const value = parseIpv4ToBigInt(trimmed);
    return value === null ? null : { family: 4, value, bits: 32 };
  }
  if (family === 6) {
    const value = parseIpv6ToBigInt(trimmed);
    if (value === null) {
      return null;
    }
    // Check IPv4-mapped IPv6 (::ffff:0:0/96)
    const mappedPrefix = 0x00000000000000000000ffff00000000n;
    const isV4Mapped = (value & ~0xffffffffn) === mappedPrefix;
    return {
      family: 6,
      value,
      bits: 128,
      v4Mapped: isV4Mapped ? value & 0xffffffffn : null,
    };
  }
  return null;
}

function parseCidrEntry(rawCidr) {
  if (typeof rawCidr !== 'string') {
    return null;
  }
  const trimmed = rawCidr.trim();
  if (!trimmed) {
    return null;
  }
  const slash = trimmed.indexOf('/');
  const ipPart = (slash >= 0 ? trimmed.slice(0, slash) : trimmed).trim();
  const parsed = parseIpAddress(ipPart);
  if (!parsed) {
    return null;
  }
  let prefixLen = parsed.bits;
  if (slash >= 0) {
    const prefixStr = trimmed.slice(slash + 1).trim();
    if (!/^\d{1,3}$/.test(prefixStr)) {
      return null;
    }
    prefixLen = Number.parseInt(prefixStr, 10);
    if (prefixLen < 0 || prefixLen > parsed.bits) {
      return null;
    }
  }
  return {
    family: parsed.family,
    network: parsed.value,
    bits: parsed.bits,
    prefixLen,
  };
}

function cidrMatchesValue(targetValue, cidr) {
  if (cidr.prefixLen === 0) {
    return true;
  }
  const shift = BigInt(cidr.bits - cidr.prefixLen);
  return (targetValue >> shift) === (cidr.network >> shift);
}

/**
 * Checks whether an IPv4 or IPv6 address (including IPv4-mapped IPv6 like ::ffff:10.0.0.1)
 * matches any CIDR block or single IP in `cidrs`.
 */
export function isIpInCidrs(ip, cidrs) {
  const parsedIp = parseIpAddress(ip);
  if (!parsedIp || !Array.isArray(cidrs) || cidrs.length === 0) {
    return false;
  }
  for (const rawCidr of cidrs) {
    const cidr = parseCidrEntry(rawCidr);
    if (!cidr) {
      continue;
    }
    if (cidr.family === parsedIp.family) {
      if (cidrMatchesValue(parsedIp.value, cidr)) {
        return true;
      }
    } else if (cidr.family === 4 && parsedIp.family === 6 && parsedIp.v4Mapped !== null) {
      if (cidrMatchesValue(parsedIp.v4Mapped, cidr)) {
        return true;
      }
    } else if (cidr.family === 6 && parsedIp.family === 4) {
      const mapped = 0x00000000000000000000ffff00000000n | parsedIp.value;
      if (cidrMatchesValue(mapped, cidr)) {
        return true;
      }
    }
  }
  return false;
}

function formatVncPath(sessionId) {
  return `/threads/${encodeURIComponent(sessionId)}/browser/vnc`;
}

function buildUpstreamVncUrl(sandboxHost, viewPort, viewPath) {
  if (!sandboxHost) {
    return null;
  }
  const hostStr = String(sandboxHost).trim();
  if (!hostStr) {
    return null;
  }
  if (/^wss?:\/\//i.test(hostStr)) {
    return hostStr;
  }
  if (/^https?:\/\//i.test(hostStr)) {
    const parsed = new URL(hostStr);
    const proto = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
    const port = parsed.port || String(viewPort);
    const path = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : viewPath;
    return `${proto}//${parsed.hostname}:${port}${path}`;
  }
  const normalizedPath = viewPath.startsWith('/') ? viewPath : `/${viewPath}`;
  const formattedHost = hostStr.includes(':') && !hostStr.startsWith('[') ? `[${hostStr}]` : hostStr;
  return `ws://${formattedHost}:${viewPort}${normalizedPath}`;
}

/**
 * Manages per-session browser takeover state (with automatic TTL expiry)
 * and one-time VNC WebSocket tickets.
 */
export class BrowserTakeoverManager {
  constructor(config = {}, options = {}) {
    this.config = {
      ...DEFAULT_BROWSER_CONFIG,
      ...config,
    };
    this._now = typeof options.now === 'function' ? options.now : () => Date.now();
    this._sessions = new Map();
    this._tickets = new Map();
  }

  _pruneExpiredTickets(nowMs) {
    for (const [ticket, entry] of this._tickets) {
      if (nowMs >= entry.expiresAtMs) {
        this._tickets.delete(ticket);
      }
    }
  }

  _getActiveSession(sessionId, nowMs) {
    const state = this._sessions.get(sessionId);
    if (!state) {
      return null;
    }
    if (nowMs >= state.expiresAtMs) {
      this._sessions.delete(sessionId);
      return null;
    }
    return state;
  }

  _formatStatus(sessionId, state, nowMs) {
    const vncPath = formatVncPath(sessionId);
    if (!state) {
      return {
        active: false,
        owner: null,
        startedAt: null,
        expiresAt: null,
        expiresInSeconds: 0,
        sandboxId: null,
        sandboxHost: null,
        vncUrl: null,
        vncPath,
        reason: null,
        trigger: null,
      };
    }
    return {
      active: true,
      owner: state.owner,
      startedAt: new Date(state.startedAtMs).toISOString(),
      expiresAt: new Date(state.expiresAtMs).toISOString(),
      expiresInSeconds: Math.max(0, Math.ceil((state.expiresAtMs - nowMs) / 1000)),
      sandboxId: state.sandboxId,
      sandboxHost: state.sandboxHost,
      vncUrl: state.vncUrl,
      vncPath,
      reason: state.reason,
      trigger: state.trigger,
    };
  }

  getStatus(sessionId) {
    if (!sessionId) {
      throw new Error('sessionId is required');
    }
    const nowMs = this._now();
    const state = this._getActiveSession(sessionId, nowMs);
    return this._formatStatus(sessionId, state, nowMs);
  }

  isHumanControlled(sessionId) {
    if (!sessionId) {
      return false;
    }
    return this._getActiveSession(sessionId, this._now()) !== null;
  }

  takeover(
    sessionId,
    { userId, sandboxHost = null, sandboxId = null, vncUrl = null, reason = null, trigger = 'user' } = {},
  ) {
    if (!sessionId) {
      throw new Error('sessionId is required');
    }
    const nowMs = this._now();
    const ttlMs = this.config.takeoverTtlMinutes * 60 * 1000;
    const expiresAtMs = nowMs + ttlMs;
    const resolvedVncUrl =
      vncUrl ??
      (sandboxHost
        ? buildUpstreamVncUrl(sandboxHost, this.config.viewPort, this.config.viewPath)
        : formatVncPath(sessionId));

    const state = {
      owner: userId ?? 'human',
      startedAtMs: nowMs,
      expiresAtMs,
      sandboxId: sandboxId ?? null,
      sandboxHost: sandboxHost ?? null,
      vncUrl: resolvedVncUrl,
      reason: reason ?? null,
      trigger: trigger ?? 'user',
    };
    this._sessions.set(sessionId, state);
    return this._formatStatus(sessionId, state, nowMs);
  }

  release(sessionId, { userId } = {}) {
    if (!sessionId) {
      throw new Error('sessionId is required');
    }
    const nowMs = this._now();
    const state = this._getActiveSession(sessionId, nowMs);
    if (!state) {
      return {
        released: false,
        reason: 'not_active',
        status: this._formatStatus(sessionId, null, nowMs),
      };
    }
    if (userId !== undefined && userId !== null && state.owner && state.owner !== userId) {
      return {
        released: false,
        reason: 'not_owner',
        status: this._formatStatus(sessionId, state, nowMs),
      };
    }
    this._sessions.delete(sessionId);
    return {
      released: true,
      previousOwner: state.owner,
      status: this._formatStatus(sessionId, null, nowMs),
    };
  }

  issueTicket(sessionId, userId = null) {
    if (!sessionId) {
      throw new Error('sessionId is required');
    }
    const nowMs = this._now();
    this._pruneExpiredTickets(nowMs);
    const ticket = crypto.randomBytes(24).toString('base64url');
    const ttlSeconds = this.config.vncTicketTtlSeconds;
    const expiresAtMs = nowMs + ttlSeconds * 1000;
    this._tickets.set(ticket, {
      sessionId,
      userId: userId ?? null,
      createdAtMs: nowMs,
      expiresAtMs,
    });
    return {
      ticket,
      sessionId,
      userId: userId ?? null,
      expiresAt: new Date(expiresAtMs).toISOString(),
      expiresInSeconds: ttlSeconds,
    };
  }

  consumeTicket(ticket, sessionId = null) {
    if (typeof ticket !== 'string' || !ticket.trim()) {
      return null;
    }
    const nowMs = this._now();
    const entry = this._tickets.get(ticket);
    if (!entry) {
      return null;
    }
    if (nowMs >= entry.expiresAtMs) {
      this._tickets.delete(ticket);
      return null;
    }
    if (sessionId !== null && sessionId !== undefined && entry.sessionId !== sessionId) {
      return null;
    }
    this._tickets.delete(ticket);
    return {
      sessionId: entry.sessionId,
      userId: entry.userId,
      expiresAt: new Date(entry.expiresAtMs).toISOString(),
    };
  }

  createVncTicket(sessionId, { userId } = {}) {
    const issued = this.issueTicket(sessionId, userId ?? null);
    return {
      ...issued,
      vncPath: formatVncPath(sessionId),
    };
  }
}

function rejectUpgrade(socket, statusCode, statusText, message = '') {
  if (socket.destroyed) {
    return;
  }
  const body = message || statusText;
  const response =
    `HTTP/1.1 ${statusCode} ${statusText}\r\n` +
    'Connection: close\r\n' +
    'Content-Type: text/plain; charset=utf-8\r\n' +
    `Content-Length: ${Buffer.byteLength(body)}\r\n` +
    '\r\n' +
    body;
  socket.end(response);
}

function firstHeaderToken(raw) {
  if (typeof raw !== 'string') {
    return null;
  }
  const first = raw.split(',')[0].trim();
  return first || null;
}

function computeExpectedOrigin(req, trustForwarded) {
  let scheme = req.socket?.encrypted ? 'https' : 'http';
  let hostHeader = typeof req.headers?.host === 'string' ? req.headers.host.trim() : '';

  if (trustForwarded) {
    const fwdProto = firstHeaderToken(req.headers['x-forwarded-proto']);
    const fwdHost = firstHeaderToken(req.headers['x-forwarded-host']);
    const fwdPort = firstHeaderToken(req.headers['x-forwarded-port']);
    if (fwdProto) {
      scheme = fwdProto.toLowerCase();
    }
    if (fwdHost) {
      hostHeader = fwdHost;
    }
    if (fwdPort && hostHeader && !hostHeader.includes(':')) {
      hostHeader = `${hostHeader}:${fwdPort}`;
    }
  }
  if (!hostHeader) {
    return null;
  }
  return normalizeOriginString(`${scheme}://${hostHeader}`);
}

function normalizeUpstreamTarget(resolved, config) {
  if (!resolved) {
    return null;
  }
  if (typeof resolved === 'string') {
    const parsed = new URL(resolved);
    const secure = parsed.protocol === 'wss:' || parsed.protocol === 'https:';
    const port = parsed.port ? Number.parseInt(parsed.port, 10) : secure ? 443 : config.viewPort;
    const path = `${parsed.pathname || config.viewPath}${parsed.search || ''}`;
    return {
      host: parsed.hostname,
      port,
      path: path.startsWith('/') ? path : `/${path}`,
      secure,
      headers: {},
    };
  }
  if (typeof resolved === 'object' && resolved.host) {
    const path = resolved.path ?? config.viewPath;
    return {
      host: resolved.host,
      port: resolved.port ?? config.viewPort,
      path: path.startsWith('/') ? path : `/${path}`,
      secure: Boolean(resolved.secure),
      headers: resolved.headers && typeof resolved.headers === 'object' ? resolved.headers : {},
    };
  }
  return null;
}

function buildUpstreamUpgradeRequest(req, target) {
  const hostHeader =
    target.host.includes(':') && !target.host.startsWith('[')
      ? `[${target.host}]:${target.port}`
      : `${target.host}:${target.port}`;
  const lines = [
    `GET ${target.path} HTTP/1.1`,
    `Host: ${hostHeader}`,
    'Upgrade: websocket',
    'Connection: Upgrade',
  ];

  const forwardedHeaders = [
    'sec-websocket-key',
    'sec-websocket-version',
    'sec-websocket-protocol',
    'sec-websocket-extensions',
  ];
  const seen = new Set(['host', 'upgrade', 'connection']);

  for (const name of forwardedHeaders) {
    const value = req.headers[name];
    if (value !== undefined && value !== '') {
      lines.push(`${name}: ${Array.isArray(value) ? value.join(', ') : value}`);
      seen.add(name);
    }
  }
  if (!seen.has('sec-websocket-version')) {
    lines.push('sec-websocket-version: 13');
  }

  for (const [key, value] of Object.entries(target.headers)) {
    if (value === undefined || value === null) {
      continue;
    }
    const lower = key.toLowerCase();
    if (seen.has(lower)) {
      continue;
    }
    lines.push(`${key}: ${value}`);
    seen.add(lower);
  }

  return `${lines.join('\r\n')}\r\n\r\n`;
}

function isPathSafeSessionId(sessionId) {
  return (
    typeof sessionId === 'string' &&
    sessionId.length > 0 &&
    !sessionId.includes('/') &&
    !sessionId.includes('\\') &&
    !sessionId.includes('..') &&
    !sessionId.includes('\0')
  );
}

/**
 * Creates a raw Node HTTP `upgrade` listener for `WS /threads/{sessionId}/browser/vnc?ticket=...`.
 * Returns `true` if the upgrade request matched the VNC route (handled or rejected),
 * or `false` if the request path is unrelated so other upgrade handlers can process it.
 */
export function createBrowserUpgradeHandler({ config, manager, resolveUpstream } = {}) {
  const cfg = {
    ...DEFAULT_BROWSER_CONFIG,
    ...config,
  };
  if (!manager) {
    throw new Error('manager is required');
  }

  return function handleBrowserUpgrade(req, socket, head) {
    let url;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      return false;
    }
    const match = VIEW_PATH_RE.exec(url.pathname);
    if (!match) {
      return false;
    }

    if (!cfg.enabled) {
      rejectUpgrade(socket, 404, 'Not Found', 'browser_control_disabled');
      return true;
    }

    let sessionId;
    try {
      sessionId = decodeURIComponent(match[1]);
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request', 'invalid_session_id');
      return true;
    }
    if (!isPathSafeSessionId(sessionId)) {
      rejectUpgrade(socket, 400, 'Bad Request', 'invalid_session_id');
      return true;
    }

    // Origin validation
    const originHeader = req.headers?.origin;
    const remoteIp = req.socket?.remoteAddress ?? '';
    const trustForwarded = isIpInCidrs(remoteIp, cfg.trustedProxyCidrs);

    if (cfg.allowedOriginPatterns.length > 0) {
      if (!isOriginAllowed(originHeader, cfg.allowedOriginPatterns)) {
        rejectUpgrade(socket, 403, 'Forbidden', 'origin_not_allowed');
        return true;
      }
    } else if (originHeader !== undefined) {
      const parsedOrigin = normalizeOriginString(originHeader);
      const expectedOrigin = computeExpectedOrigin(req, trustForwarded);
      if (!parsedOrigin || !expectedOrigin || parsedOrigin.origin !== expectedOrigin.origin) {
        rejectUpgrade(socket, 403, 'Forbidden', 'origin_not_allowed');
        return true;
      }
    }

    // One-time ticket validation
    const ticket = url.searchParams.get('ticket');
    if (!ticket || !ticket.trim()) {
      rejectUpgrade(socket, 401, 'Unauthorized', 'missing_vnc_ticket');
      return true;
    }
    const claim = manager.consumeTicket(ticket, sessionId);
    if (!claim) {
      rejectUpgrade(socket, 401, 'Unauthorized', 'invalid_vnc_ticket');
      return true;
    }

    const headerUserId = firstHeaderToken(req.headers?.['x-user-id']);
    if (headerUserId && claim.userId && headerUserId !== claim.userId) {
      rejectUpgrade(socket, 403, 'Forbidden', 'user_mismatch');
      return true;
    }

    Promise.resolve()
      .then(() => {
        if (typeof resolveUpstream === 'function') {
          return resolveUpstream({
            sessionId,
            userId: claim.userId,
            req,
            config: cfg,
            manager,
          });
        }
        const status = manager.getStatus(sessionId);
        if (status.sandboxHost) {
          return {
            host: status.sandboxHost,
            port: cfg.viewPort,
            path: cfg.viewPath,
          };
        }
        if (status.vncUrl && /^wss?:\/\//i.test(status.vncUrl)) {
          return status.vncUrl;
        }
        return null;
      })
      .then((resolved) => {
        if (socket.destroyed) {
          return;
        }
        const target = normalizeUpstreamTarget(resolved, cfg);
        if (!target) {
          rejectUpgrade(socket, 404, 'Not Found', 'sandbox_not_found');
          return;
        }

        let connected = false;
        const connectFn = target.secure ? tls.connect : net.connect;
        const upstreamSocket = connectFn({
          host: target.host,
          port: target.port,
        });

        const cleanup = () => {
          if (!upstreamSocket.destroyed) {
            upstreamSocket.destroy();
          }
          if (!socket.destroyed) {
            socket.destroy();
          }
        };

        upstreamSocket.on('connect', () => {
          connected = true;
          if (socket.destroyed) {
            upstreamSocket.destroy();
            return;
          }
          socket.setNoDelay(true);
          upstreamSocket.setNoDelay(true);

          const handshakeReq = buildUpstreamUpgradeRequest(req, target);
          upstreamSocket.write(handshakeReq);
          if (head && head.length > 0) {
            upstreamSocket.write(head);
          }

          upstreamSocket.pipe(socket);
          socket.pipe(upstreamSocket);
        });

        upstreamSocket.on('error', () => {
          if (!connected && !socket.destroyed) {
            rejectUpgrade(socket, 502, 'Bad Gateway', 'vnc_upstream_failed');
          } else {
            cleanup();
          }
        });

        socket.on('error', cleanup);
        upstreamSocket.on('end', cleanup);
        upstreamSocket.on('close', cleanup);
        socket.on('end', cleanup);
        socket.on('close', cleanup);
      })
      .catch(() => {
        if (!socket.destroyed) {
          rejectUpgrade(socket, 502, 'Bad Gateway', 'vnc_upstream_resolve_failed');
        }
      });

    return true;
  };
}
