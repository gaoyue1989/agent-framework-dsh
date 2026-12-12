import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import test from 'node:test';

import {
  BrowserTakeoverManager,
  DEFAULT_BROWSER_CONFIG,
  createBrowserUpgradeHandler,
  isIpInCidrs,
  isOriginAllowed,
  isUnconstrainedWildcard,
  parseBrowserConfig,
} from '../lib/browser-control.js';

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function computeWsAccept(key) {
  return crypto.createHash('sha1').update(`${key}${WS_MAGIC_GUID}`).digest('base64');
}

function encodeWsTextFrame(text, { masked = false } = {}) {
  const payload = Buffer.from(text, 'utf8');
  assert.ok(payload.length < 126, 'helper only supports short frames');
  if (!masked) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  const maskKey = crypto.randomBytes(4);
  const maskedPayload = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i += 1) {
    maskedPayload[i] = payload[i] ^ maskKey[i % 4];
  }
  return Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), maskKey, maskedPayload]);
}

function decodeWsTextFrame(buf) {
  const second = buf[1];
  const masked = (second & 0x80) !== 0;
  const length = second & 0x7f;
  let offset = 2;
  let payload;
  if (masked) {
    const maskKey = buf.subarray(offset, offset + 4);
    offset += 4;
    payload = Buffer.alloc(length);
    for (let i = 0; i < length; i += 1) {
      payload[i] = buf[offset + i] ^ maskKey[i % 4];
    }
  } else {
    payload = buf.subarray(offset, offset + length);
  }
  return {
    text: payload.toString('utf8'),
    totalBytes: offset + length,
  };
}

function rawHttpUpgrade({ port, path, headers = {} }) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port }, () => {
      const key = crypto.randomBytes(16).toString('base64');
      const allHeaders = {
        Host: `127.0.0.1:${port}`,
        Upgrade: 'websocket',
        Connection: 'Upgrade',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
        ...headers,
      };
      const lines = [`GET ${path} HTTP/1.1`];
      for (const [k, v] of Object.entries(allHeaders)) {
        lines.push(`${k}: ${v}`);
      }
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    });

    let buffer = Buffer.alloc(0);
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const sep = buffer.indexOf('\r\n\r\n');
      if (sep >= 0) {
        socket.off('data', onData);
        const headerText = buffer.subarray(0, sep).toString('utf8');
        const rest = buffer.subarray(sep + 4);
        const [statusLine, ...headerLines] = headerText.split('\r\n');
        const statusCode = Number.parseInt(statusLine.split(' ')[1], 10);
        const responseHeaders = {};
        for (const line of headerLines) {
          const idx = line.indexOf(':');
          if (idx > 0) {
            responseHeaders[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
          }
        }
        resolve({ statusCode, headers: responseHeaders, socket, rest });
      }
    };
    socket.on('data', onData);
    socket.once('error', reject);
  });
}

test('parseBrowserConfig returns exact AgentScope defaults when env is empty', () => {
  const cfg = parseBrowserConfig({});
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.takeoverTtlMinutes, 60);
  assert.equal(cfg.takeoverTtlSeconds, 3600);
  assert.equal(cfg.viewPort, 6080);
  assert.equal(cfg.viewPath, '/websockify');
  assert.equal(cfg.vncTicketTtlSeconds, 60);
  assert.deepEqual(cfg.allowedOriginPatterns, []);
  assert.deepEqual(cfg.trustedProxyCidrs, []);
  assert.equal(DEFAULT_BROWSER_CONFIG.viewPort, 6080);
});

test('parseBrowserConfig parses all 7 AGENT_BROWSER_* env vars and normalizes values', () => {
  const cfg = parseBrowserConfig({
    AGENT_BROWSER_ENABLED: 'true',
    AGENT_BROWSER_TAKEOVER_TTL_MINUTES: '30',
    AGENT_BROWSER_VIEW_PORT: '6090',
    AGENT_BROWSER_VIEW_PATH: 'vnc/ws',
    AGENT_BROWSER_VNC_TICKET_TTL_SECONDS: '45',
    AGENT_BROWSER_ALLOWED_ORIGIN_PATTERNS: ' https://*.example.com , http://localhost:* ',
    AGENT_BROWSER_TRUSTED_PROXY_CIDRS: '10.0.0.0/8, 127.0.0.1/32, ::1/128',
  });
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.takeoverTtlMinutes, 30);
  assert.equal(cfg.takeoverTtlSeconds, 1800);
  assert.equal(cfg.viewPort, 6090);
  assert.equal(cfg.viewPath, '/vnc/ws');
  assert.equal(cfg.vncTicketTtlSeconds, 45);
  assert.deepEqual(cfg.allowedOriginPatterns, ['https://*.example.com', 'http://localhost:*']);
  assert.deepEqual(cfg.trustedProxyCidrs, ['10.0.0.0/8', '127.0.0.1/32', '::1/128']);
});

test('parseBrowserConfig rejects unconstrained wildcard origin patterns', () => {
  for (const bad of ['*', 'https://*', 'http://*.*', 'https://*:8080', 'http://*.*:3000']) {
    assert.equal(isUnconstrainedWildcard(bad), true, `expected ${bad} to be unconstrained`);
    assert.throws(
      () => parseBrowserConfig({ AGENT_BROWSER_ALLOWED_ORIGIN_PATTERNS: bad }),
      /Wildcard browser origin pattern/,
    );
  }
  assert.equal(isUnconstrainedWildcard('https://*.example.com'), false);
  assert.equal(isUnconstrainedWildcard('http://localhost:*'), false);
});

test('parseBrowserConfig falls back to defaults for invalid numeric env vars', () => {
  const cfg = parseBrowserConfig({
    AGENT_BROWSER_TAKEOVER_TTL_MINUTES: '0',
    AGENT_BROWSER_VIEW_PORT: '99999',
    AGENT_BROWSER_VNC_TICKET_TTL_SECONDS: 'abc',
  });
  assert.equal(cfg.takeoverTtlMinutes, 60);
  assert.equal(cfg.viewPort, 6080);
  assert.equal(cfg.vncTicketTtlSeconds, 60);
});

test('isOriginAllowed validates exact, subdomain wildcard, and port wildcard patterns', () => {
  const patterns = ['https://*.example.com', 'http://localhost:*', 'https://console.corp.io:8443'];

  assert.equal(isOriginAllowed('https://app.example.com', patterns), true);
  assert.equal(isOriginAllowed('HTTPS://A.B.EXAMPLE.COM', patterns), true);
  assert.equal(isOriginAllowed('https://example.com', patterns), false);
  assert.equal(isOriginAllowed('https://evil-example.com', patterns), false);
  assert.equal(isOriginAllowed('http://app.example.com', patterns), false);

  assert.equal(isOriginAllowed('http://localhost:3000', patterns), true);
  assert.equal(isOriginAllowed('http://localhost:5173', patterns), true);
  assert.equal(isOriginAllowed('http://localhost', patterns), true);
  assert.equal(isOriginAllowed('https://localhost:3000', patterns), false);

  assert.equal(isOriginAllowed('https://console.corp.io:8443', patterns), true);
  assert.equal(isOriginAllowed('https://console.corp.io', patterns), false);

  assert.equal(isOriginAllowed('', patterns), false);
  assert.equal(isOriginAllowed('null', patterns), false);
  assert.equal(isOriginAllowed(undefined, patterns), false);
  assert.equal(isOriginAllowed('https://app.example.com', []), false);
  assert.equal(isOriginAllowed('https://anything.com', ['*']), false);
});

test('isIpInCidrs matches IPv4, IPv6, and IPv4-mapped IPv6 addresses', () => {
  const cidrs = ['10.0.0.0/8', '192.168.1.0/24', '127.0.0.1', '2001:db8::/32', '::1/128', 'bad-cidr'];

  assert.equal(isIpInCidrs('10.24.0.5', cidrs), true);
  assert.equal(isIpInCidrs('11.0.0.1', cidrs), false);
  assert.equal(isIpInCidrs('192.168.1.254', cidrs), true);
  assert.equal(isIpInCidrs('192.168.2.1', cidrs), false);
  assert.equal(isIpInCidrs('127.0.0.1', cidrs), true);
  assert.equal(isIpInCidrs('127.0.0.2', cidrs), false);

  // IPv4-mapped IPv6 from Node dual-stack sockets
  assert.equal(isIpInCidrs('::ffff:10.1.2.3', cidrs), true);
  assert.equal(isIpInCidrs('::ffff:127.0.0.1', cidrs), true);
  assert.equal(isIpInCidrs('::ffff:8.8.8.8', cidrs), false);

  // Native IPv6
  assert.equal(isIpInCidrs('::1', cidrs), true);
  assert.equal(isIpInCidrs('2001:db8:abcd::1', cidrs), true);
  assert.equal(isIpInCidrs('2001:db9::1', cidrs), false);
  assert.equal(isIpInCidrs('fe80::1%eth0', ['fe80::/10']), true);

  // Edge cases
  assert.equal(isIpInCidrs('not-an-ip', cidrs), false);
  assert.equal(isIpInCidrs('', cidrs), false);
  assert.equal(isIpInCidrs('10.0.0.1', []), false);
  assert.equal(isIpInCidrs('203.0.113.5', ['0.0.0.0/0']), true);
});

test('BrowserTakeoverManager handles takeover, status, TTL expiry, and release lifecycle', () => {
  let nowMs = Date.parse('2026-12-12T10:00:00.000Z');
  const manager = new BrowserTakeoverManager(
    { takeoverTtlMinutes: 10, viewPort: 6080, viewPath: '/websockify' },
    { now: () => nowMs },
  );

  const initial = manager.getStatus('sess-1');
  assert.equal(initial.active, false);
  assert.equal(initial.owner, null);
  assert.equal(initial.startedAt, null);
  assert.equal(initial.expiresAt, null);
  assert.equal(initial.expiresInSeconds, 0);
  assert.equal(manager.isHumanControlled('sess-1'), false);

  const taken = manager.takeover('sess-1', {
    userId: 'alice',
    sandboxHost: '10.0.1.50',
    sandboxId: 'sbx-123',
    reason: 'captcha',
  });
  assert.equal(taken.active, true);
  assert.equal(taken.owner, 'alice');
  assert.equal(taken.startedAt, '2026-12-12T10:00:00.000Z');
  assert.equal(taken.expiresAt, '2026-12-12T10:10:00.000Z');
  assert.equal(taken.expiresInSeconds, 600);
  assert.equal(taken.sandboxId, 'sbx-123');
  assert.equal(taken.vncUrl, 'ws://10.0.1.50:6080/websockify');
  assert.equal(manager.isHumanControlled('sess-1'), true);

  // Non-owner cannot release
  const denied = manager.release('sess-1', { userId: 'bob' });
  assert.equal(denied.released, false);
  assert.equal(denied.reason, 'not_owner');
  assert.equal(manager.getStatus('sess-1').active, true);

  // Owner releases cleanly
  const released = manager.release('sess-1', { userId: 'alice' });
  assert.equal(released.released, true);
  assert.equal(released.previousOwner, 'alice');
  assert.equal(released.status.active, false);
  assert.equal(manager.getStatus('sess-1').active, false);

  // Releasing inactive session returns not_active
  const alreadyReleased = manager.release('sess-1', { userId: 'alice' });
  assert.equal(alreadyReleased.released, false);
  assert.equal(alreadyReleased.reason, 'not_active');

  // Takeover again and verify automatic TTL expiry
  manager.takeover('sess-2', { userId: 'alice', sandboxHost: '10.0.1.51' });
  nowMs += 5 * 60 * 1000;
  assert.equal(manager.getStatus('sess-2').active, true);
  assert.equal(manager.getStatus('sess-2').expiresInSeconds, 300);

  nowMs += 5 * 60 * 1000; // exactly at expiresAt
  assert.equal(manager.getStatus('sess-2').active, false);
  assert.equal(manager.isHumanControlled('sess-2'), false);
});

test('BrowserTakeoverManager enforces one-time VNC ticket single-use, session binding, and TTL expiry', () => {
  let nowMs = Date.parse('2026-12-12T10:00:00.000Z');
  const manager = new BrowserTakeoverManager(
    { vncTicketTtlSeconds: 30 },
    { now: () => nowMs },
  );

  const created = manager.createVncTicket('sess-a', { userId: 'alice' });
  assert.ok(typeof created.ticket === 'string' && created.ticket.length >= 16);
  assert.equal(created.expiresInSeconds, 30);
  assert.equal(created.vncPath, '/threads/sess-a/browser/vnc');

  // Wrong session does not consume
  assert.equal(manager.consumeTicket(created.ticket, 'sess-b'), null);

  // Correct session consumes once
  const claim = manager.consumeTicket(created.ticket, 'sess-a');
  assert.equal(claim?.sessionId, 'sess-a');
  assert.equal(claim?.userId, 'alice');

  // Replay fails (single-use)
  assert.equal(manager.consumeTicket(created.ticket, 'sess-a'), null);

  // Ticket expiry
  const expiring = manager.issueTicket('sess-a', 'alice');
  nowMs += 30_000;
  assert.equal(manager.consumeTicket(expiring.ticket, 'sess-a'), null);
});

test('createBrowserUpgradeHandler proxies live TCP WebSocket frames and enforces security checks', async (t) => {
  // 1. Start mock upstream VNC WebSocket server
  let lastUpstreamRequest = null;
  const upstreamServer = http.createServer();
  upstreamServer.on('upgrade', (req, socket) => {
    lastUpstreamRequest = {
      url: req.url,
      protocol: req.headers['sec-websocket-protocol'],
      apiKey: req.headers['x-upstream-token'],
    };
    const key = req.headers['sec-websocket-key'];
    const accept = computeWsAccept(key);
    const responseLines = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
    ];
    if (req.headers['sec-websocket-protocol']) {
      responseLines.push(`Sec-WebSocket-Protocol: ${req.headers['sec-websocket-protocol']}`);
    }
    socket.write(`${responseLines.join('\r\n')}\r\n\r\n`);

    // Echo decoded text frames back as server-to-client unmasked text frames
    socket.on('data', (chunk) => {
      if (chunk.length >= 2 && (chunk[0] & 0x0f) === 0x01) {
        const { text } = decodeWsTextFrame(chunk);
        socket.write(encodeWsTextFrame(`echo:${text}`, { masked: false }));
      }
    });
    socket.on('end', () => socket.destroy());
    socket.on('error', () => socket.destroy());
  });

  await new Promise((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstreamServer.address().port;
  t.after(() => {
    upstreamServer.closeAllConnections();
    return new Promise((resolve) => upstreamServer.close(resolve));
  });

  // 2. Start proxy server with createBrowserUpgradeHandler
  const config = parseBrowserConfig({
    AGENT_BROWSER_ENABLED: 'true',
    AGENT_BROWSER_VIEW_PORT: String(upstreamPort),
    AGENT_BROWSER_VIEW_PATH: '/websockify',
    AGENT_BROWSER_ALLOWED_ORIGIN_PATTERNS: 'https://*.example.com,http://localhost:*',
  });
  const manager = new BrowserTakeoverManager(config);

  const proxyServer = http.createServer();
  const upgradeHandler = createBrowserUpgradeHandler({
    config,
    manager,
    resolveUpstream: ({ sessionId }) => {
      if (sessionId === 'missing-sandbox') {
        return null;
      }
      return {
        host: '127.0.0.1',
        port: upstreamPort,
        path: config.viewPath,
        headers: { 'X-Upstream-Token': 'secret-123' },
      };
    },
  });
  proxyServer.on('upgrade', (req, socket, head) => {
    const handled = upgradeHandler(req, socket, head);
    if (!handled) {
      socket.end('HTTP/1.1 400 Unhandled\r\nConnection: close\r\n\r\n');
    }
  });

  await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
  const proxyPort = proxyServer.address().port;
  t.after(() => new Promise((resolve) => proxyServer.close(resolve)));

  // 2a. Unmatched path returns false (not handled by browser upgrade handler)
  {
    const res = await rawHttpUpgrade({
      port: proxyPort,
      path: '/other/ws',
      headers: { Origin: 'https://app.example.com' },
    });
    assert.equal(res.statusCode, 400);
    res.socket.destroy();
  }

  // 2b. Disallowed Origin -> 403
  {
    const { ticket } = manager.createVncTicket('sess-1', { userId: 'alice' });
    const res = await rawHttpUpgrade({
      port: proxyPort,
      path: `/threads/sess-1/browser/vnc?ticket=${ticket}`,
      headers: { Origin: 'https://evil.attacker.com' },
    });
    assert.equal(res.statusCode, 403);
    res.socket.destroy();
    // Ticket should NOT have been consumed because Origin check failed first
    assert.ok(manager.consumeTicket(ticket, 'sess-1'));
  }

  // 2c. Missing ticket -> 401
  {
    const res = await rawHttpUpgrade({
      port: proxyPort,
      path: '/threads/sess-1/browser/vnc',
      headers: { Origin: 'https://app.example.com' },
    });
    assert.equal(res.statusCode, 401);
    res.socket.destroy();
  }

  // 2d. Valid Origin + one-time ticket -> 101 + bidirectional WebSocket frame echo
  const { ticket } = manager.createVncTicket('sess-1', { userId: 'alice' });
  {
    const res = await rawHttpUpgrade({
      port: proxyPort,
      path: `/threads/sess-1/browser/vnc?ticket=${ticket}`,
      headers: {
        Origin: 'https://app.example.com',
        'Sec-WebSocket-Protocol': 'binary',
      },
    });
    assert.equal(res.statusCode, 101);
    assert.equal(res.headers['sec-websocket-protocol'], 'binary');
    assert.deepEqual(lastUpstreamRequest, {
      url: '/websockify',
      protocol: 'binary',
      apiKey: 'secret-123',
    });

    const echoPromise = new Promise((resolve, reject) => {
      res.socket.once('data', (chunk) => {
        try {
          resolve(decodeWsTextFrame(chunk).text);
        } catch (err) {
          reject(err);
        }
      });
      res.socket.once('error', reject);
    });

    res.socket.write(encodeWsTextFrame('hello-vnc', { masked: true }));
    const echoed = await echoPromise;
    assert.equal(echoed, 'echo:hello-vnc');
    res.socket.destroy();
  }

  // 2e. Replaying the consumed one-time ticket -> 401
  {
    const res = await rawHttpUpgrade({
      port: proxyPort,
      path: `/threads/sess-1/browser/vnc?ticket=${ticket}`,
      headers: { Origin: 'https://app.example.com' },
    });
    assert.equal(res.statusCode, 401);
    res.socket.destroy();
  }

  // 2f. Missing upstream sandbox -> 404
  {
    const { ticket: t404 } = manager.createVncTicket('missing-sandbox', { userId: 'alice' });
    const res = await rawHttpUpgrade({
      port: proxyPort,
      path: `/threads/missing-sandbox/browser/vnc?ticket=${t404}`,
      headers: { Origin: 'https://app.example.com' },
    });
    assert.equal(res.statusCode, 404);
    res.socket.destroy();
  }
});

test('createBrowserUpgradeHandler respects trustedProxyCidrs for same-origin and disabled flag', async (t) => {
  const manager = new BrowserTakeoverManager({ enabled: false });
  const disabledServer = http.createServer();
  disabledServer.on(
    'upgrade',
    createBrowserUpgradeHandler({
      config: { enabled: false },
      manager,
    }),
  );
  await new Promise((resolve) => disabledServer.listen(0, '127.0.0.1', resolve));
  const disabledPort = disabledServer.address().port;
  t.after(() => new Promise((resolve) => disabledServer.close(resolve)));

  const disabledRes = await rawHttpUpgrade({
    port: disabledPort,
    path: '/threads/sess-1/browser/vnc?ticket=abc',
  });
  assert.equal(disabledRes.statusCode, 404);
  disabledRes.socket.destroy();

  // Trusted proxy same-origin test (empty allowedOriginPatterns)
  const trustedConfig = parseBrowserConfig({
    AGENT_BROWSER_ENABLED: 'true',
    AGENT_BROWSER_TRUSTED_PROXY_CIDRS: '127.0.0.1/32,::1/128',
  });
  const trustedManager = new BrowserTakeoverManager(trustedConfig);
  const proxyServer = http.createServer();
  proxyServer.on(
    'upgrade',
    createBrowserUpgradeHandler({
      config: trustedConfig,
      manager: trustedManager,
      resolveUpstream: () => null, // reaches 404 only if Origin + ticket passed
    }),
  );
  await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
  const proxyPort = proxyServer.address().port;
  t.after(() => new Promise((resolve) => proxyServer.close(resolve)));

  const { ticket } = trustedManager.createVncTicket('sess-proxy', { userId: 'alice' });
  const forwardedRes = await rawHttpUpgrade({
    port: proxyPort,
    path: `/threads/sess-proxy/browser/vnc?ticket=${ticket}`,
    headers: {
      Origin: 'https://portal.example.com',
      'X-Forwarded-Proto': 'https',
      'X-Forwarded-Host': 'portal.example.com',
    },
  });
  // Passed Origin & ticket validation, reached resolveUpstream -> 404
  assert.equal(forwardedRes.statusCode, 404);
  forwardedRes.socket.destroy();
});
