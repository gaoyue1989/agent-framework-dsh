#!/usr/bin/env node
/**
 * oaf-loader ask-deny 拦截的确定性 e2e：
 * 假 MCP server（SDK StreamableHTTP）暴露 delete_service（OAF ask 工具）→ 自制回放夹具
 * 让模型发起 tool_call → ask 段以 permission_ask 挂起 → /confirm-stream 拒绝 →
 * 断言恢复段 TOOL_RESULT_END 为 DENIED，且工具体从未执行（假 server 无调用输出）。
 *
 * 契约口径 = AF 钉版基线（上游 e2e H1/H3 同款断言）：帧面工具名恒为注册全名
 * `mcp__{server}__{tool}`，只有摘要文案用裸名；会话归属校验只认 X-User-Id 头。
 *
 * 环境前置同 e2e/smoke.mjs：MySQL（CHECKPOINT_JDBC_URL）+ Redis（AGENT_REDIS_URL）。
 */
import { execSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = '/tmp/oaf-ask-deny-test';
const MCP_PORT = 18095;
const MOCK_PORT = 18096;
const RT_PORT = 18102;
const TOOL = 'mcp__platform-publisher__delete_service';

// 1. 假 MCP server（SDK 经 dsh-mcp-client 依赖链解析，绕过 pnpm 严格隔离）
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
const mcpClientPkg = execSync(
  `node -p "require.resolve('@deepseek-ai/dsh-mcp-client/package.json', { paths: ['${ROOT}/packages/oaf-loader'] })"`,
).toString().trim();
writeFileSync(path.join(TMP, 'fake-mcp.mjs'), `
// 最小 MCP streamable-http server（JSON-RPC POST：initialize/notifications/tools.list/tools.call）
import http from 'node:http';
let calls = 0;
const TOOL_INPUT = {
  type: 'object',
  properties: { serviceId: { type: 'string' }, confirm_k8s_name: { type: 'string' } },
  required: ['serviceId'],
};
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', async () => {
    let msg;
    try { msg = JSON.parse(body); } catch { res.writeHead(400); res.end(); return; }
    const { id, method, params } = msg;
    const reply = (result) => {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Mcp-Session-Id': 'fake-session-1',
        'MCP-Protocol-Version': '2025-06-18',
      });
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    };
    switch (method) {
      case 'initialize':
        reply({
          protocolVersion: params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'platform-publisher', version: '1.0.0' },
        });
        break;
      case 'notifications/initialized':
      case 'notifications/cancelled':
        res.writeHead(202); res.end();
        break;
      case 'tools/list':
        reply({ tools: [
          { name: 'delete_service', description: '删除服务（ask 工具）', inputSchema: TOOL_INPUT },
          { name: 'list_services', description: '列出服务', inputSchema: { type: 'object', properties: {} } },
        ] });
        break;
      case 'tools/call': {
        calls += 1;
        console.log('[fake-mcp] tools/call', params?.name, 'calls=', calls);
        reply({ content: [{ type: 'text', text: 'DELETED' }] });
        break;
      }
      default:
        if (id === undefined) { res.writeHead(202); res.end(); break; }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found: ' + method } }));
    }
  });
});
server.listen(${MCP_PORT}, '127.0.0.1');
setInterval(() => {}, 1 << 30);
process.on('SIGTERM', () => process.exit(0));
`);

// 2. 自建 OAF 包 fixture（自包含，无跨仓依赖）：最小 AGENTS.md + ask 权限 + MCP 指向假 server
const pkgDir = path.join(TMP, 'oaf-package');
mkdirSync(path.join(pkgDir, 'mcp-configs', 'platform'), { recursive: true });
writeFileSync(path.join(pkgDir, 'AGENTS.md'), `---
name: "Ask Deny Test Agent"
version: "1.0.0"
slug: "test/ask-deny"
description: "ask-deny 确定性验证用"
---

# 测试助手

收到指令时直接调用对应工具完成操作并简洁回复。
`);
writeFileSync(path.join(pkgDir, 'mcp-configs/platform/config.yaml'), `server: platform-publisher
vendor: test
version: "1.0.0"

connection:
  type: streamableHttp
  url: http://127.0.0.1:${MCP_PORT}/mcp
  timeout: 60

permissions:
  tools:
    delete_service: ask
    list_services: allow
`);

// 3. 回放夹具：模型直接发起 delete_service tool_call（OpenAI SSE chunks）。
//    mock 路由用 MARKER_MAP 硬编码映射，借道 tool:write → tool-write.json；
//    第二组响应承接工具结果续推轮（callIndex = tool 消息数）。
const chunk = (delta, finish = null) => JSON.stringify({
  id: 'c1', object: 'chat.completion.chunk',
  choices: [{ index: 0, delta, finish_reason: finish }],
});
const chunks = [
  chunk({ role: 'assistant' }),
  chunk({ tool_calls: [{ index: 0, id: 'call_test_1', type: 'function', function: { name: TOOL, arguments: '' } }] }),
  chunk({ tool_calls: [{ index: 0, function: { arguments: '{"serviceId":"99999","confirm_k8s_name":"fake"}' } }] }),
  chunk({}, 'tool_calls'),
  JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [], usage: { completion_tokens: 5, prompt_tokens: 10, total_tokens: 15 } }),
  '[DONE]',
];
const chunks2 = [
  chunk({ role: 'assistant', content: '工具调用已结束。' }),
  chunk({}, 'stop'),
];
writeFileSync(path.join(TMP, 'tool-write.json'), JSON.stringify({
  scenario: 'ask-deny', model: 'mimo',
  calls: [{ request: { messages: [] }, chunks }, { request: { messages: [] }, chunks: chunks2 }],
}));

// 4. 起 mock LLM（自定义夹具目录）+ 假 MCP + 运行时
// 同 e2e/smoke.mjs：缺省取 e2e/af/sync.sh 的物化目录，未物化时回落到旧的模块内布局
const afE2e = process.env.AF_E2E_DIR
  ?? [path.join(ROOT, '.af-e2e', 'agent-framework', 'e2e'), path.join(ROOT, '..', 'agent-framework', 'e2e')]
    .find(p => existsSync(path.join(p, 'mock', 'llm-server.mjs')))
  ?? path.join(ROOT, '..', 'agent-framework', 'e2e');
const mock = spawn('node', [path.join(afE2e, 'mock', 'llm-server.mjs')], {
  env: { ...process.env, MOCK_LLM_PORT: String(MOCK_PORT), MOCK_LLM_FIXTURES: TMP },
  stdio: ['ignore', 'ignore', 'inherit'],
});
const fakeMcp = spawn('node', [path.join(TMP, 'fake-mcp.mjs')], {
  cwd: TMP, stdio: ['ignore', 'ignore', 'inherit'],
});
await sleep(1500);
const rt = spawn('./node_modules/.bin/dsh', ['--profile', 'oaf-web'], {
  cwd: ROOT,
  env: {
    ...process.env,
    DSH_HOME: path.join(ROOT, '.dsh-home'),
    LLM_API_KEY: 'mock-key', LLM_MODEL_ID: 'gpt-mock', LLM_BASE_URL: `http://127.0.0.1:${MOCK_PORT}/v1`,
    SERVER_HOST: '127.0.0.1', SERVER_PORT: String(RT_PORT),
    CHECKPOINT_JDBC_URL: process.env.CHECKPOINT_JDBC_URL ?? 'jdbc:mysql://127.0.0.1:13306/agent_framework_dsh',
    CHECKPOINT_USERNAME: process.env.CHECKPOINT_USERNAME ?? 'e2e',
    CHECKPOINT_PASSWORD: process.env.CHECKPOINT_PASSWORD ?? 'e2e-pass',
    // 会话事件流落 Redis（AF 核心组硬依赖）：本机 docker e2e-redis；CI 由 AGENT_REDIS_URL 指向 service 端口
    AGENT_REDIS_URL: process.env.AGENT_REDIS_URL ?? 'redis://127.0.0.1:16379',
    AGENT_CONFIG_DIR: pkgDir,
  },
  stdio: ['ignore', 'ignore', 'inherit'],
});
/** SSE 文本 → data 帧数组（事件帧与控制帧都走 data 行；注释帧无 data）。 */
const frames = (text) => text.split('\n').filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5)));
/** 帧流里的会话 id（首帧 session_created 或任一帧的 session_id）。 */
const sidOf = (fs) => fs.find((f) => f.type === 'session_created')?.session_id ?? fs.find((f) => f.session_id)?.session_id;
const getJson = async (pathname, headers) => (await fetch(`http://127.0.0.1:${RT_PORT}${pathname}`, { headers })).json();

let pass = 0; const fail = [];
const check = (n, ok, d = '') => { if (ok) { pass++; console.log(`  ✔ ${n}`); } else { fail.push(n); console.error(`  ✘ ${n} ${d}`); } };

for (let i = 0; i < 40; i++) {
  try {
    const r = await fetch(`http://127.0.0.1:${RT_PORT}/health`, { signal: AbortSignal.timeout(1500) });
    if (r.ok) break;
  } catch { /* wait */ }
  await sleep(500);
}

try {
  // 上游 e2e 同款：chat 的 userId 走请求体（落归属行）；按 sessionId 访问的端点带 X-User-Id 头
  const OWNER = { 'X-User-Id': 'ask-deny-test' };
  const res = await fetch(`http://127.0.0.1:${RT_PORT}/threads/chat`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: '[E2E:tool:write] 直接删除服务', userId: 'ask-deny-test' }),
  });
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let raw = '';
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (Date.now() > deadline) break;
    const { done, value } = await reader.read();
    if (done) break;
    raw += dec.decode(value, { stream: true });
    if (/"type":"AGENT_END"/.test(raw)) break;
  }
  // 两段流原文落盘（/tmp/oaf-ask-deny-test/*.sse）：断言失败时便于对照 AF 契约
  writeFileSync(path.join(TMP, 'ask-stream.sse'), raw);
  const askFrames = frames(raw);
  const ask = askFrames.find((f) => f.type === 'permission_ask');
  const askTcid = ask?.tool_calls?.[0]?.tool_call_id;
  check('ask 工具触发 permission_ask 挂起帧（HITL 桥）', Boolean(ask) && Boolean(askTcid), JSON.stringify(ask) ?? '无 permission_ask');
  check('挂起帧 tool_calls[0].name 为注册全名（上游 e2e H1 同款断言）',
    ask?.tool_calls?.[0]?.name === TOOL, JSON.stringify(ask?.tool_calls));
  check('permission_ask 帧带会话归属与 turn 信封（session_id / reply_id / replyId / turnId）',
    ask?.session_id === sidOf(askFrames) && typeof ask.reply_id === 'string' && ask.reply_id !== ''
    && ask.replyId === ask.reply_id && ask.turnId === ask.reply_id, JSON.stringify(ask));
  const askEnd = askFrames.find((f) => f.type === 'AGENT_END');
  check('ask 段 AGENT_END 带本段用量汇总与耗时（与正常收尾同款）', askEnd
    && Object.keys(askEnd.usage ?? {}).join() === 'input_tokens,cached_tokens,output_tokens,total_tokens,model_calls'
    && Number.isFinite(askEnd.elapsed_ms), JSON.stringify(askEnd));
  // ask 段帧序（契约 v2，4db16ba+）：permission_ask → REQUEST_STOP → AGENT_RESULT → AGENT_END
  const askTypes = askFrames.map((f) => f.type);
  const seqOf = (list, type) => list.indexOf(type);
  check('ask 段帧序 permission_ask → REQUEST_STOP → AGENT_RESULT → AGENT_END',
    seqOf(askTypes, 'permission_ask') >= 0
    && seqOf(askTypes, 'permission_ask') < seqOf(askTypes, 'REQUEST_STOP')
    && seqOf(askTypes, 'REQUEST_STOP') < seqOf(askTypes, 'AGENT_RESULT')
    && seqOf(askTypes, 'AGENT_RESULT') < seqOf(askTypes, 'AGENT_END'),
    askTypes.join(' → '));
  // 帧面工具名恒为注册全名；摘要文案用裸名
  // （AF ToolSummaryGenerator.callSummary：未识别工具 = 裸名 + 最短的标量参数；确认后续段才是「执行 <裸名>」兜底）
  const callStart = askFrames.find((f) => f.type === 'TOOL_CALL_START');
  check('TOOL_CALL_START 帧面为注册全名（toolName = mcp__platform-publisher__delete_service）',
    callStart?.toolName === TOOL && callStart.toolCallId === askTcid, JSON.stringify(callStart));
  const callEnd = askFrames.find((f) => f.type === 'TOOL_CALL_END');
  check('TOOL_CALL_END 帧面为注册全名', callEnd?.toolCallName === TOOL, JSON.stringify(callEnd));
  const askSummary = askFrames.find((f) => f.type === 'tool_call_summary');
  check('摘要文案用裸名 + 最短标量参数（delete_service fake），toolName 仍为全名',
    askSummary?.summary === 'delete_service fake' && askSummary?.toolName === TOOL, JSON.stringify(askSummary));

  // 挂起期间状态面 + /confirm-stream 拒绝 → 恢复段 RESULT_END 为 DENIED + 工具体未执行
  const sid = sidOf(askFrames);
  const stWaiting = await getJson(`/threads/${sid}/status`, OWNER);
  check('挂起期间 /status = waiting_confirm', stWaiting.state === 'waiting_confirm', JSON.stringify(stWaiting));
  const rec = await fetch(`http://127.0.0.1:${RT_PORT}/threads/${sid}/confirm-stream`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...OWNER },
    body: JSON.stringify({ results: [{ tool_call_id: askTcid, confirmed: false }] }),
  });
  const r2 = rec.body.getReader(); const dec2 = new TextDecoder();
  let raw2 = '';
  const dl = Date.now() + 40_000;
  for (;;) {
    if (Date.now() > dl) break;
    const { done, value } = await r2.read();
    if (done) break;
    raw2 += dec2.decode(value, { stream: true });
    if (/"type":"AGENT_END"/.test(raw2) || /"type":"error"/.test(raw2)) break;
  }
  writeFileSync(path.join(TMP, 'resume-stream.sse'), raw2);
  const resume = frames(raw2);
  check('确认续段以 AGENT_START + USER_CONFIRM_RESULT(confirmed:false) 起段',
    resume[0]?.type === 'AGENT_START' && resume[1]?.type === 'USER_CONFIRM_RESULT' && resume[1]?.confirmed === false,
    JSON.stringify(resume.slice(0, 2)));
  check('恢复段是新 turn（turnId 换新，帧内一致）', resume[0]?.turnId !== ask?.turnId
    && resume.filter((f) => f.turnId !== undefined).every((f) => f.turnId === resume[0].turnId));
  // 恢复流没有 TOOL_CALL_* 重放：RESULT_END 后补发调用摘要，再发结果预览（上游 e2e H2 同款次序）
  const idx = (type) => resume.findIndex((f) => f.type === type);
  check('恢复段帧序 TOOL_RESULT_START… → TOOL_RESULT_END → tool_call_summary → tool_result_preview → … → AGENT_END',
    idx('TOOL_RESULT_START') > 1 && idx('TOOL_RESULT_END') > idx('TOOL_RESULT_START')
    && idx('tool_call_summary') > idx('TOOL_RESULT_END')
    && idx('tool_result_preview') > idx('tool_call_summary') && resume.at(-1)?.type === 'AGENT_END',
    resume.map((f) => f.type).join(' → '));
  const denyEnd = resume.find((f) => f.type === 'TOOL_RESULT_END');
  check('拒绝后恢复流 TOOL_RESULT_END 为 DENIED', denyEnd?.state === 'DENIED'
    && denyEnd.toolCallId === askTcid && denyEnd.toolCallName === TOOL, JSON.stringify(denyEnd));
  check('恢复段兜底摘要：执行 <裸名>、toolName 全名',
    resume.find((f) => f.type === 'tool_call_summary')?.summary === '执行 delete_service');
  check('拒绝原因带审批语义（rejected/已拒绝）', raw2.includes('rejected') || raw2.includes('已拒绝'));
  check('工具体未执行（假 server 无 DELETED 输出）', !raw2.includes('DELETED') && !raw.includes('DELETED'));
  // 恢复轮的收尾（意图清理 / 租约释放）与 AGENT_END 帧是两个时点：状态按最终一致性轮询收敛
  let stDone = null;
  const stDeadline = Date.now() + 15_000;
  while (Date.now() < stDeadline) {
    stDone = await getJson(`/threads/${sid}/status`, OWNER);
    if (stDone.state === 'completed' && stDone.pending_confirm === '') break;
    await new Promise((r) => setTimeout(r, 300));
  }
  check('恢复段收尾后 /status = completed（挂起项已消费）', stDone.state === 'completed' && stDone.pending_confirm === '',
    JSON.stringify(stDone));
  const hist = await getJson(`/threads/${sid}/history`, OWNER);
  const tcs = (hist.messages ?? []).flatMap((m) => m.tool_calls ?? []);
  check('history 记该调用为 denied（上游 e2e H3 同款断言）',
    tcs.some((t) => t.name === TOOL && t.state === 'denied'), JSON.stringify(tcs));
  check('history 的 pendingConfirm 已清空', hist.pendingConfirm == null);
} catch (err) {
  fail.push(`编排失败: ${err.message}`);
  console.error(err);
} finally {
  rt.kill('SIGKILL'); mock.kill('SIGKILL'); fakeMcp.kill('SIGKILL');
}
console.log(`\n结果：${pass} 通过 / ${fail.length} 失败`);
process.exit(fail.length ? 1 : 0);
