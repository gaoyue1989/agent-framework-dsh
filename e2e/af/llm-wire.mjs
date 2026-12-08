#!/usr/bin/env node
/**
 * 模型侧 wire 对照：把被测实例的 LLM 出口接到录制代理，按固定剧本对话，录下每次模型请求的
 * 请求体（system 提示词 / messages / tools schema / 采样参数）。上游 e2e 与 golden.mjs 只钉
 * 片段（llm-calls 的 request、若干子串），这里把「模型实际看到什么」整体录下来，作为
 * 提示词分段、工具门面、白名单、上下文注入等对齐工作的依据与回归门禁。
 *
 *   node e2e/af/llm-wire.mjs capture            # 钉版 AF（金标准来源）→ e2e/af/golden/llm-wire.json
 *   node e2e/af/llm-wire.mjs capture --target dsh [--out <file>]
 *   node e2e/af/llm-wire.mjs compare [--strict]  # dsh 对金标准比对（逐场景：消息角色序、SYSTEM 全文、工具名集）
 *
 * 编排：env-up（mock × 4 + 实例）→ 起录制代理（转发到 mock LLM）→ 用 LLM_MOCK_PORT=<代理端口>
 * 重启实例 → 跑剧本 → 落盘 → env-down。剧本里的会话 id / 用户 id 两侧相同，易变值（工作区路径、
 * 日期、线程内部 id、工具调用 id）归一成占位符后再比。
 *
 * 契约权威顺序仍是上游 e2e > AF 源码 > 本录制：与 e2e 断言冲突时以 e2e 为准。
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const SHA = readFileSync(join(HERE, 'AF_BASELINE'), 'utf8').trim();
const BUILD = join(process.env.AF_BUILD_ROOT ?? '/tmp', `af-${SHA.slice(0, 8)}`);
const AF_HARNESS = join(BUILD, 'agent-framework', 'e2e');
const DSH_HARNESS = join(ROOT, '.af-e2e', 'agent-framework', 'e2e');
const GOLDEN_FILE = process.env.AF_LLM_WIRE_GOLDEN ?? join(HERE, 'golden', 'llm-wire.json');
/** 原始请求体（未压缩；--strict 逐字段比对的依据）：AF 侧随金标准入库，dsh 侧落临时文件。 */
const RAW_GOLDEN_FILE = process.env.AF_LLM_WIRE_RAW_GOLDEN ?? join(HERE, 'golden', 'llm-wire-raw.json');
const RAW_OUT = '/tmp/llm-wire-dsh-raw.json';
const [mode, ...argv] = process.argv.slice(2);

const MOCK_PORT = Number(process.env.LLM_MOCK_PORT ?? 18081);
const PROXY_PORT = Number(process.env.LLM_WIRE_PROXY_PORT ?? 18089);
const BASE = `http://127.0.0.1:${process.env.E2E_BASE_PORT ?? 8100}`;
const USER = 'wire-user';

const arg = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : fallback;
};
const has = name => argv.includes(name);
const sh = (cwd, script, extraEnv = {}) => execFileSync('bash', ['-c', script], { cwd, stdio: 'inherit', env: { ...process.env, ...extraEnv } });

// ── 录制代理 ──────────────────────────────────────────────────────────────

/** 起录制代理：原样转发到 mock LLM，落盘每个 chat.completions 请求体。 */
function startProxy() {
  const records = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      let parsed;
      try { parsed = JSON.parse(body.toString('utf8')); } catch { parsed = { _raw: body.toString('utf8').slice(0, 2000) }; }
      // 请求头留档（Authorization 只留bearer标记，不落密钥）
      const hdr = { ...req.headers };
      for (const k of ['host', 'content-length', 'connection', 'authorization']) delete hdr[k];
      if (req.headers.authorization) hdr.authorization = `Bearer <${String(req.headers.authorization).replace(/^Bearer /, '').length} chars>`;
      const record = { at: Date.now(), method: req.method, url: req.url, headers: hdr, body: parsed };
      records.push(record);
      const headers = { ...req.headers };
      delete headers.host;
      delete headers['content-length'];
      delete headers.connection;
      headers['content-length'] = String(body.length);
      const upstream = httpRequest({ host: '127.0.0.1', port: MOCK_PORT, method: req.method, path: req.url, headers }, (up) => {
        record.status = up.statusCode;
        res.writeHead(up.statusCode, up.headers);
        up.pipe(res);
      });
      upstream.on('error', (err) => {
        record.error = err.message;
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: `wire-proxy: ${err.message}` }));
      });
      upstream.end(body);
    });
  });
  return new Promise((resolve) => {
    server.listen(PROXY_PORT, '127.0.0.1', () => resolve({ server, records }));
  });
}

// ── 剧本 ──────────────────────────────────────────────────────────────────

/** 读 SSE 到关流；非 SSE 回 JSON。 */
async function chat(pathname, body, headers = {}) {
  const res = await fetch(`${BASE}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-User-Id': USER, ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  const text = await res.text();
  return { status: res.status, text };
}
const get = async (pathname) => {
  const res = await fetch(`${BASE}${pathname}`, { headers: { 'X-User-Id': USER }, signal: AbortSignal.timeout(30_000) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, json, text };
};

/**
 * 剧本：每个场景一个独立会话（固定 sessionId，两侧一致）。`mark` 给该场景的模型请求打标——
 * 依据是请求里出现场景 token（最后一条 user 消息带 `[E2E:plain] <token>` 之类）。
 */
const SCENARIOS = [
  { name: 'plain', run: async (sid) => { await chat('/threads/chat', { message: '[E2E:plain]', userId: USER, sessionId: sid }); } },
  { name: 'plain-second', run: async (sid) => { await chat('/threads/chat', { message: '[E2E:plain]', userId: USER, sessionId: sid }); }, needs: 'plain' },
  { name: 'tool-echo', run: async (sid) => { await chat('/threads/chat', { message: '[E2E:tool:echo](wire-echo)', userId: USER, sessionId: sid }); } },
  // 工具结果文本格式（回喂模型的 tool 消息）：时间 ISO 本地时间、写文件成功/观察策略报错
  { name: 'tool-time', run: async (sid) => { await chat('/threads/chat', { message: '[E2E:tool:time]', userId: USER, sessionId: sid }); } },
  { name: 'tool-write', run: async (sid) => { await chat('/threads/chat', { message: '[E2E:tool:write](wire)', userId: USER, sessionId: sid }); } },
  // 文件类内置工具的结果文本（read_file / list_files）与 fileIds 注入后的 user 消息形态（F1 流程同款）
  {
    name: 'tool-read',
    run: async (sid) => {
      const fd = new FormData();
      fd.append('file', new Blob([new Uint8Array(Buffer.from('e2a-note-content-v1'))], { type: 'text/plain' }), 'note.txt');
      fd.append('userId', USER);
      fd.append('sessionId', sid);
      const up = await (await fetch(`${BASE}/files/upload`, { method: 'POST', body: fd })).json();
      await chat('/threads/chat', { message: '[E2E:tool:read](uploads/note.txt)', userId: USER, sessionId: sid, fileIds: [up.file_id] });
    },
  },
  { name: 'tools-whitelist', run: async (sid) => { await chat('/threads/chat', { message: '[E2E:plain] WIRE-TL', userId: USER, sessionId: sid, tools: ['bench_echo'] }); } },
  { name: 'skills-empty', run: async (sid) => { await chat('/threads/chat', { message: '[E2E:plain] WIRE-SK', userId: USER, sessionId: sid, skills: [] }); } },
  {
    name: 'context-injected',
    run: async (sid) => {
      await chat(`/threads/${sid}/context`, { key: 'headline', title: '今日头条', content: '1. WIRE-CTX\n2. 第二条' });
      await chat('/threads/chat', { message: '[E2E:plain]', userId: USER, sessionId: sid });
    },
  },
  // 多条上下文条目：条目之间/首尾的空行口径（单条场景定不下来）
  {
    name: 'context-two',
    run: async (sid) => {
      await chat(`/threads/${sid}/context`, { key: 'headline', title: '今日头条', content: '1. WIRE-CTX-A' });
      await chat(`/threads/${sid}/context`, { key: 'notice', content: 'WIRE-CTX-B' });
      await chat('/threads/chat', { message: '[E2E:plain]', userId: USER, sessionId: sid });
    },
  },
  {
    name: 'preset-then-chat',
    run: async (sid) => {
      await chat('/threads/chat', { userId: USER, sessionId: sid, presetTurn: { question: 'WIRE-PRESET 问', answer: 'WIRE-PRESET 答' } });
      await chat('/threads/chat', { message: '[E2E:plain]', userId: USER, sessionId: sid });
    },
  },
  // 结果直返后的下一轮：模型侧历史里直返那笔工具结果换成占位文案，直返内容作为一条助手消息跟在后面（SDK returnDirect）
  {
    name: 'direct-then-chat',
    run: async (sid) => {
      await chat('/threads/chat', { message: '[E2E:direct:render]', userId: USER, sessionId: sid });
      await chat('/threads/chat', { message: '[E2E:plain] WIRE-DR', userId: USER, sessionId: sid });
    },
  },
  // 直返工具失败 / 空内容 / 混批：不短路，结果（错误文案、占位形态）回喂模型后的那次请求
  { name: 'direct-fail', run: async (sid) => { await chat('/threads/chat', { message: '[E2E:direct:fail]', userId: USER, sessionId: sid }); } },
  { name: 'direct-empty', run: async (sid) => { await chat('/threads/chat', { message: '[E2E:direct:empty]', userId: USER, sessionId: sid }); } },
  { name: 'direct-mixed', run: async (sid) => { await chat('/threads/chat', { message: '[E2E:direct:mixed]', userId: USER, sessionId: sid }); } },
];

// ── 归一 ──────────────────────────────────────────────────────────────────

const textOf = (content) => {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(c => (c?.type === 'text' ? c.text : '')).join('');
  return '';
};

/** 字符串归一：工作区/临时目录/日期/线程内部 id/工具调用 id/会话 id → 占位符。 */
function normalizeText(s) {
  return s
    .replace(/\/[^\s"'`)]*\/\.agentscope\/workspace/g, '${workspace}')
    .replace(/\/tmp\/[^\s"'`)]*\/workspaces\/[^\s"'`)]+/g, '${workspace}')
    .replace(/\/tmp\/oaf-dsh-workspaces\/[^\s"'`)]+/g, '${workspace}')
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})?\b/g, '${timestamp}')
    .replace(/\bgw-[0-9a-f]{12}\b/g, '${threadId}')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, '${uuid}')
    .replace(/\bcall_[0-9a-zA-Z]+\b/g, '${callId}')
    .replace(/Today's date is [^\n]*/g, "Today's date is ${date}")
    .replace(/My operating system is: [^\n]*/g, 'My operating system is: ${os}');
}
/**
 * 已登记的模型侧 wire 缺口（对应对齐计划里尚未实施的阶段）。命中者不计不一致，但逐条打印提示；
 * 阶段落完后把条目删掉，缺口即重新变成红灯。
 */
const KNOWN_RAW_GAPS = [
  {
    phase: 'P12',
    note: 'AF ToolCallLoopGuardMiddleware：同一工具连续报错达阈值后合成 [Guard] 拦截结果（tool_error_loop）',
    match: (g, a) => g?.role === 'tool' && String(g.content).startsWith('[Guard] 检测到工具') && a?.role === 'tool',
  },
];

/** 对象键递归排序（数组序保留）：抹掉 JVM Map 迭代序带来的键序差异。 */
const sortedKeys = (value) => (Array.isArray(value) ? value.map(sortedKeys)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map((k) => [k, sortedKeys(value[k])])) : value);

/** 两串首个不同字符的位置（长度不同时也按公共前缀定位）。 */
const firstDiff = (a, b) => {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
  return i;
};

const normalize = (value) => {
  if (typeof value === 'string') return normalizeText(value);
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalize(v)]));
  return value;
};

/** 请求 → 可比对记录：采样参数原样；messages 压成 {role, content(文本), tool_calls(名字)}。 */
function toRecord(record, scenario) {
  const b = record.body;
  const messages = (b.messages ?? []).map((m) => {
    const out = { role: m.role, content: textOf(m.content) };
    if (m.tool_calls?.length) out.tool_calls = m.tool_calls.map(t => ({ id: t.id, name: t.function?.name, arguments: t.function?.arguments }));
    if (m.tool_call_id) out.tool_call_id = m.tool_call_id;
    return out;
  });
  return normalize({
    scenario,
    stream: b.stream ?? null,
    model: b.model ?? null,
    sampling: Object.fromEntries(Object.entries(b).filter(([k]) => !['messages', 'tools', 'stream', 'model'].includes(k))),
    tool_names: (b.tools ?? []).map(t => t.function?.name ?? t.name).sort(),
    tools: b.tools ?? [],
    messages,
  });
}

const main = async () => {
  const target = arg('--target', mode === 'capture' ? 'af' : 'dsh');
  const harness = target === 'af' ? AF_HARNESS : DSH_HARNESS;
  const upScript = target === 'af'
    ? `source "${HERE}/lib.sh"; af::env; E2E_GROUP=core bash scripts/env-up.sh`
    : `source "${HERE}/lib.sh"; af::suite; af::require_dsh; af::env; E2E_GROUP=core node scripts/check-fixtures.mjs && bash scripts/env-up.sh`;
  if (!existsSync(join(harness, 'scripts', 'env-up.sh'))) throw new Error(`编排目录不完整：${harness}`);
  sh(harness, upScript);
  let proxy;
  try {
    // MCP 建连是 fail-soft + 看门狗补偿：等工具列表稳定（工具集会进模型请求）
    await sleep(3000);
    proxy = await startProxy();
    sh(harness, `source "${HERE}/lib.sh"; af::env; LLM_MOCK_PORT=${PROXY_PORT} bash scripts/start-agent.sh wire ${process.env.E2E_BASE_PORT ?? 8100}`);
    await sleep(1000);

    const captured = [];
    const raw = [];
    for (const sc of SCENARIOS) {
      const sid = sc.needs ? `wire-${sc.needs}` : `wire-${sc.name}`;
      const before = proxy.records.length;
      await sc.run(sid);
      // 后台调用（标题模型等）异步落：留一小窗收齐
      await sleep(2500);
      const fresh = proxy.records.slice(before).filter(r => r.url?.includes('/chat/completions'));
      fresh.forEach((r, i) => {
        captured.push({ ...toRecord(r, sc.name), seq: i });
        raw.push({ scenario: sc.name, seq: i, method: r.method, url: r.url, status: r.status, headers: r.headers, body: r.body });
      });
      console.log(`[llm-wire] ${sc.name}: ${fresh.length} 次模型请求`);
    }

    if (mode === 'capture' && target === 'af') {
      const dir = join(BUILD, 'agent-framework', 'target');
      const jars = existsSync(dir) ? readdirSync(dir).filter(f => /^agent-framework-.*\.jar$/.test(f)) : [];
      const jar = join(dir, jars[0]);
      const out = {
        _meta: {
          capturedAt: new Date().toISOString(),
          baseline: SHA,
          jar: { name: basename(jar), sha256: createHash('sha256').update(readFileSync(jar)).digest('hex') },
          scenarios: SCENARIOS.map(s => s.name),
        },
        requests: captured,
      };
      mkdirSync(dirname(GOLDEN_FILE), { recursive: true });
      writeFileSync(GOLDEN_FILE, `${JSON.stringify(out, null, 2)}\n`);
      console.log(`[llm-wire] 金标准 → ${GOLDEN_FILE}（${captured.length} 次请求）`);
      writeFileSync(RAW_GOLDEN_FILE, `${JSON.stringify({ _meta: { ...out._meta, note: 'raw：代理落盘的原始请求体 + 请求头（Authorization 脱敏），供 --strict 逐字段比对' }, requests: raw }, null, 1)}\n`);
      console.log(`[llm-wire] 原始请求体 → ${RAW_GOLDEN_FILE}`);
      return;
    }
    const out = arg('--out', '/tmp/llm-wire-dsh.json');
    writeFileSync(out, `${JSON.stringify({ requests: captured }, null, 2)}\n`);
    writeFileSync(RAW_OUT, `${JSON.stringify({ requests: raw }, null, 1)}\n`);
    console.log(`[llm-wire] dsh 录制 → ${out}（${captured.length} 次请求）；原始请求体 → ${RAW_OUT}`);
    if (mode === 'compare') {
      const golden = JSON.parse(readFileSync(GOLDEN_FILE, 'utf8')).requests;
      const byScenario = (list) => {
        const m = new Map();
        for (const r of list) {
          if (!m.has(r.scenario)) m.set(r.scenario, []);
          m.get(r.scenario).push(r);
        }
        return m;
      };
      const g = byScenario(golden);
      const a = byScenario(captured);
      let mismatches = 0;
      for (const [name, gList] of g) {
        const aList = a.get(name) ?? [];
        const problems = [];
        // 只比 agent 对话调用（system 含 AgentStateStore Context 的那些）：标题/后台调用与 SDK 内部编排强相关，单列
        const isAgent = r => r.messages.some(m => m.role === 'system' && String(m.content).includes('## AgentStateStore Context'));
        const gAgent = gList.filter(isAgent);
        const aAgent = aList.filter(isAgent);
        if (gAgent.length !== aAgent.length) problems.push(`agent 调用次数 金标准=${gAgent.length} dsh=${aAgent.length}`);
        for (let i = 0; i < Math.min(gAgent.length, aAgent.length); i++) {
          const ga = gAgent[i];
          const aa = aAgent[i];
          const gRoles = ga.messages.map(m => m.role).join(',');
          const aRoles = aa.messages.map(m => m.role).join(',');
          if (gRoles !== aRoles) problems.push(`#${i} 消息角色序 金标准=${gRoles} dsh=${aRoles}`);
          const gSys = ga.messages.find(m => m.role === 'system')?.content ?? '';
          const aSys = aa.messages.find(m => m.role === 'system')?.content ?? '';
          if (gSys !== aSys) {
            const at = [...gSys].findIndex((_, j) => gSys[j] !== aSys[j]);
            problems.push(`#${i} SYSTEM 全文不一致（首个差异在第 ${at} 字符）：金标准=${JSON.stringify(gSys.slice(Math.max(0, at - 30), at + 60))} dsh=${JSON.stringify(aSys.slice(Math.max(0, at - 30), at + 60))}`);
          }
          const gTools = ga.tool_names.join(',');
          const aTools = aa.tool_names.join(',');
          if (gTools !== aTools) {
            const missing = ga.tool_names.filter(t => !aa.tool_names.includes(t));
            const extra = aa.tool_names.filter(t => !ga.tool_names.includes(t));
            problems.push(`#${i} 工具名集不一致：缺=${missing.join(',') || '-'} 多=${extra.join(',') || '-'}`);
          }
          for (let j = 0; j < Math.min(ga.messages.length, aa.messages.length); j++) {
            const gm = ga.messages[j];
            const am = aa.messages[j];
            if (gm.role === 'user' && gm.content !== am.content) problems.push(`#${i} messages[${j}] USER 内容不一致：金标准=${JSON.stringify(gm.content.slice(0, 120))} dsh=${JSON.stringify(am.content.slice(0, 120))}`);
          }
          if (JSON.stringify(ga.sampling) !== JSON.stringify(aa.sampling)) {
            problems.push(`#${i} 采样参数不一致：金标准=${JSON.stringify(ga.sampling)} dsh=${JSON.stringify(aa.sampling)}`);
          }
        }
        if (problems.length) {
          mismatches += 1;
          console.log(`❌ ${name}（${problems.length} 处）`);
          for (const p of problems.slice(0, 6)) console.log(`    ${p}`);
        } else {
          console.log(`✅ ${name}`);
        }
      }
      console.log(`[llm-wire] 比对 ${g.size} 个场景：${g.size - mismatches} 一致，${mismatches} 不一致`);
      if (has('--strict')) {
        // 原始请求体逐字段比对：压缩视图看不见的形态差异（content 是字符串还是分块数组、tool_calls 的
        // function 包装、可选字段的空缺、请求头）在这里现形
        const gRaw = byScenario(JSON.parse(readFileSync(RAW_GOLDEN_FILE, 'utf8')).requests);
        const aRaw = byScenario(raw);
        let rawMismatch = 0;
        for (const [name, gList] of gRaw) {
          const isAgentRaw = r => (r.body.messages ?? []).some(m => m.role === 'system' && String(Array.isArray(m.content) ? m.content.map(c => c.text ?? '').join('') : m.content).includes('## AgentStateStore Context'));
          const ga = gList.filter(isAgentRaw);
          const aa = (aRaw.get(name) ?? []).filter(isAgentRaw);
          const problems = [];
          const accepted = [];
          if (ga.length !== aa.length) problems.push(`原始 agent 调用次数 金标准=${ga.length} dsh=${aa.length}`);
          for (let i = 0; i < Math.min(ga.length, aa.length); i++) {
            const gb = normalize(ga[i].body);
            const ab = normalize(aa[i].body);
            const gk = Object.keys(gb).sort().join(',');
            const ak = Object.keys(ab).sort().join(',');
            if (gk !== ak) problems.push(`#${i} 顶层字段集 金标准=[${gk}] dsh=[${ak}]`);
            for (const key of Object.keys(gb).filter(k => !['messages', 'tools'].includes(k) && Object.hasOwn(ab, k))) {
              if (JSON.stringify(gb[key]) !== JSON.stringify(ab[key])) problems.push(`#${i} ${key} 金标准=${JSON.stringify(gb[key]).slice(0, 160)} dsh=${JSON.stringify(ab[key]).slice(0, 160)}`);
            }
            // AF 的工具序与其 schema 的键序都来自 JVM Map 迭代（HashMap / Map.of：前者逐键集固定、后者逐次启动随机），
            // 不是契约：按工具名排序、对象键递归排序后再比
            const byName = (tools) => [...tools].sort((a, b) => (a.function?.name ?? a.name).localeCompare(b.function?.name ?? b.name));
            const gt = JSON.stringify(sortedKeys(byName(gb.tools ?? [])));
            const at2 = JSON.stringify(sortedKeys(byName(ab.tools ?? [])));
            if (gt !== at2) {
              const at = firstDiff(gt, at2);
              problems.push(`#${i} tools 原始 schema 不一致（JSON 首个差异在第 ${at} 字符）：金标准=${gt.slice(Math.max(0, at - 60), at + 120)} dsh=${at2.slice(Math.max(0, at - 60), at + 120)}`);
            }
            if ((gb.messages ?? []).length !== (ab.messages ?? []).length) problems.push(`#${i} 消息条数 金标准=${gb.messages?.length} dsh=${ab.messages?.length}`);
            for (let j = 0; j < Math.min(gb.messages?.length ?? 0, ab.messages?.length ?? 0); j++) {
              const gm = JSON.stringify(gb.messages[j]);
              const am = JSON.stringify(ab.messages[j]);
              if (gm !== am) {
                const gap = KNOWN_RAW_GAPS.find((c) => c.match(gb.messages[j], ab.messages[j]));
                if (gap) {
                  accepted.push(`#${i} messages[${j}] 已知缺口（${gap.phase}）：${gap.note}`);
                  continue;
                }
                const at = firstDiff(gm, am);
                problems.push(`#${i} messages[${j}] 原始形态不一致（第 ${at} 字符起）：金标准=${gm.slice(Math.max(0, at - 40), at + 110)} dsh=${am.slice(Math.max(0, at - 40), at + 110)}`);
              }
            }
            const gh = JSON.stringify(Object.entries(ga[i].headers ?? {}).sort());
            const ah = JSON.stringify(Object.entries(aa[i].headers ?? {}).sort());
            if (gh !== ah) problems.push(`#${i} 请求头不一致：金标准=${gh.slice(0, 300)} dsh=${ah.slice(0, 300)}`);
          }
          if (problems.length) {
            rawMismatch += 1;
            console.log(`❌ [raw] ${name}（${problems.length} 处）`);
            for (const p of problems.slice(0, 8)) console.log(`    ${p}`);
          } else {
            console.log(`✅ [raw] ${name}${accepted.length ? `（${accepted.length} 处已知缺口）` : ''}`);
          }
          for (const p of accepted) console.log(`    ⚠️ ${p}`);
        }
        console.log(`[llm-wire] 原始请求体比对 ${gRaw.size} 个场景：${gRaw.size - rawMismatch} 一致，${rawMismatch} 不一致`);
        if (rawMismatch > 0) mismatches += 1;
      }
      if (has('--strict') && mismatches > 0) process.exitCode = 1;
    }
  } finally {
    proxy?.server.close();
    sh(harness, 'bash scripts/env-down.sh');
  }
};

const isCompare = mode === 'compare';
if (mode === 'capture' || isCompare) {
  main().catch((err) => {
    console.error(`[llm-wire] 失败：${err.stack ?? err}`);
    process.exit(2);
  });
} else {
  console.error('用法：llm-wire.mjs capture [--target af|dsh] [--out <file>] | compare [--strict]');
  process.exit(2);
}
