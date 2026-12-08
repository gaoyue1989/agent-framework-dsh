# AF e2e 验收矩阵（dsh 运行时）

> 由 `e2e/af/report.mjs` 生成，勿手改。上游基线 `a98771a3`（`e2e/af/AF_BASELINE`），生成于 2026-12-08T03:44:18.604Z。
> 口径：上游 e2e 原样运行（spec 零改动，仅 `scripts/` 换 dsh 版）；🚫 = 直连 AF 内部表，按「存储层仅接口级兼容」单列。

**合计 225 例：✅ 33　❌ 84　🚫 7　⏭️ 6　⬜ 95**

门禁口径（扣除 🚫 与上游 ⏭️）：**33 / 214 通过**

## api-agui（✅ 0 / ❌ 0 / 🚫 0 / ⏭️ 0 / ⬜ 6，共 6）

| ID | 用例 | 结果 | 说明 |
|---|---|---|---|
| AG1 | AG1 run 基础帧序：RUN_STARTED→TEXT→RUN_FINISHED | ⬜ |  |
| AG2 | AG2 AG-UI 轮对 native 面全程可见 | ⬜ |  |
| AG3 | AG3 权限挂起：RUN_FINISHED 携带 interrupts，双面状态一致 | ⬜ |  |
| AG4 | AG4 resume[] 批准恢复执行；重复消费双面 409 | ⬜ |  |
| AG5 | AG5 run 中途断连：events 端点从游标续传补齐 RUN_FINISHED | ⬜ |  |
| AG6 | AG6 非法/无挂起 resume → RUN_ERROR 预检 | ⬜ |  |

## api-core（✅ 32 / ❌ 54 / 🚫 7 / ⏭️ 1 / ⬜ 0，共 94）

| ID | 用例 | 结果 | 说明 |
|---|---|---|---|
| A1 | A1 A2A message/send | ✅ |  |
| A2 | A2 A2A message/stream | ✅ |  |
| — | A3/A4 tasks/get 路由与 A2A 限制声明 | ✅ |  |
| A5 | A5 A2A message/stream 后 llm-calls 按 metadata sessionId 反查非空 | ✅ |  |
| A6 | A6 双 A2A 会话 llm-calls 互查不串桶 | ✅ |  |
| A7 | A7 llm-calls 未知会话恒空（查询契约） | ✅ |  |
| CG1 | CG1 不同会话 turn 并行（#87 perPeer 哨兵） | ✅ |  |
| CG2 | CG2 同会话第二 turn 排队收 waiting 帧 | ❌ | Error: pollUntil 超时（40000ms）：最后观测=[{"type":"AGENT_START","replyId":"r2","sessionId":"e2e_e2e-mxe590k4t7jq-cg2-mxe593889","name":"E2E Test Agent","role":"assista |
| CX1 | CX1 注入零模型调用；下一轮系统提示词带注入正文；history 平级返回 context；全新会话被认领进列表 | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoBe[2m([22m[32mexpected[39m[2m) // Object.is equality[22m |
| CX2 | CX2 归属：他人会话的注入/查询/移除全部 404，归属用户的上下文不受影响；保留会话 id 不得被认领 | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoBe[2m([22m[32mexpected[39m[2m) // Object.is equality[22m |
| CX3 | CX3 同名覆盖只留最新；移除后下一轮不再注入、history 同步消失 | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoBe[2m([22m[32mexpected[39m[2m) // Object.is equality[22m |
| CX4 | CX4 合计超限 413 并带数值；非法入参 400；两者都不留下条目 | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoBe[2m([22m[32mexpected[39m[2m) // Object.is equality[22m |
| CX5 | CX5 HITL 挂起期间注入：批准后的恢复轮带上下文 | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoBe[2m([22m[32mexpected[39m[2m) // Object.is equality[22m |
| CX6 | CX6 删除会话级联清理上下文行，不留孤儿 | 🚫 | 断言 session_context 表随 DELETE 线程级联（落库断言部分） |
| DR1 | DR1 直返工具成功：模型只调用 1 次，内容逐字节原样下发并终止本轮 | ❌ | Error: 流未收敛到终态帧（done/permission_ask/error） |
| DR10 | DR10 多 text 块直返：SSE 块间换行分隔，与 /history 拼接逐字符一致（issue #494） | ❌ | Error: 流未收敛到终态帧（done/permission_ask/error） |
| DR2 | DR2 直返轮的 history 与续传回放保留直返标记 | ❌ | Error: 流未收敛到终态帧（done/permission_ask/error） |
| DR3 | DR3 普通工具不受影响：模型继续推理收尾，无直返标记 | ❌ | Error: 缺少 lookup_order 的 TOOL_CALL_START |
| DR4 | DR4 直返工具失败不短路：ERROR 结果回喂模型 | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoBe[2m([22m[32mexpected[39m[2m) // Object.is equality[22m |
| DR5 | DR5 直返工具成功但内容为空：归一化为 ERROR 回喂模型 | ❌ | TypeError: Cannot read properties of undefined (reading 'toolCallId') |
| DR6 | DR6 HITL ask + 直返：批准后执行并直返，恢复流不再调用模型 | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoBe[2m([22m[32mexpected[39m[2m) // Object.is equality[22m |
| DR7 | DR7 同批混合调用不短路：直返工具与普通工具同一步执行后整批回喂模型 | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoEqual[2m([22m[32mexpected[39m[2m) // deep equality[22m |
| DR8 | DR8 /tools 的 directReturn 标记与 config.yaml 声明一致 | ❌ | Error: render_confirm_card 应标记直返 |
| DR9 | DR9 纯图片直返：无文本信号时框架补发直返完成信号，history 保留图片块 | ❌ | Error: 流未收敛到终态帧（done/permission_ask/error） |
| F1 | F1 文档上传→工作区注入→读文件 | ✅ |  |
| F12 | F12 OAF 打包交付（MCP create_oaf_zip + present_url + 代理下载 + 历史回放会话绑定） | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoBe[2m([22m[32mexpected[39m[2m) // Object.is equality[22m |
| F2 | F2 图片上传→视觉内联 | ✅ |  |
| F4 | F4 同名重复上传唯一化（冒烟） | ✅ |  |
| F5 | F5 present_file 交付与下载（file_ready 帧 + 下载内容） | ⏭️ | 上游 skip/fixme |
| F6 | F6 inline 预览规则 | ✅ |  |
| F7 | F7 下载负例 | ✅ |  |
| F8 | F8 上传校验矩阵 | ✅ |  |
| FW1 | FW1 A2A 规范槽位（{userId}:{sid}）列表/详情可见、删除无孤儿行 | 🚫 | 直查 agent_state 槽位行（SUBSTRING_INDEX 双臂）与删除零孤儿 |
| FW2 | FW2 老 Channel 形态槽位种子：列表/详情 updated_at 取自 agent_state、删除无孤儿 | 🚫 | 向 agent_state / session_user 直插种子行后断言 updated_at 溯源 |
| FW3 | FW3 V6 回填：自洽规范槽位入列且 updated_at 溯源 agent_state；三道守卫行均不入列 | 🚫 | Flyway baseline(5) 升级路径与 flyway_schema_history 版本列表 |
| H1 | H1 ask 挂起与状态 | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoBe[2m([22m[32mexpected[39m[2m) // Object.is equality[22m |
| H2 | H2 批准（confirm-stream） | ❌ | Error: HITL 恢复流缺少 tool_call_summary 兜底帧 |
| H3 | H3 拒绝 | ✅ |  |
| H4 | H4 重复确认 409 | ✅ |  |
| H5 | H5 同步 confirm 批准 | ✅ |  |
| H6 | H6 挂起期间新消息的行为（ASKING 态拒绝新 turn） | ✅ |  |
| H8 | H8 UI 代理 ask 拦截 | ✅ |  |
| HA1 | HA1 未压缩会话 history 合并视图契约与双源一致 | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoBe[2m([22m[32mexpected[39m[2m) // Object.is equality[22m |
| HA2 | HA2 beforeId 游标全量遍历：不丢页、不重复、末页收敛 | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoBe[2m([22m[32mexpected[39m[2m) // Object.is equality[22m |
| HA3 | HA3 压缩摘要分隔条 + 未归档尾部双源合并 + 深翻页只走归档行 | 🚫 | 向 session_message 直插压缩归档行后断言合并视图 |
| HA4 | HA4 SDK 合成提醒（后台子任务投递）不以 user 身份上屏 | 🚫 | 向 session_message 直插合成提醒行后断言过滤 |
| HA5 | HA5 turn 执行中 history 即可见用户输入（回合起始归档） | ✅ |  |
| HA6 | HA6 回合失败留痕：刷新后 history 可见失败原因（非孤儿提问） | ❌ | Error: pollUntil 超时（30000ms）：最后观测={"session_id":"e2e_e2e-mxe57dccmcff-ha6-mxe57g0q9","pendingConfirm":null,"files":[],"messages":[{"role":"user","content":"[E2E |
| HA7 | HA7 /Skill 注入区块不上屏：history 只显示用户原文 | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoContain[2m([22m[32mexpected[39m[2m) // indexOf[22m |
| M1 | M1 TOOL_CALL_START 携带 ui 元数据 | ❌ | Error: 未收到 mcp__approval__show_application_form TOOL_CALL_START |
| — | M2/M3 UI 资源拉取与列表 | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoContain[2m([22m[32mexpected[39m[2m) // indexOf[22m |
| M4 | M4 卡片工具代理（app_only 经代理可调） | ✅ |  |
| M5 | M5 ui_context 静默注入系统提示 | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoContain[2m([22m[32mexpected[39m[2m) // indexOf[22m |
| M6 | M6 cards server appOnly 标记 | ✅ |  |
| MEM1 | MEM1 记忆关断实例 /tools 契约：sdkInternal 无 memory_*，默认实例对照组在 | ❌ | Error: 关记忆不得误伤文件系统内置工具 |
| MEM2 | MEM2 关断实例 [E2E:plain] 对话正常且无记忆提取后台 LLM 调用（卫生级） | ✅ |  |
| MEM3 | MEM3 关断分支装配日志直证（disableMemoryHooks/disableMemoryTools 分支执行） | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoContain[2m([22m[32mexpected[39m[2m) // indexOf[22m |
| MO1 | MO1 monitor 四端点真库冒烟：带 userId 范围的 EXISTS + COLLATE 槽位匹配不得 fail-soft | ❌ | SyntaxError: Unexpected end of JSON input |
| MO2 | MO2 qa-export CSV 契约：BOM + 固定表头 + 轮次响应头 + 归属用户首列 | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoBe[2m([22m[32mexpected[39m[2m) // Object.is equality[22m |
| PA1 | PA1 新会话预置轮：首帧 session_created；答案逐字下发；零 token 且不触达真实模型；标题照常由标题模型生成 | ❌ | Error: 流未收敛到终态帧（done/permission_ask/error） |
| PA2 | PA2 预置问答即对话历史：后续真实提问的模型请求携带这组问答；history 为普通用户/助手消息 | 🚫 | 断言 session_message 表角色（落库断言部分） |
| PA3 | PA3 参数校验：问题或答案空白、与 message 或 fileIds 并存均返回 error 帧；不启动轮次、不调模型、不认领会话 | ❌ | Error: 流未收敛到终态帧（done/permission_ask/error） |
| PA4 | PA4 已有会话追加预置轮：历史按序追加；他人会话写入被归属校验拒绝 | ❌ | Error: 流未收敛到终态帧（done/permission_ask/error） |
| Q86 | Q86 1 ask 段以 AGENT_END 自然收尾（4db16ba+ 新序） | ✅ |  |
| RD1 | RD1 同 Redis 双实例前缀隔离：事件流与断线续传互不可见 | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoBe[2m([22m[32mexpected[39m[2m) // Object.is equality[22m |
| RD2 | RD2 删除会话前缀互不影响：DELETE 只清本实例命名空间 | ❌ | Error: 前缀实例 DELETE 波及默认实例事件流（deleteSession 未走前缀） |
| RD3 | RD3 前缀配置生效直证：门面启动日志 prefix 字段（含冒号规范化） | ❌ | Error: 前缀实例日志缺 RedisClient configured 行 |
| S1 | S1 元数据端点全量暴露 | ✅ |  |
| S2 | S2 单次流基础帧序 | ✅ |  |
| S3 | S3 续会话上下文累积 | ✅ |  |
| S4 | S4 内置工具调用 | ✅ |  |
| S5 | S5 MCP 只读工具 bench_echo + 用户级 header/_meta 注入 | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoContain[2m([22m[32mexpected[39m[2m) // indexOf[22m |
| S5b | S5b chat 请求级透传头注入 MCP（reqHeader: 取值源 + _meta 剥离） | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoContain[2m([22m[32mexpected[39m[2m) // indexOf[22m |
| S5c | S5c chat 请求级透传头注入工具参数（arguments 通道） | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoContain[2m([22m[32mexpected[39m[2m) // indexOf[22m |
| S6 | S6 参数校验负例 | ✅ |  |
| S7 | S7 线程生命周期管理 | ✅ |  |
| S8 | S8 history 回放工具配对 | ✅ |  |
| S9 | S9 首轮消息自动生成标题，手工标题后续不被覆盖 | ✅ |  |
| SEC1 | SEC1 用户 A 会话对用户 B/匿名全端点不可见；B 的 chat 不得夺主 | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoBe[2m([22m[32mexpected[39m[2m) // Object.is equality[22m |
| SEC2 | SEC2 subscribe/confirm 非归属 404（拒绝发生在租约获取前） | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoBe[2m([22m[32mexpected[39m[2m) // Object.is equality[22m |
| SK1 | SK1 用户技能索引与明细端点契约 | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoBe[2m([22m[32mexpected[39m[2m) // Object.is equality[22m |
| SK2 | SK2 /skills/available 按用户合并 L4：同名覆盖、独有补入、Header 优先、删除回落 | ❌ | SyntaxError: Unexpected end of JSON input |
| SK3 | SK3 /skills/parse-refs 按用户合并解析 /Skill 引用 | ❌ | SyntaxError: Unexpected end of JSON input |
| SK4 | SK4 禁用的包内技能不进 /available 与 parse-refs（恢复原状） | ❌ | SyntaxError: Unexpected end of JSON input |
| SKL-L1 | SKL-L1 会话级技能白名单收敛进 <available_skills>，下一轮恢复全部 | ❌ | Error: token=SKL1-A-mxe57532g 的调用缺 SYSTEM 消息 |
| SKL-L2 | SKL-L2 /agui 未开启实例不被服务（缺省关闭装配） | ✅ |  |
| SP1 | SP1 阶段进度兜底帧序 + 回放 + 历史 | ❌ | Error: 帧序：AGENT_START,MODEL_CALL_START,TOOL_CALL_START,TOOL_CALL_DELTA,TOOL_CALL_DELTA,TOOL_CALL_DELTA,TOOL_CALL_DELTA,TOOL_CALL_DELTA,TOOL_CALL_DELTA,TOOL_CALL |
| TL-L1 | TL-L1 会话级工具白名单收敛进模型请求，下一轮恢复全集 | ❌ | Error: 白名单内 MCP 工具未进模型请求（metadata 传递链路断） |
| TL-L2 | TL-L2 白名单外 MCP 工具调用不被执行，DENIED 结果注入会话归档 | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoBe[2m([22m[32mexpected[39m[2m) // Object.is equality[22m |
| X1 | X1 前缀头下 file_ready.download_url 携带完整路径（含尾斜杠归一） | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoMatch[2m([22m[32mexpected[39m[2m)[22m |
| X2 | X2 agent-card url 头注入填充与对照（直连空串） | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoBe[2m([22m[32mexpected[39m[2m) // Object.is equality[22m |
| X3 | X3 GET / endpoints 前缀化 + base_url（多值头取首） | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoBe[2m([22m[32mexpected[39m[2m) // Object.is equality[22m |
| X4 | X4 /metadata includeDetails endpoints 前缀化 + base_url | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoBe[2m([22m[32mexpected[39m[2m) // Object.is equality[22m |
| X5 | X5 对照组：无头时 endpoints 根路径且无 base_url 键 | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoBe[2m([22m[32mexpected[39m[2m) // Object.is equality[22m |

## api-models（✅ 0 / ❌ 7 / 🚫 0 / ⏭️ 0 / ⬜ 0，共 7）

| ID | 用例 | 结果 | 说明 |
|---|---|---|---|
| MOD1 | MOD1 托管模型 CRUD、掩码、禁用过滤与系统模型只读 | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoBe[2m([22m[32mexpected[39m[2m) // Object.is equality[22m |
| MOD2 | MOD2 模型连接测试使用目标配置，失败返回 502 | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoBe[2m([22m[32mexpected[39m[2m) // Object.is equality[22m |
| MOD3 | MOD3 会话 PATCH 切换模型并影响下一轮真实 LLM 请求 | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoBe[2m([22m[32mexpected[39m[2m) // Object.is equality[22m |
| MOD4 | MOD4 新采样参数契约：provider 枚举/effort 格式/penalty 范围 400 与回显三态 | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoBe[2m([22m[32mexpected[39m[2m) // Object.is equality[22m |
| MOD5 | MOD5 系统模型视图：env 缺省下 provider 默认值与采样参数 null 归一 | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoBe[2m([22m[32mexpected[39m[2m) // Object.is equality[22m |
| MOD6 | MOD6 托管模型方言矩阵：采样参数在 LLM 请求体中的实际落点 | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoBe[2m([22m[32mexpected[39m[2m) // Object.is equality[22m |
| MOD7 | MOD7 env 路径大写 provider 归一：VLLM 注入落 vllm 方言分支而非 openai 兜底 | ❌ | SyntaxError: Unexpected end of JSON input |

## api-multi（✅ 0 / ❌ 0 / 🚫 0 / ⏭️ 0 / ⬜ 8，共 8）

| ID | 用例 | 结果 | 说明 |
|---|---|---|---|
| R1 | R1 completed 续传全量回放 | ⬜ |  |
| R2 | R2 working 跨副本断连续传（尾部事件） | ⬜ |  |
| R3 | R3 同会话并发排队 waiting | ⬜ |  |
| R5 | R5 跨副本并发 confirm 互斥 | ⬜ |  |
| R6 | R6 跨副本事件完整性对账 | ⬜ |  |
| R7 | R7 跨副本会话上下文：A 副本注入 → B 副本对话的系统提示词可见 → LB 回放平级返回 | ⬜ |  |
| R8 | R8 跨副本预置轮：A 副本写入一问一答 → B 副本历史可见，后续提问的模型请求携带这组问答 | ⬜ |  |
| STP2 | STP2 跨副本停止：B 直发 stop → A 流收到 cancelled → status/回放收敛 | ⬜ |  |

## api-multi-kill（✅ 0 / ❌ 0 / 🚫 0 / ⏭️ 0 / ⬜ 1，共 1）

| ID | 用例 | 结果 | 说明 |
|---|---|---|---|
| R4 | R4 kill 执行副本 → 接管 interrupted | ⬜ |  |

## api-protocol（✅ 0 / ❌ 0 / 🚫 0 / ⏭️ 0 / ⬜ 11，共 11）

| ID | 用例 | 结果 | 说明 |
|---|---|---|---|
| GET | GET 未知键 → 404；卡片/metadata 透出 a2a_job.enabled=true | ⬜ |  |
| — | 卡片透出 agent_protocol.enabled=true | ⬜ |  |
| — | 幂等全链路：同键两次提交 → 同一 taskId、idempotent=true、仅建一个任务 | ⬜ |  |
| — | 无 token 一律 401（GET/POST /tasks 与 /tasks/{id} 全路径） | ⬜ |  |
| — | 无/错 token 一律 401（POST/GET 全路径） | ⬜ |  |
| — | 未启用 A2A Job 的存量服务 /a2a/jobs 不可达（P0-1 守卫：条件装配关端点） | ⬜ |  |
| — | 未启用协议的存量服务无 /tasks 端点，基础链路不受影响 | ⬜ |  |
| — | 正确 token + 非法提交体 → 认证通过进入参数处理（非 401/404） | ⬜ |  |
| — | 正确 token + 非法键/空 text → 400 | ⬜ |  |
| — | 正确 token 通过认证：未知任务按 SDK 契约返回 error 体（非 401） | ⬜ |  |
| — | 错 token 一律 401 | ⬜ |  |

## api-protocol-multi（✅ 0 / ❌ 0 / 🚫 0 / ⏭️ 0 / ⬜ 7，共 7）

| ID | 用例 | 结果 | 说明 |
|---|---|---|---|
| P1 | P1 跨副本委派：LB 随机路由 spawn → 完成 → lead 收割汇总 | ⬜ |  |
| P2 | P2 lead 副本 kill：registry 重建后另一副本接管轮询与收割 | ⬜ |  |
| P3 | P3 member 事件跨副本对账：A 受理的任务 B 可 /events 全量回放 | ⬜ |  |
| P4 | P4 TTL 治理恰好一次：过期远程行收口且不重复 resume | ⬜ |  |
| P5 | P5 双副本无粘性冒烟：LB 入口 /status 与 /health 对随机路由透明 | ⬜ |  |
| P6 | P6 存量零影响：协议关实例无 /tasks 端点（T8 口径） | ⬜ |  |
| P7 | P7 A2A Job：同键两次提交（LB 随机路由）→ 同一 taskId、idempotent 收敛 | ⬜ |  |

## api-reload（✅ 0 / ❌ 1 / 🚫 0 / ⏭️ 2 / ⬜ 0，共 3）

| ID | 用例 | 结果 | 说明 |
|---|---|---|---|
| RL1 | RL1 reload 状态与单 MCP server 原地重载 | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoBe[2m([22m[32mexpected[39m[2m) // Object.is equality[22m |
| RL2 | RL2 auto 识别仅 MCP 文件变化并保持 agent 引用 | ⏭️ |  |
| RL3 | RL3 auto 整包重建更新卡片与系统提示，非法配置保持旧版本 | ⏭️ |  |

## api-router（✅ 0 / ❌ 0 / 🚫 0 / ⏭️ 0 / ⬜ 8，共 8）

| ID | 用例 | 结果 | 说明 |
|---|---|---|---|
| RT1 | RT1 前缀路由主链路（rewrite 剥前缀） | ⬜ |  |
| RT2 | RT2 agent-card url 经 router 填充外部基址（X-Forwarded-Prefix 端到端） | ⬜ |  |
| RT3 | RT3 chat SSE 经 router：file_ready.download_url 带前缀 + 经 router 下载走通 | ⬜ |  |
| RT4 | RT4 Debug Console：尾斜杠 302 带前缀 + 静态资源经前缀可达 | ⬜ |  |
| RT5 | RT5 SSE 断线续传经前缀（durable 回放） | ⬜ |  |
| RT6 | RT6 负向语义：/ 前缀外 404 / 大小写敏感 | ⬜ |  |
| RT7 | RT7 上传经前缀（client_max_body_size 不阻拦常规上传） | ⬜ |  |
| RT8 | RT8 endpoints 广告带前缀 + base_url（经真实 router 而非头注入） | ⬜ |  |

## api-sandbox（✅ 0 / ❌ 0 / 🚫 0 / ⏭️ 1 / ⬜ 28，共 29）

| ID | 用例 | 结果 | 说明 |
|---|---|---|---|
| STP1 | STP1 运行中 turn 停止全链路：202 受理 → cancelled 终态 → status/history 归档 | ⬜ |  |
| STP1b | STP1b 首事件前停止：不出现 409 turn_not_ready（oa-1110 #29 回归） | ⬜ |  |
| X-ENV-1 | X-ENV-1 接口写入 → 后续命令自动加载（execd 每条命令重读） | ⬜ |  |
| X-ENV-2 | X-ENV-2 合并更新：未修改的键保持生效 | ⬜ |  |
| X-ENV-3 | X-ENV-3 镜像脚本写入的 PATH 行保留（不整文件覆盖） | ⬜ |  |
| X-ENV-4 | X-ENV-4 值含单引号（非首字符）→ 允许且字面保留 | ⬜ |  |
| X-ENV-5 | X-ENV-5 沙箱不存在 → 404（不做兜底） | ⬜ |  |
| X-ENV-6 | X-ENV-6 旧/新版 execd 均无法无损表达的值 → 400 | ⬜ |  |
| X-ENV-8 | X-ENV-8 发布失败 → 502 → sidecar 未推进 → 调用方重试收敛 | ⬜ |  |
| X1 | X1 沙箱模式启动与首个 create | ⬜ |  |
| X10 | X10 管理面 PUT 用户技能 → 下一 turn 物化进容器（mock fileOps 证据） | ⬜ |  |
| X11 | X11 管理面 DELETE → tombstone 防复活（同会话同代容器 syncBack 仲裁）+ 物化不再投影 | ⬜ |  |
| X15 | X15 Channel 链路（/threads/chat）per-user 技能物化（issue #52 回归） | ⬜ |  |
| X16 | X16 二进制上传注入后字节逐位一致（execd 原样落盘，无 base64 损坏） | ⬜ |  |
| X17 | X17 同名上传唯一化注入（_1 后缀，两份内容互不覆盖） | ⬜ |  |
| X18 | X18 投影新鲜度（PR-4b）：farm 关闭 = 包技能不投放，tar 回落已退役（E-SKILL-4） | ⬜ |  |
| X19 | X19 双会话并发沙箱 turn 互不干扰（#2849 单槽互踩回归） | ⬜ |  |
| X2 | X2 Shell 执行（受控白名单） | ⬜ |  |
| X20 | X20 同用户两会话并发沙箱执行（锁粒度回归） | ⬜ |  |
| X21 | X21 会话隔离：上传件 bind-at-use，不跨 session 重放（issue #345） | ⬜ |  |
| X21b | X21b 上传越权：他人 session 调 /files/upload → 404 session_not_found（issue #411） | ⬜ |  |
| X22 | X22 容器换代幂等重放：同路径重注入，无 _N 漂移（issue #345） | ⬜ |  |
| X23 | X23 present 交付通道：>50MB stat 快速拒绝无传输，≤50MB 流式交付全链路（issue #345） | ⬜ |  |
| X3 | X3 沙箱文件写读 + 跨会话（USER 复用） | ⏭️ | 上游 skip/fixme |
| X4 | X4 USER 级工作区持久化与跨用户隔离 | ⬜ |  |
| X6 | X6 容器 GC → connect 404 降级 create | ⬜ |  |
| X7 | X7 命令失败传播（exit code 经文本返回） | ⬜ |  |
| X8 | X8 pending 上限与用户隔离（沙箱挂账态专属） | ⬜ |  |
| X9 | X9 文件交付全链路（write→present→file_ready→下载） | ⬜ |  |

## api-sandbox-lifecycle（✅ 0 / ❌ 0 / 🚫 0 / ⏭️ 0 / ⬜ 12，共 12）

| ID | 用例 | 结果 | 说明 |
|---|---|---|---|
| L1 | L1 配额上限：同 user 第 3 会话 user_quota_exhausted 可感知（SSE 帧或预检 409 同构载荷） | ⬜ |  |
| L13 | L13 幽灵占额修正（PENDING 不变量）：计数偏大 + 陈旧 PENDING 注入 → 新会话 acquire 必须成功 | ⬜ |  |
| L15 | L15 A2A 长任务不被抢 + 结束后停止续期（A2A 无 turn_lease 靠 updated_at 判 busy） | ⬜ |  |
| L16 | L16 注册表超龄剔除：挂死 turn（SSE 断连）→ bornAt 超龄强制剔除 + 续期停止 | ⬜ |  |
| L17 | L17 renew 404 剔除：mock 故障注入 → 注册表剔除 + 绑定懒剔除（配额即时释放） | ⬜ |  |
| L2 | L2 chat 预检 409 + bindings 明细（state 字段区分执行中） | ⬜ |  |
| L20 | L20 假 409 修正：过期死绑定不计入预检 → 放行 + exec 懒剔除后成功 | ⬜ |  |
| L4 | L4 T2 turn 收尾刷新：renew-expiration 被调用（T2/stop 终刷） | ⬜ |  |
| L5a | L5a T3 LLM-only 长轮次续期：无工具调用的长 turn 内 renew ≥ 1（turn 信号兜住 call 间隙） | ⬜ |  |
| L5b | L5b T3 长 exec 命令续期：sleep 12s（> 2×RENEW）执行全程 renew ≥ 1 | ⬜ |  |
| L6 | L6 create 透传 extensions.poolRef + L7 metadata.session_id 注入 | ⬜ |  |
| L8 | L8 总开关回退：SANDBOX_LIFECYCLE_ENABLED=false → 超配额不抛异常、TTL 不刷新（行为=基线） | ⬜ |  |

## api-sandbox-lifecycle-multi（✅ 0 / ❌ 0 / 🚫 0 / ⏭️ 0 / ⬜ 3，共 3）

| ID | 用例 | 结果 | 说明 |
|---|---|---|---|
| M1 | M1 双副本并发 acquire 同 user：② CAS 串行化 + 计数==行数 | ⬜ |  |
| M2 | M2 L21 多副本变体：他副本 ⑤c 改绑后，受害会话 P3 闲置重入被归属校验拦截（降级重建，不重连易主沙箱） | ⬜ |  |
| M3 | M3 双副本并发 ⑤c：同 victim 至多一方改绑成功（updated_at 快照乐观校验，终审 d2） | ⬜ |  |

## api-sandbox-lifecycle-reuse（✅ 0 / ❌ 0 / 🚫 0 / ⏭️ 0 / ⬜ 10，共 10）

| ID | 用例 | 结果 | 说明 |
|---|---|---|---|
| L10 | L10 debug 端点：绑定表 + turn_running（双事实源派生）正确 | ⬜ |  |
| L11 | L11 定时清理：短保留窗口 + 测试钩子触发 → 过期行删 + count 重算 + 空锚行删（重跑幂等） | ⬜ |  |
| L12 | L12 租约硬释放不误判：>1min 长命令执行中（turn_lease 已消失）⑤ 不改绑该会话 | ⬜ |  |
| L14 | L14 被抢会话不重连易主沙箱：归属校验拦截 → 降级重建 + 换代提示帧 | ⬜ |  |
| L18a | L18a 挂起保留窗：ask 挂起 → 保留窗内持续续期不可被 ⑤ 调度 → confirm 恢复同沙箱 | ⬜ |  |
| L18b | L18b 保留窗过期：保留窗后 A 行可被 ⑤ 改绑，A 过期 confirm → 新 sandboxId + 换代提示帧 | ⬜ |  |
| L19 | L19 同 user 继承残留（契约钉死）：LRU 复用后新会话可见旧会话工作区文件 | ⬜ |  |
| L21 | L21 wrapReused 换代后历史上传件重注入（注入备忘失效，issue #413） | ⬜ |  |
| L3 | L3 LRU 复用：占满后空闲行被继承（同 sandboxId + renew 计数 +1） | ⬜ |  |
| L9 | L9 到期重建：/admin/destroy 模拟 GC → 下 turn 重建 + 新绑定（对 turn 透明） | ⬜ |  |

## ui（✅ 1 / ❌ 22 / 🚫 0 / ⏭️ 2 / ⬜ 0，共 25）

| ID | 用例 | 结果 | 说明 |
|---|---|---|---|
| U-SK1 | U-SK1 用户技能面板提示文案分档（非沙箱 / 沙箱） | ❌ | Error: [2mexpect([22m[31mlocator[39m[2m).[22mtoContainText[2m([22m[32mexpected[39m[2m)[22m failed |
| U-SK2 | U-SK2 加载用户 → 编辑保存 → 删除 → 从包内下发 | ❌ | Error: [2mexpect([22m[31mlocator[39m[2m).[22mtoBeVisible[2m([22m[2m)[22m failed |
| U-SK3 | U-SK3 并发加载不错位：行操作永远作用于该行对应的用户 | ❌ | Error: [2mexpect([22m[31mlocator[39m[2m).[22mtoBeVisible[2m([22m[2m)[22m failed |
| U-SK4 | U-SK4 明细读取 5xx 不得当成“技能不存在”回落空内容新建 | ❌ | Error: [2mexpect([22m[31mlocator[39m[2m).[22mtoBeVisible[2m([22m[2m)[22m failed |
| U-SK5 | U-SK5 索引触顶截断必须显式提示（不得把子集当全集） | ❌ | Error: [2mexpect([22m[31mlocator[39m[2m).[22mtoContainText[2m([22m[32mexpected[39m[2m)[22m failed |
| U-SK6 | U-SK6 索引接口失败必须醒目提示（不得静默显示 0 user(s)） | ❌ | Error: [2mexpect([22m[31mlocator[39m[2m).[22mtoContainText[2m([22m[32mexpected[39m[2m)[22m failed |
| U-SK7 | U-SK7 删除标记（tombstone）与写入栅栏必须显式提示 | ❌ | Error: [2mexpect([22m[31mlocator[39m[2m).[22mtoBeVisible[2m([22m[2m)[22m failed |
| U1 | U1 模块渲染冒烟（10 路由无报错） | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoBeGreaterThanOrEqual[2m([22m[32mexpected[39m[2m)[22m |
| U10 | U10 附件上传对话（UI 面） | ❌ | TimeoutError: locator.setInputFiles: Timeout 15000ms exceeded. |
| U11 | U11 文件交付下载卡片与历史回放 | ⏭️ | 上游 skip/fixme |
| U13 | U13 OAF 打包下载卡片（实时渲染 + 历史回放） | ❌ | TimeoutError: locator.fill: Timeout 15000ms exceeded. |
| U14 | U14 会话模型切换：下拉选择→绑定生效→切会话恢复→新建重置 | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoBe[2m([22m[32mexpected[39m[2m) // Object.is equality[22m |
| U14b | U14b 绑定模型删除回落 system + 禁用模型切换失败回滚 | ❌ | Error: [2mexpect([22m[31mreceived[39m[2m).[22mtoBe[2m([22m[32mexpected[39m[2m) // Object.is equality[22m |
| U15 | U15 压缩分隔条历史回放（归档合并视图渲染） | ❌ | Error: Table 'agent_framework_e2e.session_message' doesn't exist |
| U16 | U16 分段渲染顺序（开场文本先于工具组：实时流 + blocks 历史回放） | ❌ | TimeoutError: locator.fill: Timeout 15000ms exceeded. |
| U17 | U17 /debug-agui/ 页面启动冒烟：无脚本错误，入口 JS/CSS 资源齐全且全部 200 | ✅ |  |
| U18 | U18 阶段时间线渲染：兜底阶段帧落为 1 步，折叠态可来回切换 | ❌ | TimeoutError: locator.fill: Timeout 15000ms exceeded. |
| U19 | U19 终态错误不重连：流内终态 error 帧直接收尾；续传 4xx 不再退避重试 | ❌ | TimeoutError: locator.fill: Timeout 15000ms exceeded. |
| U2 | U2 基础对话流式回复 | ❌ | TimeoutError: locator.fill: Timeout 15000ms exceeded. |
| U3 | U3 会话列表与回放 | ❌ | TimeoutError: locator.fill: Timeout 15000ms exceeded. |
| U4 | U4 HITL 批准全流程与恢复流工具摘要 | ❌ | TimeoutError: locator.fill: Timeout 15000ms exceeded. |
| U5 | U5 HITL 拒绝 | ❌ | TimeoutError: locator.fill: Timeout 15000ms exceeded. |
| U6 | U6 MCP App 卡片全链路 | ❌ | TimeoutError: locator.fill: Timeout 15000ms exceeded. |
| U7 | U7 刷新恢复（working 态续传） | ❌ | TimeoutError: locator.fill: Timeout 15000ms exceeded. |
| U8 | U8 刷新恢复（waiting_confirm 确认卡重建） | ⏭️ | 上游 skip/fixme |

## ui-multi（✅ 0 / ❌ 0 / 🚫 0 / ⏭️ 0 / ⬜ 1，共 1）

| ID | 用例 | 结果 | 说明 |
|---|---|---|---|
| U9 | U9 多副本 LB 页面冒烟与刷新续传 | ⬜ |  |
