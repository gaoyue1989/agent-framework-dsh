#!/usr/bin/env node
/**
 * 差分对照：同一请求集（golden/corpus.json）先打 Java 版 AF 录金标准，再打 dsh 逐字段比对。
 * 是上游 e2e 之外的第二重校验——e2e 只断言它关心的字段，这里把状态码、响应头、响应体、SSE 帧序
 * 整体钉死，补上 e2e 没断言到的端点与字段。
 *
 *   node e2e/af/golden.mjs capture [--base <url>] [--only a,b]
 *       录金标准 → e2e/af/golden/af/（AF_GOLDEN_DIR 可改）。缺省用钉版基线构建的 AF jar
 *       （先 bash e2e/af/build-af.sh），经上游原始编排脚本（env-up.sh / env-down.sh）拉起再录；
 *       --base 则对着已在运行的 AF 实例录。每个请求对同一实例录两遍，scrub 后不一致即失败。
 *   node e2e/af/golden.mjs compare [--base <url>] [--all] [--only a,b] [--strict]
 *       对 dsh 比对。缺省经 dsh 覆盖层编排脚本拉起 dsh 实例；--base 则对着已在运行的实例比对。
 *       默认只判 corpus 里 tracked=true 的请求（随各阶段逐步纳入门禁），--all 全量出报告；
 *       被判请求有任何不一致且带 --strict 时退出 1。
 *
 * 契约权威顺序仍是上游 e2e > AF 源码 > 本金标准：金标准与 e2e 断言冲突时以 e2e 为准。
 * 比对口径：JSON 语义相等（忽略键序——Java 的 Map.of 键序本身不稳定），数组保序；
 * corpus 每条请求的 scrub 键在比对前递归剔除（时间戳/序号/uuid 等每次运行都不同的值）。
 * SSE 请求比对的是 [{seq, data}] 帧序列与注释帧（心跳 :hb 除外——它只取决于挂 connection 的时长）。
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const SHA = readFileSync(join(HERE, 'AF_BASELINE'), 'utf8').trim();
const BUILD = join(process.env.AF_BUILD_ROOT ?? '/tmp', `af-${SHA.slice(0, 8)}`);
const AF_HARNESS = join(BUILD, 'agent-framework', 'e2e');
const DSH_HARNESS = join(ROOT, '.af-e2e', 'agent-framework', 'e2e');
const GOLDEN_DIR = process.env.AF_GOLDEN_DIR ?? join(HERE, 'golden', 'af');
const [mode, ...argv] = process.argv.slice(2);

/** 每条响应都留存的响应头（其余响应头不参与比对）。 */
const HEADER_KEYS = ['content-type', 'cache-control', 'x-accel-buffering', 'content-disposition',
  'content-range', 'accept-ranges', 'vary', 'location'];
const IDLE_MS = 5000;

const arg = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : fallback;
};
const has = name => argv.includes(name);

const sh = (cwd, script) => execFileSync('bash', ['-c', script], { cwd, stdio: 'inherit' });

/** 把 text/event-stream 文本解析为帧序列：data 帧 → {seq, data}，注释帧 → {comment}（:hb 心跳丢弃）。 */
function parseSse(text) {
  const frames = [];
  // wire.skeleton：开头若干行的骨架（data 负载换成 <json>），钉死 id:/data:/注释帧的空格与换行——
  // 上游解析器对这些都容忍，但 1:1 要看原文
  const wire = {
    dataSep: null,
    skeleton: text.split('\n').slice(0, 16)
      .map(line => (line.startsWith('data:') ? `${line.slice(0, 5)}${/^\s*/.exec(line.slice(5))[0]}<json>` : line))
      .join('\n'),
  };
  let seq;
  for (let line of text.split('\n')) {
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (line.startsWith('id:')) { seq = line.slice(3).trim(); continue; }
    if (line.startsWith(':')) {
      const comment = line.slice(1).trim();
      if (comment && comment !== 'hb') frames.push({ comment });
      continue;
    }
    if (!line.startsWith('data:')) continue;
    // wire.dataSep：data: 与负载之间的分隔（AF 是 "data:{...}" 无空格；上游 lib 解析两种都容忍，这里钉死）
    if (wire.dataSep === null) wire.dataSep = /^\s*/.exec(line.slice(5))[0];
    const raw = line.slice(5).trim();
    const num = Number(seq);
    const meta = seq === undefined ? {} : { seq: Number.isInteger(num) && String(num) === seq ? num : seq };
    try {
      frames.push({ ...meta, data: JSON.parse(raw) });
    } catch {
      frames.push({ ...meta, raw });
    }
    seq = undefined;
  }
  return { frames, wire };
}

/** 把值里出现的占位符 ${run} 替换成本次运行的唯一串（路径、请求头、请求体通用）。 */
function withRun(value, run) {
  if (typeof value === 'string') return value.replaceAll('${run}', run);
  if (Array.isArray(value)) return value.map(v => withRun(v, run));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withRun(v, run)]));
  }
  return value;
}

/** 反向归一：响应里出现的本次运行串（会话 id、用户 id、带它们的 message）还原成 ${run}，两次录制才可比。 */
function normalizeRun(value, run) {
  if (typeof value === 'string') return value.replaceAll(run, '${run}');
  if (Array.isArray(value)) return value.map(v => normalizeRun(v, run));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalizeRun(v, run)]));
  }
  return value;
}

/**
 * 文本归一：响应里的每个字符串先按规则做正则替换，再走键剔除。用于「易变但结构有规律」的值——
 * 如 llm-calls 里 SYSTEM 提示词中的线程内部 id / 日期：剔掉整个 content 会连带丢掉提示词结构本身，
 * 归一后才能既稳定又保留结构。规则集定义在 corpus.textRules，请求用 normalize 引用（也可内联数组）。
 */
function normalizeTexts(value, rules) {
  if (rules.length === 0) return value;
  if (typeof value === 'string') return rules.reduce((s, r) => s.replace(new RegExp(r.pattern, 'g'), r.replace), value);
  if (Array.isArray(value)) return value.map(v => normalizeTexts(v, rules));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalizeTexts(v, rules)]));
  }
  return value;
}

/**
 * 请求的 sortArrays（JSON 指针列表）：把这些路径上的数组按条目名排序后再比。用于「条目集合是契约、
 * 先后不是」的响应——AF 的 /tools 序来自配置目录的文件系统迭代序，逐环境不同；llm-calls 的 tools 名集
 * 来自 JVM Map 迭代序。字符串数组按字符串本身排序。
 */
function sortArraysOf(req, value) {
  const keyOf = (item) => (typeof item === 'string' ? item : String(item?.name ?? item?.fullName ?? item?.id ?? JSON.stringify(item)));
  for (const pointer of req.sortArrays ?? []) {
    const parts = pointer.replace(/^\//, '').split('/');
    let node = value;
    for (let i = 0; i < parts.length && node && typeof node === 'object'; i++) {
      const key = parts[i];
      if (i === parts.length - 1 && Array.isArray(node[key])) {
        node[key] = [...node[key]].sort((a, b) => keyOf(a).localeCompare(keyOf(b)));
      } else node = node[key];
    }
  }
  return value;
}

/**
 * 发一条请求。SSE 请求读到服务端关流为止；长时间无新数据（/subscribe 回放完只剩心跳）或超过
 * 总时长则截断并保留已收帧。
 */
async function send(base, req, run) {
  const url = base + withRun(req.path, run);
  const headers = withRun(req.headers ?? {}, run);
  let body;
  if (req.body !== undefined) {
    body = JSON.stringify(withRun(req.body, run));
    headers['Content-Type'] ??= 'application/json';
  }
  const ac = new AbortController();
  let idle;
  const touch = () => {
    clearTimeout(idle);
    idle = setTimeout(() => ac.abort(new Error('idle')), IDLE_MS);
  };
  const total = setTimeout(() => ac.abort(new Error('timeout')), req.timeoutMs ?? 60_000);
  touch();
  let res;
  let closed = true;
  try {
    res = await fetch(url, { method: req.method, headers, body, signal: ac.signal });
    const out = {
      status: res.status,
      headers: Object.fromEntries(HEADER_KEYS.filter(k => res.headers.has(k)).map(k => [k, res.headers.get(k)])),
    };
    if (req.sse) {
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let text = '';
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          text += dec.decode(value, { stream: true });
          touch();
        }
      } catch {
        closed = false;
      }
      Object.assign(out, parseSse(text));
      // 服务端是否主动关流（AF：/threads/chat 终态后关流；/subscribe 回放完补 done 后关流。
      // false = 超时或长时间无数据被本端截断）
      out.closed = closed;
    } else {
      const text = await res.text();
      try { out.body = JSON.parse(text); } catch { out.body = text.slice(0, 2000); }
    }
    return sortArraysOf(req, normalizeTexts(normalizeRun(out, run), textRulesOf(req)));
  } catch (err) {
    if (!res) throw err;
    return sortArraysOf(req, normalizeTexts(normalizeRun({ status: res.status, error: err.message }, run), textRulesOf(req)));
  } finally {
    clearTimeout(idle);
    clearTimeout(total);
  }
}

const scrub = (value, keys) => {
  if (Array.isArray(value)) return value.map(v => scrub(v, keys));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).filter(([k]) => !keys.has(k)).map(([k, v]) => [k, scrub(v, keys)]));
  }
  return value;
};

const sorted = value => {
  if (Array.isArray(value)) return value.map(sorted);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, sorted(value[k])]));
  }
  return value;
};

function diff(a, b, path = '', out = []) {
  if (a === b) return out;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) out.push({ path: `${path}.length`, golden: a.length, actual: b.length });
    a.slice(0, Math.min(a.length, b.length)).forEach((v, i) => diff(v, b[i], `${path}[${i}]`, out));
    return out;
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (!(k in a)) out.push({ path: `${path}/${k}`, golden: '<缺失>', actual: b[k] });
      else if (!(k in b)) out.push({ path: `${path}/${k}`, golden: a[k], actual: '<缺失>' });
      else diff(a[k], b[k], `${path}/${k}`, out);
    }
    return out;
  }
  out.push({ path, golden: a, actual: b });
  return out;
}

/** GOLDEN_DEBUG=1：差异值不截断、条数不设上限（定位长文本差异时用）。 */
const DEBUG = process.env.GOLDEN_DEBUG === '1';
const show = (v) => {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return !DEBUG && s.length > 140 ? `${s.slice(0, 140)}…` : s;
};

/** 钉版构建目录里那个 jar 的身份（写进 _meta.json；上游 start-agent.sh 取的也是它）。 */
function jarOfBuild() {
  const dir = join(BUILD, 'agent-framework', 'target');
  const jars = existsSync(dir) ? readdirSync(dir).filter(f => /^agent-framework-.*\.jar$/.test(f)) : [];
  if (jars.length !== 1) {
    throw new Error(`钉版构建目录里应当恰好一个 AF jar（${dir}：${jars.length} 个）；先执行 bash e2e/af/build-af.sh`);
  }
  const file = join(dir, jars[0]);
  return { name: basename(file), sha256: createHash('sha256').update(readFileSync(file)).digest('hex') };
}

/** 用上游原始编排脚本拉起 AF（core 拓扑：mock × 4 + 单实例）；返回 { base, stop }。 */
function upAf() {
  if (!existsSync(join(AF_HARNESS, 'scripts', 'env-up.sh'))) {
    throw new Error(`钉版 AF 构建目录不完整（${AF_HARNESS}）；先执行 bash e2e/af/build-af.sh`);
  }
  sh(AF_HARNESS, `source "${HERE}/lib.sh"; af::env; E2E_GROUP=core bash scripts/env-up.sh`);
  return {
    base: `http://127.0.0.1:${process.env.E2E_BASE_PORT ?? 8100}`,
    stop: () => sh(AF_HARNESS, 'bash scripts/env-down.sh'),
  };
}

/** 用 dsh 覆盖层编排脚本拉起 dsh 实例（与 e2e/af/run.sh 同一条路径）。 */
function upDsh() {
  sh(DSH_HARNESS, `source "${HERE}/lib.sh"; af::suite; af::require_dsh; af::env; E2E_GROUP=core node scripts/check-fixtures.mjs && bash scripts/env-up.sh`);
  return {
    base: `http://127.0.0.1:${process.env.E2E_BASE_PORT ?? 8100}`,
    stop: () => sh(DSH_HARNESS, 'bash scripts/env-down.sh'),
  };
}

/** withEnv：拉起 → 动作 → 总是收尾。base 已显式给出时只做动作（实例由调用方负责）。 */
async function withEnv(base, up, action) {
  if (base) return action(base);
  const env = up();
  try {
    return await action(env.base);
  } finally {
    env.stop();
  }
}

/** 请求的 scrub 键集：键名数组，或 corpus.scrubSets 里的具名集合。 */
const scrubKeys = req => new Set(typeof req.scrub === 'string' ? (scrubSets[req.scrub] ?? []) : (req.scrub ?? []));
/** 请求的文本归一规则：规则数组，或 corpus.textRules 里的具名集合。 */
const textRulesOf = req => (typeof req.normalize === 'string' ? (textRuleSets[req.normalize] ?? []) : (req.normalize ?? []));

async function capture(base) {
  const jar = arg('--base') ? null : jarOfBuild();
  mkdirSync(GOLDEN_DIR, { recursive: true });
  // MCP 建连是 fail-soft 启动 + 看门狗补偿：等工具列表稳定后再录
  await new Promise(r => setTimeout(r, 3000));
  const only = arg('--only')?.split(',').map(s => s.trim()).filter(Boolean);
  const requests = corpus.filter(req => !only || only.includes(req.name));
  const recorded = new Map();
  for (const req of requests) {
    const out = await send(base, req, run);
    recorded.set(req.name, out);
    // 落盘前按键排序——仅 JSON 体请求：AF 的 Map.of 迭代序逐进程随机，不排序则每次重录都是整文件噪声
    // （比对本就按排序后的键比，排序只是让 diff 可审）。SSE 请求的帧键序是 LinkedHashMap 的稳定线序，
    // 帧单测钉的是字面 wire 字节，必须原样保留
    writeFileSync(join(GOLDEN_DIR, `${req.name}.json`), `${JSON.stringify(req.sse ? out : sorted(out), null, 2)}\n`);
    console.log(`[golden] 录制 ${req.name} → ${out.status}`);
  }
  // 稳定性：换一个 run 串对同一实例再录一遍，scrub 后必须逐请求相等。不等说明 scrub 没剔干净
  // （或 AF 自身不确定）——这样的金标准进门禁只会产生假红/假绿，所以直接判失败。
  const again = `oaf-golden-${Date.now().toString(36)}r`;
  const unstable = [];
  for (const req of requests) {
    const keys = scrubKeys(req);
    const diffs = diff(sorted(scrub(recorded.get(req.name), keys)), sorted(scrub(await send(base, req, again), keys)));
    if (diffs.length > 0) {
      unstable.push(req.name);
      console.log(`[golden] 不稳定 ${req.name}（${diffs.length} 处）：${(DEBUG ? diffs : diffs.slice(0, 4)).map(d => `${d.path} ${show(d.golden)} ≠ ${show(d.actual)}`).join('；')}`);
    }
  }
  if (unstable.length > 0) {
    throw new Error(`${unstable.length} 个请求两次录制不一致（${unstable.join(', ')}）：补全 corpus 的 scrub`);
  }
  console.log(`[golden] 稳定性：${requests.length} 个请求两次录制一致`);
  if (!only) {
    const meta = {
      capturedAt: new Date().toISOString(),
      baseline: SHA,
      source: jar ? 'pinned-build' : 'running-instance',
      jar: jar ? { name: jar.name, sha256: jar.sha256 } : undefined,
    };
    writeFileSync(join(GOLDEN_DIR, '_meta.json'), `${JSON.stringify(meta, null, 2)}\n`);
  }
}

async function compare(base) {
  const judgeAll = has('--all');
  const strict = has('--strict');
  const only = arg('--only')?.split(',').map(s => s.trim()).filter(Boolean);
  let judged = 0;
  let mismatched = 0;
  for (const req of corpus) {
    if (only ? !only.includes(req.name) : (!judgeAll && !req.tracked)) continue;
    const file = join(GOLDEN_DIR, `${req.name}.json`);
    if (!existsSync(file)) {
      console.log(`▷ ${req.name}：无金标准，跳过`);
      continue;
    }
    judged++;
    const keys = scrubKeys(req);
    // 金标准落盘时已按当时的 sortArrays / 文本规则归一过；这里再过一遍，corpus 后补的规则对旧金标准同样生效
    // （排序与「易变值 → 占位符」替换都幂等）
    const golden = sortArraysOf(req, normalizeTexts(scrub(JSON.parse(readFileSync(file, 'utf8')), keys), textRulesOf(req)));
    let actual;
    try {
      actual = scrub(await send(base, req, run), keys);
    } catch (err) {
      actual = { error: err.message };
    }
    const diffs = diff(sorted(golden), sorted(actual));
    if (diffs.length === 0) {
      console.log(`✅ ${req.name}`);
    } else {
      mismatched++;
      const listed = DEBUG ? diffs : diffs.slice(0, 8);
      console.log(`❌ ${req.name}（${diffs.length} 处差异${diffs.length > listed.length ? `，仅列前 ${listed.length} 处` : ''}）`);
      for (const d of listed) console.log(`    ${d.path}  金标准=${show(d.golden)}  dsh=${show(d.actual)}`);
    }
  }
  const meta = existsSync(join(GOLDEN_DIR, '_meta.json')) ? JSON.parse(readFileSync(join(GOLDEN_DIR, '_meta.json'), 'utf8')) : {};
  if (meta.source && meta.source !== 'pinned-build') {
    console.log(`[golden] 注意：金标准来源为 ${meta.source}（非钉版构建，口径未必等于基线 ${SHA.slice(0, 8)}）`);
  }
  console.log(`[golden] 比对 ${judged} 个请求：${judged - mismatched} 一致，${mismatched} 不一致`);
  if (strict && mismatched > 0) process.exit(1);
}

let corpus;
let scrubSets;
let textRuleSets;
let run;
async function main() {
  ({ requests: corpus, scrubSets = {}, textRules: textRuleSets = {} } = JSON.parse(readFileSync(join(HERE, 'golden', 'corpus.json'), 'utf8')));
  run = `oaf-golden-${Date.now().toString(36)}`;
  const base = arg('--base');
  if (mode === 'capture') return withEnv(base, upAf, capture);
  if (mode === 'compare') return withEnv(base, upDsh, compare);
  console.error('用法：golden.mjs capture [--base <url>] [--only a,b] | compare [--base <url>] [--all] [--only a,b] [--strict]');
  process.exit(2);
}

main().catch(err => {
  console.error(`[golden] 失败：${err.message}`);
  process.exit(1);
});
