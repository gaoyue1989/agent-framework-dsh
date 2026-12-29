# agent-framework-dsh — AGENTS.md

## Project Overview

`agent-framework-dsh` 是基于 **DeepSeek Harness（`@deepseek-ai/dsh`）** 插件体系重建的 **OAF 平行业务运行时**（Node.js / pnpm workspace），对外功能契约与主仓 [gaoyue1989/agent-manager](https://github.com/gaoyue1989/agent-manager) 的 Java 版 `agent-framework`（下称 AF）逐条对齐。平台侧（backend / frontend / K8s）零改动，以「另一种运行时镜像」形态发布 OAF 服务，支持 `/threads/*` durable SSE、A2A、AG-UI、Agent Protocol、OAF 包加载、MCP 桥接、OpenSandbox 沙箱与多副本横向扩展。

### 技术栈

| 层 | 选型 |
|----|------|
| 运行时底座 | Node.js >=22（ESM）+ pnpm 10.33.2（`pnpm-workspace`） |
| 微内核与插件框架 | `@deepseek-ai/dsh`（精确锁版 `0.3.0-rc.4`）+ `@deepseek-ai/cordis`（`~4.2.1`）+ `@deepseek-ai/schemastery` |
| HTTP / 对外契约 | `@deepseek-ai/dsh-host-webserver` + `@oaf/oaf-server`（`:8100`，`/threads/*`、A2A、AG-UI、Agent Protocol、`/debug`、`/monitor`） |
| 模型出口 | `@oaf/oaf-llm`（OpenAI 兼容 `chat.completions` 适配器，承接 `LLM_*` 环境变量契约） |
| 状态与事件存储 | MySQL 8.0（`mysql2`，`dsh_session_header/log` + 业务表，`@oaf/oaf-common` 轻量版本表迁移器）+ Redis 7（硬依赖，Streams 事件流 `sess:{sid}:events` / `replies` + 跨副本互斥） |
| 沙箱与 MCP | `@oaf/dsh-exec-host-opensandbox`（OpenSandbox 远程执行与工作区隔离）+ `@oaf/dsh-mcp-dynamic` / `@oaf/oaf-loader`（OAF 包与动态 MCP 桥接） |
| 验收与门禁 | `node:test` 单元/契约单测 + `e2e/smoke.mjs` + 上游 AF Playwright E2E 覆盖层（钉版 `e2e/af/AF_BASELINE` + 棘轮门禁 `e2e/af/gate.mjs`） |

---

## 工程原则

- 做长期正确的事，做长期正确的事，做长期正确的事
- 长期主义，面向维护，新增改动应降低未来开发成本，禁止引入技术债
- 警惕可能产生架构分叉的编码，按最佳实践来做统一的结构
- 禁止做掩耳盗铃的事情，我们必须真实的做事
- 单一真相源（SSOT），写入口唯一，其他皆派生、复用
- 遵循可执行最佳、现代的实践
- 写代码前思考这个代码是否有必须写，积极引入成熟第三方库解决问题，而不是自己造轮子
- 优先阅读代码而非写代码，优先寻找项目内可用可扩展的代码
- 迭代修改而非增量修改，重写/重构后删旧代码
- 遵循 KISS 原则，选最短且长期最佳实现路径，架构导致冗余就简化架构
- 做合适程度的强类型，相同的类型也单一类型定义源
- 不需计算编码成本，AI 编码不是人工，永远选择长期最佳的方案
- 做深度封装的组件，将复杂度封装在组件内，只暴露很少的必要的生命周期和 API，要替调用方着想
- 结构性问题用重构解决，精准手术式的修正，禁止使用过度兜底、补丁、特例来修正问题，少做短期主义的 hack 和补丁
- 除非特别要求，不做兼容，不保留历史包袱，面向长期干净整洁，减少复杂性

## 行为规范

### 开发前

- 先看代码，再询问信息和需求，禁止直接开发
- 问完信息后设计方案，并等待人类确认后再开发
- 尽量采用强类型、面向对象设计，善用函数作为补充
- 遵守数据库设计规范
- 前端（`/debug`、`/monitor` 静态页）减少描述性文本和边框线
- 开发前禁止运行全量测试，缩短开发时间
- 使用 `.tmp/docs` 建立临时工作文档（设计和流程规划等），用完即弃
- 本地主工作区保持在 master 分支，其他分支、worktree 在 `.tmp/` 下建立
- 拉取远程代码，开新 worktree、新分支开发

### 开发中

- 采用 TDD：先编写测试再实现功能，保证模块可进行有效单元测试，单元测试要涉及到下一层依赖，更深层的可 mock
- 完成模块开发后进行真实环境测试，使用真实资源模拟真实用户测试
- 单文件超出 2000 行必须进行结构审查，存在架构问题则按职责、层次、领域边界合理拆分
- 禁止编写注释，存量注释不主动清理
- 及时删除无效代码，发现不符合原则或规范的代码顺手优化
- 修复 Bug 禁止过度兜底，定位根因，用正确的逻辑解决问题
- 不编写只有单一调用、没有复用或抽象价值的私有 Helper 函数
- 开发中不跑全量测试，缩短开发时间
- 保持代码始终可编译、可运行
- 文档名字携带修改日期，以 `文档名-YYMMDD.md` 格式命名，每更新文档便更新日期

### 开发后

- 积极、频繁地进行 Git Commit：每完成一个独立、可回滚的变更，通过相关验证后立即提交
- 每次 Commit 都必须保证代码可编译、可运行
- Commit 消息中要携带对话 id
- 除非要部署上线，不运行全量测试，缩短开发时间
- 功能一切正常后再审一遍代码：是否有架构分叉、职责不清、历史包袱、过度实现和过度兜底；无抽象意义、无复用价值的 helper 合并掉；去掉无用的修改说明，保持长期干净清晰的架构
- 做启动测试、端到端测试
- 功能完成并验证、自查后，主动推送并创建或更新 PR，提供链接后等待负责人审核合并
- 合并后，删开发 worktree 和分支

## 项目规范

- 严格按用户需求执行，不擅自加功能、不脑补逻辑、不画蛇添足；需求模糊主动提问，输出无多余闲聊，全程对齐项目现有代码风格、目录结构、命名规范
- 只输出可直接运行的完整代码，拒绝伪代码；代码块标语言、改文件标路径，保留配置原有缩进
- 命名语义化，禁止魔法数字；网络、IO、数据库操作必做判空、边界校验和异常捕获
- 禁止硬编码密钥，敏感信息用占位符（敏感配置在 `.env.secrets`，gitignored）
- 依赖与版本锁：`@deepseek-ai/dsh*` 家族必须**精确锁版**（当前 `0.3.0-rc.4`），版本升级需先确认并经 CI 回归兜底；pnpm workspace 严格隔离，各包不得缺失直接依赖声明；新增 workspace 包必须同步更新 `Dockerfile` 的逐包 `package.json` 拷贝清单
- **系统提示词边界约束**：禁止修改运行时内置系统提示词来适配特定工具类或特定业务场景；特定工具/场景优化一律通过 OAF 包（`AGENTS.md` 正文、`skills/`、或对应 MCP/工具 Schema `description`）注入；运行时层仅允许完全通用型基础设施机制（如上下文压缩、工具结果卸载 `spill-policy`、通用护栏 `@oaf/dsh-agent-guard` 及配置热重载）
- 「不做兼容」仅约束新代码的设计取向；对齐上游 AF 钉版基线的既有外部契约（如 `/` 与 `/health` 的 `engine` 缺省字面量 `AgentScope Java 2.0`、SSE 线上帧词表、错误信封）为刻意设计，不擅自破坏
- 不随意改 Git、Docker 及系统配置；禁用高危删除命令与破坏性操作（删核心文件、清依赖等）；环境报错先给排查方案

### 数据库演进（轻量版本表迁移器，红线）

- 表结构与数据演进一律通过 `@oaf/oaf-common` 的 `migrate(pool, migrations, tableName)` 新增连续递增版本（每插件使用独立版本表，如 `oaf_schema_version_<plugin>`，内部通过 MySQL 连接级 `GET_LOCK` 串行化多副本并发启动，启动时自动执行、失败即 fail-fast）
- **禁止**在请求路径手工执行 DDL，**禁止**修改已合并版本的迁移内容；"新机制只写新数据"的改动须同版本配套存量回填迁移
- **禁止与 Java 版 `agent-framework` 共用同一 checkpoint 库**：Java Flyway 校验会与 dsh 自建表冲突；dsh 必须独占独立库（如 `agent_framework_dsh`）

---

## 架构强约束（强制）

三条运行时级设计原则，任何改动不得违反；评审时按此清单逐条核对：

**原则一：业务面无状态可横向扩展 + 服务间数据天然隔离（对齐主仓架构原则二）**

- 影响正确性的状态只允许存共享存储（MySQL / Redis）；Pod 本地（内存、`emptyDir` `/workspace`）只允许可丢弃或可从共享存储重建的缓存
- 多副本协调只靠共享存储原子操作（MySQL `GET_LOCK`/PK/CAS、Redis `SET NX`/Streams），禁止本地文件锁、内存锁或单机 leader 假设
- 禁止 Service `sessionAffinity`；任意请求（`/threads/{sid}/subscribe`、`/status`、`/confirm*`、`/stop` 等）必须在「本 Pod 未执行过该 session」时依旧正确
- 多服务共享同一 MySQL / Redis 时，隔离靠独立 `CHECKPOINT_JDBC_URL` 库名与 `AGENT_REDIS_PREFIX`（非空自动补冒号）；`AGENT_REDIS_URL` 为硬依赖，Redis 不可用时 `/status` 回 503 `event_store_unavailable`
- `/config`（`AGENT_CONFIG_DIR`）只读不变量：OAF 包挂载点只读，运行时代码禁止写 `{AGENT_CONFIG_DIR}` 下任何路径

**原则二：对外契约与上游 AF 钉版基线零漂移**

- 平台（backend / frontend / K8s）零改动，保持 AF 环境变量契约（`LLM_*`、`CHECKPOINT_*`、`AGENT_REDIS_*`、`SERVER_*`、`AGENT_CONFIG_DIR`、`AGENT_WORKSPACE_DIR`、`OPENSANDBOX_*`、`AGENT_TOOL_EVICTION_*` 等）与外部端点契约一致
- 上游 AF E2E 验收套件钉版在 `e2e/af/AF_BASELINE`：`spec`、mock 与录制件零改动（`e2e/af/verify.mjs` 校验），已通过用例受棘轮门禁（`e2e/af/gate.mjs`）保护不得回退；纯函数契约逻辑集中在 `@oaf/oaf-contract` 与 `test/contract/` 覆盖

**原则三：dsh 插件体系 Seam 边界**

- 插件面收敛在 `@deepseek-ai/dsh` 文档化 seam（`webserver`、`agents`、`sessionPersistence`、`session/event`、`agent/assistant-stream`、`dsh-tools`、`dsh-llm` 等），禁止依赖未公开内部 API
- 类插件采用 `default export` + `static inject` + `static Config`（schemastery），通过 `super(ctx, name)` 注册服务（禁止手动 `ctx.xxx =`）；持久化 backend 须自行注册 `session/event` / `session/disposed` 路由
- 通用可复用 Cordis 插件沉淀至 `packages/dsh-*`，OAF 协议适配与业务面封装归属 `packages/oaf-*`，装配与环境变量合成统一收口在 `profiles/oaf-web/cordis.patch.yml` 与 `scripts/boot.mjs`

---

## 项目目录结构

```
agent-framework-dsh/
├── profiles/oaf-web/               # dsh profile（dsh-base + webserver + 插件族装配与 env 合成）
│   └── cordis.patch.yml
├── packages/
│   ├── dsh-agent-guard/            # 通用插件：LoopGuard / 硬停 tool_choice=none / 轮次工具过滤 / MissingToolGuard
│   ├── dsh-exec-host-opensandbox/  # 通用插件：OpenSandbox ExecHost 远程执行与工作区隔离
│   ├── dsh-mcp-dynamic/            # 通用插件：per-request 动态头透传 / Streamable HTTP compat fetch / 动态连接器目录
│   ├── oaf-common/                 # 公共件：JDBC URL 解析 / MySQL 连接池 / 轻量版本表迁移器 / 最小 RESP 客户端
│   ├── oaf-contract/               # 纯函数契约（无 IO）：身份/错误信封/时间/外部链接/文件下载/工具摘要/监控/ZIP 等
│   ├── oaf-llm/                    # OpenAI 兼容 chat.completions 适配器（dsh LlmAdapter，对齐 AF 模型出口）
│   ├── oaf-loader/                 # OAF 包加载：AGENTS.md frontmatter + mcp-configs + 权限/UI/skills 元数据
│   ├── oaf-mysql-persistence/      # ctx.sessionPersistence 的 MySQL provider（dsh_session_header / log）
│   ├── oaf-server/                 # OAF 对外面：/threads/* SSE、A2A、AG-UI、Agent Protocol、文件、MCP Apps、/debug、/monitor
│   └── oaf-tools/                  # AF 自定义工具对位：echo / get_current_time / present_file / present_url / 沙箱工具
├── scripts/boot.mjs                # 薄启动器（DSH_HOME/profiles 软链自愈 + 进程组信号转发 + 启动 dsh）
├── test/                           # node:test 帧序列化单测（frames.test.mjs）与契约单测（test/contract/*.test.mjs）
├── e2e/
│   ├── smoke.mjs                   # 冒烟 e2e（OAF_RUNTIME_DRIVER=spawn|docker|k8s，含冷恢复）
│   ├── ask-deny.test.mjs           # ask 工具挂起与拒绝确定性回归
│   └── af/                         # 上游 AF e2e 验收覆盖层（AF_BASELINE / sync.sh / run.sh / gate.mjs / golden.mjs / PARITY.md）
├── manifests/k8s-m0.yaml           # K8s 验证清单（Deployment + NodePort Service + /health 探针）
├── Dockerfile                      # 多阶段构建（pnpm build → node:22-slim，支持 BASE_IMAGE / NPM_REGISTRY）
└── Makefile                        # install / dump-config / run / test / smoke / test-ask-deny / af-*
```

---

## 开发与验证

前置：本机需有可用的 MySQL（默认 `:13306`）与 Redis（默认 `:16379`，可用 `AGENT_REDIS_URL` 覆盖）；跑 `smoke` 或上游 AF E2E 需与 `agent-manager` 同层克隆，或设 `AF_E2E_DIR` / `AF_REPO`。

```bash
make install                 # pnpm install + 建 .dsh-home/profiles 软链
make dump-config             # 验证 profile 插件树合成（不启动）
make test                    # 帧序列化单测 + test/contract/* 契约单测
make smoke                   # M0 冒烟（OAF_RUNTIME_DRIVER=spawn|docker|k8s）
make test-ask-deny           # ask 工具挂起与拒绝确定性验证
make run                     # 本地启动（需 LLM_* / CHECKPOINT_* / AGENT_REDIS_URL）
```

上游 AF E2E 验收与差分对照：

```bash
bash e2e/af/sync.sh                                       # 导出钉版上游套件到 .af-e2e/ 并校验零改动
bash e2e/af/run.sh core                                   # 一键门禁（core|multi|sandbox|lifecycle|agui|protocol|protocol-multi|router）
bash e2e/af/up.sh core && bash e2e/af/test.sh ...         # 两段式调试（完后 bash e2e/af/down.sh）
make af-gate                                              # 棘轮门禁：已通过上游用例不得回退
make af-golden                                            # 差分对照：对比钉版 AF 金标准与 dsh 输出
```

镜像构建与 kind 回归：`docker build -t agent-framework-dsh:<tag> .`（支持 `--build-arg BASE_IMAGE=... --build-arg NPM_REGISTRY=...`），导入 kind 集群按 `kind load docker-image` 或推送本地 registry 后通过平台 API `republish` 切换（注意 `PATCH /env` 与 `republish` 非敏感键为全量覆盖语义）。

---

## CI 与提交流程

CI 配置真相源在 [.github/workflows/ci.yml](.github/workflows/ci.yml)（`agent-framework-dsh-ci`）：

- **触发与并发**：`push` 到 `master` 及对 `master` 的 `pull_request` 触发；`concurrency` 组为 `ci-${{ github.workflow }}-${{ github.ref }}`
- **门禁流水线**（MySQL 8.0 + Redis 7 service 容器，检出 `AF_BASELINE` 对应主仓提交）：
  1. `make install`（依赖安装 + `.dsh-home` 自举）
  2. `make test`（帧序列化 + 契约单测）
  3. `bash e2e/af/sync.sh` + 安装 Playwright Chromium
  4. `make smoke`（spawn 驱动冒烟 + 冷恢复）
  5. `bash e2e/af/run.sh core --timeout=90000 --retries=0` + `node e2e/af/gate.mjs`（上游 core 分组原样实跑 + 棘轮门禁）
  6. `make test-ask-deny`（ask 挂起/拒绝确定性回归）

日常提交流程（worktree 工作流）：

```bash
git checkout master && git pull                                    # 0. 主工作区保持 master
git worktree add .tmp/<名称> -b docs/xxx master && cd .tmp/<名称>  # 1. 开发分支（feat/|fix/|chore/|docs/）
# 2. 推送分支并开 PR 到 master（gh pr create）→ CI 全绿后使用 --merge --delete-branch 合并
git worktree remove .tmp/<名称> && git branch -d docs/xxx          # 3. 合并后清理
```

- AI 生成的提交：conventional commit + 尾行 `Chat-Session: <对话id>` trailer
- PR 合并禁止 force-push / squash / rebase，统一使用标准 merge commit

---

## 文档规范

- 文档命名日期规则见「行为规范-开发中」；存量文档不重命名，`AGENTS.md` / `README.md` / `PARITY.md` 等工具或自动生成入口名豁免
- 文档只留索引与唯一信息：不复述代码/设计文档已有的逻辑，一律指向源，防止文档与代码形成两套信息源
- 架构设计依据见主仓 [docs/design/deepseek-harness-plugin-runtime-design.md](https://github.com/gaoyue1989/agent-manager/blob/master/docs/design/deepseek-harness-plugin-runtime-design.md)；验收实况 [`e2e/af/PARITY.md`](e2e/af/PARITY.md) 由 `e2e/af/report.mjs` 自动生成，勿手改
