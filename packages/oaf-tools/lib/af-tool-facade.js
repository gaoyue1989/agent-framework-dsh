/**
 * AF 命名工具门面：AF 发给模型的工具（SDK 内置 + 包自定义工具）在 dsh 注册表按**同名**登记，描述与
 * 参数 schema 取线上目录（@oaf/oaf-contract/af-tool-catalog），结果文本取 AF 实录——模型侧看到的名字、
 * schema、回喂文本与 AF 一致；dsh 自己的原生工具（bash/read/write/…）不再直接暴露给模型
 * （oaf-server 的 wire 门面负责投影可见集）。
 *
 * - 文件类（read/write/edit/list/glob/grep）：直接按 AF 语义实现（af-file-tools.js，工作区相对路径）；
 * - 自定义工具（echo / get_current_time / present_*）：AF BusinessTools / FileTools 同款文案；
 * - 记忆类：用户级记忆目录（同用户跨会话共享）的 MEMORY.md + memory/*.md（memory-tools.js，SDK Memory*Tool 对位）；
 * - 会话/计划/技能/异步类：先保证「模型可见 + 可调用 + 不报未知工具」，语义在后续阶段补齐；
 * - 网络类（web_fetch / web_search）与 dsh 原生工具重名：全局层不能重复注册，按 agent 作用域登记
 *   （scoped 工具遮蔽同名全局工具，dsh-tools 的文档化接缝），由 oaf-server 在挂载 agent 时注册。
 *
 * @module af-tool-facade
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { AF_TOOL_SCHEMAS } from '@oaf/oaf-contract/af-tool-catalog';
import { jsonSchemaToParamSpec } from '@oaf/oaf-contract/json-schema';
import * as fileTools from './af-file-tools.js';
import { memoryGet, memorySave, memorySearch } from './memory-tools.js';

const quoted = (text) => JSON.stringify(text);
const TEXT_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: { text: { type: 'string', required: true } },
};

/** 门面里按 agent 作用域登记的工具（与 dsh 原生重名的那几个）。 */
export const AF_SCOPED_TOOL_NAMES = Object.freeze(['web_fetch', 'web_search']);

/**
 * Java `LocalDateTime.now(zone).format(ISO_LOCAL_DATE_TIME)` 的等价格式：秒为零且无小数时省略秒，
 * 小数按 3/6/9 位输出（纳秒按 3 位一组，取能表示非零部分的最短一组）。
 * @param {number} ms epoch 毫秒
 * @param {number} subMsNanos 毫秒以下的纳秒（0–999999）
 */
export function formatIsoLocalDateTime(ms, subMsNanos, timeZone) {
  let parts;
  try {
    parts = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(new Date(ms));
  } catch (err) {
    throw new Error(`Invalid ID for region-based ZoneId, invalid format: ${timeZone}`);
  }
  const get = (type) => parts.find((p) => p.type === type)?.value ?? '';
  const nanos = (ms % 1000) * 1e6 + Math.max(0, Math.min(999_999, subMsNanos | 0));
  let fraction = '';
  if (nanos > 0) {
    if (nanos % 1e6 === 0) fraction = `.${String(nanos / 1e6).padStart(3, '0')}`;
    else if (nanos % 1000 === 0) fraction = `.${String(nanos / 1000).padStart(6, '0')}`;
    else fraction = `.${String(nanos).padStart(9, '0')}`;
  }
  const seconds = Number(get('second'));
  const time = seconds === 0 && nanos === 0 ? `${get('hour')}:${get('minute')}` : `${get('hour')}:${get('minute')}:${get('second')}`;
  return `${get('year')}-${get('month')}-${get('day')}T${time}${fraction}`;
}

/** 按 AF 目录定义一个「文本结果」工具：run 返回 {text} 或 {text, error}（error → 抛出，dsh 物化成 Error: …）。 */
function textTool(name, run) {
  const schema = AF_TOOL_SCHEMAS[name];
  if (!schema) throw new Error(`af-tool-facade: AF 工具目录缺 ${name}`);
  return defineTool({
    name,
    description: schema.description,
    parameters: jsonSchemaToParamSpec(schema.parameters),
    output: {
      schema: TEXT_OUTPUT,
      render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
    },
    execute: async (args, exec) => {
      const out = (await run(args ?? {}, exec)) ?? {};
      if (out.error) throw new Error(String(out.text).replace(/^Error: /, ''));
      return { text: String(out.text ?? '') };
    },
  });
}

const workspaceOf = (exec) => String(exec?.agent?.session?.header?.cwd ?? process.cwd());

// ── HTML → 文本（web_fetch 的「truncated text preview」）──────────────────────────

const htmlToText = (html) => html
  .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<!--[\s\S]*?-->/gi, '')
  .replace(/<(?:br|\/p|\/div|\/h[1-6]|\/li|\/tr)\b[^>]*>/gi, '\n')
  .replace(/<[^>]+>/g, '')
  .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&')
  .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

async function webFetch({ url, max_chars: maxChars }) {
  const target = String(url ?? '').trim();
  if (!/^https?:\/\//i.test(target)) return { text: `Error: url must be an http(s) URL: ${target}`, error: true };
  let res;
  try {
    res = await fetch(target, { signal: AbortSignal.timeout(30_000), headers: { accept: 'text/html,application/json,text/plain,*/*' } });
  } catch (err) {
    return { text: `Error: fetch failed: ${err?.message ?? err}`, error: true };
  }
  if (!res.ok) return { text: `Error: HTTP ${res.status} ${res.statusText}`.trim(), error: true };
  const body = await res.text();
  const contentType = res.headers.get('content-type') ?? '';
  const text = /html/i.test(contentType) ? htmlToText(body) : body;
  const limit = maxChars == null ? text.length : Math.max(0, Number(maxChars) || 0);
  return { text: quoted(text.slice(0, limit)) };
}

/** Tavily 搜索（AF WebTool 的后端；未配置 key 时与 AF 同样不可用）。 */
async function webSearch({ query, max_results: maxResults }) {
  const q = String(query ?? '').trim();
  const key = process.env.TAVILY_API_KEY;
  if (!key) return { text: 'Error: web_search requires TAVILY_API_KEY', error: true };
  const res = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ query: q, max_results: Math.max(1, Math.min(20, Number(maxResults) || 5)) }),
    signal: AbortSignal.timeout(30_000),
  }).catch((err) => {
    throw new Error(`search failed: ${err?.message ?? err}`);
  });
  if (!res.ok) return { text: `Error: HTTP ${res.status} ${res.statusText}`.trim(), error: true };
  const data = await res.json();
  const lines = (data.results ?? []).map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${String(r.content ?? '').trim()}`);
  return { text: quoted(lines.join('\n\n')) };
}

/** 扩展名 → MIME（沿用 present_* 的既有口径）。 */
const MIME = {
  txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json', log: 'text/plain',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
  pdf: 'application/pdf', html: 'text/html', htm: 'text/html', xml: 'application/xml', yaml: 'text/yaml', yml: 'text/yaml',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  zip: 'application/zip',
};
export const mimeOf = (fileName) => MIME[String(fileName).split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream';

/**
 * 生成 AF 工具门面的全部定义。
 * @param {object} p
 * @param {(p: object) => Promise<object>} p.presentAsset 交付物登记（file_asset 落库 + file-ready 事件）
 * @param {string} p.sessionIdOf (exec) => 会话 id
 * @param {string} p.userIdOf (exec) => 用户 id
 * @param {string} [p.skillsRoot] 包内技能目录（{configDir}/skills）
 * @param {(exec: object) => string} [p.memoryDirOf] (exec) => 用户级记忆目录（缺省退回会话工作区）
 * @param {object} [p.hooks] 会话/计划/技能/异步类的后续阶段实现（缺省为占位）
 */
export function createAfToolFacade({ presentAsset, sessionIdOf, userIdOf, skillsRoot, memoryDirOf, hooks = {} }) {
  const memoryDir = (exec) => (memoryDirOf ? memoryDirOf(exec) : workspaceOf(exec));
  const scoped = [];
  const global = [
    textTool('echo', ({ text }) => ({ text: quoted(`echo: ${text}`) })),
    textTool('get_current_time', ({ timezone }) => {
      const tz = String(timezone ?? '');
      if (!tz) return { text: 'Error: timezone is required', error: true };
      const now = Date.now();
      return { text: quoted(formatIsoLocalDateTime(now, Number(process.hrtime.bigint() % 1000000n), tz)) };
    }),

    // ── 文件系统（SDK FilesystemTool）──
    textTool('read_file', (args, exec) => fileTools.readFile(fileTools.localFs, workspaceOf(exec), args)),
    textTool('write_file', (args, exec) => fileTools.writeFile(fileTools.localFs, workspaceOf(exec), args)),
    textTool('edit_file', (args, exec) => fileTools.editFile(fileTools.localFs, workspaceOf(exec), args)),
    textTool('list_files', (args, exec) => fileTools.listFiles(fileTools.localFs, workspaceOf(exec), args)),
    textTool('glob_files', (args, exec) => fileTools.globFiles(fileTools.localFs, workspaceOf(exec), args)),
    textTool('grep_files', (args, exec) => fileTools.grepFiles(fileTools.localFs, workspaceOf(exec), args)),

    // ── 文件记忆 ──
    textTool('memory_search', (args, exec) => memorySearch(memoryDir(exec), args)),
    textTool('memory_get', (args, exec) => memoryGet(memoryDir(exec), args)),
    textTool('memory_save', (args, exec) => memorySave(memoryDir(exec), args)),

    // ── 技能加载：按 skillId 定位包内技能目录，读取其下相对路径的资源 ──
    textTool('load_skill_through_path', async ({ skillId, path: resource }) => {
      const id = String(skillId ?? '').trim();
      const rel = String(resource ?? '').trim();
      if (!id || !rel) return { text: 'Error: skillId and path are required', error: true };
      if (rel === '.' || rel.startsWith('./') || path.isAbsolute(rel) || rel.split('/').includes('..')) {
        return { text: `Error: invalid path "${rel}": use a path relative to the skill root`, error: true };
      }
      // skillId 形如 {name}_{source}（demo-skill_oaf-package）：按目录名精确或前缀匹配，取最长者
      const root = skillsRoot && existsSync(skillsRoot) ? skillsRoot : null;
      const dir = root && readdirSync(root)
        .filter((name) => statSync(path.join(root, name)).isDirectory() && (id === name || id.startsWith(`${name}_`)))
        .sort((a, b) => b.length - a.length)[0];
      if (!dir) return { text: `Error: skill not found: ${id}`, error: true };
      const file = path.resolve(root, dir, rel);
      if (!file.startsWith(path.resolve(root, dir) + path.sep) || !existsSync(file) || !statSync(file).isFile()) {
        return { text: `Error: resource not found in skill ${id}: ${rel}`, error: true };
      }
      return { text: quoted(readFileSync(file, 'utf8')) };
    }),

    // ── 交付物 ──
    textTool('present_file', async ({ file_path: filePath, file_content_base64: inline }, exec) => {
      const workspace = workspaceOf(exec);
      const raw = String(filePath ?? '');
      let bytes;
      let abs;
      // 沙箱档路径（/workspace 前缀）不按本地工作区解析（AF norm 语义：剥前缀 + 拒 ..）
      let sandboxPath = null;
      try {
        abs = fileTools.resolveInWorkspace(workspace, raw);
      } catch (err) {
        if (hooks.sandboxReadOf != null) sandboxPath = raw;
        else return { text: `Error: ${err.message}`, error: true };
      }
      if (inline) bytes = Buffer.from(String(inline), 'base64');
      else if (sandboxPath == null && abs != null && existsSync(abs) && statSync(abs).isFile()) {
        bytes = readFileSync(abs);
      } else {
        // 沙箱档（本地缺失或 /workspace 前缀）：hook 决策——AF 文案错误 / Buffer 回灌本地工作区
        const sb = hooks.sandboxReadOf ? await hooks.sandboxReadOf(sessionIdOf(exec), sandboxPath ?? raw) : null;
        if (sb == null) return { text: `Error: file not found: ${raw}`, error: true };
        if (typeof sb === 'object' && !Buffer.isBuffer(sb) && sb.error) return { text: `Error: ${sb.error}`, error: true };
        if (!Buffer.isBuffer(sb)) return { text: `Error: file not found: ${raw}`, error: true };
        // 回灌落点：剥 /workspace 前缀后的相对段（拒 .. 逃逸——与沙箱 fs 同口径）
        const rel = (sandboxPath ?? raw).replace(/^\/workspace\/?/, '');
        const segs = String(rel).split('/').filter((seg) => seg !== '' && seg !== '.');
        if (segs.length === 0 || segs.some((seg) => seg === '..')) return { text: `Error: file not found: ${raw}`, error: true };
        abs = path.join(workspace, ...segs);
        mkdirSync(path.dirname(abs), { recursive: true });
        writeFileSync(abs, sb);
        bytes = readFileSync(abs);
      }
      const fileName = path.basename(abs);
      const asset = await presentAsset({
        sessionId: sessionIdOf(exec), userId: userIdOf(exec), fileName, mimeType: mimeOf(fileName), size: bytes.length, sourcePath: abs,
      });
      return { text: JSON.stringify(asset) };
    }),
    textTool('present_files', async ({ file_paths: filePaths }, exec) => {
      const workspace = workspaceOf(exec);
      const files = [];
      const errors = [];
      for (const raw of (Array.isArray(filePaths) ? filePaths : []).slice(0, 20)) {
        try {
          const abs = fileTools.resolveInWorkspace(workspace, String(raw));
          if (!existsSync(abs) || !statSync(abs).isFile()) {
            errors.push({ file_path: raw, error: 'file not found' });
            continue;
          }
          const fileName = path.basename(abs);
          files.push(await presentAsset({
            sessionId: sessionIdOf(exec), userId: userIdOf(exec), fileName, mimeType: mimeOf(fileName),
            size: statSync(abs).size, sourcePath: abs,
          }));
        } catch (err) {
          errors.push({ file_path: raw, error: err?.message ?? String(err) });
        }
      }
      return { text: JSON.stringify({ files, errors }) };
    }),
    textTool('present_url', async ({ file_name: fileName, url, mime_type: mimeType, size }, exec) => {
      const target = String(url ?? '').trim();
      const prefixes = (process.env.FILE_EXTERNAL_URL_PREFIXES ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      if (!prefixes.length) return { text: 'Error: present_url unavailable: no external URL prefixes configured (FILE_EXTERNAL_URL_PREFIXES)', error: true };
      if (!/^https?:\/\//.test(target)) return { text: `Error: url must be http(s): ${target}`, error: true };
      if (!prefixes.some((p) => target === p || target.startsWith(`${p}/`))) return { text: `Error: url not in configured external prefixes: ${target}`, error: true };
      const asset = await presentAsset({
        sessionId: sessionIdOf(exec), userId: userIdOf(exec), fileName: String(fileName ?? 'download'),
        mimeType: String(mimeType ?? 'application/octet-stream'), size: Number(size ?? 0), externalUrl: target,
      });
      return { text: JSON.stringify(asset) };
    }),

    // ── 会话（SDK SessionSearchTool）：后续阶段接会话数据面 ──
    textTool('session_list', async (_args, exec) => ({ text: quoted(await (hooks.sessionList ?? (async () => '[]'))(exec)) })),
    textTool('session_history', async (args, exec) => ({ text: quoted(await (hooks.sessionHistory ?? (async () => '[]'))(exec, args)) })),
    textTool('session_search', async (args, exec) => ({ text: quoted(await (hooks.sessionSearch ?? (async () => '[]'))(exec, args)) })),

    // ── 计划模式（SDK PlanModeTools）：计划正文按会话留在内存；plan_exit 的审批挂起属后续阶段 ──
    textTool('plan_enter', async (_args, exec) => {
      (hooks.planEnter ?? (() => {}))(exec);
      return { text: quoted('Entered PLAN mode. Investigate with read-only tools, record your plan with plan_write, then call plan_exit to request approval.') };
    }),
    textTool('plan_write', async ({ content }, exec) => {
      (hooks.planWrite ?? (() => {}))(exec, String(content ?? ''));
      return { text: quoted('Plan recorded.') };
    }),
    textTool('plan_exit', async ({ summary }, exec) => {
      (hooks.planExit ?? (() => {}))(exec, String(summary ?? ''));
      return { text: quoted('Plan submitted for approval.') };
    }),

    // ── 技能创作（SDK SkillManageTool / ProposeSkillTool）：后续阶段接技能体系 ──
    textTool('skill_manage', async (args, exec) => ({ text: quoted(await (hooks.skillManage ?? (async () => ({ error: 'skill_manage is not available yet' })))(exec, args)) })),
    textTool('propose_skill', async (args, exec) => ({ text: quoted(await (hooks.proposeSkill ?? (async () => ({ error: 'propose_skill is not available yet' })))(exec, args)) })),

    // ── 异步任务：核心形态没有后台任务 ──
    textTool('wait_async_results', async () => ({ text: quoted('No async tasks are pending.') })),
  ];
  scoped.push(textTool('web_fetch', webFetch), textTool('web_search', webSearch));
  return { global, scoped };
}

