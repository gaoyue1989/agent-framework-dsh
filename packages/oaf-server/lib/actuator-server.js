/**
 * 轻量 Actuator 管理端口服务（纯 node:http，零外部依赖）。
 *
 * - 端口由 MANAGEMENT_SERVER_PORT 控制（默认 9091；'0' 或 'false' 时禁用）
 * - MetricsRegistry：
 *   - Counter：oaf_tool_calls_total{tool,status}
 *   - Counter：oaf_llm_calls_total{model,status}
 *   - Gauge：oaf_active_turns
 *   - renderPrometheus() / toJson() / getMetricNames() / getMetric(name)
 * - createActuatorServer({ port, host, env, registry, healthCheck })：
 *   - GET /actuator/health     → { status: 'UP', ... }（异常/DOWN 时 503）
 *   - GET /actuator/metrics    → { names: [...] }
 *   - GET /actuator/metrics/:n → 单指标详情（未知返回 404）
 *   - GET /actuator/prometheus → Prometheus 0.0.4 文本格式
 *
 * @module @oaf/oaf-server/actuator-server
 */

import http from 'node:http';

export const DEFAULT_MANAGEMENT_PORT = 9091;
export const PROMETHEUS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

/** 解析 MANAGEMENT_SERVER_PORT：默认 9091；'0' 或 'false' 返回 null（禁用）。 */
export function resolveManagementPort(env = process.env) {
  const raw = env?.MANAGEMENT_SERVER_PORT;
  if (raw == null || String(raw).trim() === '') return DEFAULT_MANAGEMENT_PORT;
  const trimmed = String(raw).trim().toLowerCase();
  if (trimmed === '0' || trimmed === 'false') return null;
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`actuator-server: invalid MANAGEMENT_SERVER_PORT: ${raw}`);
  }
  const port = Number(trimmed);
  if (port < 1 || port > 65535) {
    throw new Error(`actuator-server: MANAGEMENT_SERVER_PORT out of range (1..65535): ${raw}`);
  }
  return port;
}

function escapePromLabelValue(v) {
  return String(v ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n');
}

function labelKey(labelNames, labels) {
  return labelNames.map((k) => `${k}=${String(labels[k] ?? '')}`).join('\u0000');
}

function formatPromLabels(labelNames, labels) {
  if (labelNames.length === 0) return '';
  const parts = labelNames.map((k) => `${k}="${escapePromLabelValue(labels[k] ?? '')}"`);
  return `{${parts.join(',')}}`;
}

/**
 * 轻量指标注册表（支持 Prometheus 文本导出与 Actuator JSON 视图）。
 */
export class MetricsRegistry {
  constructor() {
    this._metrics = new Map();
    this._otelReporter = null;
    this._defineCounter(
      'oaf_tool_calls_total',
      'Total number of OAF tool calls',
      ['tool', 'status'],
    );
    this._defineCounter(
      'oaf_llm_calls_total',
      'Total number of OAF LLM calls',
      ['model', 'status'],
    );
    this._defineGauge(
      'oaf_active_turns',
      'Current number of active OAF turns',
      [],
    );
    // 初始化无标签 gauge 为 0，保证始终可见
    this._metrics.get('oaf_active_turns').series.set('', { labels: {}, value: 0 });
  }

  _defineCounter(name, help, labelNames) {
    this._metrics.set(name, {
      name,
      type: 'counter',
      help,
      labelNames: [...labelNames],
      series: new Map(),
    });
  }

  _defineGauge(name, help, labelNames) {
    this._metrics.set(name, {
      name,
      type: 'gauge',
      help,
      labelNames: [...labelNames],
      series: new Map(),
    });
  }

  /** 绑定 dsh-otel EventLogReporter（P0 下沉：指标事件透传至 OTLP，保持本地 Prometheus 视图不变）。 */
  attachOtelBridge(otelService, options = {}) {
    if (!otelService || typeof otelService.createEventReporter !== 'function') {
      return () => {};
    }
    const url = String(options.url ?? process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? '').trim();
    if (!url && !options.reporter) return () => {};
    const reporter = options.reporter ?? otelService.createEventReporter({
      url,
      scope: { name: options.scopeName ?? 'oaf-server', version: options.scopeVersion ?? '1.0.0' },
      ...options.reporterOptions,
    });
    this._otelReporter = reporter;
    return () => {
      if (this._otelReporter === reporter) this._otelReporter = null;
      try {
        if (typeof reporter.shutdown === 'function') return reporter.shutdown();
        if (typeof reporter.close === 'function') return reporter.close();
      } catch { /* ignore */ }
    };
  }

  _emitOtel(eventName, attributes) {
    const r = this._otelReporter;
    if (!r) return;
    try {
      if (typeof r.emit === 'function') r.emit(eventName, attributes);
      else if (typeof r.record === 'function') r.record({ name: eventName, attributes });
    } catch { /* fail-soft */ }
  }

  /** 递增工具调用计数：oaf_tool_calls_total{tool,status} */
  incToolCall(tool, status = 'ok', delta = 1) {
    const t = String(tool ?? 'unknown');
    const s = String(status ?? 'ok');
    this._emitOtel('oaf.tool.call', { tool: t, status: s, delta: Number(delta) });
    return this.incCounter('oaf_tool_calls_total', { tool: t, status: s }, delta);
  }

  /** 递增 LLM 调用计数：oaf_llm_calls_total{model,status} */
  incLlmCall(model, status = 'ok', delta = 1) {
    const m = String(model ?? 'unknown');
    const s = String(status ?? 'ok');
    this._emitOtel('oaf.llm.call', { model: m, status: s, delta: Number(delta) });
    return this.incCounter('oaf_llm_calls_total', { model: m, status: s }, delta);
  }

  /** 设置当前活跃 turn 数：oaf_active_turns */
  setActiveTurns(value) {
    const num = Number(value);
    if (!Number.isFinite(num) || num < 0) {
      throw new Error(`MetricsRegistry: invalid active turns value: ${value}`);
    }
    return this.setGauge('oaf_active_turns', num);
  }

  /** 递增当前活跃 turn 数 */
  incActiveTurns(delta = 1) {
    const cur = this.getActiveTurns();
    return this.setActiveTurns(cur + Number(delta));
  }

  /** 递减当前活跃 turn 数（下限钳位到 0） */
  decActiveTurns(delta = 1) {
    const cur = this.getActiveTurns();
    return this.setActiveTurns(Math.max(0, cur - Number(delta)));
  }

  getActiveTurns() {
    return this._metrics.get('oaf_active_turns').series.get('')?.value ?? 0;
  }

  /** 通用 counter 递增 */
  incCounter(name, labels = {}, delta = 1) {
    const m = this._metrics.get(name);
    if (!m || m.type !== 'counter') {
      throw new Error(`MetricsRegistry: unknown counter "${name}"`);
    }
    const inc = Number(delta);
    if (!Number.isFinite(inc) || inc < 0) {
      throw new Error(`MetricsRegistry: counter delta must be >= 0, got ${delta}`);
    }
    const normalized = {};
    for (const k of m.labelNames) normalized[k] = String(labels[k] ?? '');
    const key = labelKey(m.labelNames, normalized);
    const existing = m.series.get(key);
    const nextVal = (existing?.value ?? 0) + inc;
    m.series.set(key, { labels: normalized, value: nextVal });
    return nextVal;
  }

  /** 通用 gauge 设值 */
  setGauge(name, value, labels = {}) {
    const m = this._metrics.get(name);
    if (!m || m.type !== 'gauge') {
      throw new Error(`MetricsRegistry: unknown gauge "${name}"`);
    }
    const num = Number(value);
    if (!Number.isFinite(num)) {
      throw new Error(`MetricsRegistry: gauge value must be finite, got ${value}`);
    }
    const normalized = {};
    for (const k of m.labelNames) normalized[k] = String(labels[k] ?? '');
    const key = labelKey(m.labelNames, normalized);
    m.series.set(key, { labels: normalized, value: num });
    return num;
  }

  /** 返回按字典序排列的全部已注册指标名 */
  getMetricNames() {
    return Array.from(this._metrics.keys()).sort();
  }

  /** 返回单个指标的 Actuator JSON 视图；不存在返回 null */
  getMetric(name) {
    const m = this._metrics.get(name);
    if (!m) return null;

    const series = Array.from(m.series.values()).map((entry) => ({
      labels: { ...entry.labels },
      value: entry.value,
    }));

    const total = series.reduce((acc, s) => acc + s.value, 0);
    const availableTags = m.labelNames.map((tag) => {
      const vals = new Set();
      for (const s of series) {
        if (s.labels[tag] !== undefined) vals.add(s.labels[tag]);
      }
      return { tag, values: Array.from(vals).sort() };
    });

    return {
      name: m.name,
      description: m.help,
      type: m.type,
      measurements: [
        {
          statistic: m.type === 'counter' ? 'COUNT' : 'VALUE',
          value: total,
        },
      ],
      availableTags,
      series,
    };
  }

  /** 导出完整 JSON 快照 */
  toJson() {
    const names = this.getMetricNames();
    const metrics = {};
    for (const name of names) {
      const m = this._metrics.get(name);
      const series = Array.from(m.series.values()).map((entry) => ({
        labels: { ...entry.labels },
        value: entry.value,
      }));
      if (m.type === 'gauge' && m.labelNames.length === 0) {
        metrics[name] = {
          type: m.type,
          description: m.help,
          value: series[0]?.value ?? 0,
        };
      } else {
        metrics[name] = {
          type: m.type,
          description: m.help,
          total: series.reduce((acc, s) => acc + s.value, 0),
          series,
        };
      }
    }
    return { names, metrics };
  }

  /** 导出 Prometheus 0.0.4 文本格式 */
  renderPrometheus() {
    const lines = [];
    for (const name of this.getMetricNames()) {
      const m = this._metrics.get(name);
      lines.push(`# HELP ${m.name} ${m.help}`);
      lines.push(`# TYPE ${m.name} ${m.type}`);
      const sortedKeys = Array.from(m.series.keys()).sort();
      for (const k of sortedKeys) {
        const entry = m.series.get(k);
        const labelStr = formatPromLabels(m.labelNames, entry.labels);
        lines.push(`${m.name}${labelStr} ${entry.value}`);
      }
    }
    return `${lines.join('\n')}\n`;
  }
}

function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * 创建轻量 Actuator HTTP 服务。
 *
 * - 未显式传 `port` 时，从 `env.MANAGEMENT_SERVER_PORT` 解析（默认 9091；'0'/'false' 禁用）。
 * - 显式传 `port: 0`（数字 0）时启用并绑定临时空闲端口（方便测试）；
 *   传 `port: false | null | '0' | 'false'` 时禁用，返回 `{ enabled: false, server: null, ... }`。
 */
export function createActuatorServer({
  port,
  host = '0.0.0.0',
  env = process.env,
  registry = new MetricsRegistry(),
  healthCheck = null,
} = {}) {
  let resolvedPort;
  if (port === undefined) {
    resolvedPort = resolveManagementPort(env);
  } else if (port === false || port === null || port === '0' || port === 'false') {
    resolvedPort = null;
  } else {
    const num = Number(port);
    if (!Number.isInteger(num) || num < 0 || num > 65535) {
      throw new Error(`actuator-server: invalid port: ${port}`);
    }
    resolvedPort = num;
  }

  if (resolvedPort === null) {
    return {
      enabled: false,
      port: null,
      host,
      registry,
      server: null,
      async start() {
        return null;
      },
      async stop() {},
      async close() {},
    };
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(res, 405, { error: 'method_not_allowed' });
        return;
      }

      const urlObj = new URL(req.url || '/', 'http://localhost');
      const pathname = urlObj.pathname;

      if (pathname === '/actuator/health') {
        try {
          const result = typeof healthCheck === 'function' ? await healthCheck() : {};
          const payload =
            result && typeof result === 'object' ? { status: 'UP', ...result } : { status: 'UP' };
          const isDown =
            String(payload.status).toUpperCase() === 'DOWN' || payload.ok === false;
          if (isDown) payload.status = 'DOWN';
          sendJson(res, isDown ? 503 : 200, payload);
        } catch (err) {
          sendJson(res, 503, { status: 'DOWN', error: err?.message ?? String(err) });
        }
        return;
      }

      if (pathname === '/actuator/metrics') {
        sendJson(res, 200, { names: registry.getMetricNames() });
        return;
      }

      if (pathname.startsWith('/actuator/metrics/')) {
        const rawName = pathname.slice('/actuator/metrics/'.length);
        let metricName;
        try {
          metricName = decodeURIComponent(rawName);
        } catch {
          sendJson(res, 400, { error: 'invalid_metric_name' });
          return;
        }
        const detail = registry.getMetric(metricName);
        if (!detail) {
          sendJson(res, 404, { error: 'metric_not_found', name: metricName });
          return;
        }
        sendJson(res, 200, detail);
        return;
      }

      if (pathname === '/actuator/prometheus') {
        const body = registry.renderPrometheus();
        res.writeHead(200, {
          'Content-Type': PROMETHEUS_CONTENT_TYPE,
          'Content-Length': Buffer.byteLength(body),
        });
        res.end(req.method === 'HEAD' ? undefined : body);
        return;
      }

      sendJson(res, 404, { error: 'not_found' });
    } catch (err) {
      sendJson(res, 500, { error: err?.message ?? 'internal_error' });
    }
  });

  const handle = {
    enabled: true,
    port: resolvedPort,
    host,
    registry,
    server,
    start() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(resolvedPort, host, () => {
          server.off('error', reject);
          const addr = server.address();
          const actualPort = typeof addr === 'object' && addr ? addr.port : resolvedPort;
          handle.port = actualPort;
          const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host;
          resolve({ port: actualPort, host, url: `http://${displayHost}:${actualPort}` });
        });
      });
    },
    stop() {
      return new Promise((resolve, reject) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
    close() {
      return handle.stop();
    },
  };

  return handle;
}
