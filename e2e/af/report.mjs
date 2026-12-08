#!/usr/bin/env node
/**
 * 验收矩阵：把 e2e/af/.report/ 下的 Playwright JSON 报告合并进 parity-matrix.json，并生成 PARITY.md。
 *
 * 合并语义：以 (project, 用例标题) 为键 upsert——全组运行会覆盖该 project 的全部用例；
 * 带 --grep 的焦点运行只更新命中的用例，其余沿用上一次全组运行的结果。
 * 分类优先级：N/A（not-applicable.json，直连 AF 内部表）> 上游 skip/fixme > 实跑状态。
 *
 * 用法：node e2e/af/report.mjs [--list <project>]   # --list 只打印该 project 的用例 ID 与标题
 */
import { readFileSync, readdirSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPORT_DIR = join(HERE, '.report');
const MATRIX = join(HERE, 'parity-matrix.json');
const MD = join(HERE, 'PARITY.md');
const listOnly = process.argv.includes('--list');
const listProject = process.argv[process.argv.indexOf('--list') + 1];

const notApplicable = existsSync(join(HERE, 'not-applicable.json'))
  ? JSON.parse(readFileSync(join(HERE, 'not-applicable.json'), 'utf8')) : {};

const testIdOf = title => /^([A-Za-z][A-Za-z0-9-]{0,11})(?=\s)/.exec(title)?.[1] ?? '—';

function flatten(suites, parents, out) {
  for (const s of suites ?? []) {
    const titles = [...parents, s.title];
    for (const spec of s.specs ?? []) {
      const test = spec.tests?.[0];
      if (!test) continue;
      const result = test.results?.[test.results.length - 1] ?? {};
      out.push({
        project: test.projectName ?? '',
        title: spec.title,
        path: titles.filter(Boolean).join(' › '),
        id: testIdOf(spec.title),
        status: result.status ?? test.status ?? 'unknown',
        expected: test.expectedStatus ?? 'passed',
        annotations: test.annotations ?? [],
        duration: result.duration ?? 0,
        error: result.errors?.[0]?.message?.split('\n')[0] ?? '',
      });
    }
    flatten(s.suites, titles, out);
  }
}

if (listOnly) {
  const matrix = existsSync(MATRIX) ? JSON.parse(readFileSync(MATRIX, 'utf8')) : { tests: {} };
  for (const t of Object.values(matrix.tests)) {
    if (listProject && !listProject.includes(t.project)) continue;
    console.log(`${t.id}\t${t.project}\t${t.title}`);
  }
  process.exit(0);
}

// 未在报告里出现过的用例也要能列出：直接扫钉版 spec 的 test(...) 标题，得到该 project 的用例全集
function knownSpecs() {
  const suite = join(HERE, '..', '..', '.af-e2e', 'agent-framework', 'e2e');
  const config = join(suite, 'playwright.config.ts');
  if (!existsSync(config)) return [];
  const src = readFileSync(config, 'utf8');
  const projectOf = {};
  // playwright.config.ts 里每个 project 形如：{ name: 'api-core', testMatch: /tests\/api-core\.spec\.ts/, … }
  for (const m of src.matchAll(/name:\s*'([^']+)',\s*testMatch:\s*\/tests\\\/([^/\\]+)\\\.spec\\\.ts\//g)) projectOf[`${m[2]}.spec.ts`] = m[1];
  const testsDir = join(suite, 'tests');
  if (!existsSync(testsDir)) return [];
  const out = [];
  for (const file of readdirSync(testsDir).filter(f => f.endsWith('.spec.ts')).sort()) {
    const text = readFileSync(join(testsDir, file), 'utf8');
    for (const m of text.matchAll(/^\s*test(?:\.(?:fixme|skip|only))?\(\s*(['"`])(.+?)\1/gm)) {
      out.push({ project: projectOf[file] ?? '', title: m[2], file, fixme: /^test\.(fixme|skip)/.test(m[0]) });
    }
  }
  return out;
}

if (!existsSync(REPORT_DIR) || readdirSync(REPORT_DIR).length === 0) {
  console.error('[report] 没有报告（先执行 e2e/af/run.sh 或 down.sh）');
  process.exit(1);
}

const matrix = existsSync(MATRIX) ? JSON.parse(readFileSync(MATRIX, 'utf8')) : { tests: {} };
const key = t => `${t.project}::${t.title}`;
const runs = [];
for (const file of readdirSync(REPORT_DIR).filter(f => f.endsWith('.json')).sort((a, b) => statSync(join(REPORT_DIR, a)).mtimeMs - statSync(join(REPORT_DIR, b)).mtimeMs)) {
  let report;
  try { report = JSON.parse(readFileSync(join(REPORT_DIR, file), 'utf8')); } catch { continue; }
  const tests = [];
  flatten(report.suites, [], tests);
  const focus = file.includes('.focus-');
  const runAt = statSync(join(REPORT_DIR, file)).mtimeMs;
  for (const t of tests) {
    const k = key(t);
    const prev = matrix.tests[k];
    if (prev && prev._runAt > runAt) continue; // 已有更新的运行结果，旧报告不回退
    matrix.tests[k] = {
      ...t,
      id: t.id === '—' && prev?.id ? prev.id : t.id,
      _runAt: runAt,
      _fullRun: !focus,
      _report: relative(HERE, join(REPORT_DIR, file)),
    };
  }
  runs.push({ file, focus, count: tests.length, projects: [...new Set(tests.map(t => t.project))] });
}

// 用例全集补全：钉版 spec 里有、但从未跑过的用例（状态 not-run），保证矩阵规模与上游一致
for (const spec of knownSpecs()) {
  const k = `${spec.project}::${spec.title}`;
  if (!matrix.tests[k]) {
    matrix.tests[k] = {
      project: spec.project, title: spec.title, path: spec.file, id: testIdOf(spec.title),
      status: 'not-run', expected: spec.fixme ? 'skipped' : 'passed', annotations: [], duration: 0, error: '',
      _runAt: 0, _fullRun: false, _report: '',
    };
  }
}

const rows = Object.values(matrix.tests).sort((a, b) => a.project.localeCompare(b.project) || a.title.localeCompare(b.title, 'en'));
for (const t of rows) {
  const skipUpstream = t.expected === 'skipped' || t.annotations.some(a => a.type === 'skip' || a.type === 'fixme');
  const na = t.id in notApplicable ? notApplicable[t.id] : '';
  if (na) t.verdict = 'n/a';
  else if (skipUpstream) t.verdict = 'skip';
  else if (t.status === 'passed') t.verdict = 'pass';
  else if (t.status === 'not-run') t.verdict = 'not-run';
  else if (t.status === 'skipped') t.verdict = 'skip-runtime';
  else t.verdict = 'fail';
  t.note = na || (skipUpstream ? '上游 skip/fixme' : t.error);
}
matrix.generatedAt = new Date().toISOString();
matrix.baseline = readFileSync(join(HERE, 'AF_BASELINE'), 'utf8').trim();
writeFileSync(MATRIX, JSON.stringify(matrix, null, 2) + '\n');

const projects = [...new Set(rows.map(t => t.project))];
const count = v => rows.filter(t => t.verdict === v).length;
const ICON = { pass: '✅', fail: '❌', 'n/a': '🚫', skip: '⏭️', 'skip-runtime': '⏭️', 'not-run': '⬜' };
const esc = s => String(s ?? '').replaceAll('|', '\\|');
const total = rows.length;
const gate = rows.filter(t => t.verdict !== 'n/a' && t.verdict !== 'skip');
const lines = [];
lines.push('# AF e2e 验收矩阵（dsh 运行时）');
lines.push('');
lines.push(`> 由 \`e2e/af/report.mjs\` 生成，勿手改。上游基线 \`${matrix.baseline.slice(0, 8)}\`（\`e2e/af/AF_BASELINE\`），生成于 ${matrix.generatedAt}。`);
lines.push(`> 口径：上游 e2e 原样运行（spec 零改动，仅 \`scripts/\` 换 dsh 版）；🚫 = 直连 AF 内部表，按「存储层仅接口级兼容」单列。`);
lines.push('');
lines.push(`**合计 ${total} 例：✅ ${count('pass')}　❌ ${count('fail')}　🚫 ${count('n/a')}　⏭️ ${count('skip') + count('skip-runtime')}　⬜ ${count('not-run')}**`);
lines.push('');
lines.push(`门禁口径（扣除 🚫 与上游 ⏭️）：**${gate.filter(t => t.verdict === 'pass').length} / ${gate.length} 通过**`);
lines.push('');
for (const project of projects) {
  const pr = rows.filter(t => t.project === project);
  lines.push(`## ${project}（✅ ${pr.filter(t => t.verdict === 'pass').length} / ❌ ${pr.filter(t => t.verdict === 'fail').length} / 🚫 ${pr.filter(t => t.verdict === 'n/a').length} / ⏭️ ${pr.filter(t => t.verdict.startsWith('skip')).length} / ⬜ ${pr.filter(t => t.verdict === 'not-run').length}，共 ${pr.length}）`);
  lines.push('');
  lines.push('| ID | 用例 | 结果 | 说明 |');
  lines.push('|---|---|---|---|');
  for (const t of pr) {
    lines.push(`| ${t.id} | ${esc(t.title)} | ${ICON[t.verdict]} | ${esc(t.note).slice(0, 160)} |`);
  }
  lines.push('');
}
writeFileSync(MD, lines.join('\n'));
console.log(`[report] 合并 ${runs.length} 份报告 → ${relative(process.cwd(), MD)}：✅ ${count('pass')} / ❌ ${count('fail')} / 🚫 ${count('n/a')} / ⏭️ ${count('skip') + count('skip-runtime')} / ⬜ ${count('not-run')}（共 ${total}）`);
