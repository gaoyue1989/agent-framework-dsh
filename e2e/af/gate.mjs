#!/usr/bin/env node
/**
 * 棘轮门禁：已经 ✅ 的上游用例不允许回退。
 *
 * 对比「提交在仓库里的验收矩阵」与「本轮实跑后的矩阵」：before 里 verdict=pass 的用例，after 里必须仍为 pass，
 * 否则列出并退出 1；新变绿的用例只提示。这是长周期对齐工作的回归口径——矩阵只增不减，
 * 每个阶段提交前与 CI 每次运行都过一遍。
 *
 * 用法：node e2e/af/gate.mjs [before.json] [after.json]
 *       before 缺省 = git HEAD 里的 e2e/af/parity-matrix.json；after 缺省 = 工作区的同名文件。
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const REL = 'e2e/af/parity-matrix.json';
const [, beforeArg, afterArg] = process.argv.slice(2);

const load = (arg, fallbackGit) => {
  if (arg) return JSON.parse(readFileSync(arg, 'utf8'));
  const file = join(ROOT, REL);
  if (fallbackGit) {
    try {
      return JSON.parse(execFileSync('git', ['-C', ROOT, 'show', `HEAD:${REL}`], { stdio: ['ignore', 'pipe', 'ignore'] }).toString('utf8'));
    } catch {
      return { tests: {} }; // 首次提交矩阵前 HEAD 里没有该文件：无基线即无回退
    }
  }
  return JSON.parse(readFileSync(file, 'utf8'));
};

if (!existsSync(join(ROOT, REL))) {
  console.error(`[gate] 没有 ${REL}（先执行 e2e/af/report.mjs）`);
  process.exit(2);
}
const before = load(beforeArg, true).tests ?? {};
const after = load(afterArg, false).tests ?? {};

const regressions = [];
const newlyPassing = [];
for (const [key, b] of Object.entries(before)) {
  const a = after[key] ?? b;
  if (b.verdict === 'pass' && a.verdict !== 'pass') regressions.push(`${b.id} ${b.title}（${b.project}）：pass → ${a.verdict}${a.note ? ` — ${a.note}` : ''}`);
}
for (const [key, a] of Object.entries(after)) {
  const b = before[key];
  if (a.verdict === 'pass' && b?.verdict !== 'pass') newlyPassing.push(`${a.id} ${a.title}（${a.project}）`);
}

for (const line of regressions) console.error(`[gate] 回退 ❌ ${line}`);
for (const line of newlyPassing) console.log(`[gate] 新通过 ✅ ${line}`);
const passCount = Object.values(after).filter(t => t.verdict === 'pass').length;
if (regressions.length > 0) {
  console.error(`[gate] 失败：${regressions.length} 个已通过用例回退（当前通过 ${passCount}）`);
  process.exit(1);
}
console.log(`[gate] 通过：无回退，新通过 ${newlyPassing.length}，当前通过 ${passCount}`);
