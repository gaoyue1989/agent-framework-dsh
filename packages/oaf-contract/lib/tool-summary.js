/**
 * 工具调用 / 工具结果的「人可读摘要」（AF ToolSummaryGenerator 的逐条对位，纯函数）：
 * SSE 的 tool_call_summary / tool_result_preview 合成帧用——按工具名提取最关键的一个参数。
 * 工具名口径：AF 的 friendlyName——MCP 工具取 `mcp__{server}__{tool}` 的末段，内置工具原样。
 *
 * @module tool-summary
 */

/** 摘要单行最大字符数（超出以 … 结尾）；命令 / 路径类参数的缩略上限。 */
export const MAX_SUMMARY = 120;
export const MAX_ARG = 160;

const str = (s) => (s == null ? '' : String(s));

function truncate(s, max) {
  if (s == null) return '?';
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}

/** 摘要按单行展示：内部换行 / 连续空白压缩为一个空格。 */
const collapse = (s) => str(s).replaceAll(/\s+/g, ' ').trim();

/** 工作区绝对路径对用户无意义，去掉前缀；过长的中间目录折叠为 …/末两级。 */
function displayPath(p) {
  let out = str(p).replaceAll('\\', '/');
  if (!out.trim()) return '?';
  if (out.startsWith('/workspace/')) out = out.slice('/workspace/'.length);
  else if (out.startsWith('/')) out = out.slice(1);
  if (out.length <= 60) return out;
  const parts = out.split('/');
  return `…/${parts.length >= 2 ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}` : parts[parts.length - 1]}`;
}

/** 解析参数 JSON（非对象/解析失败 → 空对象）；值为标量或紧凑 JSON 字符串。 */
function parse(json) {
  if (json == null || String(json).trim() === '') return {};
  try {
    const node = JSON.parse(json);
    if (!node || typeof node !== 'object' || Array.isArray(node)) return {};
    return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, v == null ? null : (typeof v === 'object' ? JSON.stringify(v) : String(v))]));
  } catch {
    return {};
  }
}

function first(fields, ...keys) {
  for (const k of keys) if (fields[k] != null) return String(fields[k]);
  return null;
}

function firstNonBlank(fields, fallback, ...keys) {
  for (const k of keys) {
    const v = fields[k];
    if (v != null && String(v).trim() !== '') return String(v);
  }
  return fallback;
}

/** 第一个短标量值：未识别工具的兜底（跳过超长 body/content，避免刷屏）；取最短者。 */
function firstScalar(fields) {
  let best = null;
  for (const v of Object.values(fields)) {
    if (v == null) continue;
    const s = String(v);
    if (s.trim() === '') continue;
    if (s.length <= MAX_ARG && (best == null || s.length < best.length)) best = s;
  }
  return best;
}

function fileWithLines(fields) {
  const p = displayPath(first(fields, 'path'));
  const content = str(first(fields, 'content'));
  if (content === '') return p;
  // Java `lines().count()` 不为结尾换行多出一行，AF 随后对结尾换行再减一（"a\n" 算 1 行、"a\n b\n" 算 1 行），按原样复刻
  const trailing = content.endsWith('\n') ? 1 : 0;
  const lines = Math.max(content.replaceAll('\r\n', '\n').split('\n').length - trailing * 2, 1);
  return `${p} ${lines}行`;
}

/** 未识别工具：工具名 + 首个短标量参数。 */
function fallback(toolName, fields) {
  const hint = firstScalar(fields);
  if (hint == null || hint.trim() === '') return friendlyName(toolName);
  return `${friendlyName(toolName)} ${truncate(hint, MAX_ARG)}`;
}

/** MCP 工具展示名取末段；内置工具原样。 */
export function friendlyName(toolName) {
  const name = str(toolName);
  const idx = name.lastIndexOf('__');
  return idx >= 0 ? name.slice(idx + 2) : name;
}

/**
 * 工具调用摘要（AF ToolSummaryGenerator.callSummary）。
 * @param {string} toolName 工具注册名（帧面全名）
 * @param {string} argsJson 已拼接完成的完整参数 JSON 串
 */
export function callSummary(toolName, argsJson) {
  if (toolName == null || String(toolName).trim() === '') return '调用工具';
  const fields = parse(argsJson);
  const name = friendlyName(toolName);
  let summary;
  switch (name) {
    case 'read_file': summary = `读取 ${displayPath(first(fields, 'path'))}`; break;
    case 'write_file': summary = `创建 ${fileWithLines(fields)}`; break;
    case 'edit_file': summary = `编辑 ${displayPath(first(fields, 'path'))}`; break;
    case 'list_files': summary = `列出目录 ${displayPath(first(fields, 'path'))}`; break;
    case 'glob_files': summary = `搜索文件 ${firstNonBlank(fields, '?', 'pattern')}`; break;
    case 'grep_files': summary = `搜索内容 ${firstNonBlank(fields, '?', 'pattern')}`; break;
    case 'execute': summary = `执行 ${truncate(str(first(fields, 'command')), MAX_ARG)}`; break;
    case 'load_skill_through_path': summary = `加载技能 ${firstNonBlank(fields, '?', 'skillId')}`; break;
    case 'memory_search': summary = `回忆 ${truncate(str(firstNonBlank(fields, '', 'query')), MAX_ARG)}`; break;
    case 'memory_save': summary = `记住 ${truncate(str(firstNonBlank(fields, '', 'content', 'text')), MAX_ARG)}`; break;
    case 'memory_get': summary = `读取记忆 ${displayPath(first(fields, 'path'))}`; break;
    case 'present_file': summary = `交付文件 ${displayPath(first(fields, 'file_path', 'path'))}`; break;
    case 'present_files': summary = '批量交付文件'; break;
    case 'session_search': summary = `检索会话 ${truncate(str(firstNonBlank(fields, '', 'query')), MAX_ARG)}`; break;
    case 'agent_spawn': {
      const agent = str(first(fields, 'agent_id', 'agent_key', 'agent'));
      const task = str(first(fields, 'task'));
      summary = agent.trim() !== '' ? `远程委派 ${agent}：${truncate(task, MAX_ARG)}` : `启动子 Agent ${truncate(task, MAX_ARG)}`;
      break;
    }
    case 'task_list': summary = '查看异步任务'; break;
    case 'task_output': summary = '读取任务输出'; break;
    case 'task_cancel': summary = '取消任务'; break;
    case 'wait_async_results': summary = '等待异步结果'; break;
    case 'plan_enter': summary = '进入计划模式'; break;
    case 'plan_write': summary = '编写计划'; break;
    case 'plan_exit': summary = '退出计划模式'; break;
    default: summary = null; // 未识别：退回工具名 + 首个有意义参数（echo / 自定义与 MCP 工具都走这里）
  }
  if (summary == null) summary = fallback(toolName, fields);
  return truncate(collapse(summary), MAX_SUMMARY);
}

/** 恢复执行段（HITL confirm 后）的兜底调用摘要：SDK 恢复流不再重发参数事件，固定「执行 工具名」。 */
export function resumedCallSummary(toolName) {
  if (toolName == null || String(toolName).trim() === '') return '调用工具';
  return truncate(`执行 ${friendlyName(toolName)}`, MAX_SUMMARY);
}

/** 首个非空行（跳过结果里常见的前导空行 / 分隔线）。 */
function firstMeaningfulLine(text) {
  for (const line of str(text).replaceAll('\r\n', '\n').split('\n')) {
    if (line.trim() !== '') return line.trim();
  }
  return null;
}

function stateLabel(state) {
  switch (String(state).toUpperCase()) {
    case 'ERROR': return '执行失败';
    case 'INTERRUPTED': return '已中断';
    case 'DENIED': return '已被拒绝';
    case 'RUNNING': return '执行中';
    default: return state;
  }
}

/**
 * 工具结果预览（AF ToolSummaryGenerator.resultPreview）：非 SUCCESS 时优先展示终态；否则取结果首个非空行。
 * @returns {string|null} 无有效内容时 null（调用方据此跳过发帧）
 */
export function resultPreview(toolName, resultText, state) {
  if (state != null && String(state).trim() !== '' && state.toUpperCase() !== 'SUCCESS') return `❌ ${stateLabel(state)}`;
  if (resultText == null || String(resultText).trim() === '') return null;
  const line = firstMeaningfulLine(resultText);
  return line == null ? null : truncate(collapse(line), MAX_SUMMARY);
}
