#!/usr/bin/env node
/**
 * M0 冒烟 e2e（设计文档 §9 M0 验收口径：profile + webserver + 单 turn 对话 +
 * SSE 帧 + MySQL 落事件；扩展钉：durable SSE 续传 / 六态 status / 冷恢复 / 多用户隔离）。
 *
 * 契约口径 = AF 钉版基线（e2e/af/AF_BASELINE）：SSE 事件帧 `id:<seq>` + `data:<json>`、
 * 控制帧无 id 行；每帧带 session_id / 32 位 hex id / replyId / turnId；会话事件落 Redis Streams
 * `sess:{sid}:events`（ID = `<seq>-0`）。逐帧的键序与稳定字段见 test/frames.test.mjs（金标准驱动）。
 *
 * 编排：起 mock LLM（复用 agent-framework e2e 录制回放引擎，零密钥）→ 清库 →
 * 起 dsh oaf-web → 断言 → 冷恢复 → 断言 → 收尾。
 *
 * 环境前置：本机 MySQL（CHECKPOINT_JDBC_URL 指定库，默认 docker e2e-mysql 13306 的
 * agent_framework_dsh，库不存在会自动创建）+ Redis（AGENT_REDIS_URL，默认 docker e2e-redis 16379）；
 * 端口均可经 env 覆盖。
 *
 * 运行：node e2e/smoke.mjs   （或 make smoke）
 */
import { spawn, execSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { existsSync, mkdirSync, readFileSync, symlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { RespConnection, parseRedisUrl } from '@oaf/oaf-common/resp';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 上游套件缺省取 e2e/af/sync.sh 的物化目录（钉版基线）；未物化时回落到旧的模块内布局
const AF_E2E = process.env.AF_E2E_DIR
  ?? [path.join(ROOT, '.af-e2e', 'agent-framework', 'e2e'), path.join(ROOT, '..', 'agent-framework', 'e2e')]
    .find(p => existsSync(path.join(p, 'mock', 'llm-server.mjs')))
  ?? path.join(ROOT, '..', 'agent-framework', 'e2e');

const PORT = Number(process.env.SERVER_PORT ?? 18100);
const MOCK_PORT = Number(process.env.MOCK_LLM_PORT ?? 18091);
const MOCK_BASE = `http://127.0.0.1:${MOCK_PORT}`;
const BASE = `http://127.0.0.1:${PORT}`;
// 运行时驱动：spawn = 本地进程（开发回归）；docker = 部署容器（部署验证，冷恢复 = 容器强杀重建）；
// k8s = kind 集群实例（C19 平台集成验证，冷恢复 = Pod 强杀由 Deployment 重建）
const DRIVER = process.env.OAF_RUNTIME_DRIVER ?? 'spawn';
const IMAGE = process.env.OAF_IMAGE ?? 'agent-framework-dsh:m0';
const CONTAINER = process.env.OAF_CONTAINER ?? 'oaf-dsh-e2e';
const K8S_MANIFEST = process.env.OAF_K8S_MANIFEST ?? path.join(ROOT, 'manifests', 'k8s-m0.yaml');
const K8S_MYSQL = {
  localPort: Number(process.env.OAF_K8S_MYSQL_PORT ?? 13307),
  user: process.env.OAF_K8S_MYSQL_USER ?? 'oaf_dsh',
  pass: process.env.OAF_K8S_MYSQL_PASSWORD ?? 'OafDsh2026',
};
/** Redis（会话事件流，AF 核心组硬依赖）：本机 docker e2e-redis 16379；CI 由 AGENT_REDIS_URL 指向 service 端口。 */
const REDIS_URL = process.env.AGENT_REDIS_URL ?? 'redis://127.0.0.1:16379';

const MYSQL = {
  url: process.env.CHECKPOINT_JDBC_URL ?? 'jdbc:mysql://127.0.0.1:13306/agent_framework_dsh',
  user: process.env.CHECKPOINT_USERNAME ?? 'e2e',
  pass: process.env.CHECKPOINT_PASSWORD ?? 'e2e-pass',
};
/** 运行时环境（两种驱动共用同一份 env 契约）。 */
const RUNTIME_ENV = {
  LLM_API_KEY: 'mock-key',
  LLM_MODEL_ID: 'gpt-mock',
  LLM_BASE_URL: `${MOCK_BASE}/v1`,
  SERVER_HOST: '127.0.0.1',
  SERVER_PORT: String(PORT),
  CHECKPOINT_JDBC_URL: MYSQL.url,
  CHECKPOINT_USERNAME: MYSQL.user,
  CHECKPOINT_PASSWORD: MYSQL.pass,
  AGENT_REDIS_URL: REDIS_URL,
};

/** Redis 断言通道（会话事件流存 Redis Streams；与运行时同一 URL 契约）。 */
async function redisCmd(name, ...args) {
  const parsed = parseRedisUrl(REDIS_URL);
  if (!parsed) throw new Error(`AGENT_REDIS_URL 解析失败: ${REDIS_URL}`);
  const conn = new RespConnection(parsed);
  try {
    return await conn.cmd(name, ...args);
  } finally {
    conn.close();
  }
}

let passCount = 0;
const failures = [];
/** 断言登记：全部跑完再汇总（不短路，一次看到所有缺口）。 */
function check(name, ok, detail = '') {
  if (ok) {
    passCount += 1;
    console.log(`  ✔ ${name}`);
  } else {
    failures.push(name);
    console.error(`  ✘ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

/** MySQL 断言通道：mysql2 直连（mysql 解析 CHECKPOINT_JDBC_URL，本地/CI/转发环境同路径）。 */
async function dbQuery(sql) {
  const mysql = await import('mysql2/promise');
  const m = /jdbc:mysql:\/\/([^:/]+):(\d+)\/([^?]+)/.exec(MYSQL.url);
  if (!m) throw new Error(`CHECKPOINT_JDBC_URL 解析失败: ${MYSQL.url}`);
  const conn = await mysql.createConnection({
    host: m[1], port: Number(m[2]), database: m[3],
    user: MYSQL.user, password: MYSQL.pass, multipleStatements: true,
  });
  try {
    const [rows] = await conn.query(sql);
    return JSON.stringify(rows);
  } finally {
    await conn.end();
  }
}

async function dockerMySql(sql) {
  if (DRIVER === 'k8s') {
    // K8s 模式：经本地 mysql 客户端连 oaf-mysql 的 port-forward（startRuntime 已建立）
    return execSync(
      `mysql -h127.0.0.1 -P${K8S_MYSQL.localPort} -u${K8S_MYSQL.user} -p${K8S_MYSQL.pass} agent_framework_dsh 2>/dev/null`,
      { encoding: 'utf8', input: sql },
    );
  }
  return dbQuery(sql);
}

async function getJson(pathname, headers = {}) {
  const res = await fetch(`${BASE}${pathname}`, { headers });
  return { status: res.status, body: await res.json().catch(() => null) };
}

/**
 * 读 SSE 流到终止条件；返回 {status, frames(含 seq), controls, raw}。
 * 线上格式（AF）：事件帧 `id:<seq>` + `data:<json>`（冒号后无空格）；控制帧只有 data 行；
 * 注释帧（:connected / :hb）不触发 onmessage，跳过。
 */
async function readSse(pathname, { body, headers = {}, maxMs = 90_000 } = {}) {
  const res = await fetch(`${BASE}${pathname}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!/^text\/event-stream/.test(res.headers.get('content-type') ?? '')) {
    return { status: res.status, frames: [], controls: [], raw: '', json: await res.json().catch(() => null) };
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let raw = '';
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    const { done, value } = await reader.read();
    if (done) break;
    raw += decoder.decode(value, { stream: true });
    if (raw.includes('\n\ndata:') || /AGENT_END|error|done/.test(raw.split('data:').pop() ?? '')) {
      // 终止判定：Agent End、error 或 done 之后短暂等待以吸收尾部帧
      const tail = raw.slice(-200);
      if (/"type":"(AGENT_END|error|done)"/.test(tail)) {
        await sleep(300);
        const { value: extra } = await reader.read().catch(() => ({ value: undefined }));
        if (extra) raw += decoder.decode(extra, { stream: true });
        break;
      }
    }
  }
  reader.cancel().catch(() => {});
  const frames = [];
  const controls = [];
  let seq = null;
  for (const line of raw.split('\n')) {
    if (line.startsWith('id:')) seq = Number(line.slice(3));
    else if (line.startsWith('data:')) {
      const payload = JSON.parse(line.slice(5));
      if (seq !== null) frames.push({ seq, payload });
      else controls.push(payload);
      seq = null;
    }
  }
  return { status: res.status, frames, controls, raw };
}

function waitFor(port, pathName, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  return (async function poll() {
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}${pathName}`, { signal: AbortSignal.timeout(2000) });
        if (res.ok) return true;
      } catch { /* 未就绪 */ }
      await sleep(500);
    }
    return false;
  })();
}

/** k8s 驱动的 port-forward 进程（startRuntime 重建、stopRuntime 释放）。 */
let k8sPortForward = null;
/** k8s 模式下 oaf-mysql 的本地转发（e2e 断言查询用，全程存活）。 */
let k8sMySqlForward = null;

function stopPortForward() {
  if (k8sPortForward) {
    k8sPortForward.kill('SIGKILL');
    k8sPortForward = null;
  }
}

/** k8s 模式：把 oaf-mysql 转发到本地并等待可连（断言经本地 mysql 客户端查询集群库）。 */
async function ensureK8sMySqlForward() {
  if (k8sMySqlForward) return;
  k8sMySqlForward = spawn('kubectl', [
    '-n', 'agent-platform', 'port-forward', 'svc/oaf-mysql', `${K8S_MYSQL.localPort}:3306`,
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  // port-forward 就绪是异步的：轮询 TCP 直到可连（否则 truncate 会静默失败留下旧数据）
  const { createConnection } = await import('node:net');
  const deadline = Date.now() + 20_000;
  for (;;) {
    const ok = await new Promise((resolve) => {
      const sock = createConnection(K8S_MYSQL.localPort, '127.0.0.1');
      sock.once('connect', () => { sock.destroy(); resolve(true); });
      sock.once('error', () => { sock.destroy(); resolve(false); });
    });
    if (ok) return;
    if (Date.now() > deadline) throw new Error('oaf-mysql port-forward 20s 未就绪');
    await sleep(300);
  }
}

/** k8s 模式的集群运行时环境（manifests 已内嵌同值；此处仅供文档对照）。 */
const K8S_RUNTIME_ENV_NOTE = '容器 env 以 manifests/k8s-m0.yaml 为准（mock LLM 经宿主 172.20.0.1:18099 转发、oaf-mysql 独立库 agent_framework_dsh）';

async function startRuntime(label) {
  if (DRIVER === 'k8s') {
    // C19 平台集成：manifests 即部署形态（Deployment + Service + 探针），镜像已 kind load
    execSync(`kubectl apply -f ${K8S_MANIFEST}`, { encoding: 'utf8' });
    execSync('kubectl -n agent-platform wait --for=condition=available --timeout=120s deploy/oaf-dsh-agent', {
      encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'],
    });
    stopPortForward();
    k8sPortForward = spawn('kubectl', ['-n', 'agent-platform', 'port-forward', 'svc/oaf-dsh-svc', `${PORT}:8100`], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
  } else if (DRIVER === 'docker') {
    // 自举 DSH_HOME：profiles 必须是软链本身（先 mkdir 成目录会让链接嵌套失效）
    const home = path.join(ROOT, '.dsh-home');
    mkdirSync(home, { recursive: true });
    if (!existsSync(path.join(home, 'profiles'))) {
      symlinkSync(path.join(ROOT, 'profiles'), path.join(home, 'profiles'), 'dir');
    }
    execSync(`docker rm -f ${CONTAINER} 2>/dev/null || true`, { encoding: 'utf8' });
    const envFlags = Object.entries(RUNTIME_ENV).map(([k, v]) => `-e ${k}='${v}'`).join(' ');
    execSync(`docker run -d --name ${CONTAINER} --network host ${envFlags} ${IMAGE}`, { encoding: 'utf8' });
  } else {
    const home = path.join(ROOT, '.dsh-home');
    mkdirSync(home, { recursive: true });
    if (!existsSync(path.join(home, 'profiles'))) {
      symlinkSync(path.join(ROOT, 'profiles'), path.join(home, 'profiles'), 'dir');
    }
    const child = spawn('./node_modules/.bin/dsh', ['--profile', 'oaf-web'], {
      cwd: ROOT,
      env: { ...process.env, DSH_HOME: home, ...RUNTIME_ENV },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stderr.on('data', (d) => console.error(`[dsh:${label}] ${d}`.trimEnd()));
    spawnHandle = { kind: 'spawn', child };
  }
  const up = await waitFor(PORT, '/health');
  if (!up) throw new Error(`dsh 运行时（${label}，driver=${DRIVER}）60s 未就绪`);
}

let spawnHandle = null;

function stopRuntime(_handle) {
  if (DRIVER === 'k8s') {
    // Pod 强杀（SIGKILL 等价）；Deployment 自动重建新副本——冷恢复即真实 K8s 故障接管路径
    try {
      execSync('kubectl -n agent-platform delete pod -l app=oaf-dsh-agent --force --grace-period=0 --ignore-not-found', {
        encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'],
      });
    } finally {
      stopPortForward(); // 旧 Pod 的转发随删除断开；startRuntime 重建
    }
    return Promise.resolve();
  }
  if (DRIVER === 'docker') {
    // rm -f = SIGKILL 等价（冷恢复保真：进程即刻消失，无优雅退出）
    execSync(`docker rm -f ${CONTAINER}`, { encoding: 'utf8' });
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    if (!spawnHandle) return resolve();
    const child = spawnHandle.child;
    child.removeAllListeners('exit');
    child.on('exit', resolve);
    child.kill('SIGKILL');
  });
}

async function mysqlCount(table, where = '') {
  const out = await dockerMySql(`SELECT COUNT(*) AS c FROM ${table} ${where}`);
  return Number(out.match(/(\d+)/)?.[1] ?? -1);
}

// ─── 主流程 ───────────────────────────────────────────────────────────────

let mock = null;
let code = 0;

try {
  // 1. mock LLM（AF 录制回放引擎，零密钥）
  if (!existsSync(path.join(AF_E2E, 'mock', 'llm-server.mjs'))) {
    throw new Error(`找不到 AF mock LLM：${AF_E2E}/mock/llm-server.mjs（设 AF_E2E_DIR 指向 agent-framework/e2e）`);
  }
  mock = spawn('node', [path.join(AF_E2E, 'mock', 'llm-server.mjs')], {
    env: { ...process.env, MOCK_LLM_PORT: String(MOCK_PORT) },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  mock.stderr.on('data', (d) => console.error(`[mock-llm] ${d}`.trimEnd()));
  if (!(await waitFor(MOCK_PORT, '/health', 15_000))) throw new Error('mock LLM 15s 未就绪');
  await fetch(`${MOCK_BASE}/reset`);

  // 2. 清库（全新会话状态）；k8s 模式先建 oaf-mysql 本地转发（断言查询通道）
  if (DRIVER === 'k8s') await ensureK8sMySqlForward();
  for (const t of ['session_event', 'session_user', 'dsh_session_log', 'dsh_session_header']) {
    try { await dockerMySql(`TRUNCATE ${t}`); } catch { /* 表未建（首跑）时由迁移自举 */ }
  }

  // 3. 起 dsh 运行时
  console.log(`▶ 启动 dsh oaf-web 运行时（driver=${DRIVER}）…`);
  await startRuntime('boot');
  console.log('▶ M0 冒烟断言');

  // 3.1 health/root 契约（AF HealthController / InfoController；engine 为 AF 的字面量）
  const health = await getJson('/health');
  check('GET /health 契约', health.status === 200 && health.body.status === 'healthy'
    && health.body.engine === 'AgentScope Java 2.0' && health.body.llm_configured === true
    && health.body.tenant_prefix === 'oaf-dsh-agent',
  JSON.stringify(health.body));
  const root = await getJson('/');
  check('GET / 服务信息契约', root.status === 200 && root.body.protocols?.oaf === 'v0.8.0'
    && root.body.engine === 'AgentScope Java 2.0', JSON.stringify(root.body));

  // 请求者身份 = X-User-Id 头（AF SessionAccessGuard）：归属校验只认头，chat 请求体的 userId 只落归属行
  const ALICE = { 'X-User-Id': 'alice' };

  // 3.2 新会话单 turn：帧序列 + delta 拼接 == 录制件原文（R3 一致性锚）
  const fixture = JSON.parse(readFileSync(path.join(AF_E2E, 'mock', 'fixtures', 'llm', 'plain.json'), 'utf8'));
  const chat = await readSse('/threads/chat', {
    body: { message: '[E2E:plain] 你好', userId: 'alice' }, headers: ALICE,
  });
  const types = chat.frames.map((f) => f.payload.type);
  const sid = chat.controls.find((c) => c.type === 'session_created')?.session_id;
  check('新会话首帧为 session_created（控制帧无 id 行）', Boolean(sid) && chat.raw.startsWith('data:{"type":"session_created"'));
  // 期望帧序列从录制件推导：DELTA 帧数随录制 chunk 切分变化，其余帧型固定
  const fixtureChunks = fixture.calls[0].chunks.filter((c) => c !== '[DONE]')
    .filter((c) => (JSON.parse(c)?.choices?.[0]?.delta?.content ?? '') !== '');
  const expectedTypes = [
    'AGENT_START', 'MODEL_CALL_START', 'TEXT_BLOCK_START',
    ...fixtureChunks.map(() => 'TEXT_BLOCK_DELTA'),
    'TEXT_BLOCK_END', 'MODEL_CALL_END', 'AGENT_RESULT', 'AGENT_END',
  ];
  check('帧类型序列与 AF A.1 时序一致（DELTA 数 = 录制件 chunk 数）', JSON.stringify(types) === JSON.stringify(expectedTypes),
    types.join(' → '));
  const seqs = chat.frames.map((f) => f.seq);
  check('seq 从 1 连续单调', seqs.every((s, i) => s === i + 1), seqs.join(','));
  const deltas = chat.frames
    .filter((f) => f.payload.type === 'TEXT_BLOCK_DELTA')
    .map((f) => f.payload.delta).join('');
  const expectedText = fixture.calls[0].chunks
    .map((c) => (c === '[DONE]' ? '' : JSON.parse(c)?.choices?.[0]?.delta?.content ?? ''))
    .join('');
  check('TEXT_BLOCK_DELTA 拼接 == 录制件回放原文（R3 锚）', deltas === expectedText.trim(),
    `got=${JSON.stringify(deltas)} want=${JSON.stringify(expectedText.trim())}`);

  // 帧信封（AF SDK 帧）：每帧 session_id + 32 位 hex 事件 id；replyId / turnId 按帧级归属
  const byType = (t) => chat.frames.find((f) => f.payload.type === t)?.payload;
  const first = chat.frames[0]?.payload ?? {};
  const turnId = first.turnId;
  const stepReplyId = byType('MODEL_CALL_START')?.replyId;
  const hex32 = /^[0-9a-f]{32}$/;
  const uuid = /^[0-9a-f-]{36}$/;
  check('每帧带 session_id 与 32 位 hex 事件 id', chat.frames.length > 0
    && chat.frames.every((f) => f.payload.session_id === sid && hex32.test(f.payload.id)));
  check('AGENT_START.created_at 为毫秒时间戳；turnId 为 UUID', Number.isInteger(first.created_at)
    && uuid.test(turnId ?? ''));
  check('非 delta 帧带 turnId；delta 帧只带 blockId（不带 turnId）',
    chat.frames.filter((f) => !f.payload.type.endsWith('_DELTA')).every((f) => f.payload.turnId === turnId)
    && chat.frames.filter((f) => f.payload.type.endsWith('_DELTA'))
      .every((f) => f.payload.blockId === 'text' && f.payload.turnId === undefined));
  // replyId 归属（AF 契约）：AGENT_START 自带 agent 级 id；turn 级帧 = turnId；
  // 模型调用级帧（MODEL_CALL_* 与 delta）= 步级 id
  check('replyId 归属：AGENT_START 自带 id；turn 级帧 = turnId；模型调用级帧与 delta = 步级 replyId',
    hex32.test(first.replyId ?? '') && first.replyId !== turnId
    && ['TEXT_BLOCK_START', 'TEXT_BLOCK_END', 'AGENT_RESULT', 'AGENT_END'].every((t) => byType(t)?.replyId === turnId)
    && hex32.test(stepReplyId ?? '') && stepReplyId !== turnId && stepReplyId !== first.replyId
    && ['MODEL_CALL_START', 'MODEL_CALL_END', 'TEXT_BLOCK_DELTA'].every((t) => byType(t)?.replyId === stepReplyId),
    `start=${first.replyId} turnId=${turnId} step=${stepReplyId}`);
  const modelEnd = byType('MODEL_CALL_END');
  check('MODEL_CALL_END 携带 inputTokens/outputTokens/cachedTokens/totalTokens（AF 契约）', modelEnd
    && Number.isFinite(modelEnd.inputTokens) && Number.isFinite(modelEnd.outputTokens)
    && Number.isFinite(modelEnd.cachedTokens) && Number.isFinite(modelEnd.totalTokens)
    && modelEnd.inputTokens + modelEnd.outputTokens === modelEnd.totalTokens,
  JSON.stringify(modelEnd));
  const agentEnd = byType('AGENT_END');
  check('AGENT_END 携带 usage（五键）与 elapsed_ms', agentEnd
    && Object.keys(agentEnd.usage ?? {}).join() === 'input_tokens,cached_tokens,output_tokens,total_tokens,model_calls'
    && agentEnd.usage.model_calls === 1 && Number.isFinite(agentEnd.elapsed_ms) && agentEnd.elapsed_ms >= 0,
  JSON.stringify(agentEnd));
  check('对话流在 AGENT_END 后关流（不追加 done）', types.at(-1) === 'AGENT_END'
    && !chat.controls.some((c) => c.type === 'done'));

  // 3.3 落库：dsh 会话日志落 MySQL（agent 状态源）；对外事件落 Redis Streams（回放源，AF 同款键布局）
  check('dsh 会话日志落 MySQL（session_log ≥ 1 行）', (await mysqlCount('dsh_session_log', `WHERE session_id='${sid}'`)) >= 1);
  check('dsh 会话头落 MySQL（session_header = 1 行）', (await mysqlCount('dsh_session_header', `WHERE session_id='${sid}'`)) === 1);
  const stream = await redisCmd('XRANGE', `sess:${sid}:events`, '-', '+');
  check('会话事件落 Redis Streams（sess:{sid}:events，条数 = 帧数）', stream.length === chat.frames.length,
    `rows=${stream.length} frames=${chat.frames.length}`);
  const field = (body, name) => body[body.indexOf(name) + 1];
  check('Stream ID = <seq>-0；字段 t/r/p = 类型/turnId/线上帧', stream.every(([id, body], i) => id === `${i + 1}-0`
    && field(body, 't') === types[i] && field(body, 'r') === turnId
    && JSON.parse(field(body, 'p')).type === types[i]));

  // 3.4 durable SSE：回放 → :connected → done 收尾（AF SessionEventTailer）
  const sub = await readSse(`/threads/${sid}/subscribe?afterSeq=5`, { headers: ALICE });
  check('subscribe 从 afterSeq 严格续传', sub.frames.length === chat.frames.length - 5
    && sub.frames.every((f, i) => f.seq === 6 + i), JSON.stringify(sub.frames.map((f) => f.seq)));
  check('subscribe 帧序：回放在前、就绪注释 :connected 在后', sub.raw.startsWith('id:6\ndata:')
    && sub.raw.indexOf(':connected\n\n') > sub.raw.lastIndexOf('id:'));
  check('已完成 turn 追加 done 帧并关流', sub.controls.some((c) => c.type === 'done')
    && sub.raw.trimEnd().endsWith('data:{"type":"done"}'));
  const subAll = await readSse(`/threads/${sid}/subscribe`, { headers: ALICE });
  check('subscribe 从头回放 = chat 全量帧', subAll.frames.length === chat.frames.length);

  // 3.5 status 六态（AF SessionStreamController.status）
  const st = await getJson(`/threads/${sid}/status`, ALICE);
  check('status=completed + latest_event_seq + reply_id', st.status === 200 && st.body.state === 'completed'
    && st.body.stopping === false && st.body.latest_event_seq === chat.frames.length
    && st.body.pending_confirm === '' && st.body.error === '' && st.body.reply_id === turnId,
  JSON.stringify(st.body));
  check('status 字段集', Object.keys(st.body ?? {}).sort().join() === 'error,latest_event_seq,pending_confirm,reply_id,session_id,state,stopping');
  const stIdle = await getJson(`/threads/${crypto.randomUUID()}/status`, ALICE);
  check('未知会话 status=idle', stIdle.status === 200 && stIdle.body.state === 'idle'
    && stIdle.body.latest_event_seq === 0 && stIdle.body.reply_id === '');

  // 3.6 多用户隔离：不同 userId 会话互不可见（AF C7 最小面）+ 归属校验（issue #158）
  await readSse('/threads/chat', { body: { message: '[E2E:plain] bob 的会话', userId: 'bob' }, headers: { 'X-User-Id': 'bob' } });
  const aliceThreads = await getJson('/threads?userId=alice', ALICE);
  check('/threads 按 userId 过滤（C7）', Array.isArray(aliceThreads.body) && aliceThreads.body.length === 1
    && aliceThreads.body[0].user_id === 'alice' && aliceThreads.body[0].session_id === sid,
  JSON.stringify(aliceThreads.body));
  const stOther = await fetch(`${BASE}/threads/${sid}/status`, { headers: { 'X-User-Id': 'bob' } });
  check('非归属用户按 sessionId 访问 → 404 thread_not_found（不泄露存在性）', stOther.status === 404
    && (await stOther.json()).error === 'thread_not_found');

  // 3.7 入口校验（AF ChatStreamController）：空消息走流内 error；缺请求体走 400 信封
  const noMsg = await readSse('/threads/chat', { body: { userId: 'alice' }, headers: ALICE });
  check('空消息 → HTTP 200 + 流内 error（message or fileIds is required）', noMsg.status === 200
    && noMsg.controls.length === 1 && noMsg.controls[0].type === 'error'
    && noMsg.controls[0].error === 'message or fileIds is required', noMsg.raw);
  const noBody = await fetch(`${BASE}/threads/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' } });
  check('缺请求体 → 400 bad_request', noBody.status === 400 && (await noBody.json()).error === 'bad_request');
  const files = await fetch(`${BASE}/threads/chat`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...ALICE },
    body: JSON.stringify({ fileIds: ['不存在的id'], userId: 'alice' }),
  });
  // M1 已落地：fileIds 物化失败不阻断（该 id 无 file_asset 行 → 降级为纯文本 turn 正常完成）
  check('fileIds 未知 id 容错（M1 物化降级）', files.status === 200);
  await files.body?.cancel().catch(() => {});

  // 3.7b 路由覆盖（回归钉）：每个已装配端点至少执行一次——重构遗留的运行时引用错误
  //      （如根路径的 POST 被 GET 处理器吞掉、处理器里残留未定义标识）在冒烟即红，不必等上游全量 e2e
  const post = (pathname, body, headers = {}) => fetch(`${BASE}${pathname}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(90_000),
  });
  const a2aMessage = (text, sessionId) => ({
    kind: 'message', messageId: crypto.randomUUID(), role: 'user', blocking: true,
    parts: [{ kind: 'text', text }], metadata: { userId: 'a2a-smoke', sessionId },
  });
  const a2aSid = `a2a-smoke-${crypto.randomUUID()}`;
  // GET / = 服务信息、POST / = A2A JSON-RPC（同一根路径按方法分流）
  const sent = await post('/', { jsonrpc: '2.0', id: 1, method: 'message/send', params: { message: a2aMessage('[E2E:plain]', a2aSid) } });
  const sentBody = await sent.json().catch(() => null);
  check('POST / = A2A JSON-RPC：message/send 回 result（agent 消息、无 error）', sent.status === 200
    && sentBody?.jsonrpc === '2.0' && sentBody.result?.kind === 'message' && sentBody.result?.role === 'agent'
    && String(sentBody.result?.parts?.[0]?.text ?? '').length > 0 && sentBody.result?.contextId === a2aSid
    && sentBody.error === undefined, JSON.stringify(sentBody).slice(0, 300));
  const streamed = await post('/', { jsonrpc: '2.0', id: 2, method: 'message/stream', params: { message: a2aMessage('[E2E:plain]', a2aSid) } });
  const streamText = await streamed.text();
  const a2aUpdates = streamText.split('\n').filter((l) => l.startsWith('data:'))
    .map((l) => JSON.parse(l.slice(5)).result);
  check('A2A message/stream：SSE 状态帧 working → completed(final) 后关流', streamed.status === 200
    && a2aUpdates.length >= 2 && a2aUpdates[0]?.kind === 'status-update'
    && a2aUpdates[0]?.status?.state === 'working' && a2aUpdates[0]?.final === false
    && a2aUpdates.at(-1)?.status?.state === 'completed' && a2aUpdates.at(-1)?.final === true
    && a2aUpdates.every((u) => u.taskId === a2aUpdates[0].taskId), streamText.slice(0, 300));
  const task = await post('/', { jsonrpc: '2.0', id: 3, method: 'tasks/get', params: { id: a2aUpdates.at(-1)?.taskId } });
  const taskBody = await task.json().catch(() => null);
  check('A2A tasks/get：方法已路由（非 -32601），回 task 快照', task.status === 200
    && taskBody?.result?.kind === 'task' && taskBody?.error?.code !== -32601, JSON.stringify(taskBody).slice(0, 200));
  const unknownMethod = await post('/', { jsonrpc: '2.0', id: 4, method: 'no/such-method', params: {} });
  check('A2A 未知方法 → -32601 Method not found', (await unknownMethod.json().catch(() => null))?.error?.code === -32601);
  const a2aCalls = await getJson(`/threads/${a2aSid}/llm-calls`, { 'X-User-Id': 'a2a-smoke' });
  const a2aFirst = a2aCalls.body?.calls?.[0] ?? {};
  check('A2A 轮的 llm-calls 按 metadata.sessionId 反查非空（上游 e2e A5/A6 同款）', a2aCalls.status === 200
    && a2aCalls.body?.session_id === a2aSid && a2aCalls.body.calls.length >= 2
    && String(a2aFirst.call_id).startsWith('call-') && Number(a2aFirst.timestamp) > 0
    && a2aCalls.body.calls.some((c) => c.request?.messages?.some((m) => m.role === 'USER' && String(m.content).includes('[E2E:plain]')))
    && ['input_tokens', 'output_tokens', 'total_tokens'].every((k) => Number(a2aFirst.response?.usage?.[k]) >= 0),
  JSON.stringify(a2aCalls.body).slice(0, 400));

  // 线程 CRUD / 只读端点 / 文件负例：逐个执行（字段级形状由金标准与上游 e2e 把关）
  const detail = await getJson(`/threads/${sid}`, ALICE);
  check('GET /threads/{sid} 详情可达', detail.status === 200 && detail.body?.session_id === sid, JSON.stringify(detail.body).slice(0, 200));
  const hist = await getJson(`/threads/${sid}/history`, ALICE);
  check('GET /threads/{sid}/history 可达', hist.status === 200 && Array.isArray(hist.body?.messages));
  const calls = await getJson(`/threads/${sid}/llm-calls`, ALICE);
  check('GET /threads/{sid}/llm-calls 非空（call- 前缀 / USER 消息 / usage 三键）', calls.status === 200
    && calls.body?.session_id === sid && calls.body.calls.length > 0
    && calls.body.calls[0].call_id.startsWith('call-') && Number(calls.body.calls[0].timestamp) > 0
    && calls.body.calls[0].request.messages.some((m) => m.role === 'USER' && m.content.includes('[E2E:plain]'))
    && ['input_tokens', 'output_tokens', 'total_tokens'].every((k) => Number(calls.body.calls[0].response.usage[k]) >= 0),
  JSON.stringify(calls.body).slice(0, 400));
  const patched = await fetch(`${BASE}/threads/${sid}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json', ...ALICE }, body: JSON.stringify({ title: '冒烟手工标题' }),
  });
  const patchedBody = await patched.json().catch(() => null);
  check('PATCH /threads/{sid} 改标题', patched.status === 200 && patchedBody?.title === '冒烟手工标题', JSON.stringify(patchedBody));
  const stopIdle = await post(`/threads/${sid}/stop`, undefined, ALICE);
  check('POST /threads/{sid}/stop（空闲）→ 404 nothing_to_stop', stopIdle.status === 404
    && (await stopIdle.json().catch(() => null))?.error === 'nothing_to_stop');
  for (const [label, pathname, shapeOk] of [
    ['GET /metadata', '/metadata', (b) => typeof b.name === 'string' && Array.isArray(b.skills)],
    ['GET /metadata?includeDetails=true', '/metadata?includeDetails=true', (b) => b.tools !== undefined && b.subAgents !== undefined],
    ['GET /.well-known/agent-card.json', '/.well-known/agent-card.json', (b) => typeof b.name === 'string' && Array.isArray(b.skills)],
    ['GET /tools', '/tools', (b) => Array.isArray(b.tools)],
    ['GET /tools?includeInternal=true', '/tools?includeInternal=true', (b) => Array.isArray(b.sdkInternal)],
    ['GET /mcp', '/mcp', (b) => Array.isArray(b)],
    ['GET /skills', '/skills', (b) => Array.isArray(b)],
    ['GET /system-prompt', '/system-prompt', (b) => typeof b.system_prompt === 'string' && typeof b.base_prompt === 'string'],
  ]) {
    const r = await getJson(pathname);
    check(`${label} 可达且形状可解析`, r.status === 200 && r.body !== null && shapeOk(r.body), JSON.stringify(r.body).slice(0, 200));
  }
  const notUuid = await fetch(`${BASE}/files/not-a-uuid`);
  check('GET /files/<非 UUID> → 400', notUuid.status === 400);
  const missingFile = await fetch(`${BASE}/files/${crypto.randomUUID()}`);
  check('GET /files/<随机 UUID> → 404', missingFile.status === 404);

  // 3.8 冷恢复：杀运行时 → 重启 → 同 sessionId 续聊（C10+C11 持久化语义；
  //     k8s 驱动 = Pod 强杀由 Deployment 重建，即真实故障接管路径）
  console.log('▶ 冷恢复：强杀运行时并重启');
  await stopRuntime();
  await startRuntime('resume');
  const resumed = await readSse('/threads/chat', {
    body: { message: '[E2E:plain] 第二轮', userId: 'alice', sessionId: sid }, headers: ALICE,
  });
  const resumedTypes = resumed.frames.map((f) => f.payload.type);
  check('重启后续聊无 session_created', !resumed.controls.some((c) => c.type === 'session_created'));
  check('冷恢复开新 turn（首帧 AGENT_START，turnId 换新）', resumedTypes[0] === 'AGENT_START'
    && uuid.test(resumed.frames[0]?.payload?.turnId ?? '') && resumed.frames[0]?.payload?.turnId !== turnId,
  resumed.frames[0]?.payload?.turnId);
  check('冷恢复 seq 续接（首帧 = 前段末帧 + 1）', resumed.frames[0]?.seq === chat.frames.length + 1,
    `first=${resumed.frames[0]?.seq} prevMax=${chat.frames.length}`);
  check('冷恢复 dsh 日志续写', (await mysqlCount('dsh_session_log', `WHERE session_id='${sid}'`)) > 16);
  check('冷恢复后 status=completed', (await getJson(`/threads/${sid}/status`, ALICE)).body.state === 'completed');
  const subAfter = await readSse(`/threads/${sid}/subscribe`, { headers: ALICE });
  check('重启后 subscribe 回放跨进程连续（两轮帧都在）', subAfter.frames.length === chat.frames.length + resumed.frames.length,
    `replay=${subAfter.frames.length}`);
} catch (err) {
  failures.push(`编排失败: ${err.message}`);
  console.error(err);
} finally {
  // k8s 部署实例保留运行（部署验证的交付状态）；仅释放 port-forward
  if (DRIVER === 'k8s') {
    stopPortForward();
    k8sMySqlForward?.kill('SIGKILL');
    k8sMySqlForward = null;
  } else {
    await stopRuntime().catch(() => {});
  }
  mock?.kill('SIGKILL');
}

console.log(`\n结果：${passCount} 通过 / ${failures.length} 失败`);
if (failures.length) {
  for (const f of failures) console.error(`  ✘ ${f}`);
  code = 1;
}
process.exit(code);
