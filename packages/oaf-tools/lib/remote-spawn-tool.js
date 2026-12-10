/**
 * 远程子 Agent 委派工具 `agent_spawn`（AF HarnessAgentFactory.buildRemoteSubagentDeclarations
 * + RemoteSpawnForceSyncMiddleware 对位）。
 *
 * 向目标 member LB POST /tasks，默认同步轮询 GET /tasks/{id} 至终态返回交付文本。
 */
import { defineTool } from '@deepseek-ai/dsh-tools';
import { jsonSchemaToParamSpec } from '@oaf/oaf-contract/json-schema';

const TERMINAL_TASK_STATUSES = new Set(['completed', 'failed', 'cancelled', 'error']);

const TEXT_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: { text: { type: 'string', required: true } },
};
const textOutput = {
  schema: TEXT_OUTPUT,
  render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
};

export function createAgentSpawnTool({
  subagents = [],
  remoteHeaders = {},
  pollIntervalMs = 500,
  syncWait = true,
  syncWaitSeconds = 120,
  fetchImpl = globalThis.fetch,
} = {}) {
  const byName = new Map(subagents.map((s) => [s.name, s]));
  const names = [...byName.keys()];
  return defineTool({
    name: 'agent_spawn',
    description: `Delegate a task to a remote subagent (${names.join(', ')}).`,
    parameters: jsonSchemaToParamSpec({
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Target subagent identifier' },
        task: { type: 'string', description: 'Task instructions to delegate' },
        timeout_seconds: { type: 'number', description: 'Maximum wait time in seconds' },
        context: { type: 'object', description: 'Optional context metadata' },
      },
      required: ['agent_id', 'task'],
    }),
    output: textOutput,
    async execute(rawInput) {
      const input = rawInput && typeof rawInput === 'object' ? rawInput : {};
      const agentId = String(input.agent_id ?? input.agent_key ?? input.name ?? '').trim();
      const taskText = String(input.task ?? input.input ?? '').trim();
      const target = byName.get(agentId) ?? (subagents.length === 1 ? subagents[0] : null);
      if (!target) {
        return { text: `status: error\nerror: unknown remote subagent '${agentId}'` };
      }
      if (!taskText) {
        return { text: 'status: error\nerror: task must not be empty' };
      }
      const headers = { 'Content-Type': 'application/json', ...remoteHeaders };
      const postRes = await fetchImpl(`${target.endpoint}/tasks`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          input: taskText,
          metadata: { agent_id: target.name, ...(input.context && typeof input.context === 'object' ? input.context : {}) },
        }),
      });
      if (!postRes.ok) {
        const body = await postRes.text().catch(() => '');
        return { text: `status: error\nerror: remote POST /tasks failed (${postRes.status}): ${body.slice(0, 200)}` };
      }
      const created = await postRes.json();
      const taskId = String(created.task_id ?? created.id ?? '');
      if (!taskId) {
        return { text: 'status: error\nerror: remote POST /tasks returned no task_id' };
      }
      if (!syncWait) {
        return { text: `status: submitted\ntask_id: ${taskId}` };
      }
      const waitSec = Math.max(1, Number(input.timeout_seconds) || syncWaitSeconds);
      const deadline = Date.now() + waitSec * 1000;
      let latest = created;
      while (!TERMINAL_TASK_STATUSES.has(String(latest.status ?? '')) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, Math.min(pollIntervalMs, 500)));
        const getRes = await fetchImpl(`${target.endpoint}/tasks/${encodeURIComponent(taskId)}`, {
          method: 'GET',
          headers,
        });
        if (getRes.ok) {
          latest = await getRes.json();
        }
      }
      if (latest.status === 'completed') {
        return { text: `status: ok\noutput: ${String(latest.output ?? '')}` };
      }
      if (TERMINAL_TASK_STATUSES.has(String(latest.status ?? ''))) {
        return { text: `status: ${latest.status}\ntask_id: ${taskId}\nerror: ${String(latest.error ?? '')}` };
      }
      return { text: `status: running\ntask_id: ${taskId}` };
    },
  });
}
