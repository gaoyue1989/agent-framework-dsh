# agent-framework-dsh — 基于 DeepSeek Harness 插件重建的 OAF 平行运行时

> 独立仓库（自主仓 [gaoyue1989/agent-manager](https://github.com/gaoyue1989/agent-manager) 的
> `agent-framework-dsh/` 模块迁移而来，2026-10-02）。e2e 的 mock LLM 复用主仓
> `agent-framework/e2e/mock/llm-server.mjs`——请将本仓库与 agent-manager **同层克隆**，
> 或设 `AF_E2E_DIR` 指向其 `agent-framework/e2e` 目录。
>
> 设计依据：[docs/design/deepseek-harness-plugin-runtime-design.md](https://github.com/gaoyue1989/agent-manager/blob/master/docs/design/deepseek-harness-plugin-runtime-design.md)
> 当前状态：**M0 探针已完成并通过全部验收**（2026-10-02，三种形态 e2e 24/24 全绿 + release-agent 已切换 dsh），Java 运行时（agent-framework）不动、继续服役。
>
> **AF 对齐（进行中）**：在 `feat/af-parity` 分支上把对外接口对齐到上游 AF 钉版基线（`e2e/af/AF_BASELINE`），
> 验收口径是上游 e2e 原样运行，实况见脚本生成的 [`e2e/af/PARITY.md`](e2e/af/PARITY.md)，跑法见下文「AF 对齐验收」。
> 下文 M0 各节是 2026-10 的探针记录，其中的用例数与边界清单以 `PARITY.md` 为准。

以 dsh（`@deepseek-ai/dsh`，**精确锁版 `0.2.0-rc.2`**）微内核为底座，用 TypeScript/Node 插件重建
agent-framework（下称 AF）的对外功能契约。**平台（backend/frontend/K8s）零改动**——发布的是
「另一种运行时镜像」的 OAF 服务。

## M0 交付与验收

设计 §9 M0 口径：profile + webserver + 单 turn 对话 + SSE 三帧 + MySQL 落事件。实际交付超出口径：

| 验收项 | 结果 | 断言位置 |
|---|---|---|
| profile 组合（dsh-base + webserver + 插件族） | ✅ | `make dump-config` |
| 单 turn 对话 + 全帧词表（session_created / AGENT_START / MODEL_CALL_* / TEXT_BLOCK_* / AGENT_END…） | ✅ 24 断言 | `e2e/smoke.mjs` |
| **MySQL 落事件**：dsh 会话日志（session_log，`SessionPersistence` MySQL provider）+ AF 事件镜像（session_event） | ✅ 双层落库 | smoke §3.3 |
| durable SSE：`/subscribe?afterSeq=` 严格续传 + done 收尾；`/status` 五态（M0 覆盖 idle/working/completed/interrupted） | ✅ | smoke §3.4/3.5 |
| **冷恢复**：SIGKILL 重启后同 sessionId 续聊，turn 计数/seq/日志全部续接 | ✅ | smoke §3.8 |
| 多用户隔离最小面：`/threads?userId=` 过滤（C7） | ✅ | smoke §3.6 |
| 帧序列化与 AF 帧表一致（R3 锚：delta 拼接 == 真实 LLM 录制件原文） | ✅ | smoke §3.2 + `test/frames.test.mjs`（11 单测） |

复跑：`make install && make test && make smoke`（冒烟自起 mock LLM，复用
`agent-framework/e2e/mock/llm-server.mjs` 真实 LLM 录制回放件，零密钥）。

## 目录结构

```
agent-framework-dsh/
├── profiles/oaf-web/            # dsh profile：dsh.profile.bundles=[dsh-base] + cordis.patch.yml
│   └── cordis.patch.yml         #   env→配置合成（设计 §7「启动器」）、jsonl 持久化关闭、插件挂载
├── packages/
│   ├── oaf-common/              # JDBC URL 解析 / 连接池 / 轻量版本表迁移器（设计 §6.3）
│   ├── oaf-mysql-persistence/   # ctx.sessionPersistence 的 MySQL provider（设计 §6.1 session_log）
│   └── oaf-server/              # AF 对外面：/threads/chat SSE + subscribe/status + 事件镜像
│       └── lib/frames.js        #   帧序列化器（纯函数，AF api-frontend-sse.md §9 词表）
├── scripts/boot.mjs             # 薄启动器（env 契约 → dsh --profile oaf-web）
├── test/                        # 帧序列化快照单测（node:test，零额外依赖）
├── e2e/smoke.mjs                # M0 冒烟（mock LLM + 运行时编排 + 24 断言）
├── Dockerfile                   # 多阶段：pnpm build → node:22-slim（锁版）
└── Makefile                     # install / dump-config / run / test / smoke
```

## 架构对位（与 AF 同构）

| AF 概念 | 本实现 | 说明 |
|---|---|---|
| `/threads/chat` 单次流 | `oaf-server` exact 路由 → `ctx.agents.create/resume` + `followup` | 协议驱动范式（dsh-acp 同款，设计 §5.1） |
| AF SSE 帧词表 | `frames.js`：`session/event`（结算）+ `agent/assistant-stream`（活流）→ AF 帧 | `id:` 行 = seq 游标；`data.id` = `e{seq}` |
| `session_event` 事件存储 | MySQL `session_event` 表（seq PK，镜像） | AF SessionEventStore 同构；**M2 按设计迁 Redis Streams** |
| `agent_state` 状态 | dsh 会话事件日志 → `dsh_session_header/log` 表（自建 MySQL provider） | 事件溯源：history/回放从日志派生（设计 §4.3） |
| Turn 租约 | 进程内 busy + FIFO 排队 + waiting 帧 | 跨副本 Redis 租约列入 M2（设计 §5.8） |
| `session_user` | MySQL `session_user` 表（userId 过滤 / title） | C7 最小面 |
| Flyway | `@oaf/oaf-common` 轻量版本表迁移器（每插件独立版本表） | 设计 §6.3：只新增版本 / 已合并不可改 / 失败即启动失败 |
| LLM_* 契约 | profile patch：pi-ai `openai-completions` 路由（baseURL/apiKeyEnv） | apiKeyEnv 经 ctx.credentials 按请求解析，密钥不进配置 |

## M0 已声明的边界（诚实清单，后续里程碑补齐）

- `fileIds` 上传物化（AF `UploadWorkspaceInjector` 语义）→ **M1**（现返回 400 `fileIds_not_supported_in_m0`）
- 会话级模型切换 / 托管模型面（model_config 表）→ **M3**（现仅接受系统模型，未知模型 400）
- HITL（hitl-bridge + `/confirm[-stream]`）、A2A、Agent Protocol、MCP 桥、OAF 包加载（oaf-loader）、
  记忆/技能、OpenSandbox、OTel/审计 → **M1–M4**（见设计 §9 路线表）
- `error`/`interrupted` 控制帧不落镜像（AF 同为控制帧无 seq）；`/status` 的 `interrupted` 态由
  「有事件但无活跃租约且末帧非 AGENT_END」推导
- `session/event` 的 `aborted/blocked` 终止原因一律按终态关流（HITL 挂起分流列入 M2）
- 跨副本写者互斥（Redis 租约双层）与多副本 `/subscribe` 对账 → M2（e2e-multi 移植）

## 本地开发

```bash
make install                 # pnpm workspace + dsh-home 软链
make dump-config             # 验证 profile 组合（不启动）
make test                    # 帧序列化单测 + 契约单测
make smoke                   # 冒烟（需本机 MySQL + Redis；默认 docker e2e-mysql:13306 / e2e-redis:16379）
make run                     # 启动（需 LLM_* / CHECKPOINT_* / AGENT_REDIS_URL，见 scripts/boot.mjs）
```

环境变量同 AF C18 契约：`LLM_API_KEY/LLM_MODEL_ID/LLM_BASE_URL`（必填）、
`CHECKPOINT_JDBC_URL/_USERNAME/_PASSWORD`、`SERVER_HOST/SERVER_PORT`、`AGENT_WORKSPACE_DIR`。
**会话事件流自 P1 起落 Redis Streams（硬依赖，与 AF 同款）**：`AGENT_REDIS_URL`（缺省
`redis://127.0.0.1:6379`）、`AGENT_REDIS_PREFIX`（多实例共用 Redis 时的键前缀，非空自动补冒号）、
`AGENT_REDIS_COMMAND_TIMEOUT_MS` / `_CONNECT_TIMEOUT_MS`、`AGENT_REDIS_MAX_LEN_PER_STREAM`。
Redis 不可用时 `/status` 回 503 `event_store_unavailable`、对话事件无法落库；`make smoke` /
`make test-ask-deny` 在本机默认连 16379，其它环境用 `AGENT_REDIS_URL` 覆盖。

## AF 对齐验收（`e2e/af/`）

对外接口的验收口径是 agent-manager `agent-framework` 的**上游 e2e 原样**：基线钉在 `e2e/af/AF_BASELINE`
（当前 `a98771a3`，15 个 spec / 225 用例），spec、lib、mock、录制件逐字节等于钉版提交（`verify.mjs` 按
git blob 校验），只有 `scripts/` 换成拉起 dsh 的覆盖层。agent-manager 需在本地有克隆（同层目录，或设
`AF_REPO`）。

| 入口 | 作用 |
|---|---|
| `bash e2e/af/sync.sh` | 把钉版上游套件导出到 `.af-e2e/` 并叠加覆盖层（校验漂移与完整性） |
| `bash e2e/af/run.sh <分组\|project> [playwright 参数]` | 一键门禁：env-up → playwright → env-down → 刷新矩阵；分组同上游 `scripts/run.sh`（core / multi / sandbox / lifecycle / lifecycle-reuse / agui / protocol / protocol-multi / router） |
| `bash e2e/af/up.sh core` → `bash e2e/af/test.sh …` → `bash e2e/af/down.sh` | 两段式：环境只起一次，反复聚焦调试 |
| `make af-gate` | 棘轮：已通过的上游用例不允许回退（每阶段提交前、CI 每次运行都过） |
| `bash e2e/af/build-af.sh` | 从钉版源码构建 Java 版 AF jar（需 JDK 21 + Maven；差分对照的金标准来源） |
| `node e2e/af/golden.mjs capture` / `compare [--all] [--strict]` | 差分对照：同一请求集（`golden/corpus.json`）分别打 AF 与 dsh，比对状态码、响应头、响应体与 SSE 帧序，补 e2e 没断言到的字段 |

实况不手写：**[`e2e/af/PARITY.md`](e2e/af/PARITY.md)** 由 `e2e/af/report.mjs` 从每次实跑结果生成；
`e2e/af/not-applicable.json` 单列不适用用例（直连数据库的 Java 内部实现——dsh 的表结构自有，只做接口级兼容）。
旧入口 `e2e/run-af-e2e.sh` 只覆盖 S/F/H 三组，已被 `e2e/af/run.sh` 取代。

**对外契约随阶段变化**（上文 M0 各节的旧描述以这里为准）：

- **身份与归属**：请求者身份只认 `X-User-Id` 头（缺失 = 匿名 `debug-user`）；`/threads/chat` 的请求体
  `userId` 只用于落归属行（头 > 请求体）。按 sessionId 访问的端点一律先校验归属，非归属 404
  `thread_not_found`（不泄露存在性）；`subscribe` / `confirm-stream` 为 404 `request_rejected`。
- **SSE 线上格式**：事件帧 `id:<seq>` + `data:<json>`（冒号后无空格）；每帧带 `session_id`、32 位 hex
  事件 `id`、`replyId` / `turnId`（delta 帧改带 `blockId`）；`session_created` 只在新会话首帧出现。
  帧面工具名恒为注册全名 `mcp__{server}__{tool}`，只有摘要文案用裸名。
- **事件存储**：Redis Streams `sess:{sid}:events`（ID = `<seq>-0`，受 `AGENT_REDIS_PREFIX` 切分）+
  `sess:{sid}:replies`；`/subscribe` = 回放 → `:connected` → 追赶 → 终态补帧（`done` / `interrupted` /
  `error`）后关流。
- **`/status`** 六态：`waiting_confirm` / `failed` / `working` / `interrupted` / `completed` / `idle`，
  另带 `stopping`；`POST /threads/{sid}/stop` 为 202 / 404 / 409 / 503 四种出口。
- **错误信封**：`{error, message}`；未匹配路径 404 `not_found`，URI 含 `;` 回 Spring Boot 默认错误体。
- **`engine` 字段**：`/` 与 `/health` 的 `engine` 恒为 AF 的字面量 `AgentScope Java 2.0`（平台按同值
  消费；profile 的 `engine` 配置可覆盖为真实自述）。

**CI 门禁**（`.github/workflows/ci.yml`）：单元 + 契约单测 → M0 冒烟 → 钉版 checkout + `sync.sh` →
`run.sh core` → `af-gate` → ask-deny 确定性回归。MySQL 与 Redis 由 service 容器提供。

## release-agent 切换验证（2026-10-02，已切换）

`oaf-release-agent`（智能发布助手）已切换为 dsh 运行时：`packages/oaf-loader` 实现 OAF 包最小加载
（AGENTS.md frontmatter → 系统提示词段；`mcp-configs/*` → `dsh-mcp-client` 桥）。

**切换方式（平台原生路径，最终形态）**：dsh 镜像推入本地 registry（`172.20.0.1:5001/agent-framework-dsh:m0`）
→ platform-backend `AVAILABLE_IMAGES` 白名单加项 → **平台 API republish 换镜像**（`POST
/api/v1/services/:id/republish`，env 指向 dsh 独占 checkpoint 库 `agent_framework_dsh`）→
服务列表镜像字段、A2A 注册（agent-card 端点已补，注册成功 Release Agent@1.1.0）、状态机全部
走平台原生路径——页面显示与「重新发布」行为一致。早期 selector 影子切换方案已废弃撤除。

**切换操作的两条纪律（踩坑记录）**：
- `PATCH /services/:id/env` 是**全量覆盖**语义——必须传完整键集，只传变更键会清掉其余键
  （envFrom CM 被重写、Pod 起不来）；republish 的 `env` 参数同理为非敏感键全量替换（敏感键
  sticky 保留）。
- **Java 与 dsh 不可共用同一 checkpoint 库**：Java Flyway 的 V6 迁移会与 dsh 建的表冲突
  （validate failed 拒绝启动）。dsh 独占 `agent_framework_dsh`；回滚 Java 时 env 的
  CHECKPOINT_JDBC_URL 需一并指回 `oaf_checkpoint`。

**与 Java 运行时一致（实测对照）**：/health 契约字段与取值（agent/slug/version 读包 frontmatter，
version=1.1.0 双侧一致）、OAF 人设行为（自我介绍/确认工作流约束同样生效）、platform-publisher
MCP 17 工具注册与真实调用（list_services / get_service_status 实测返回真实平台数据）、SSE 帧
词表（session_created/AGENT_START/THINKING/TEXT/TOOL_CALL/TOOL_RESULT/MODEL_CALL/AGENT_END）、
durable SSE 续传、Ingress 全链路（宿主 nginx → /agent/release-agent → svc → dsh Pod）。

**已知差距（M1–M3 补齐，切换前必读）**：
- **HITL 语义差异**：Java 对 ask 工具（publish/update_env/republish/unpublish/delete）发
  `permission_ask` 挂起等待确认卡；dsh M0 无确认桥，经 `tools/pre-execute` 安全降级为 **deny**
  （确定性验证 `make test-ask-deny` 4 断言：拦截为 ERROR + 拒绝原因 + 工具体不执行）。**对话内
  变更类操作在 dsh 实例上当前会被拒绝**；平台页面的 republish/下线等管理操作由 backend 直接
  执行、不经过 agent 工具，不受此限制。
- 工具命名：dsh 向 LLM 暴露 `mcp__{server}__{tool}` 全名（AF 为裸名）——对模型行为无实质影响，
  与 `/tools` 展示契约的差异在 M1 对齐。
- 合成帧（`tool_call_summary`/`tool_result_preview`）、`/tools`、`/skills`、`/mcp`、`/models`、
  `/metadata`、fileIds 上传、A2A JSON-RPC（`/` POST；agent-card 已有）、Agent Protocol、
  OTel/审计未实现。

**回滚**（经平台 API，两条命令）：
```bash
# republish 换回 Java 镜像；CHECKPOINT_JDBC_URL 一并指回 oaf_checkpoint（Java/dsh 不可共库）
# env 为非敏感键全量替换——传完整 7 键（CHECKPOINT_JDBC_URL/CHECKPOINT_USERNAME/
#   FILE_EXTERNAL_URL_PREFIXES/LLM_BASE_URL/LLM_MODEL_ID/OPENSANDBOX_SERVER_URL/SANDBOX_ENABLED）
curl -X POST http://<platform-backend>/api/v1/services/27/republish -H 'Content-Type: application/json' \
  -d '{"image":"172.20.0.1:5001/agent-framework:agentscope-2.1.0-v20260928","env":{"CHECKPOINT_JDBC_URL":"jdbc:mysql://oaf-mysql.agent-platform.svc.cluster.local:3306/oaf_checkpoint?useSSL=false&allowPublicKeyRetrieval=true&serverTimezone=UTC","...":"...其余 6 键同切换前"}}'
# 若状态停在 register_failed：POST /api/v1/services/27/register 手动重注册
```

## 部署与 e2e（三种运行时驱动，2026-10-02 全部验证 24/24）

冒烟 e2e（`e2e/smoke.mjs`）按 `OAF_RUNTIME_DRIVER` 切换被测运行时形态，**同一套 24 断言**（含冷恢复）在三种形态下全部通过：

| 驱动 | 被测形态 | 冷恢复语义 | 命令 |
|---|---|---|---|
| `spawn`（默认） | 本地 dsh 进程（开发回归） | 进程 SIGKILL → 重启 | `node e2e/smoke.mjs` |
| `docker` | 多阶段镜像容器（部署制品验证） | `docker rm -f` 强杀 → 重建 | `OAF_RUNTIME_DRIVER=docker node e2e/smoke.mjs` |
| `k8s` | kind 集群 Deployment（C19 平台集成验证） | Pod `--force --grace-period=0` 强杀 → Deployment 重建（真实故障接管路径） | `OAF_RUNTIME_DRIVER=k8s node e2e/smoke.mjs` |

K8s 部署（`manifests/k8s-m0.yaml`）：Deployment + Service(NodePort 30890) + readiness/liveness `/health` 探针，
独立 checkpoint 库（架构原则二：服务间数据隔离）。注意 kind 集群需在创建时映射 30890 宿主端口
（本环境未映射，e2e 经 `kubectl port-forward` 访问；生产 Ingress 接入按平台发布链路走）。

镜像：`docker build -t agent-framework-dsh:m0 .`（多阶段，pnpm 锁版 + dsh 精确版本钉死）；
kind 导入：`kind load docker-image agent-framework-dsh:m0 --name agent-manager`。

e2e 的 LLM 依赖：自起 AF mock LLM（`agent-framework/e2e/mock/llm-server.mjs`，真实 LLM 录制回放零密钥）；
k8s 驱动下集群 Pod 经宿主转发访问 mock（`0.0.0.0:18099 → 127.0.0.1:18081` socat，kind 网关 `172.20.0.1`）。

## dsh 版本风险（设计 R1）

锁版 `0.2.0-rc.2`（设计编制时点为 0.1.7-rc.2，升级由本模块 CI 回归兜底）；插件面收敛在文档化
seam（webserver / agents / session-persistence / session-event / assistant-stream），未依赖内部 API。
M0 实测记录的 seam 行为：

- 类插件 = default export + `static inject`（服务名）/ `static Config`（schemastery）；`[Service.init]`
  仅在类插件形态下被激活期 await，函数插件内手动构造 Service **不会**触发 init
- Service 构造器即服务注册（`super(ctx, name)`），手动 `ctx.xxx =` 会抛 `without provide`
- out-of-tree 插件解析自 profile 目录 node_modules（pnpm workspace 链接即可），包不得缺直接依赖声明
  （严格隔离，无隐式提升）
- 持久化 backend 必须自装 live 路由（`session/event` → 写 handle、`session/disposed` → close），
  这是 jsonl 参照实现的 `install(ctx)` 契约，非框架隐含
