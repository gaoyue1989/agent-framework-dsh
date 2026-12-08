#!/usr/bin/env node
/**
 * 钉版上游 e2e 套件的两项校验（由 sync.sh 调用；也可单独复核已物化的套件）：
 *
 *   1. 覆盖层漂移：被 dsh 覆盖的上游脚本，在钉版 SHA 处的内容必须与覆盖层派生时的版本一致
 *      （UPSTREAM_SCRIPT_SHA256）。重新钉版后若上游改了这些脚本，校验失败——先更新覆盖层再同步。
 *   2. 物化完整性：除 scripts/ 外的全部导出文件（tests/lib/mock/fixtures 等）必须与钉版 SHA 的
 *      git blob 逐字节一致——保证「spec 零改动」不是口头承诺。
 *
 * 用法：node verify.mjs <afRepo> <sha> <dest> [--drift-only | --integrity-only]
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, lstatSync, existsSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const [afRepo, sha, dest, ...flags] = process.argv.slice(2);
if (!afRepo || !sha || !dest) {
  console.error('用法：node verify.mjs <afRepo> <sha> <dest> [--drift-only | --integrity-only]');
  process.exit(2);
}
const EXPORTED = ['agent-framework/e2e', 'agent-framework/bench/mock-mcp'];
const OVERLAY_DIR = 'agent-framework/e2e/scripts/';
const doDrift = !flags.includes('--integrity-only');
const doIntegrity = !flags.includes('--drift-only');

const git = (...args) => execFileSync('git', ['-C', afRepo, ...args], { maxBuffer: 256 * 1024 * 1024 });
const sha256 = buf => createHash('sha256').update(buf).digest('hex');
// git blob id = sha1("blob <size>\0" + 内容)
const gitBlobId = buf => createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');

let failed = false;

if (doDrift) {
  const lines = readFileSync(join(HERE, 'UPSTREAM_SCRIPT_SHA256'), 'utf8').split('\n').filter(Boolean);
  for (const line of lines) {
    const [expected, name] = line.split(/\s+/);
    const path = `${OVERLAY_DIR}${name}`;
    let actual;
    try {
      actual = sha256(git('show', `${sha}:${path}`));
    } catch {
      actual = '<缺失>';
    }
    if (actual !== expected) {
      failed = true;
      console.error(`[verify] 覆盖层漂移：上游 ${path} 在 ${sha.slice(0, 8)} 处已变化，需按新版本更新 e2e/af/overlay 并刷新 UPSTREAM_SCRIPT_SHA256`);
    }
  }
  if (!failed) console.log(`[verify] 覆盖层漂移校验通过（${lines.length} 个上游脚本与派生时一致）`);
}

if (doIntegrity) {
  // <blobId> <path>\0...
  const listed = git('ls-tree', '-r', '-z', '--format=%(objectname) %(path)', sha, '--', ...EXPORTED)
    .toString('utf8').split('\0').filter(Boolean);
  const expected = new Map();
  for (const rec of listed) {
    const sp = rec.indexOf(' ');
    expected.set(rec.slice(sp + 1), rec.slice(0, sp));
  }
  // 运行期产物：套件依赖软链与 env-up 的 .runtime（日志/pid/渲染配置）不属于钉版内容
  const RUNTIME_ARTIFACTS = [`${OVERLAY_DIR}`.replace(/scripts\/$/, 'node_modules'), `${OVERLAY_DIR}`.replace(/scripts\/$/, '.runtime/')];
  const walk = dir => readdirSync(dir).flatMap(name => {
    const p = join(dir, name);
    const rel = relative(dest, p);
    if (RUNTIME_ARTIFACTS.includes(rel) || RUNTIME_ARTIFACTS.includes(`${rel}/`)) return [];
    const st = lstatSync(p);
    // 软链不跟随：node_modules 是软链，不计入
    return st.isSymbolicLink() ? [] : st.isDirectory() ? walk(p) : [p];
  });
  // 物化目录里受保护路径下的全部文件（软链不跟随：node_modules 是软链，不计入）
  const materialized = new Set();
  for (const root of EXPORTED) {
    const abs = join(dest, root);
    if (!existsSync(abs)) continue;
    for (const p of walk(abs)) materialized.add(relative(dest, p));
  }
  let checked = 0;
  for (const [path, blobId] of expected) {
    if (path.startsWith(OVERLAY_DIR)) continue;
    const abs = join(dest, path);
    if (!existsSync(abs)) { failed = true; console.error(`[verify] 缺失：${path}`); continue; }
    const actual = gitBlobId(readFileSync(abs));
    checked++;
    if (actual !== blobId) { failed = true; console.error(`[verify] 内容被改动：${path}`); }
    materialized.delete(path);
  }
  for (const path of materialized) {
    if (path.startsWith(OVERLAY_DIR)) continue;
    failed = true;
    console.error(`[verify] 多出的文件（钉版套件里不存在）：${path}`);
  }
  if (!failed) console.log(`[verify] 物化完整性校验通过（${checked} 个文件与 ${sha.slice(0, 8)} 的 git blob 一致）`);
}

// 校验器自检：git blob id 算法必须复现已知值（防「恒绿」；`echo hello | git hash-object --stdin`）
if (doIntegrity && !failed && gitBlobId(Buffer.from('hello\n')) !== 'ce013625030ba8dba906f756967f9e9ca394464a') {
  failed = true;
  console.error('[verify] 自检失败：blob 哈希算法与 git 不一致');
}

process.exit(failed ? 1 : 0);
