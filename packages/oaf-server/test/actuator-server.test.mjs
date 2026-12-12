import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_MANAGEMENT_PORT,
  PROMETHEUS_CONTENT_TYPE,
  resolveManagementPort,
  MetricsRegistry,
  createActuatorServer,
} from '../lib/actuator-server.js';

test('resolveManagementPort handles default, disabled values, custom ports, and invalid input', () => {
  assert.equal(resolveManagementPort({}), DEFAULT_MANAGEMENT_PORT);
  assert.equal(resolveManagementPort({ MANAGEMENT_SERVER_PORT: '' }), 9091);
  assert.equal(resolveManagementPort({ MANAGEMENT_SERVER_PORT: '0' }), null);
  assert.equal(resolveManagementPort({ MANAGEMENT_SERVER_PORT: 'false' }), null);
  assert.equal(resolveManagementPort({ MANAGEMENT_SERVER_PORT: 'FALSE' }), null);
  assert.equal(resolveManagementPort({ MANAGEMENT_SERVER_PORT: '19091' }), 19091);

  assert.throws(() => resolveManagementPort({ MANAGEMENT_SERVER_PORT: 'abc' }), /invalid/);
  assert.throws(() => resolveManagementPort({ MANAGEMENT_SERVER_PORT: '70000' }), /out of range/);
});

test('createActuatorServer is disabled when MANAGEMENT_SERVER_PORT is 0 or false', async () => {
  const s1 = createActuatorServer({ env: { MANAGEMENT_SERVER_PORT: '0' } });
  assert.equal(s1.enabled, false);
  assert.equal(s1.server, null);
  assert.equal(await s1.start(), null);
  await s1.stop();

  const s2 = createActuatorServer({ env: { MANAGEMENT_SERVER_PORT: 'false' } });
  assert.equal(s2.enabled, false);
  assert.equal(s2.server, null);
});

test('MetricsRegistry tracks counters, gauge, JSON snapshot, and Prometheus exposition', () => {
  const reg = new MetricsRegistry();
  reg.incToolCall('bash', 'ok', 2);
  reg.incToolCall('bash', 'ok', 1);
  reg.incToolCall('read"file', 'error');
  reg.incLlmCall('deepseek-chat', 'ok', 4);
  reg.incActiveTurns();
  reg.incActiveTurns(2);
  reg.decActiveTurns();
  assert.equal(reg.getActiveTurns(), 2);
  reg.decActiveTurns(10); // clamps to 0
  assert.equal(reg.getActiveTurns(), 0);
  reg.setActiveTurns(3);

  const json = reg.toJson();
  assert.deepEqual(json.names, [
    'oaf_active_turns',
    'oaf_llm_calls_total',
    'oaf_tool_calls_total',
  ]);
  assert.equal(json.metrics.oaf_active_turns.value, 3);
  assert.equal(json.metrics.oaf_tool_calls_total.total, 4);
  assert.equal(json.metrics.oaf_llm_calls_total.total, 4);

  const prom = reg.renderPrometheus();
  assert.ok(prom.includes('# TYPE oaf_active_turns gauge\noaf_active_turns 3\n'));
  assert.ok(prom.includes('# TYPE oaf_tool_calls_total counter\n'));
  assert.ok(prom.includes('oaf_tool_calls_total{tool="bash",status="ok"} 3\n'));
  assert.ok(prom.includes('oaf_tool_calls_total{tool="read\\"file",status="error"} 1\n'));
  assert.ok(prom.includes('oaf_llm_calls_total{model="deepseek-chat",status="ok"} 4\n'));
  assert.ok(prom.endsWith('\n'));
});

test('createActuatorServer serves /actuator/health, /actuator/metrics, /actuator/metrics/{name}, /actuator/prometheus', async () => {
  const registry = new MetricsRegistry();
  registry.incToolCall('search', 'ok', 5);
  registry.incLlmCall('deepseek-reasoner', 'ok', 2);
  registry.setActiveTurns(1);

  let healthy = true;
  const actuator = createActuatorServer({
    port: 0,
    host: '127.0.0.1',
    registry,
    healthCheck: async () =>
      healthy ? { status: 'UP', components: { db: { status: 'UP' } } } : { status: 'DOWN', reason: 'db_down' },
  });

  assert.equal(actuator.enabled, true);
  const { url } = await actuator.start();

  try {
    // 1. /actuator/health UP
    const h1 = await fetch(`${url}/actuator/health`);
    assert.equal(h1.status, 200);
    assert.deepEqual(await h1.json(), { status: 'UP', components: { db: { status: 'UP' } } });

    // 2. /actuator/health DOWN -> 503
    healthy = false;
    const h2 = await fetch(`${url}/actuator/health`);
    assert.equal(h2.status, 503);
    assert.equal((await h2.json()).status, 'DOWN');
    healthy = true;

    // 3. /actuator/metrics
    const mList = await fetch(`${url}/actuator/metrics`);
    assert.equal(mList.status, 200);
    assert.deepEqual(await mList.json(), {
      names: ['oaf_active_turns', 'oaf_llm_calls_total', 'oaf_tool_calls_total'],
    });

    // 4. /actuator/metrics/{name}
    const mOne = await fetch(`${url}/actuator/metrics/oaf_tool_calls_total`);
    assert.equal(mOne.status, 200);
    const mOneBody = await mOne.json();
    assert.equal(mOneBody.name, 'oaf_tool_calls_total');
    assert.equal(mOneBody.measurements[0].value, 5);
    assert.deepEqual(mOneBody.availableTags, [
      { tag: 'tool', values: ['search'] },
      { tag: 'status', values: ['ok'] },
    ]);

    // 5. /actuator/metrics/{unknown} -> 404
    const mMissing = await fetch(`${url}/actuator/metrics/does_not_exist`);
    assert.equal(mMissing.status, 404);

    // 6. /actuator/prometheus
    const promRes = await fetch(`${url}/actuator/prometheus`);
    assert.equal(promRes.status, 200);
    assert.equal(promRes.headers.get('content-type'), PROMETHEUS_CONTENT_TYPE);
    const promText = await promRes.text();
    assert.ok(promText.includes('oaf_tool_calls_total{tool="search",status="ok"} 5'));
    assert.ok(promText.includes('oaf_llm_calls_total{model="deepseek-reasoner",status="ok"} 2'));
    assert.ok(promText.includes('oaf_active_turns 1'));

    // 7. Method not allowed & 404
    const postRes = await fetch(`${url}/actuator/health`, { method: 'POST' });
    assert.equal(postRes.status, 405);
    const nfRes = await fetch(`${url}/other`);
    assert.equal(nfRes.status, 404);
  } finally {
    await actuator.stop();
  }
});
