/**
 * 记忆抽取（AF 所用 SDK 的 MemoryFlushMiddleware / MemoryFlushManager 的对位）。
 * 依据：钉版 AF 的模型侧录制 e2e/af/golden/llm-wire-raw.json（每场景末尾的抽取调用）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toInstantString } from '@oaf/oaf-contract/time';
import {
  DEFAULT_FLUSH_PROMPT, MemoryFlushThrottle, appendLedger, buildFlushInput, createTranscript, flushMinGapMinutes,
  isNoReply, ledgerPath, serializeConversation,
} from '../../packages/oaf-server/lib/memory-flush.js';
import { DIRECT_RETURN_PLACEHOLDER } from '../../packages/oaf-server/lib/model-wire.js';

const RAW = JSON.parse(readFileSync(new URL('../../e2e/af/golden/llm-wire-raw.json', import.meta.url), 'utf8')).requests;
const pick = (scenario, seq) => RAW.find((r) => r.scenario === scenario && r.seq === seq).body;
const INSTRUCTION = 'Extract NEW memories from this conversation window (skip anything already covered above):\n\n';

/** AF 抽取调用的 user 消息 = [已覆盖上下文] + 固定指令 + 对话窗口。 */
const conversationOf = (body) => body.messages[1].content.slice(body.messages[1].content.indexOf(INSTRUCTION) + INSTRUCTION.length);

/** 结果直返轮（direct-then-chat）：直返之后的下一轮请求里带着完整历史——取到占位工具消息为止的
 *  消息当事件源（工具结果喂 dsh 实际拿到的原文；收尾助手消息由 transcript 按直返留痕自己生成）。 */
const directReturnEvents = () => {
  const body = pick('direct-then-chat', 3);
  const callId = body.messages[3].tool_call_id;
  const text = (content) => (typeof content === 'string' ? content : content.map((c) => c.text).join(''));
  const events = body.messages.slice(1, 4).flatMap((m) => {
    if (m.role === 'user') return [{ type: 'user/message', data: { content: [{ type: 'text', text: m.content }] } }];
    if (m.role === 'tool') return []; // 占位工具消息：由 transcript 按直返留痕改写出来，不直接喂
    return [{
      type: 'assistant/message',
      data: { message: { content: [{ type: 'tool-call', id: callId, name: m.tool_calls[0].function.name, arguments: m.tool_calls[0].function.arguments }] } },
    }];
  });
  // 原文 = 下一轮请求里的收尾助手消息正文（逐字节即 MCP 返回）；这里当成 dsh tool/result 的内容喂进去
  events.push({ type: 'tool/result', data: { message: { toolCallId: callId, content: [{ type: 'text', text: text(body.messages[4].content) }] } } });
  return { events, callId, card: text(body.messages[4].content) };
};

/** 同场景最后一次 agent 调用的 OpenAI 消息 → 会话条目（dsh 侧登记进 transcript 的形状）。 */
const itemsOfAgentCall = (scenario) => {
  const calls = RAW.filter((r) => r.scenario === scenario && r.body.messages[0].name === 'system');
  const body = calls.at(-1).body;
  const names = new Map(body.messages.flatMap((m) => (m.tool_calls ?? []).map((t) => [t.id, t.function.name])));
  return body.messages.filter((m) => m.role !== 'system').map((m) => {
    // 多文本块在窗口里以换行拼接（AF extractContentText；线上请求里是分块数组）
    if (m.role === 'user') return { role: 'user', text: Array.isArray(m.content) ? m.content.map((c) => c.text).join('\n') : m.content };
    if (m.role === 'assistant') return { role: 'assistant', text: m.content, calls: (m.tool_calls ?? []).map((t) => ({ name: t.function.name, arguments: t.function.arguments })) };
    return { role: 'tool', name: names.get(m.tool_call_id), output: m.content };
  });
};

test('抽取提示词与对话窗口：钉版 AF 录制的每一条抽取调用都能由「固定指令 + serializeConversation」逐字重建', () => {
  for (const r of RAW) {
    const sys = r.body.messages[0].content;
    if (!sys.includes('memory extraction assistant')) continue;
    assert.equal(sys, DEFAULT_FLUSH_PROMPT);
    assert.deepEqual({ temperature: r.body.temperature, max_tokens: r.body.max_tokens }, { temperature: 0.3, max_tokens: 16384 });
    assert.equal(r.body.tools, undefined, '抽取调用不带工具');
    const scenario = r.scenario;
    if (scenario === 'direct-then-chat') {
      // 直返轮：窗口 = 用户提问 + 工具调用 + 占位文案 + 原文收尾消息；本轮没有后续模型调用，窗口到此为止
      const { events, callId, card } = directReturnEvents();
      const t = createTranscript({ directReturns: new Map([[callId, { blocks: [{ type: 'text', text: card }], lastCallId: callId }]]) });
      for (const e of events) t.push(e);
      assert.equal(buildFlushInput({ conversation: serializeConversation(t.items) }), r.body.messages[1].content);
      assert.deepEqual(t.items.at(-2), { role: 'tool', name: 'mcp__order__render_confirm_card', output: DIRECT_RETURN_PLACEHOLDER });
      continue;
    }
    // 预置轮没有模型调用：窗口 = 预置问题 + 预置答案（答案取自随后那轮 agent 调用回放的历史助手消息）
    const items = scenario === 'preset-then-chat' && r.seq === 1
      ? [
        { role: 'user', text: pick('preset-then-chat', 2).messages[1].content },
        { role: 'assistant', text: pick('preset-then-chat', 2).messages[2].content },
      ]
      : itemsOfAgentCall(scenario);
    const conversation = conversationOf(r.body);
    if (scenario === 'preset-then-chat' && r.seq === 1) {
      assert.equal(buildFlushInput({ conversation: serializeConversation(items) }), r.body.messages[1].content, `${scenario}#${r.seq}`);
      continue;
    }
    // 模型请求里看不到本轮的最终回复：录制件 = serialize(最后一轮请求的消息) + 换行 +「[ASSISTANT]: <最终回复>」
    const prefix = serializeConversation(items);
    assert.ok(conversation.startsWith(`${prefix}\n[ASSISTANT]: `), `${scenario}#${r.seq}：${JSON.stringify(conversation.slice(prefix.length, prefix.length + 60))}`);
  }
  // 工具轮的窗口形态锚点
  assert.equal(serializeConversation([
    { role: 'user', text: '看文件' },
    { role: 'assistant', text: '', calls: [{ name: 'read_file', arguments: '{"path": "uploads/note.txt"}' }] },
    { role: 'tool', name: 'read_file', output: '"e2a-note-content-v1"' },
  ]), '[USER]: 看文件\n[ASSISTANT]: [tool_call: read_file({"path":"uploads/note.txt"})]\n[TOOL]: [tool_result: read_file] "e2a-note-content-v1"');
});

test('已覆盖上下文：MEMORY.md 与当天流水非空时放在指令之前；NO_REPLY / 空白不落盘', () => {
  assert.equal(buildFlushInput({ memoryMd: '  \n', ledger: '', conversation: '[USER]: x' }), `${INSTRUCTION}[USER]: x`);
  assert.equal(buildFlushInput({ memoryMd: '- 喜欢简洁', ledger: '- 今天部署了', conversation: '[USER]: x' }),
    `MEMORY.md (read-only curated long-term memory — do NOT restate):\n- 喜欢简洁\n\nToday's daily ledger so far (your output will be appended after):\n- 今天部署了\n\n${INSTRUCTION}[USER]: x`);
  assert.equal(isNoReply(' NO_REPLY\n'), true);
  assert.equal(isNoReply('  '), true);
  assert.equal(isNoReply('(无新增记忆)'), false);
  assert.equal(flushMinGapMinutes({}), 10);
  assert.equal(flushMinGapMinutes({ AGENT_MEMORY_FLUSH_THROTTLE_MINUTES: '30' }), 30);
});

test('落盘与节流：追加写当天流水（带 Memory Flush 标题，时间戳同 Java Instant.toString）；同一会话 10 分钟内只放行一次，不同会话各自计', () => {
  const dir = mkdtempSync(join(tmpdir(), 'oaf-mem-'));
  // 日期取本地日；这里用本地时间字段构造，期望的时间戳按同一时刻的 UTC 写出
  const date = new Date(2026, 11, 8, 13, 53, 51);
  const stamp = toInstantString(date);
  assert.equal(ledgerPath(dir, date), join(dir, 'memory', '2026-12-08.md'));
  const file = appendLedger(dir, '- 记住了端到端回显', date);
  assert.equal(file, ledgerPath(dir, date));
  // MemoryFlushManager.writeMemoryFiles：`\n## Memory Flush — %s\n%s\n`，%s = Instant.now().toString()（UTC）；
  // 与钉版实例 agent_fs 落库件同形：`\n## Memory Flush — 2026-12-08T07:38:40.317111086Z\n(无新增记忆)\n`
  assert.equal(readFileSync(file, 'utf8'), `\n## Memory Flush — ${stamp}\n- 记住了端到端回显\n`);
  // 模型原文不裁剪
  appendLedger(dir, '  - 第二条\n', new Date(date.getTime() + 250));
  assert.equal(readFileSync(file, 'utf8'), `\n## Memory Flush — ${stamp}\n- 记住了端到端回显\n\n## Memory Flush — ${toInstantString(new Date(date.getTime() + 250))}\n  - 第二条\n\n`);
  const throttle = new MemoryFlushThrottle();
  const gap = 10 * 60_000;
  assert.equal(throttle.tryClaim('wire-plain', 0, gap), true);
  assert.equal(throttle.tryClaim('wire-plain', gap - 1, gap), false);
  assert.equal(throttle.tryClaim('wire-tool-echo', 1, gap), true, '节流键是会话键：同一用户的不同会话各自计');
  assert.equal(throttle.tryClaim('wire-plain', gap, gap), true);
});

test('会话事件 → 抽取窗口：用户 / 助手 / 工具结果按序入转录，运行时上下文不入，阶段标签不入', () => {
  const t = createTranscript({ cleanAssistantText: (text) => text.replace(/<stage>[\s\S]*?<\/stage>\n?/g, '') });
  const text = (s) => [{ type: 'text', text: s }];
  t.push({ type: 'user/message', data: { content: text('Current runtime context (dsh 运行时快照，不是用户说的话)') } });
  t.push({ type: 'user/message', data: { content: [...text('[E2E:tool:read](uploads/note.txt)'), ...text('\n\n---\n## Uploaded Files')] } });
  t.push({
    type: 'assistant/message',
    data: { message: { content: [...text('<stage>读取文件</stage>\n先看文件'), { type: 'tool-call', id: 'call_a', name: 'read_file', arguments: '{\n  "path": \"uploads/note.txt\"\n}' }] } },
  });
  t.push({ type: 'tool/result', data: { message: { toolCallId: 'call_a', content: text('"note"'), isError: false } } });
  t.push({ type: 'tool/result', data: { message: { toolCallId: 'call_orphan', content: text('x') } } });
  // 工具调用也可能只在 tool/call 事件里带名字；参数是对象时按 JSON 串登记
  t.push({ type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', id: 'call_b', arguments: { text: 'hi' } }] } } });
  t.push({ type: 'tool/call', data: { callId: 'call_b', name: 'echo', arguments: '{"text":"hi"}' } });
  t.push({ type: 'tool/result', data: { message: { toolCallId: 'call_b', content: text('"echo: hi"') } } });
  t.push({ type: 'assistant/message', data: { usage: {}, message: { content: text('<stage>汇总</stage>') } } });
  t.push({ type: 'turn/end', data: {} });
  assert.deepEqual(t.items, [
    { role: 'user', text: '[E2E:tool:read](uploads/note.txt)\n\n\n---\n## Uploaded Files' },
    { role: 'assistant', text: '先看文件', calls: [{ id: 'call_a', name: 'read_file', arguments: '{\n  "path": \"uploads/note.txt\"\n}' }] },
    { role: 'tool', name: 'read_file', output: '"note"' },
    { role: 'tool', name: '', output: 'x' },
    { role: 'assistant', text: '', calls: [{ id: 'call_b', name: 'echo', arguments: '{"text":"hi"}' }] },
    { role: 'tool', name: 'echo', output: '"echo: hi"' },
    { role: 'assistant', text: '', calls: [] },
  ]);
  assert.equal(serializeConversation(t.items), [
    '[USER]: [E2E:tool:read](uploads/note.txt)',
    '',
    '',
    '---',
    '## Uploaded Files',
    '[ASSISTANT]: 先看文件\n[tool_call: read_file({"path":"uploads/note.txt"})]',
    '[TOOL]: [tool_result: read_file] "note"',
    '[TOOL]: [tool_result: ] x',
    '[ASSISTANT]: [tool_call: echo({"text":"hi"})]',
    '[TOOL]: [tool_result: echo] "echo: hi"',
  ].join('\n'));
});

test('等价性：钉版录制件里每条抽取调用的窗口，都能由「同一轮的会话事件」经 createTranscript 重建', () => {
  const scenarios = new Set(RAW.filter((r) => r.body.messages[0].content.includes('memory extraction assistant')).map((r) => r.scenario));
  for (const scenario of scenarios) {
    // 取该场景抽取调用之前最后一次 agent 调用的消息序列当事件源（预置轮除外：它没有模型调用）
    const agentCalls = RAW.filter((r) => r.scenario === scenario && r.body.messages[0].name === 'system');
    const flush = RAW.filter((r) => r.scenario === scenario && r.body.messages[0].content.includes('memory extraction assistant'));
    for (const f of flush) {
      let events;
      let directReturns = null;
      if (scenario === 'direct-then-chat') {
        // 直返轮的窗口已由上一条测试逐字重建；这里只确认同一事件源不带直返留痕时对不上（留痕是必要输入）
        const d = directReturnEvents();
        events = d.events;
        directReturns = new Map([[d.callId, { blocks: [{ type: 'text', text: d.card }], lastCallId: d.callId }]]);
      } else if (scenario === 'preset-then-chat') {
        events = [
          { type: 'user/message', data: { content: [{ type: 'text', text: 'WIRE-PRESET 问' }] } },
          { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'WIRE-PRESET 答' }] } } },
        ];
      } else {
        const body = agentCalls.at(-1).body;
        events = body.messages.filter((m) => m.role !== 'system').flatMap((m) => {
          const content = typeof m.content === 'string' ? m.content : m.content.map((c) => c.text).join('\n');
          if (m.role === 'user') return [{ type: 'user/message', data: { content: [{ type: 'text', text: content }] } }];
          if (m.role === 'tool') {
            return [{ type: 'tool/result', data: { message: { toolCallId: m.tool_call_id, content: [{ type: 'text', text: m.content }] } } }];
          }
          return [{
            type: 'assistant/message',
            data: { message: { content: [
              ...(content === '' ? [] : [{ type: 'text', text: content }]),
              ...(m.tool_calls ?? []).map((t) => ({ type: 'tool-call', id: t.id, name: t.function.name, arguments: t.function.arguments })),
            ] } },
          }];
        });
      }
      const t = createTranscript({ directReturns });
      for (const e of events) t.push(e);
      const conversation = conversationOf(f.body);
      const prefix = serializeConversation(t.items);
      assert.ok(conversation.startsWith(prefix), `${scenario}#${f.seq}：${JSON.stringify(conversation.slice(0, prefix.length + 40))}`);
    }
  }
});
