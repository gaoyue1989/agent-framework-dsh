/**
 * OAF 对外面插件（C1/C2/C3/C6/C12）——与 agent-framework 对外 API 契约对齐
 * （api-frontend-sse.md / api-thread-spec / e2e api-core 套件为验收基准）。
 *
 * 端点全景（本文件实现）：
 * - 对话：POST /threads/chat（单次流 SSE）、GET /threads/{sid}/subscribe、/status
 * - 会话：GET /threads、GET /threads/{sid}、PATCH /threads/{sid}（title/model）、
 *   DELETE /threads/{sid}（级联清理）、GET /threads/{sid}/history、/llm-calls
 * - HITL：POST /threads/{sid}/confirm、/confirm-stream（approval 接缝桥接，H1-H6）
 * - 文件：POST /files/upload、GET /files/{fileId}（校验矩阵 / inline / RFC5987 / 代理回源）
 * - 元数据：/、/health、/metadata、/system-prompt、/.well-known/agent-card.json、
 *   /tools（includeInternal）、/mcp、/skills
 *
 * 架构对位见各节注释；已知差距见仓库 README（S5 userHeaders 注入、MCP Apps 代理、
 * A2A JSON-RPC、归档双源 history、models CRUD 等属 M1-M3 后续）。
 *
 * @module @oaf/oaf-server
 */
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Service } from '@deepseek-ai/cordis';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { admitEncodedImages } from '@deepseek-ai/dsh-attachment';
import { createPool, ensureDatabase, migrate, withTxn, resolveTablePrefix, prefixSqlTables } from '@oaf/oaf-common';
import { AF_CUSTOM_TOOL_NAMES, AF_TOOL_SCHEMAS } from '@oaf/oaf-contract/af-tool-catalog';
import { badRequest, fileTooLargeError, internalError, requestRejected, threadNotFound } from '@oaf/oaf-contract/errors';
import {
  DEFAULT_STRUCTURED_OUTPUT_MODE,
  parseStructuredOutputModeStrict,
  resolveStructuredOutputMode,
  validateOutputSchema,
} from '@oaf/oaf-contract/structured-output';
import { PLACEHOLDER_USER, isOwner, isReservedSessionId, normalizeRequester, ownedBy } from '@oaf/oaf-contract/identity';
import { formatUtcDateTime, utcDateTimeToMs } from '@oaf/oaf-contract/time';
import { evaluateSingleByteRange, isInlinePreviewable, javaUrlEncode, needsCspSandbox } from '@oaf/oaf-contract/file-download';
import { captureChatHeaders, injectToolArguments, outboundMeta, redactArgumentsForTracing, resolveInjectedHeaders } from '@oaf/oaf-loader/mcp-headers';
import { directMcpToolCall, formatReloadResult, formatReloadStatus, parseReloadRequest } from '@oaf/oaf-loader';
import { buildChatUrl } from '@oaf/oaf-llm/openai-wire';
import { managedRouteFromConfig } from '@oaf/oaf-llm';
import { SandboxLifecycleManager } from '@oaf/oaf-tools/sandbox-world';
import { createSandboxTools, OPEN_SANDBOX_IMAGE_DEFAULT, resolveInSandboxWorkspace } from '@oaf/oaf-tools/sandbox-tools';
import { createSandbox, deleteSandbox, renewExpiration, pingAlive, uploadFile, downloadFile, fileInfo, execCommand } from '@oaf/oaf-tools/opensandbox-client';
import { accessSync, constants, readFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, lstatSync, writeFileSync } from 'node:fs';
import { externalBase, externalUrlAllowlisted, forwardedPrefix, safeLocationPrefix } from '@oaf/oaf-contract/external-url';
import { buildZip, sanitizeEntryBase } from '@oaf/oaf-contract/zip-writer';
import { isMcpToolHidden } from '@oaf/oaf-contract/mcp-visibility';
import { buildSystemPrompt, loggedSystemText, mcpServersSection, presetLoggedSystemText } from './af-prompt.js';
import { AF_SAMPLING, isBusinessTool, projectRequest, resolveToolWhitelist, simpleMessages, visibleToolSchemas } from './model-wire.js';
import { TITLE_CALL_TIMEOUT_MS, TITLE_MAX_INPUT_LEN, TITLE_MAX_OUTPUT_TOKENS, TITLE_SYSTEM_PROMPT, fallbackTitle, sanitizeTitle } from './title.js';
import { SessionEventStore, createEventLogFromEnv } from './event-store.js';
import { buildToolsView } from './tools-view.js';
import {
  DEFAULT_FLUSH_PROMPT, MemoryFlushThrottle, appendLedger, buildFlushInput, createTranscript, isNoReply, ledgerPath,
  readTextOrNull, serializeConversation,
} from './memory-flush.js';
import { headerUserId, pathSessionId, readBody, readJson, requesterOf, requestPath, sendHttpError, sendJson, sendNotFound, sendSpringNotFound } from './http.js';
import { SseWriter, controlFrames } from './sse.js';
import { createTurnSerializer, resultStartFrame, settledEventFrames, liveStreamFrames, textOfBlocks, frameUsage, turnEndFrames, parseStructuredOutputJson, structuredOutputFrame } from './frames.js';
import { parseStageContent } from '@oaf/oaf-contract/stage-progress';
import { DEFAULT_HISTORY_LIMIT, TOOL_OUTPUT_MAX_CHARS, UPLOAD_SECTION_MARKER, maskSensitiveText, maskSensitiveTextBounded, mergeHistory, pendingConfirmView, stateOnlyView } from './history-view.js';
import { cleanupStaleSkillTempEntries, parseMultipartFiles, processSkillBatchUpload, resolveTurnSystemPrompt, skillTempRootDir } from './skill-batch.js';
import { METADATA_CONFIRM_REQUEST_REPLY_ID, archiveRecords, directClosingNode, historyNodes } from './history-nodes.js';
import { SessionMessageStore } from './session-archive.js';
import { SessionCleanupService } from './session-cleanup.js';
import { ToolAuditStore } from './tool-audit.js';
import { MonitorService } from './monitor.js';
import { UiContextStore, validateUpsertBody } from './ui-context.js';
import { ModelCatalog, ModelConfigStore, SYSTEM_MODEL_ID, blankToNull, isSystemSelection, maskKey, normEffort, normKey,
  systemLlmFromEnv, validateLengths, validateSamplingParams, validateStructuredOutputMode } from './model-catalog.js';
import { JevMissingToolJudgeClient } from './guard-judge-client.js';
import { GUARD_JUDGE_LOG_DDL, GuardJudgeLogStore } from './guard-judge-log.js';
import { MissingToolGuard, readMissingToolGuardConfig } from './missing-tool-guard.js';
import { SkillStateStore, UserSkillStore, filterSkillNamesByWhitelist, injectSkillReferences, isDeletableSkillName,
  isValidSkillName, isValidUserId, isValidSkillFilePath, normalizeSkillWhitelist, parseSkillFrontmatter,
  parseSkillReferences, parseSkillsQueryParam, stripInjectedSkills } from './user-skills.js';
import {
  MAX_USER_SKILL_ZIP_BYTES,
  buildSkillsBundleZip,
  buildUserSkillZip,
  computeSkillsBundleVersion,
  decodeSkillText,
  extractUserSkillFromZip,
  skillDownloadContentDisposition,
  validateUserSkillZip,
} from './skill-bundle.js';
import { createLoopGuard, parseLoopGuardConfig, sanitizeDeniedToolsSystemPrompt } from './loop-guard.js';
import {
  ConnectorError,
  DynamicConnectorService,
  parseDynamicConnectorConfig,
  validateConnectorSpecs,
} from './dynamic-connectors.js';
import { evictToolOutput, parseHarnessConfig } from './harness-config.js';
import {
  REMOTE_TASK_REGISTRY_DDL,
  STATUS_TERMINAL,
  upgradeConfirmContextSchema,
  RemoteTaskRegistryStore,
  RemoteConfirmBridge,
} from './remote-task-registry.js';
import {
  MetricsRegistry,
  createActuatorServer,
  resolveManagementPort,
} from './actuator-server.js';
import {
  parseBrowserConfig,
  BrowserTakeoverManager,
  createBrowserUpgradeHandler,
} from './browser-control.js';
import {
  parseOpenVikingConfig,
  OpenVikingClient,
} from './openviking-client.js';
import {
  parseFileS3Config,
  parseSkillS3Config,
  S3StorageClient,
  SkillS3SyncService,
} from './s3-storage.js';
import { SandboxBindingStore } from './sandbox-binding-store.js';
import { DbSandboxLifecycleManager, parseJvmProp } from './sandbox-lifecycle.js';
import { resultStateOf } from './history-nodes.js';
import { deriveStatus, isTerminalType, probeTurn } from './status.js';
import { tailStream } from './tailer.js';
import {
  createAguiCodec, createAguiTailRenderer, customFrame, extractLatestUserText,
  isAguiEnabled, isDebugAguiEnabled, resolveAguiTools, resolveForwardedList,
  resolveForwardedString, runErrorFrame, runFinishedFrame, runStartedFrame,
  translateResumes,
} from './agui.js';
import {
  PROTOCOL_TOKEN_HEADER,
  ProtocolEventBus,
  ProtocolTaskStore,
  agentProtocolStatus as buildAgentProtocolStatus,
  createAgentSpawnTool,
  extractRemoteSubagents,
  parseRemoteHeaders,
  readProtocolConfig,
  validateProtocolConfig,
  verifyProtocolToken,
} from './agent-protocol.js';
import {
  A2A_JOB_TOKEN_HEADER,
  A2aJobRedisStore,
  A2aJobService,
  KEY_PATTERN as A2A_JOB_KEY_PATTERN,
  JobConflictException,
  JobInvalidException,
  JobUnavailableException,
  SendRejectedException,
  readA2aJobConfig,
  validateA2aJobConfig,
} from './a2a-job.js';

export const name = 'oaf-server';
/** 服务依赖：webserver（路由）+ agents（协议驱动）+ sessionPersistence（resume/history）+ oafLoader（包元数据）+ oafTools（内置工具）。 */
export const inject = ['webServer', 'agents', 'sessionPersistence', 'oafLoader', 'oafTools', 'tools', 'attachments', 'llm', 'oafLlm'];

export const MIGRATIONS = [
  {
    version: 1,
    name: 'oaf-server-v1',
    sql: [
      `CREATE TABLE IF NOT EXISTS session_event (
         session_id VARCHAR(255) NOT NULL,
         seq BIGINT NOT NULL,
         event_type VARCHAR(64) NOT NULL,
         reply_id VARCHAR(64) NOT NULL DEFAULT '',
         payload JSON NOT NULL,
         created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
         PRIMARY KEY (session_id, seq),
         KEY idx_session_created (session_id, created_at)
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS session_user (
         session_id VARCHAR(255) NOT NULL PRIMARY KEY,
         user_id VARCHAR(255) NOT NULL,
         title VARCHAR(255) NOT NULL DEFAULT '',
         model VARCHAR(128) NOT NULL DEFAULT '',
         created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
         updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
         KEY idx_user_updated (user_id, updated_at)
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    ],
  },
  {
    version: 2,
    name: 'oaf-server-hitl-v2',
    sql: [
      // AF confirm_context 同构：CAS 防重复消费（consumed 0→1）
      `CREATE TABLE IF NOT EXISTS confirm_context (
         session_id VARCHAR(255) NOT NULL PRIMARY KEY,
         tool_calls_json MEDIUMTEXT NOT NULL,
         reply_id VARCHAR(64) NOT NULL DEFAULT '',
         decision VARCHAR(16) NOT NULL DEFAULT '',
         created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
         consumed TINYINT(1) NOT NULL DEFAULT 0
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      // LLM 调用记录（/threads/{sid}/llm-calls 数据源；llm/stream 观测写入）
      `CREATE TABLE IF NOT EXISTS llm_call (
         id BIGINT AUTO_INCREMENT PRIMARY KEY,
         session_id VARCHAR(255) NOT NULL,
         call_id VARCHAR(64) NOT NULL,
         model VARCHAR(128) NOT NULL DEFAULT '',
         request_json MEDIUMTEXT NOT NULL,
         created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
         KEY idx_session (session_id, created_at)
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `ALTER TABLE session_user ADD COLUMN title_source VARCHAR(16) NOT NULL DEFAULT ''`,
    ],
  },
  {
    version: 3,
    name: 'oaf-server-llm-calls-v3',
    sql: [
      'ALTER TABLE llm_call ADD COLUMN response_json MEDIUMTEXT NULL',
      'ALTER TABLE llm_call ADD COLUMN created_ms BIGINT NULL',
    ],
  },
  {
    version: 4,
    name: 'oaf-server-turn-intent-v4',
    sql: [
      // AF turn_intent 同构：排队 turn 的意图行（同一 session 只留最新一条，reply_id 做栅栏）
      `CREATE TABLE IF NOT EXISTS turn_intent (
         session_id VARCHAR(255) NOT NULL PRIMARY KEY,
         reply_id VARCHAR(64) NOT NULL,
         state VARCHAR(16) NOT NULL,
         error_text TEXT NULL,
         created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
         expires_at DATETIME(3) NOT NULL,
         KEY idx_expires (expires_at)
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    ],
  },
  {
    version: 5,
    name: 'oaf-server-session-context-v5',
    sql: [
      // AF session_context 同构（接口级）：会话级上下文注入条目，同 key 覆盖（CX 组）
      `CREATE TABLE IF NOT EXISTS session_context (
         session_id VARCHAR(255) NOT NULL,
         ctx_key VARCHAR(64) NOT NULL,
         title VARCHAR(255) NOT NULL DEFAULT '',
         content MEDIUMTEXT NOT NULL,
         created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
         updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
         PRIMARY KEY (session_id, ctx_key)
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    ],
  },
  {
    version: 6,
    name: 'oaf-server-direct-return-v6',
    sql: [
      // 结果直返留痕（DR 组）：直返工具结果的原始 MCP 块。dsh 会话日志放不下自定义事件类型，
      // 直返收尾消息（history 的 generate_reason=TOOL_RETURN_DIRECT、模型侧回喂的助手消息）由这张表重建
      `CREATE TABLE IF NOT EXISTS direct_return (
         session_id VARCHAR(255) NOT NULL,
         call_id VARCHAR(128) NOT NULL,
         reply_id VARCHAR(64) NOT NULL DEFAULT '',
         last_call_id VARCHAR(128) NOT NULL DEFAULT '',
         blocks_json MEDIUMTEXT NOT NULL,
         created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
         PRIMARY KEY (session_id, call_id)
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    ],
  },
  {
    version: 7,
    name: 'oaf-server-session-message-v7',
    sql: [
      // AF session_message 同构（V5 基线 + V14 trace_id）：会话消息轨归档（history 合并视图 / 运营监控的数据源）。
      // (session_id, msg_id) 幂等唯一键；同消息多次落库按「文本取最长、状态取最新」合并
      `CREATE TABLE IF NOT EXISTS session_message (
         id BIGINT AUTO_INCREMENT PRIMARY KEY,
         session_id VARCHAR(255) NOT NULL,
         msg_id VARCHAR(128) NOT NULL,
         kind VARCHAR(32) NOT NULL DEFAULT 'message',
         role VARCHAR(32) DEFAULT NULL,
         reply_id VARCHAR(64) DEFAULT NULL,
         trace_id VARCHAR(32) DEFAULT NULL,
         msg_data LONGTEXT NOT NULL,
         created_at DATETIME(3) NOT NULL,
         updated_at DATETIME(3) NOT NULL,
         UNIQUE KEY uk_session_msg (session_id, msg_id),
         KEY idx_session_id (session_id, id)
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    ],
  },
  {
    version: 8,
    name: 'oaf-server-tool-audit-v8',
    sql: [
      // AF tool_audit_log 同构（V1 基线 + V17 result_state / idx_tool_created / idx_tool_call_id）：
      // 工具调用轻量审计——每次调用 2 行（TOOL_CALL_START + TOOL_RESULT_END），运营监控的数据源
      `CREATE TABLE IF NOT EXISTS tool_audit_log (
         id BIGINT AUTO_INCREMENT PRIMARY KEY,
         session_id VARCHAR(255) NOT NULL,
         tool_name VARCHAR(255) NOT NULL,
         tool_call_id VARCHAR(64) DEFAULT NULL,
         state VARCHAR(32) DEFAULT NULL,
         result_state VARCHAR(32) DEFAULT NULL,
         payload_json MEDIUMTEXT,
         created_at DATETIME(3) NOT NULL,
         KEY idx_session (session_id, id),
         KEY idx_created_at (created_at),
         KEY idx_tool_created (tool_name, created_at),
         KEY idx_tool_call_id (tool_call_id)
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
    ],
  },
  {
    version: 9,
    name: 'oaf-server-confirm-key-v9',
    sql: [
      // AF V7：confirm_context 多行化——confirm_key 本地 HITL 恒 'local'，远程确认行 'task:{task_id}' 独立 TTL
      // （运营监控的待确认判据按 confirm_key 分档）。主键演进到 (session_id, confirm_key) 随 HITL/A2A 阶段接入
      "ALTER TABLE confirm_context ADD COLUMN confirm_key VARCHAR(191) NOT NULL DEFAULT 'local' AFTER session_id",
      // AF V1 基线的 created_at 索引：待确认扫描与过期清理走它
      'ALTER TABLE confirm_context ADD KEY idx_created_at (created_at)',
      // 会话标题列宽对齐 AF session_user.remark（VARCHAR(512)）
      "ALTER TABLE session_user MODIFY COLUMN title VARCHAR(512) NOT NULL DEFAULT ''",
    ],
  },
  {
    version: 10,
    name: 'oaf-server-ui-context-v10',
    sql: [
      // AF V1 基线同构：MCP Apps 卡片的会话级模型上下文（POST /mcp/ui-context 覆盖式落库，
      // 下轮 system prompt 静默注入；SessionCleanupService 的 ui_context 清理走 hooks）
      `CREATE TABLE IF NOT EXISTS ui_context (
         session_id VARCHAR(255) NOT NULL PRIMARY KEY,
         content TEXT NULL,
         structured_context MEDIUMTEXT NULL,
         updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
    ],
  },
  {
    version: 11,
    name: 'oaf-server-model-config-v11',
    sql: [
      // AF V1 基线同构（model_config）：托管模型 + default / fallback 行内标记（单语句原子替换）
      `CREATE TABLE IF NOT EXISTS model_config (
         id VARCHAR(64) NOT NULL PRIMARY KEY,
         name VARCHAR(128) NOT NULL,
         provider VARCHAR(32) NOT NULL DEFAULT 'openai',
         model_id VARCHAR(128) NOT NULL,
         base_url VARCHAR(512) NOT NULL,
         api_key VARCHAR(512) NULL,
         temperature DOUBLE NOT NULL DEFAULT 0.3,
         max_tokens INT NOT NULL DEFAULT 16384,
         timeout_seconds INT NOT NULL DEFAULT 120,
         enable_thinking TINYINT(1) NOT NULL DEFAULT 0,
         reasoning_effort VARCHAR(16) NULL,
         frequency_penalty DOUBLE NULL,
         context_length INT NOT NULL DEFAULT 0,
         enabled TINYINT(1) NOT NULL DEFAULT 1,
         is_default TINYINT(1) NOT NULL DEFAULT 0,
         is_fallback TINYINT(1) NOT NULL DEFAULT 0,
         created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
         updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
         UNIQUE KEY uk_model_name (name),
         KEY idx_model_is_default (is_default),
         KEY idx_model_is_fallback (is_fallback)
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    ],
  },
  {
    version: 12,
    name: 'oaf-server-skills-v12',
    sql: [
      // 用户 L4 技能（AF UserSkillService 的接口级兼容：独立表替代 agent_fs KV；
      // deleted=1 即墓碑——包内同名技能回落时管理面可见）
      `CREATE TABLE IF NOT EXISTS user_skill (
         user_id VARCHAR(255) NOT NULL,
         name VARCHAR(128) NOT NULL,
         content MEDIUMTEXT NULL,
         version INT NOT NULL DEFAULT 1,
         deleted TINYINT(1) NOT NULL DEFAULT 0,
         updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
         PRIMARY KEY (user_id, name)
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      // 包内技能 L2 开关（AF SkillManageService 的接口级兼容）
      `CREATE TABLE IF NOT EXISTS package_skill_state (
         name VARCHAR(128) NOT NULL PRIMARY KEY,
         disabled TINYINT(1) NOT NULL DEFAULT 0
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    ],
  },
  {
    version: 13,
    name: 'oaf-server-turn-lease-v13',
    sql: [
      // 跨副本 turn 租约（AF V1 基线同构）：PK 冲突 + 过期条件删除 = 接管；心跳续租（20s），
      // TTL 60s（AGENT_CLEANUP_TURN_LEASE_* 与 AF 同名 env）
      `CREATE TABLE IF NOT EXISTS turn_lease (
         session_id VARCHAR(255) NOT NULL PRIMARY KEY,
         token VARCHAR(64) NOT NULL,
         expires_at DATETIME(3) NOT NULL,
         created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
    ],
  },
  {
    version: 14,
    name: 'oaf-server-turn-stop-v14',
    sql: [
      // 跨副本停止请求（AF V1 基线同构）：任意副本受理 → 属主副本轮询派发（turn-stop-design §9）
      `CREATE TABLE IF NOT EXISTS turn_stop (
         session_id VARCHAR(255) NOT NULL PRIMARY KEY,
         reply_id VARCHAR(64) NOT NULL,
         requested_by VARCHAR(255) NULL,
         requested_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
         KEY idx_turn_stop_reply (reply_id),
         KEY idx_turn_stop_requested (requested_at)
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
    ],
  },
  {
    version: 15,
    name: 'oaf-server-sandbox-binding-v15',
    sql: [
      `CREATE TABLE IF NOT EXISTS sandbox_user (
         user_key VARCHAR(255) NOT NULL PRIMARY KEY,
         binding_count INT NOT NULL DEFAULT 0,
         created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
         updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
      `CREATE TABLE IF NOT EXISTS sandbox_binding (
         id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
         user_key VARCHAR(255) NOT NULL,
         session_id VARCHAR(255) NOT NULL,
         sandbox_id VARCHAR(128) NOT NULL,
         expires_at DATETIME(3) NOT NULL,
         created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
         updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
         UNIQUE KEY uk_session (session_id),
         UNIQUE KEY uk_sandbox (sandbox_id),
         KEY idx_user (user_key, expires_at),
         KEY idx_expiry (expires_at)
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
    ],
  },
  {
    version: 16,
    name: 'oaf-server-protocol-task-v16',
    sql: [
      `CREATE TABLE IF NOT EXISTS protocol_task (
         task_id VARCHAR(128) NOT NULL PRIMARY KEY,
         status VARCHAR(32) NOT NULL,
         input_text MEDIUMTEXT NOT NULL,
         output_text MEDIUMTEXT NOT NULL,
         error_text MEDIUMTEXT NULL,
         metadata_json MEDIUMTEXT NOT NULL,
         created_at_ms BIGINT NOT NULL,
         updated_at_ms BIGINT NOT NULL,
         KEY idx_status_updated (status, updated_at_ms)
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
    ],
  },
  {
    version: 17,
    name: 'oaf-server-confirm-system-prompt-v17',
    sql: [
      'ALTER TABLE confirm_context ADD COLUMN system_prompt MEDIUMTEXT NULL',
    ],
  },
  {
    version: 18,
    name: 'oaf-server-model-structured-output-v18',
    sql: [
      `SET @ddl_mc_structured_output = IF(
        (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'model_config'
           AND COLUMN_NAME = 'structured_output_mode') = 0,
        'ALTER TABLE model_config ADD COLUMN structured_output_mode VARCHAR(32) NOT NULL DEFAULT ''without_tools'' AFTER context_length',
        'SELECT 1')`,
      'PREPARE stmt_mc_structured_output FROM @ddl_mc_structured_output',
      'EXECUTE stmt_mc_structured_output',
      'DEALLOCATE PREPARE stmt_mc_structured_output',
    ],
  },
  {
    version: 19,
    name: 'oaf-server-guard-judge-log-v19',
    sql: [GUARD_JUDGE_LOG_DDL],
  },
  {
    version: 20,
    name: 'oaf-server-user-skill-disabled-v20',
    sql: [
      `SET @ddl_us_disabled = IF(
        (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'user_skill'
           AND COLUMN_NAME = 'disabled') = 0,
        'ALTER TABLE user_skill ADD COLUMN disabled TINYINT(1) NOT NULL DEFAULT 0 AFTER deleted',
        'SELECT 1')`,
      'PREPARE stmt_us_disabled FROM @ddl_us_disabled',
      'EXECUTE stmt_us_disabled',
      'DEALLOCATE PREPARE stmt_us_disabled',
    ],
  },
  {
    version: 21,
    name: 'oaf-server-remote-task-registry-v21',
    sql: [REMOTE_TASK_REGISTRY_DDL],
  },
  {
    version: 22,
    name: 'oaf-server-session-protocol-v22',
    sql: [
      `SET @ddl_su_protocol = IF(
        (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'session_user'
           AND COLUMN_NAME = 'protocol') = 0,
        "ALTER TABLE session_user ADD COLUMN protocol VARCHAR(16) NOT NULL DEFAULT 'native' AFTER model",
        'SELECT 1')`,
      'PREPARE stmt_su_protocol FROM @ddl_su_protocol',
      'EXECUTE stmt_su_protocol',
      'DEALLOCATE PREPARE stmt_su_protocol',
    ],
  },
  {
    version: 23,
    name: 'oaf-server-confirm-output-schema-v23',
    sql: [
      `SET @ddl_cc_output_schema = IF(
        (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'confirm_context'
           AND COLUMN_NAME = 'output_schema') = 0,
        'ALTER TABLE confirm_context ADD COLUMN output_schema MEDIUMTEXT NULL',
        'SELECT 1')`,
      'PREPARE stmt_cc_output_schema FROM @ddl_cc_output_schema',
      'EXECUTE stmt_cc_output_schema',
      'DEALLOCATE PREPARE stmt_cc_output_schema',
    ],
  },
  {
    version: 24,
    name: 'oaf-server-confirm-connectors-v24',
    sql: [
      `SET @ddl_cc_connectors = IF(
        (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'confirm_context'
           AND COLUMN_NAME = 'connectors_json') = 0,
        'ALTER TABLE confirm_context ADD COLUMN connectors_json MEDIUMTEXT NULL',
        'SELECT 1')`,
      'PREPARE stmt_cc_connectors FROM @ddl_cc_connectors',
      'EXECUTE stmt_cc_connectors',
      'DEALLOCATE PREPARE stmt_cc_connectors',
    ],
  },
  {
    version: 25,
    name: 'oaf-server-session-archive-ack-v25',
    sql: [
      `CREATE TABLE IF NOT EXISTS session_archive_ack (
        session_id VARCHAR(255) NOT NULL PRIMARY KEY,
        ack_id     BIGINT NOT NULL DEFAULT 0,
        updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    ],
  },
  {
    version: 26,
    name: 'oaf-server-sandbox-idle-v26',
    sql: [
      `SET @ddl_sb_idle = IF(
        (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sandbox_binding'
           AND COLUMN_NAME = 'idle_marked_at') = 0,
        'ALTER TABLE sandbox_binding ADD COLUMN idle_marked_at DATETIME(3) NULL AFTER updated_at',
        'SELECT 1')`,
      'PREPARE stmt_sb_idle FROM @ddl_sb_idle',
      'EXECUTE stmt_sb_idle',
      'DEALLOCATE PREPARE stmt_sb_idle',
    ],
  },
  {
    version: 27,
    name: 'oaf-server-file-asset-versioning-v27',
    sql: [
      `SET @ddl_fa_hash = IF(
        (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'file_asset'
           AND COLUMN_NAME = 'content_hash') = 0,
        'ALTER TABLE file_asset ADD COLUMN content_hash CHAR(64) NULL',
        'SELECT 1')`,
      'PREPARE stmt_fa_hash FROM @ddl_fa_hash',
      'EXECUTE stmt_fa_hash',
      'DEALLOCATE PREPARE stmt_fa_hash',
      `SET @ddl_fa_ver = IF(
        (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'file_asset'
           AND COLUMN_NAME = 'version') = 0,
        'ALTER TABLE file_asset ADD COLUMN version INT NOT NULL DEFAULT 1',
        'SELECT 1')`,
      'PREPARE stmt_fa_ver FROM @ddl_fa_ver',
      'EXECUTE stmt_fa_ver',
      'DEALLOCATE PREPARE stmt_fa_ver',
      `SET @ddl_fa_sup = IF(
        (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'file_asset'
           AND COLUMN_NAME = 'superseded_by') = 0,
        'ALTER TABLE file_asset ADD COLUMN superseded_by VARCHAR(36) NULL',
        'SELECT 1')`,
      'PREPARE stmt_fa_sup FROM @ddl_fa_sup',
      'EXECUTE stmt_fa_sup',
      'DEALLOCATE PREPARE stmt_fa_sup',
      `SET @ddl_fa_idx = IF(
        (SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'file_asset'
           AND INDEX_NAME = 'idx_session_path') = 0,
        'CREATE INDEX idx_session_path ON file_asset (session_id, workspace_path)',
        'SELECT 1')`,
      'PREPARE stmt_fa_idx FROM @ddl_fa_idx',
      'EXECUTE stmt_fa_idx',
      'DEALLOCATE PREPARE stmt_fa_idx',
    ],
  },
];

/**
 * 轻量 MySQL 连接池/连接代理：当 tablePrefix 非空时自动对 query/execute SQL 中的已知 OAF 表名加前缀；
 * tablePrefix === '' 时严格 no-op，原样返回原对象。
 */
export function wrapPoolWithTablePrefix(pool, tablePrefix = '') {
  if (!pool || !tablePrefix) return pool;
  const rewriteSqlArg = (sql) => {
    if (typeof sql === 'string') return prefixSqlTables(sql, tablePrefix);
    if (sql && typeof sql === 'object' && typeof sql.sql === 'string') {
      return { ...sql, sql: prefixSqlTables(sql.sql, tablePrefix) };
    }
    return sql;
  };
  const wrapTarget = (target) => new Proxy(target, {
    get(obj, prop, receiver) {
      if (prop === 'query' || prop === 'execute') {
        const fn = obj[prop];
        if (typeof fn !== 'function') return fn;
        return (sql, ...args) => fn.call(obj, rewriteSqlArg(sql), ...args);
      }
      if (prop === 'getConnection') {
        const fn = obj[prop];
        if (typeof fn !== 'function') return fn;
        return async (...args) => {
          const conn = await fn.apply(obj, args);
          return conn ? wrapTarget(conn) : conn;
        };
      }
      const val = Reflect.get(obj, prop, receiver);
      return typeof val === 'function' ? val.bind(obj) : val;
    },
  });
  return wrapTarget(pool);
}
/** AF ChatStreamController 的排队参数（AGENT_QUEUE_TIMEOUT_SECONDS 可调等待上限） */
const WAITING_FRAME_INTERVAL_MS = 15_000;
const ACQUIRE_TIMEOUT_MS = 120_000;
/** 排队意图有效期：覆盖整个租约等待窗口 + 余量（崩溃遗留行由过期过滤兜底） */
const TURN_INTENT_TTL_MS = ACQUIRE_TIMEOUT_MS + 60_000;
/** 失败意图保留期：刷新后仍能看到失败原因；新 turn 登记会覆盖 */
const TURN_INTENT_FAILED_TTL_MS = 10 * 60_000;
/** 停止请求检查周期（排队等待 loop 用） */
const STOP_POLL_MS = 1000;
/** confirm 恢复段的抢锁等待上限（AF ConfirmController.ACQUIRE_WAIT = 10s：桥接 ask 段收尾窗口） */
const CONFIRM_ACQUIRE_WAIT_MS = 10_000;
/** 记忆抽取调用的整体时限（AF 无专属超时：按模型读超时 AGENT_HTTP_READ_TIMEOUT_SECONDS 的缺省 180s 计）。 */
const FLUSH_CALL_TIMEOUT_MS = 180_000;
/** 事件 id（AF：UUID 去连字符） */
const newEventId = () => randomUUID().replaceAll('-', '');

const UPLOAD_HINT_TAIL = '\n请用 read_file / list_files 工具或沙箱脚本处理这些文件；read_file 的路径可原样使用，如用 shell，路径含空格、引号等特殊字符时务必用双引号包裹（裸引用含引号的路径必语法错误）。';
/** 用户消息里的上传文件路径提示块（AF UploadWorkspaceInjector.buildContentBlocks 的追加文本块；起始标记见 history-view）。 */
const uploadHint = (workspacePaths) => `${UPLOAD_SECTION_MARKER}用户上传了文件（工作区相对路径）：\n- ${workspacePaths.join('\n- ')}${UPLOAD_HINT_TAIL}`;

/** 预置轮的合成模型输出（dsh StreamChunk 协议）：一整段答案作为一个 text 块下发，随后正常收尾。 */
async function* presetAnswerStream(text) {
  yield { type: 'block-start', index: 0, blockType: 'text' };
  yield { type: 'text-delta', index: 0, text };
  yield { type: 'block-end', index: 0, block: { type: 'text', text } };
  yield { type: 'finish', reason: { kind: 'stop' } };
}

/** 包一层模型输出流：透传 chunk，记下 usage，流结束（正常 / 提前退出 / 异常）时回调。 */
function observeStream(stream, record) {
  const startedAt = Date.now();
  let usage;
  let settled = false;
  const settle = () => {
    if (settled) return;
    settled = true;
    record.complete(usage, Date.now() - startedAt);
  };
  return {
    [Symbol.asyncIterator]() {
      const iterator = stream[Symbol.asyncIterator]();
      return {
        async next() {
          const item = await iterator.next();
          if (!item.done && item.value?.type === 'usage') usage = item.value.usage;
          if (item.done) settle();
          return item;
        },
        async return(value) {
          settle();
          return iterator.return ? iterator.return(value) : { done: true, value };
        },
        async throw(error) {
          settle();
          if (iterator.throw) return iterator.throw(error);
          throw error;
        },
      };
    },
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isJavaBlank = (value) => value == null || /^[ \t\n\u000b\f\r]*$/.test(String(value));
// Spring 的 @RequestParam 解析口径（AF 实测；GlobalExceptionHandler 对类型不匹配无专门处理 → 兜底 500 internal_error）：
// - 缺失或空串：取 defaultValue；无默认值的包装类型为 null
// - 仅含空白：包装类型（Integer / Long）转换得 null，同上；基本类型（int / boolean）落不到默认值 → 500
// - 数字：去掉全部空白后按十进制解析（另认 Integer.decode 的 0x / # 十六进制）；越出取值范围即类型不匹配
// - 布尔：true/on/yes/1 与 false/off/no/0（不分大小写，两端空白不计）
const JAVA_WS_CHARS = '\\u0009-\\u000D\\u001C-\\u001F\\u0020\\u1680\\u2000-\\u2006\\u2008-\\u200A\\u2028\\u2029\\u205F\\u3000';
const JAVA_WS_ALL = new RegExp(`[${JAVA_WS_CHARS}]`, 'g');
const INT_RANGE = [-2147483648n, 2147483647n];
const LONG_RANGE = [-9223372036854775808n, 9223372036854775807n];
const BOOL_WORDS = new Map([['true', true], ['on', true], ['yes', true], ['1', true], ['false', false], ['off', false], ['no', false], ['0', false]]);
const typeMismatch = (type) => {
  throw new TypeError(`Failed to convert value of type 'java.lang.String' to required type '${type}'`);
};
const queryRaw = (q, name) => (q.has(name) ? q.get(name) : null);
const isWhitespaceOnly = (raw) => raw !== '' && raw.replace(JAVA_WS_ALL, '') === '';
const springNumber = (raw, type, [min, max]) => {
  const compact = raw.replace(JAVA_WS_ALL, '');
  const hex = /^([+-]?)(?:0[xX]|#)([0-9a-fA-F]+)$/.exec(compact);
  let n;
  if (hex) n = (hex[1] === '-' ? -1n : 1n) * BigInt(`0x${hex[2]}`);
  else if (/^[+-]?\d+$/.test(compact)) n = BigInt(compact);
  else typeMismatch(type);
  if (n < min || n > max) typeMismatch(type);
  return Number(n);
};
/** 包装类型 Long（无默认值）：缺失 / 空串 / 仅空白 → null。 */
const queryLong = (q, name) => {
  const raw = queryRaw(q, name);
  return raw == null || raw === '' || isWhitespaceOnly(raw) ? null : springNumber(raw, 'java.lang.Long', LONG_RANGE);
};
/** 基本类型 int + defaultValue：缺失 / 空串取默认值；仅空白是类型不匹配。 */
const queryInt = (q, name, dflt) => {
  const raw = queryRaw(q, name);
  return raw == null || raw === '' ? dflt : springNumber(raw, 'int', INT_RANGE);
};
/** 包装类型 Integer + defaultValue：仅空白视同缺失。 */
const queryInteger = (q, name, dflt) => {
  const raw = queryRaw(q, name);
  return raw == null || raw === '' || isWhitespaceOnly(raw) ? dflt : springNumber(raw, 'java.lang.Integer', INT_RANGE);
};
/** 基本类型 boolean + defaultValue（StringToBooleanConverter：Java trim 后不分大小写）。 */
const queryBool = (q, name, dflt) => {
  const raw = queryRaw(q, name);
  if (raw == null || raw === '') return dflt;
  const hit = BOOL_WORDS.get(raw.replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '').toLowerCase());
  if (hit === undefined) typeMismatch('boolean');
  return hit;
};
/** 路径段通配：匹配任意非空段。 */
const KEY = Symbol('key');
/**
 * /threads/{sid}/** 的映射表（AF ThreadController / SessionStreamController / ConfirmController / SessionContextController）：
 * 路径形态 → { 方法: handler 名 }。方法不在表内 = 映射存在但方法不支持。
 */
const THREAD_ROUTES = [
  [[], { GET: 'handleThreadDetail', PATCH: 'handlePatchThread', DELETE: 'handleDeleteThread' }],
  [['history'], { GET: 'handleHistory' }],
  [['llm-calls'], { GET: 'handleLlmCalls' }],
  [['status'], { GET: 'handleStatus' }],
  [['subscribe'], { GET: 'handleSubscribe' }],
  [['stop'], { POST: 'handleStop' }],
  [['confirm'], { POST: 'handleConfirmSync' }],
  [['confirm-stream'], { POST: 'handleConfirmStream' }],
  [['context'], { POST: 'handleContextInject', GET: 'handleContextList' }],
  [['context', KEY], { DELETE: 'handleContextRemove' }],
  [['files', 'archive'], { GET: 'handleFileArchive' }],
  [['browser'], { GET: 'handleBrowserStatus' }],
  [['browser', 'takeover'], { POST: 'handleBrowserTakeover' }],
  [['browser', 'release'], { POST: 'handleBrowserRelease' }],
  [['browser', 'vnc-ticket'], { POST: 'handleBrowserVncTicket' }],
];
/** Spring 布尔 env 开关（AF FileConfig 的 uploadEnabled / downloadEnabled）；缺省开。 */
function fileFlagEnabled(name) {
  const raw = process.env[name];
  if (raw == null || String(raw).trim() === '') return true;
  return BOOL_WORDS.get(String(raw).trim().toLowerCase()) ?? true;
}
/** /debug/monitor 下有 handler 的子路径（DebugApiController 的监控端点）。 */
const DEBUG_MONITOR_ENDPOINTS = new Set(['overview', 'tools', 'sessions', 'messages', 'qa-export', 'user-skills', 'guard']);
/** Debug Console / Monitor / Debug AG-UI 静态资源根目录（AF classpath:/static/{debug,monitor,debug-agui}/）。 */
const STATIC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../static');
const DEBUG_STATIC_ROOT = path.join(STATIC_ROOT, 'debug');
const MONITOR_STATIC_ROOT = path.join(STATIC_ROOT, 'monitor');
const DEBUG_AGUI_STATIC_ROOT = path.join(STATIC_ROOT, 'debug-agui');
const DEBUG_STATIC_MIME = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'application/javascript; charset=utf-8'],
  ['.mjs', 'application/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.ico', 'image/x-icon'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
  ['.ttf', 'font/ttf'],
  ['.txt', 'text/plain; charset=utf-8'],
]);
/**
 * 会话消息轨的行键：对话链路的槽位键 `{会话 id}:{会话内部 id}`（AF Channel 形态 `{peer}:{gw-key}`，
 * 与 agent_state 的槽位键同值）；读取 / 删除走 5 形谓词，按会话 id 的任一分量都能命中。
 */
const archiveKeyOf = (rt) => `${rt.sessionId}:${rt.threadId}`;
/** 直返结果是否可呈现（AF DirectReturnMcpTool）：有任一非文本块，或有任一非空文本块。 */
const isPresentable = (blocks) => !Array.isArray(blocks) || blocks.some((b) => b?.type !== 'text' || !isJavaBlank(b?.text));

/** AF extractThreadId：`{slug}__{threadId}` 取最后一个 `__` 之后；无则原样。 */
function threadIdOf(sessionId) {
  const s = String(sessionId);
  const idx = s.lastIndexOf('__');
  return idx >= 0 && idx < s.length - 2 ? s.slice(idx + 2) : s;
}

const PROTOCOL_NATIVE = 'native';
const PROTOCOL_AGUI = 'agui';

function protocolMismatchPayload(sessionId, sessionProtocol) {
  return {
    error: 'protocol_mismatch',
    message: `protocol_mismatch: session '${sessionId}' is bound to protocol '${sessionProtocol}'`,
    sessionProtocol,
  };
}

/** 会话-用户映射的 MySQL 存储（dsh 自有表结构，接口级兼容）。 */
class SessionStore {
  constructor(pool) {
    this.pool = pool;
  }

  async upsertSessionUser(sessionId, userId, protocol = PROTOCOL_NATIVE) {
    const proto = protocol === PROTOCOL_AGUI ? PROTOCOL_AGUI : PROTOCOL_NATIVE;
    await this.pool.query(
      `INSERT INTO session_user (session_id, user_id, protocol) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE user_id = VALUES(user_id), updated_at = CURRENT_TIMESTAMP(3)`,
      [sessionId, userId, proto],
    );
  }

  async findProtocolBySession(sessionId) {
    try {
      const [rows] = await this.pool.query(
        'SELECT protocol FROM session_user WHERE session_id = ? LIMIT 1',
        [sessionId],
      );
      if (!rows || rows.length === 0) return null;
      const p = String(rows[0]?.protocol ?? '').trim().toLowerCase();
      return p === PROTOCOL_AGUI ? PROTOCOL_AGUI : PROTOCOL_NATIVE;
    } catch {
      return null;
    }
  }

  async renameSession(sessionId, title, source) {
    await this.pool.query(
      'UPDATE session_user SET title = ?, title_source = ?, updated_at = CURRENT_TIMESTAMP(3) WHERE session_id = ?',
      [title, source ?? 'manual', sessionId],
    );
  }

  /**
   * 会话标题 / 模型绑定（AF SessionUserStore.upsertColumn）：UPDATE 命中即返回；0 行（PATCH 打向未知会话）
   * 补建占位行，并发插入竞态由 ON DUPLICATE KEY 兜住（以已存在行为准，仅补该列）。失败只告警。
   */
  async upsertColumn(sessionId, column, [[updateSql, updateParams], [insertSql, insertParams]]) {
    try {
      const [result] = await this.pool.query(updateSql, updateParams);
      if (Number(result?.affectedRows ?? 0) > 0) return;
      await this.pool.query(insertSql, insertParams);
    } catch (err) {
      console.warn(`SessionUserStore: upsert ${column} failed for sid=${sessionId}: ${err?.message ?? err}`);
    }
  }

  async upsertTitle(sessionId, title) {
    await this.upsertColumn(sessionId, 'title', [
      ["UPDATE session_user SET title = ?, title_source = 'manual', updated_at = NOW(3) WHERE session_id = ?", [title, sessionId]],
      ["INSERT INTO session_user (session_id, user_id, title, title_source, created_at, updated_at) VALUES (?, ?, ?, 'manual', NOW(3), NOW(3)) "
        + 'ON DUPLICATE KEY UPDATE title = VALUES(title), title_source = VALUES(title_source), updated_at = NOW(3)', [sessionId, PLACEHOLDER_USER, title]],
    ]);
  }

  async upsertModel(sessionId, model) {
    await this.upsertColumn(sessionId, 'model', [
      ['UPDATE session_user SET model = ?, updated_at = NOW(3) WHERE session_id = ?', [model, sessionId]],
      ['INSERT INTO session_user (session_id, user_id, model, created_at, updated_at) VALUES (?, ?, ?, NOW(3), NOW(3)) '
        + 'ON DUPLICATE KEY UPDATE model = VALUES(model), updated_at = NOW(3)', [sessionId, PLACEHOLDER_USER, model]],
    ]);
  }

  async getSessionUser(sessionId) {
    const [rows] = await this.pool.query(
      'SELECT session_id, user_id, title, model, title_source, updated_at FROM session_user WHERE session_id = ?',
      [sessionId],
    );
    return rows[0];
  }

  /** 会话在状态轨（dsh 会话日志，AF agent_state 的对位）上的最近写入时间；无记录为 null。 */
  async latestStateTime(sessionId) {
    const [rows] = await this.pool.query('SELECT MAX(created_at) AS updated_at FROM dsh_session_log WHERE session_id = ?', [sessionId]);
    return rows[0]?.updated_at ?? null;
  }

  /**
   * 会话列表（AF ThreadController.listThreads）：session_user 驱动、不限条数；指定 userId 时按 user_id 过滤，
   * 输出的 user_id 是规范化后的请求者。排序 / 展示的 updated_at 取 su.updated_at 与状态轨最近写入时间的较大者
   * （续聊后立即靠前）。查询失败只告警并回已取到的空列表。
   */
  async listSessions(userId) {
    const filtered = Boolean(userId);
    try {
      const [rows] = await this.pool.query(
        'SELECT t.* FROM (SELECT su.session_id, su.user_id, su.title, su.model, su.created_at, su.updated_at, '
        + '(SELECT MAX(l.created_at) FROM dsh_session_log l WHERE l.session_id = su.session_id) AS state_updated_at '
        + `FROM session_user su ${filtered ? 'WHERE su.user_id = ? ' : ''}) t `
        + 'ORDER BY GREATEST(t.updated_at, COALESCE(t.state_updated_at, t.created_at)) DESC',
        filtered ? [userId] : [],
      );
      return rows.map((r) => {
        const updatedAt = Math.max(utcDateTimeToMs(r.updated_at), utcDateTimeToMs(r.state_updated_at ?? r.created_at));
        return {
          session_id: r.session_id,
          thread_id: threadIdOf(r.session_id),
          user_id: filtered ? userId : r.user_id,
          title: r.title ?? '',
          model: r.model ?? '',
          updated_at: formatUtcDateTime(new Date(updatedAt)),
        };
      });
    } catch (err) {
      console.warn(`List threads failed: ${err?.message ?? err}`);
      return [];
    }
  }

  /** 级联删除；返回受影响行数（AF deleteThread 的 rows_affected）。 */
  async deleteSession(sessionId) {
    let affected = 0;
    await withTxn(this.pool, async (conn) => {
      for (const t of ['session_user', 'confirm_context', 'llm_call', 'file_asset', 'turn_intent', 'session_event', 'session_context', 'direct_return']) {
        const [r] = await conn.query(`DELETE FROM ${t} WHERE session_id = ?`, [sessionId]);
        affected += r.affectedRows;
      }
      const [log] = await conn.query('DELETE FROM dsh_session_log WHERE session_id = ?', [sessionId]);
      const [head] = await conn.query('DELETE FROM dsh_session_header WHERE session_id = ?', [sessionId]);
      affected += log.affectedRows + head.affectedRows;
    });
    return affected;
  }
}

/** 排队 turn 意图（AF TurnIntentStore）：登记/失败/清除都以 reply_id 做栅栏，旧请求不得覆盖更新的意图。 */
class TurnIntentStore {
  constructor(pool) {
    this.pool = pool;
  }

  async register(sessionId, replyId, ttlMs) {
    await this.pool.query(
      `INSERT INTO turn_intent (session_id, reply_id, state, error_text, expires_at)
       VALUES (?, ?, 'QUEUED', NULL, DATE_ADD(NOW(3), INTERVAL ? SECOND))
       ON DUPLICATE KEY UPDATE reply_id = VALUES(reply_id), state = 'QUEUED', error_text = NULL,
         created_at = VALUES(created_at), expires_at = VALUES(expires_at)`,
      [sessionId, replyId, Math.max(1, Math.round(ttlMs / 1000))],
    ).catch((err) => console.warn(`[oaf-server] TurnIntentStore: register failed (sid=${sessionId}, rid=${replyId}): ${err?.message ?? err}`));
  }

  async fail(sessionId, replyId, error, ttlMs) {
    await this.pool.query(
      `INSERT INTO turn_intent (session_id, reply_id, state, error_text, expires_at)
       VALUES (?, ?, 'FAILED', ?, DATE_ADD(NOW(3), INTERVAL ? SECOND))
       ON DUPLICATE KEY UPDATE
         state = IF(reply_id = VALUES(reply_id), 'FAILED', state),
         error_text = IF(reply_id = VALUES(reply_id), VALUES(error_text), error_text),
         expires_at = IF(reply_id = VALUES(reply_id), VALUES(expires_at), expires_at)`,
      [sessionId, replyId, String(error ?? '').slice(0, 2000), Math.max(1, Math.round(ttlMs / 1000))],
    ).catch((err) => console.warn(`[oaf-server] TurnIntentStore: fail mark failed (sid=${sessionId}, rid=${replyId}): ${err?.message ?? err}`));
  }

  async clear(sessionId, replyId) {
    await this.pool.query('DELETE FROM turn_intent WHERE session_id = ? AND reply_id = ?', [sessionId, replyId])
      .catch((err) => console.warn(`[oaf-server] TurnIntentStore: clear failed (sid=${sessionId}, rid=${replyId}): ${err?.message ?? err}`));
  }

  /** 会话当前有效的意图（已过期的行视为不存在）。 */
  async find(sessionId) {
    try {
      const [rows] = await this.pool.query(
        'SELECT reply_id, state, error_text FROM turn_intent WHERE session_id = ? AND expires_at > NOW(3)',
        [sessionId],
      );
      const row = rows[0];
      if (!row) return null;
      return { replyId: row.reply_id, failed: row.state === 'FAILED', error: row.error_text ?? null };
    } catch (err) {
      console.warn(`[oaf-server] TurnIntentStore: find failed (sid=${sessionId}): ${err?.message ?? err}`);
      return null;
    }
  }
}

/** 事务内用于「回滚并返回裁决」的哨兵（AF：conn.rollback() 后 return outcome）。 */
class Rollback extends Error {
  constructor(outcome) {
    super('rollback');
    this.outcome = outcome;
  }
}

/** 会话上下文注入的校验与上限（AF SessionContextStore）。 */
const CONTEXT_KEY_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const CONTEXT_MAX_TITLE_CHARS = 255;
const CONTEXT_MAX_ENTRIES = 50;
const CONTEXT_ENTRY_RENDER_OVERHEAD = 8;
const CONTEXT_MAX_TOTAL_CHARS = Number(process.env.AGENT_SESSION_CONTEXT_MAX_TOTAL_CHARS ?? 30000);

/**
 * 会话级上下文注入（AF SessionContextStore 同构，接口级）：校验 → 保留命名空间 / 归属裁决 → 认领会话 →
 * 预算（各条目正文字符合计；渲染口径另计 key / title 与每条 8 字符的包裹）→ 条目上限（新 key 时 50 条）。
 * 同 key 覆盖（条目的创建序不变）。
 */
class SessionContextStore {
  constructor(pool) {
    this.pool = pool;
    this.maxTotalChars = CONTEXT_MAX_TOTAL_CHARS;
  }

  async existsAsUserId(conn, userId) {
    if (userId == null || userId === '' || userId === PLACEHOLDER_USER) return false;
    const [rows] = await conn.query('SELECT 1 FROM session_user WHERE user_id = ? LIMIT 1', [userId]);
    return rows.length > 0;
  }

  async upsert(sessionId, requester, key, title, content, protocol = PROTOCOL_NATIVE) {
    if (key == null || !CONTEXT_KEY_PATTERN.test(String(key))) throw badRequest('key must match [A-Za-z0-9._-]{1,64}');
    if (title != null && String(title).length > CONTEXT_MAX_TITLE_CHARS) throw badRequest(`title must not exceed ${CONTEXT_MAX_TITLE_CHARS} characters`);
    if (title != null && /[\n\r]/.test(String(title))) throw badRequest('title must be a single line');
    if (content == null || isJavaBlank(content)) throw badRequest('content is required');
    if (isReservedSessionId(sessionId)) return { kind: 'not_owned' };
    const proto = protocol === PROTOCOL_AGUI ? PROTOCOL_AGUI : PROTOCOL_NATIVE;
    const body = String(content);
    const effectiveTitle = isJavaBlank(title) ? String(key) : String(title);
    try {
      return await withTxn(this.pool, async (conn) => {
        if (sessionId !== requester && (await this.existsAsUserId(conn, sessionId))) throw new Rollback({ kind: 'not_owned' });
        // 认领：只触碰 updated_at，不改写既有归属与既有协议
        await conn.query(
          'INSERT INTO session_user (session_id, user_id, protocol) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE updated_at = CURRENT_TIMESTAMP(3)',
          [sessionId, requester, proto],
        );
        const [ownerRows] = await conn.query('SELECT user_id FROM session_user WHERE session_id = ? FOR UPDATE', [sessionId]);
        const owner = ownerRows[0]?.user_id ?? null;
        if (!isOwner(owner, requester)) throw new Rollback({ kind: 'not_owned' });
        if (owner === PLACEHOLDER_USER) {
          await conn.query('UPDATE session_user SET user_id = ? WHERE session_id = ?', [requester, sessionId]);
        }
        const [entries] = await conn.query(
          'SELECT ctx_key, title, content FROM session_context WHERE session_id = ? FOR UPDATE',
          [sessionId],
        );
        const others = entries.filter((e) => e.ctx_key !== key);
        const keyExists = entries.length !== others.length;
        const otherChars = others.reduce((sum, e) => sum + String(e.content).length, 0);
        const totalChars = otherChars + body.length;
        if (totalChars > this.maxTotalChars) throw new Rollback({ kind: 'budget', contentChars: body.length, totalChars });
        const nextCount = others.length + 1;
        if (!keyExists && nextCount > CONTEXT_MAX_ENTRIES) {
          throw new Rollback({ kind: 'entry_limit', count: nextCount, maxEntries: CONTEXT_MAX_ENTRIES });
        }
        const rendered = others.reduce((sum, e) => sum + e.ctx_key.length + String(e.title).length + String(e.content).length + CONTEXT_ENTRY_RENDER_OVERHEAD, 0)
          + key.length + effectiveTitle.length + body.length + CONTEXT_ENTRY_RENDER_OVERHEAD;
        if (rendered > this.maxTotalChars) throw new Rollback({ kind: 'budget', contentChars: body.length, totalChars: rendered });
        await conn.query(
          `INSERT INTO session_context (session_id, ctx_key, title, content) VALUES (?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE title = VALUES(title), content = VALUES(content)`,
          [sessionId, key, effectiveTitle, body],
        );
        return { kind: 'accepted', key, title: effectiveTitle, contentChars: body.length, totalChars, maxTotalChars: this.maxTotalChars, created: !keyExists };
      });
    } catch (err) {
      if (err instanceof Rollback) return { ...err.outcome, maxTotalChars: this.maxTotalChars };
      throw err;
    }
  }

  async remove(sessionId, requester, key) {
    if (isReservedSessionId(sessionId)) return { kind: 'not_owned' };
    try {
      return await withTxn(this.pool, async (conn) => {
        if (sessionId !== requester && (await this.existsAsUserId(conn, sessionId))) throw new Rollback({ kind: 'not_owned' });
        const [ownerRows] = await conn.query('SELECT user_id FROM session_user WHERE session_id = ? FOR UPDATE', [sessionId]);
        if (!isOwner(ownerRows[0]?.user_id ?? null, requester)) throw new Rollback({ kind: 'not_owned' });
        const [del] = await conn.query('DELETE FROM session_context WHERE session_id = ? AND ctx_key = ?', [sessionId, key]);
        return { kind: del.affectedRows === 0 ? 'not_found' : 'deleted', key };
      });
    } catch (err) {
      if (err instanceof Rollback) return err.outcome;
      throw err;
    }
  }

  /** 会话的全部条目（按创建序；同 key 覆盖不改变次序）。 */
  async findBySession(sessionId) {
    const [rows] = await this.pool.query(
      'SELECT ctx_key, title, content, created_at, updated_at FROM session_context WHERE session_id = ? ORDER BY created_at, ctx_key',
      [sessionId],
    );
    return rows.map((r) => ({
      key: r.ctx_key, title: r.title, content: String(r.content), contentChars: String(r.content).length,
      createdAt: r.created_at, updatedAt: r.updated_at,
    }));
  }
}

/**
 * turn 租约（单副本：进程内互斥；多副本阶段换共享存储实现，接口不变）。
 * 同一 session 同一时刻只有一个持有者；释放时唤醒全部等待者重新抢锁。
 */
/**
 * 跨副本 turn 租约（AF TurnLeaseStore 对位，turn_lease 表）：
 * - tryAcquire：INSERT（PK 冲突 = 该会话已有租约行）；冲突后若 expires_at < NOW（前持有者崩溃）
 *   条件 DELETE 接管并重试一次 INSERT；未过期返回 null（本副本走排队等待）。
 * - 持锁期间后台续租（renewInterval，AF AGENT_CLEANUP_TURN_LEASE_RENEW_SECONDS 默认 20s；
 *   TTL AGENT_CLEANUP_TURN_LEASE_TTL_SECONDS 默认 60s）——副本崩溃即停，租约到期供接管。
 * - isHeld：本副本 holders 命中即 true（热路径零查询）；未命中查 DB（跨副本可见，
 *   expires_at > NOW）。
 * - waitForRelease：同副本排队等待保持内存 waiter；跨副本轮询由调用方的排队循环兜底。
 */
class TurnLeaseStore {
  #holders = new Map();
  #holderStartedAt = new Map();
  #waiters = new Map();
  #timers = new Map();

  constructor(pool, { ttlSeconds = 60, renewIntervalSeconds = 20, maxLifetimeMinutes = 120, onMaxLifetimeExceeded = null } = {}) {
    this.pool = pool;
    this.ttlSeconds = ttlSeconds;
    this.renewIntervalSeconds = renewIntervalSeconds;
    this.maxLifetimeMinutes = maxLifetimeMinutes;
    this.onMaxLifetimeExceeded = onMaxLifetimeExceeded;
  }

  async tryAcquire(sessionId) {
    const token = randomUUID();
    try {
      await this.pool.query(
        'INSERT INTO turn_lease (session_id, token, expires_at, created_at) VALUES (?, ?, DATE_ADD(NOW(3), INTERVAL ? SECOND), NOW(3))',
        [sessionId, token, this.ttlSeconds]);
      this.#holders.set(sessionId, token);
      this.#holderStartedAt.set(sessionId, Date.now());
      this.#startRenew(sessionId, token);
      return token;
    } catch (err) {
      if (!String(err?.code ?? '').startsWith('ER_DUP')) return null;
      return this.#takeoverIfExpired(sessionId);
    }
  }

  /** PK 冲突后的过期接管：条件 DELETE（只影响 1 行 = 接管成功）→ 重试一次 INSERT。 */
  async #takeoverIfExpired(sessionId) {
    try {
      const [result] = await this.pool.query(
        'DELETE FROM turn_lease WHERE session_id = ? AND expires_at < NOW(3)', [sessionId]);
      if (Number(result?.affectedRows ?? 0) !== 1) return null;
      const token = randomUUID();
      await this.pool.query(
        'INSERT INTO turn_lease (session_id, token, expires_at, created_at) VALUES (?, ?, DATE_ADD(NOW(3), INTERVAL ? SECOND), NOW(3))',
        [sessionId, token, this.ttlSeconds]);
      this.#holders.set(sessionId, token);
      this.#holderStartedAt.set(sessionId, Date.now());
      this.#startRenew(sessionId, token);
      return token;
    } catch (err) {
      console.warn(`TurnLeaseStore: takeover failed for ${sessionId}: ${err?.message ?? err}`);
      return null;
    }
  }

  /** 持锁心跳：条件 UPDATE（token 匹配才续）；超过 maxLifetimeMinutes 物理删行并触发中断（L12）。 */
  #startRenew(sessionId, token) {
    if (this.#timers.has(sessionId)) return;
    const maxLifeMs = this.maxLifetimeMinutes > 0 ? this.maxLifetimeMinutes * 60_000 : 0;
    const timer = setInterval(() => {
      const startedAt = this.#holderStartedAt.get(sessionId) ?? Date.now();
      if (maxLifeMs > 0 && (Date.now() - startedAt) >= maxLifeMs) {
        this.#stopRenew(sessionId, token);
        if (this.#holders.get(sessionId) === token) {
          this.#holders.delete(sessionId);
          this.#holderStartedAt.delete(sessionId);
        }
        for (const wake of this.#waiters.get(sessionId) ?? []) wake();
        this.pool.query('DELETE FROM turn_lease WHERE session_id = ? AND token = ?', [sessionId, token])
          .catch(() => {})
          .finally(() => {
            if (this.onMaxLifetimeExceeded) {
              Promise.resolve(this.onMaxLifetimeExceeded(sessionId, token)).catch(() => {});
            }
          });
        return;
      }
      this.pool.query(
        'UPDATE turn_lease SET expires_at = DATE_ADD(NOW(3), INTERVAL ? SECOND) WHERE session_id = ? AND token = ?',
        [this.ttlSeconds, sessionId, token]).then(([result]) => {
        if (Number(result?.affectedRows ?? 0) === 0) this.#stopRenew(sessionId, token);
      }).catch(() => {});
    }, this.renewIntervalSeconds * 1000);
    timer.unref?.();
    this.#timers.set(sessionId, timer);
  }

  #stopRenew(sessionId, token) {
    const timer = this.#timers.get(sessionId);
    if (timer != null && this.#holders.get(sessionId) === token) {
      clearInterval(timer);
      this.#timers.delete(sessionId);
    }
  }

  /** 释放（token 必须匹配；null = 本轮并未持锁，no-op——误放会放掉别人的锁）。 */
  async release(sessionId, token) {
    if (token == null) return;
    this.#stopRenew(sessionId, token);
    const wasLocal = this.#holders.get(sessionId) === token;
    if (wasLocal) {
      this.#holders.delete(sessionId);
      this.#holderStartedAt.delete(sessionId);
    }
    for (const wake of this.#waiters.get(sessionId) ?? []) wake();
    try {
      await this.pool.query('DELETE FROM turn_lease WHERE session_id = ? AND token = ?', [sessionId, token]);
    } catch (err) {
      console.warn(`TurnLeaseStore: release failed for ${sessionId}: ${err?.message ?? err}`);
    }
  }

  /** 本副本持有（热路径零查询）或跨副本租约仍在有效期内（expires_at > NOW）。 */
  async isHeld(sessionId) {
    if (this.#holders.has(sessionId)) return true;
    try {
      const [rows] = await this.pool.query(
        'SELECT 1 FROM turn_lease WHERE session_id = ? AND expires_at > NOW(3) LIMIT 1', [sessionId]);
      return rows.length > 0;
    } catch {
      return this.#holders.has(sessionId);
    }
  }

  /** 等待租约释放（最多 timeoutMs）：同副本释放即醒，超时兜底重试（跨副本轮询由调用方循环承担）。 */
  waitForRelease(sessionId, timeoutMs) {
    return new Promise((resolve) => {
      const waiters = this.#waiters;
      const done = () => {
        clearTimeout(timer);
        const cur = waiters.get(sessionId);
        if (cur) {
          const i = cur.indexOf(done);
          if (i >= 0) cur.splice(i, 1);
        }
        resolve();
      };
      const list = waiters.get(sessionId) ?? [];
      list.push(done);
      waiters.set(sessionId, list);
      const timer = setTimeout(done, timeoutMs);
    });
  }
}

/** 单轮停止请求登记（session → 本轮 replyId；单副本进程内，多副本阶段换共享存储）。 */
/**
 * 跨副本停止请求（AF turn_stop 表）：任意副本受理（写行），属主副本的 stop watcher 轮询
 * 派发（turn-stop-design §9 建议 1，PR #203——B 直发 stop 必须中断 A 上的流）。
 */
class TurnStopStore {
  constructor(pool) {
    this.pool = pool;
  }

  async request(sessionId, replyId, requestedBy = null) {
    await this.pool.query(
      'INSERT INTO turn_stop (session_id, reply_id, requested_by) VALUES (?, ?, ?) '
      + 'ON DUPLICATE KEY UPDATE reply_id = VALUES(reply_id), requested_by = VALUES(requested_by), requested_at = NOW(3)',
      [sessionId, replyId, requestedBy]).catch((err) => console.warn(`TurnStopStore: request failed for ${sessionId}: ${err?.message ?? err}`));
  }

  /** 属主轮询：本 turn 的停止请求行（无 → null）。 */
  async find(sessionId, replyId) {
    try {
      const [rows] = await this.pool.query(
        'SELECT reply_id FROM turn_stop WHERE session_id = ? AND reply_id = ? LIMIT 1', [sessionId, replyId]);
      return rows[0] ? rows[0].reply_id : null;
    } catch (err) {
      console.warn(`TurnStopStore: find failed for ${sessionId}: ${err?.message ?? err}`);
      return null;
    }
  }

  /** 消费本轮停止请求（replyId 栅栏：不匹配的行走不掉；终态收尾删除行）。 */
  async consume(sessionId, replyId) {
    try {
      await this.pool.query('DELETE FROM turn_stop WHERE session_id = ? AND reply_id = ?', [sessionId, replyId]);
    } catch (err) {
      console.warn(`TurnStopStore: consume failed for ${sessionId}: ${err?.message ?? err}`);
    }
  }
}

/** 上传校验（AF F8 矩阵：扩展名黑名单 / MIME 白名单 / 大小 / 空文件）。 */
const DANGEROUS_EXT = new Set(['exe', 'bat', 'cmd', 'ps1', 'vbs', 'js', 'wsf', 'msi', 'scr', 'com', 'dll', 'sys', 'reg', 'inf', 'hta', 'cpl', 'msp', 'mst']);
const MIME_RULES = [
  { test: (m) => m.startsWith('image/'), exts: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg'] },
  { test: (m) => m.startsWith('text/'), exts: ['txt', 'md', 'csv', 'html', 'htm', 'json', 'xml', 'yaml', 'yml', 'log'] },
  { test: (m) => m === 'application/pdf', exts: ['pdf'] },
  { test: (m) => m.includes('openxmlformats') || m.startsWith('application/vnd.ms-'), exts: ['xlsx', 'docx', 'pptx', 'xls', 'doc', 'ppt'] },
  // AF 默认清单补项：zip（OAF 配置包上传）+ Windows 别名 + MHTML 单文件网页
  { test: (m) => m === 'application/zip' || m === 'application/x-zip-compressed', exts: ['zip'] },
  { test: (m) => m === 'multipart/related' || m === 'application/x-mimearchive', exts: ['mht', 'mhtml'] },
];
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

/** JSON 容错解析（llm-calls 返回契约：坏行不给 500）。 */
function safeParse(text) {
  try { return JSON.parse(text ?? '{}'); } catch { return {}; }
}

/** 本地文件存储目录：FILE_STORAGE_LOCAL_DIR > OAF_FILES_DIR > /data/files（不可写时安全回退 /tmp/oaf-dsh-files）。 */
export function resolveFileStorageDir(env = process.env) {
  const configured = String(env.FILE_STORAGE_LOCAL_DIR || env.OAF_FILES_DIR || '').trim();
  const preferred = configured || '/data/files';
  try {
    mkdirSync(preferred, { recursive: true });
    accessSync(preferred, constants.W_OK);
    return preferred;
  } catch {
    const fallback = '/tmp/oaf-dsh-files';
    try { mkdirSync(fallback, { recursive: true }); } catch { /* ignore */ }
    return fallback;
  }
}

export function validateUpload(fileName, mime, size, env = process.env) {
  if (size === 0) return { status: 400, error: 'no_file_uploaded' };
  const rawMaxMb = Number(env.FILE_UPLOAD_MAX_MB);
  const maxMb = Number.isFinite(rawMaxMb) && rawMaxMb > 0 ? rawMaxMb : 20;
  const maxBytes = Math.trunc(maxMb * 1024 * 1024);
  if (size > maxBytes) return { status: 413, ...fileTooLargeError(maxMb) };
  const ext = fileName.split('.').pop()?.toLowerCase() ?? '';
  if (DANGEROUS_EXT.has(ext)) return { status: 400, error: 'extension_mime_mismatch' };
  const rawAllowedMime = String(env.FILE_UPLOAD_ALLOWED_MIME ?? '').trim();
  if (rawAllowedMime) {
    const patterns = rawAllowedMime.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    const normMime = String(mime ?? '').split(';')[0].trim().toLowerCase();
    const matched = patterns.some((p) => {
      if (p === '*' || p === '*/*') return true;
      if (p.endsWith('/*')) return normMime.startsWith(p.slice(0, -1));
      return normMime === p;
    });
    if (!matched) return { status: 415, error: 'unsupported_file_type' };
    const rule = MIME_RULES.find((r) => r.test(normMime));
    if (rule && !rule.exts.includes(ext)) return { status: 400, error: 'extension_mime_mismatch' };
    return null;
  }
  const allowed = MIME_RULES.some((r) => r.test(mime));
  if (!allowed) return { status: 415, error: 'unsupported_file_type' };
  const rule = MIME_RULES.find((r) => r.test(mime));
  if (!rule.exts.includes(ext)) return { status: 400, error: 'extension_mime_mismatch' };
  return null;
}

/**
 * OAF 对外面服务。
 */
class OafServerService extends Service {
  static inject = ['webServer', 'agents', 'sessionPersistence', 'oafLoader', 'oafTools', 'tools', 'attachments', 'llm', 'oafLlm'];

  constructor(ctx, config) {
    super(ctx, 'oafServer');
    this.config = { ...OafServerService.defaults(), ...(config ?? {}) };
    this.pool = undefined;
    /** MySQL：会话-用户映射 / 确认上下文 / 调用记录 / 文件资产 */
    this.store = undefined;
    /** 会话级上下文注入（CX 组） */
    this.contextStore = undefined;
    /** Redis 连接与事件流存储（durable SSE 的回放源） */
    this.redis = undefined;
    this.eventStore = undefined;
    /** 排队 turn 意图（/status 在首个事件落下前据此暴露 reply_id） */
    this.intent = undefined;
    /** 会话消息轨（session_message 归档：history 合并视图 / 运营监控的数据源） */
    this.archive = undefined;
    /** Buddy 动态连接器服务（AF 45c94697；受 BUDDY_CONNECTOR_REGISTRY_ENABLED 门控，默认关闭） */
    this.dynamicConnectors = new DynamicConnectorService(parseDynamicConnectorConfig());
    /** 工具调用轻量审计（tool_audit_log：运营监控的数据源） */
    this.audit = undefined;
    /** 会话保留期清理（每天 03:00） */
    this.cleanup = undefined;
    /** 运营监控（/debug/monitor/*） */
    this.monitor = undefined;
    /** UI 交互上下文（MCP Apps：ui_context 表 + /mcp/ui-context） */
    this.uiContextStore = undefined;
    /** 模型目录（/models 管理面 + 会话模型解析） */
    this.modelCatalog = undefined;
    /** 用户 L4 技能 / 包内技能开关（/skills/users·available·parse-refs·manage） */
    this.userSkillStore = undefined;
    this.skillStateStore = undefined;
    /** 跨副本 turn 租约（init 里随 pool 构造；AF TurnLeaseStore 配置：TTL 60s / 续租 20s） */
    this.lease = undefined;
    /** 跨副本停止请求（init 里随 pool 构造；AF turn_stop 表） */
    this.stops = undefined;
    this.runtimes = new Map();
    /** 已投影、正在二次派发的请求对象（llm/stream 重入放行标记） */
    this.projectedRequests = new WeakSet();
    /** 记忆抽取的会话级节流（AF AGENT_MEMORY_FLUSH_THROTTLE_MINUTES） */
    this.memoryThrottle = new MemoryFlushThrottle();
    /** HITL 挂起：callId → { resolve(decision), sessionId }。 */
    this.askPending = new Map();
    /** file_ready 待_flush 队列：sessionId → asset[]。 */
    this.fileReadyQueue = new Map();
    /** UI 代理已确认旁路（一次性）：qualified tool name → true（pre-execute 放行一次）。 */
    this.uiProxyBypass = new Set();
    /** 调试辅助（OAF_TRACE_EVENTS=1）：把 dsh 事件序列打到实例日志，对照 AF 帧序时用 */
    this.traceOn = process.env.OAF_TRACE_EVENTS === '1';
    /** Loop Guard 配置与 Harness 运行时配置（Phase 1 parity） */
    this.loopGuardConfig = parseLoopGuardConfig();
    this.harnessConfig = parseHarnessConfig();
    /** Phase 2 parity：表前缀、远程任务登记与确认桥、Actuator 指标注册表 */
    this.tablePrefix = resolveTablePrefix();
    this.remoteTaskRegistry = undefined;
    this.remoteConfirmBridge = undefined;
    this.metricsRegistry = new MetricsRegistry();
    this.actuatorServer = null;
    /** Phase 3 parity：浏览器人工接管与 VNC 票据管理 */
    this.browserConfig = parseBrowserConfig();
    this.browserManager = new BrowserTakeoverManager(this.browserConfig);
    this._browserUpgradeDetachers = [];
    /** Phase 4 parity：OpenViking 外部记忆客户端（默认 local，严格 no-op） */
    this.openVikingConfig = parseOpenVikingConfig();
    this.openVikingClient = new OpenVikingClient(this.openVikingConfig, { log: console });
    /** Phase 5 parity：S3 文件存储与技能目录同步（默认 local，保持本地磁盘行为不变） */
    this.fileS3Config = parseFileS3Config();
    this.skillS3Config = parseSkillS3Config();
    this.fileS3Client = (this.fileS3Config.type === 's3' && this.fileS3Config.bucket)
      ? new S3StorageClient(this.fileS3Config)
      : null;
    this.skillS3Sync = (this.skillS3Config.type === 's3' && this.skillS3Config.bucket)
      ? new SkillS3SyncService({
        client: new S3StorageClient(this.skillS3Config),
        stagingDir: this.skillS3Config.stagingDir,
        prefix: this.skillS3Config.prefix,
        syncIntervalMs: this.skillS3Config.syncIntervalMs,
        upgradePolicy: this.skillS3Config.upgradePolicy,
        log: console,
      })
      : null;
  }

  static defaults() {
    return {
      agentName: process.env.AGENT_NAME ?? 'oaf-dsh-agent',
      slug: process.env.AGENT_SLUG ?? process.env.AGENT_NAME ?? 'oaf-dsh-agent',
      version: process.env.AGENT_VERSION ?? '1.0.0',
      description: process.env.AGENT_DESCRIPTION ?? '',
      engine: process.env.AGENT_ENGINE ?? 'AgentScope Java 2.0',
      systemProvider: process.env.LLM_PROVIDER_ROUTE ?? 'oaf-system',
      systemModel: process.env.LLM_MODEL_ID ?? '',
      queueTimeoutSeconds: Number(process.env.AGENT_QUEUE_TIMEOUT_SECONDS ?? 120),
      waitingFrameIntervalSeconds: Number(process.env.AGENT_QUEUE_WAITING_INTERVAL_SECONDS ?? 15),
      heartbeatIntervalSeconds: Number(process.env.AGENT_SSE_HEARTBEAT_SECONDS ?? 20),
      // AGENT_TURN_STOP_ENABLED=false：/stop 回 503、属主不轮询（行为回退「只能断流」，AF 同款开关）
      turnStopEnabled: !['false', '0', 'no', 'off'].includes(String(process.env.AGENT_TURN_STOP_ENABLED ?? 'true').trim().toLowerCase()),
      // AGENT_HISTORY_ARCHIVE_ENABLED=false：history 仅走当前节点（现状行为），不读会话消息轨
      historyArchiveEnabled: !['false', '0', 'no', 'off'].includes(String(process.env.AGENT_HISTORY_ARCHIVE_ENABLED ?? 'true').trim().toLowerCase()),
      // AGENT_HISTORY_TOOL_OUTPUT_MAX_CHARS：history 里单个工具结果保留的最大字符数（<= 0 不截断）
      historyToolOutputMaxChars: Number(process.env.AGENT_HISTORY_TOOL_OUTPUT_MAX_CHARS ?? 8000),
      // AGENT_TURN_SYSTEM_PROMPT_ENABLED：每轮动态 systemPrompt 开关（默认 false，AF 同名 env）
      turnSystemPromptEnabled: ['true', '1', 'yes', 'on'].includes(String(process.env.AGENT_TURN_SYSTEM_PROMPT_ENABLED ?? 'false').trim().toLowerCase()),
    };
  }

  /** 沙箱开关：已装配 sandboxWorld 或 SANDBOX_ENABLED env 优先，未设 env 时回落 config.sandbox.enabled / frontmatter.config.sandbox.enabled。 */
  isSandboxEnabled() {
    if (this.sandboxWorld) return true;
    const envVal = process.env.SANDBOX_ENABLED;
    if (envVal != null && String(envVal).trim() !== '') {
      return ['true', '1', 'yes', 'on'].includes(String(envVal).trim().toLowerCase());
    }
    return Boolean(this.config?.sandbox?.enabled || this.ctx?.oafLoader?.frontmatter?.config?.sandbox?.enabled);
  }

  /** SSE 心跳间隔（毫秒） */
  get heartbeatMs() {
    return (this.config.heartbeatIntervalSeconds ?? 20) * 1000;
  }

  async [Service.init]() {
    const jdbcUrl = process.env.CHECKPOINT_JDBC_URL;
    if (!jdbcUrl) throw new Error('oaf-server: 缺少 CHECKPOINT_JDBC_URL');
    const poolOpts = { jdbcUrl, username: process.env.CHECKPOINT_USERNAME, password: process.env.CHECKPOINT_PASSWORD };
    await ensureDatabase(poolOpts);
    this.tablePrefix = resolveTablePrefix();
    this.pool = wrapPoolWithTablePrefix(createPool(poolOpts), this.tablePrefix);
    await migrate(this.pool, MIGRATIONS, 'oaf_schema_version_oaf_server');
    await upgradeConfirmContextSchema(this.pool, { tablePrefix: this.tablePrefix });
    this.remoteTaskRegistry = new RemoteTaskRegistryStore(this.pool, { tablePrefix: this.tablePrefix });
    this.remoteConfirmBridge = new RemoteConfirmBridge({
      registryStore: this.remoteTaskRegistry,
      authToken: process.env.AGENT_PROTOCOL_AUTH_TOKEN ?? null,
    });
    // AF TurnLeaseStore 配置（AgentScopeConfig）：TTL 60s / 续租 20s / 硬寿命 120m（支持 AGENT_JVM_OPTS 覆盖）
    const maxLifetimeMinutes = parseJvmProp(
      process.env.AGENT_JVM_OPTS,
      'agent.cleanup.turn-lease-max-lifetime-minutes',
      Number(process.env.AGENT_CLEANUP_TURN_LEASE_MAX_LIFETIME_MINUTES ?? 120),
    );
    this.lease = new TurnLeaseStore(this.pool, {
      ttlSeconds: Number(process.env.AGENT_CLEANUP_TURN_LEASE_TTL_SECONDS ?? 60),
      renewIntervalSeconds: Number(process.env.AGENT_CLEANUP_TURN_LEASE_RENEW_SECONDS ?? 20),
      maxLifetimeMinutes,
      onMaxLifetimeExceeded: (sessionId) => {
        // AF TurnLeaseGuard / L12 契约：硬寿命到期仅物理删行并停止续租，不强杀执行线程；
        // 标记 leaseLostReason，后续事件/收尾时按 TurnFinalizer.stopIfLeaseLost 发 interrupted(max_lifetime_exceeded)
        console.warn(`[oaf-server] turn lease max_lifetime_exceeded, row evicted (sid=${sessionId})`);
        const rt = this.runtimes.get(sessionId);
        if (rt && rt.turnOpen) {
          rt.leaseLostReason = 'max_lifetime_exceeded';
        }
      },
    });
    this.stops = new TurnStopStore(this.pool);
    this.store = new SessionStore(this.pool);
    this.archive = new SessionMessageStore(this.pool);
    this.audit = new ToolAuditStore(this.pool);
    this.intent = new TurnIntentStore(this.pool);
    this.contextStore = new SessionContextStore(this.pool);
    // 沙箱执行世界（AF SANDBOX_ENABLED 档）：生命周期管理器 + OpenSandbox 客户端 + T3 续期定时
    if (this.isSandboxEnabled()) {
      this.sandboxWorld = this.initSandboxWorld();
      this.sandboxTimer = setInterval(() => {
        this.sandboxRenewPass().catch((err) => console.warn('[sandbox] renew pass failed:', err?.message ?? err));
      }, this.sandboxWorld.manager.config.renewIntervalSeconds * 1000);
      this.sandboxTimer.unref?.();
    }
    await this.initEventStore();
    await this.initProtocolLayer();
    this.installListeners();
    this.installHitlBridge();
    this.installDirectReturn();
    this.installMcpUserHeaders();
    if (this.config.turnStopEnabled) this.installStopWatcher();
    // 裸名别名（AF 契约名）：MCP client 工具注册完成后兜底执行
    try {
      const stats = this.ctx.oafLoader.registerRawAliases();
      console.warn('[oaf-server] 裸名别名注册:', JSON.stringify(stats));
    } catch (err) { console.error('[oaf-server] 裸名别名注册失败:', err); }
    // S5：sessionId → userId 解析器（别名直调 userHeaders 注入用）
    this.ctx.oafLoader.userIdResolver = (sessionId) => this.runtimes.get(String(sessionId))?.userId ?? null;
    // AF 工具门面：包内技能目录（load_skill_through_path）与交付物登记的用户解析
    const loader = this.ctx.oafLoader;
    if (loader?.config?.configDir) this.ctx.oafTools.skillsRoot = path.join(loader.config.configDir, 'skills');
    // 会话记忆目录的 agent 段（AF RemoteFilesystem 命名空间首段）
    if (this.ctx.oafTools) this.ctx.oafTools.memoryAgentName = this.loaderAgentName();
    if (!this.memoryEnabled()) console.info('Memory fully disabled (agent.harness.memory-enabled=false)');
    this.ctx.oafTools.sessionUserOf = (sessionId) => this.runtimes.get(String(sessionId))?.userId ?? null;
    // 沙箱档回灌 hook（present_file 本地缺失时从容器取回；X9/X23 交付链）
    if (this.ctx.oafTools) {
      this.ctx.oafTools.facadeHooks ??= {};
      this.ctx.oafTools.facadeHooks.sandboxReadOf = async (sessionId, requested) => {
        const world = this.sandboxWorld;
        if (!world) return null;
        const sbxSid = this.runtimes.get(String(sessionId))?.sandboxSessionId ?? String(sessionId);
        let binding = world.manager.bindingOf(sbxSid);
        if (binding == null && world.manager.config.enabled) {
          binding = await world.bindingStore.findBySession(sbxSid).catch(() => null);
        }
        if (binding == null) return { error: `sandbox mode: file not readable in sandbox workspace: ${requested} (make sure the file exists under /workspace; check the path with list_files)` };
        let containerPath;
        try {
          containerPath = resolveInSandboxWorkspace(requested);
        } catch {
          return { error: `sandbox mode: file not readable in sandbox workspace: ${requested} (make sure the file exists under /workspace; check the path with list_files)` };
        }
        const { baseUrl, apiKey, execdPort } = world.client;
        try {
          // stat 前置快速拒绝（X23：超限不发起传输；mock /files/info 不计 fileOps）
          const maxBytes = Number(process.env.FILE_PRESENT_MAX_MB ?? 50) * 1024 * 1024;
          const info = await fileInfo({ baseUrl, apiKey, sandboxId: binding.sandboxId, paths: [containerPath], execdPort });
          const statSize = info?.[containerPath]?.size;
          if (statSize != null && Number(statSize) > maxBytes) {
            return { error: `file exceeds ${Number(process.env.FILE_PRESENT_MAX_MB ?? 50)}MB limit (stat ${statSize} bytes)` };
          }
        } catch { /* info 失败降级：由下载侧兜底 */ }
        try {
          const buf = await downloadFile({ baseUrl, apiKey, sandboxId: binding.sandboxId, path: containerPath, execdPort });
          return buf == null ? { error: `sandbox mode: file not readable in sandbox workspace: ${requested} (make sure the file exists under /workspace; check the path with list_files)` } : buf;
        } catch (err) {
          console.warn(`[sandbox] present hook: download failed: ${err?.message ?? err}`);
          return { error: `sandbox mode: file not readable in sandbox workspace: ${requested} (make sure the file exists under /workspace; check the path with list_files)` };
        }
      };
    }
    this.mountRoutes(this.ctx.webServer);
    // Missing-Tool Guard（AF ceb59ad4）：判别日志存储 + 判别器编排
    const guardCfg = readMissingToolGuardConfig(process.env);
    this.guardJudgeLogStore = new GuardJudgeLogStore(this.pool, {
      retentionDays: guardCfg.logRetentionDays,
      log: console,
    });
    this.missingToolGuard = new MissingToolGuard({
      config: guardCfg,
      client: new JevMissingToolJudgeClient(guardCfg, { log: console }),
      logStore: this.guardJudgeLogStore,
      log: console,
    });
    // 会话保留期清理：每天 03:00（AF @Scheduled cron "0 0 3 * * ?"）
    this.cleanup = new SessionCleanupService({
      pool: this.pool,
      audit: this.audit,
      runtimes: this.runtimes,
      guardJudgeLogStore: this.guardJudgeLogStore,
      guardLogRetentionDays: guardCfg.logRetentionDays,
      hooks: {
        // 内存里超期未活动的会话运行时：释放 agent 句柄（下次对话按会话日志续接）
        evictRuntime: async (rt) => {
          const scoped = rt.scopedToolDisposers ?? [];
          rt.scopedToolDisposers = [];
          for (const dispose of scoped) dispose();
          await rt.handle?.dispose?.().catch(() => {});
        },
      },
    });
    this.cleanup.start();
    // Skill 临时目录定期 GC（AF 1950a9fb：AGENT_CLEANUP_TEMP_GC_INTERVAL_MS，默认 1h）
    const rawTempGcMs = Number(process.env.AGENT_CLEANUP_TEMP_GC_INTERVAL_MS ?? 3_600_000);
    const tempGcIntervalMs = Number.isFinite(rawTempGcMs) && rawTempGcMs > 0 ? rawTempGcMs : 3_600_000;
    const skillTmpRoot = skillTempRootDir(process.env.AGENT_WORKSPACE_DIR);
    this.skillTempGcTimer = setInterval(() => {
      cleanupStaleSkillTempEntries(skillTmpRoot, undefined, { log: console });
    }, tempGcIntervalMs);
    this.skillTempGcTimer.unref?.();
    // 运营监控：待确认判据与确认上下文清理同一 TTL（AF confirmContextStore.ttl()）
    this.monitor = new MonitorService({
      pool: this.pool,
      confirmTtlSeconds: this.cleanup.config.confirmTtlMinutes * 60,
      stageProgressEnabled: () => this.stageProgressEnabled(),
    });
    this.uiContextStore = new UiContextStore(this.pool);
    this.modelCatalog = new ModelCatalog(new ModelConfigStore(this.pool), systemLlmFromEnv(), {
      envFallbackModelId: process.env.LLM_FALLBACK_MODEL_ID ?? '',
    });
    this.userSkillStore = new UserSkillStore(this.pool);
    this.skillStateStore = new SkillStateStore(this.pool, {
      getConfigDir: () => this.ctx.oafLoader?.config?.configDir ?? null,
    });
    await this.startActuator();
    await this.startSkillS3Sync();
  }

  /** Phase 5: 启动 S3 技能目录周期同步（fail-soft，未启用时严格 no-op）。 */
  async startSkillS3Sync() {
    if (!this.skillS3Sync) return false;
    try {
      await this.skillS3Sync.syncOnce().catch((err) => {
        console.warn(`[oaf-server] initial skill S3 sync failed (fail-soft): ${err?.message ?? err}`);
      });
      this.skillS3Sync.start();
      return true;
    } catch (err) {
      console.warn(`[oaf-server] skill S3 sync start failed (fail-soft): ${err?.message ?? err}`);
      return false;
    }
  }

  /** Phase 5: 停止 S3 技能目录周期同步。 */
  stopSkillS3Sync() {
    try {
      this.skillS3Sync?.stop?.();
    } catch { /* ignore */ }
  }

  /** 启动轻量 Actuator 管理端口（MANAGEMENT_SERVER_PORT 为 0/false/null 时跳过；EADDRINUSE fail-soft 告警）。 */
  async startActuator({ port, host = '0.0.0.0', env = process.env } = {}) {
    if (!this.metricsRegistry) this.metricsRegistry = new MetricsRegistry();
    let resolvedPort;
    if (port === undefined) {
      resolvedPort = resolveManagementPort(env);
      if (resolvedPort === null || resolvedPort === 0) return null;
    } else if (port === null || port === false || port === '0' || port === 'false') {
      return null;
    } else {
      resolvedPort = port;
    }
    const actuator = createActuatorServer({
      port: resolvedPort,
      host,
      registry: this.metricsRegistry,
      healthCheck: async () => ({
        status: 'UP',
        db: this.pool ? 'UP' : 'UNKNOWN',
      }),
    });
    if (!actuator.enabled) return null;
    try {
      const info = await actuator.start();
      this.actuatorServer = actuator;
      return info;
    } catch (err) {
      if (err?.code === 'EADDRINUSE') {
        console.warn(`[oaf-server] actuator port ${resolvedPort} already in use (EADDRINUSE), skipping actuator server`);
        this.actuatorServer = null;
        return null;
      }
      throw err;
    }
  }

  /** 优雅关闭 Actuator 管理端口。 */
  async stopActuator() {
    const srv = this.actuatorServer;
    this.actuatorServer = null;
    if (srv) await srv.stop().catch(() => {});
  }

  /** 挂载浏览器 VNC WebSocket upgrade 监听（仅当 browserConfig.enabled 且存在 HTTP Server）。 */
  attachBrowserUpgrade(httpServer = null) {
    if (!this.browserConfig?.enabled || !this.browserManager) return null;
    const web = this.ctx?.webServer;
    const srv = httpServer
      ?? web?.server
      ?? web?.httpServer
      ?? web?._server
      ?? (typeof web?.on === 'function' ? web : null);
    if (!srv || typeof srv.on !== 'function') return null;
    const handler = createBrowserUpgradeHandler({
      config: this.browserConfig,
      manager: this.browserManager,
    });
    srv.on('upgrade', handler);
    const detach = () => {
      if (typeof srv.off === 'function') srv.off('upgrade', handler);
      else if (typeof srv.removeListener === 'function') srv.removeListener('upgrade', handler);
    };
    this._browserUpgradeDetachers ??= [];
    this._browserUpgradeDetachers.push(detach);
    return detach;
  }

  async stop() {
    for (const detach of this._browserUpgradeDetachers ?? []) {
      try { detach(); } catch { /* ignore */ }
    }
    this._browserUpgradeDetachers = [];
    this.stopSkillS3Sync();
    await this.stopActuator();
  }

  async [Service.dispose]() {
    await this.stop().catch(() => {});
    this.cleanup?.stop();
    if (this.sandboxTimer) clearInterval(this.sandboxTimer);
    if (this.skillTempGcTimer) clearInterval(this.skillTempGcTimer);
    await this.guardJudgeLogStore?.shutdown?.().catch(() => {});
    if (this.audit) {
      await this.audit.flush().catch(() => {});
      this.audit.close();
    }
    this.redis?.conn?.close();
    await this.pool?.end?.().catch(() => {});
  }

  /** Redis 事件流（AF 核心组硬依赖：读不到时 /status 回 503，对话事件无法落库）。 */
  async initEventStore() {
    const { conn, eventLog } = createEventLogFromEnv(process.env, console);
    this.redis = { conn };
    const rawRetention = process.env.AGENT_CLEANUP_SESSION_RETENTION_DAYS;
    const parsedRetention = rawRetention != null && String(rawRetention).trim() !== '' ? Number(rawRetention) : undefined;
    const retentionDays = Number.isFinite(parsedRetention) ? parsedRetention : undefined;
    this.eventStore = new SessionEventStore({
      eventLog,
      ...(retentionDays !== undefined ? { retentionDays } : {}),
      log: console,
    });
    await eventLog.selfCheck();
  }

  /** Agent Protocol（/tasks*）与 A2A 幂等 Job（/a2a/jobs*）条件装配与启动 fail-fast。 */
  async initProtocolLayer() {
    this.protocolConfig = readProtocolConfig(process.env);
    validateProtocolConfig(this.protocolConfig);
    this.protocolTasks = new ProtocolTaskStore(this.pool);
    const eventLog = this.eventStore?.eventLog;
    this.protocolBus = new ProtocolEventBus({
      conn: this.redis?.conn ?? null,
      prefix: eventLog?.prefix ?? '',
      clusterMode: Boolean(eventLog?.clusterMode),
      mode: this.protocolConfig.eventBus,
      log: console,
    });

    this.a2aJobConfig = readA2aJobConfig(process.env);
    validateA2aJobConfig(this.a2aJobConfig);
    if (this.a2aJobConfig.enabled) {
      const jobStore = new A2aJobRedisStore({
        conn: this.redis?.conn,
        prefix: eventLog?.prefix ?? '',
      });
      const ok = await jobStore.ping().catch((err) => {
        throw new Error(`AGENT_A2A_JOB_ENABLED=true 但 Redis 启动自检失败: ${err?.message ?? err}`);
      });
      if (!ok) throw new Error('AGENT_A2A_JOB_ENABLED=true 但 Redis PING 未返回 PONG');
      this.a2aJobService = new A2aJobService({
        store: jobStore,
        config: this.a2aJobConfig,
        serverPort: Number(process.env.SERVER_PORT) || 8100,
        log: console,
      });
    } else {
      this.a2aJobService = null;
    }
  }

  trace(kind, sessionId, detail) {
    if (this.traceOn) console.log(`[oaf-trace] ${kind} sid=${sessionId} ${detail}`);
  }

  // ── 归属（AF SessionAccessGuard.ownedBy）：按 sessionId 操作的端点读写前都过这里 ──

  /** @oaf/oaf-contract/identity 的 store 契约：existsAsUserId / findUserIdBySession。 */
  get ownerStore() {
    return {
      existsAsUserId: async (sessionId) => {
        const [rows] = await this.pool.query('SELECT 1 FROM session_user WHERE user_id = ? LIMIT 1', [sessionId]);
        return rows.length > 0;
      },
      findUserIdBySession: async (sessionId) => {
        const [rows] = await this.pool.query('SELECT user_id FROM session_user WHERE session_id = ? LIMIT 1', [sessionId]);
        return rows[0]?.user_id ?? null;
      },
    };
  }

  ownedBy(sessionId, req) {
    return ownedBy(this.ownerStore, sessionId, headerUserId(req));
  }

  /** 租约是否被持有 + 终止探测（tailer/status 共用；入参可用已取好的快照，避免重复查询）。 */
  async probe(sessionId, latest = undefined, hasPendingConfirm = undefined) {
    const held = await this.lease.isHeld(sessionId);
    const latestEvent = latest === undefined ? await this.eventStore.findLatest(sessionId) : latest;
    const pending = hasPendingConfirm ?? ((await this.pendingConfirmOf(sessionId).catch(() => null)) != null);
    return probeTurn({ latest: latestEvent, hasPendingConfirm: pending, leaseHeld: held });
  }

  runtimeOf(sessionId) {
    let rt = this.runtimes.get(sessionId);
    if (!rt) {
      rt = {
        sessionId,
        userId: undefined,
        handle: undefined,
        agent: undefined,
        /** 当前/最近一轮的 turn 信封 id（帧的 turnId、/status 的 reply_id） */
        turnId: '',
        leaseToken: null,
        turnOpen: false,
        asking: false,
        /** 本轮源流已以 error 终态收尾（其后到达的 turn/end 只做清理，不再出帧） */
        terminalEmitted: false,
        /** 用户停止已请求（AGENT_END 前补 cancelled 终态帧） */
        stopRequested: false,
        turnState: undefined,
        lastAssistantText: '',
        /** 会话工作区目录（agent cwd；系统提示词里的 workspace 与文件工具的相对路径根） */
        workspace: '',
        /** 会话内部 id（AF AgentStateStore ID 形态 gw-<12hex>，由会话键确定派生，只进系统提示词） */
        threadId: `gw-${createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 12)}`,
        /** 本轮会话级白名单（AF：随本条用户消息的 metadata，仅本轮生效）；null = 未传（全部可见） */
        turnWhitelist: null,
        turnSkills: null,
        turnSystemPrompt: null,
        /** 会话上下文条目（每轮起始读出，注入系统提示词；CX 组） */
        contextEntries: [],
        /** 本轮模型调用序号（llm-calls 的 call-<ts>-<idx>） */
        callIndex: 0,
        /** 预置轮：本轮不打模型，waterfall 直接以该答案合成模型输出（AF PresetAnswer；只作用于发起它的那一轮） */
        presetAnswer: null,
        /** 标题模型调用中（并发首条消息去重） */
        titleInFlight: false,
        /** 记忆抽取的对话窗口（会话级累积；记忆关断时为 null；建运行时后赋值，见下） */
        transcript: null,
        /** 本轮对话请求的对外前缀（X-Forwarded-Prefix）：file_ready 的 download_url 据此加前缀 */
        externalPrefix: null,
        /** 本会话的直返留痕：callId → { blocks, lastCallId }（每轮起始从 direct_return 表读出；模型侧回喂与 history 共用） */
        directReturns: new Map(),
        /** 会话消息轨的待写记录（节点 → 归档行；下一宏任务合并落库，turn 收尾前强制刷出） */
        archiveQueue: [],
        archiveFlushScheduled: false,
        /** 本轮工具调用 → 产出它的助手消息节点（挂起确认 / 结果落地时回写调用状态） */
        callNodes: new Map(),
        /** 本轮用户消息携带的上传文件 id（turn 起始归档时写进节点 metadata） */
        pendingFileIds: [],
        writers: new Set(),
        writeChain: undefined,
      };
      // 记忆窗口与直返留痕共用同一张映射：直返那笔结果在抽取窗口里是占位文案 + 一条助手收尾消息
      rt.transcript = this.memoryEnabled()
        ? createTranscript({
          // 阶段标签只上屏不进记忆（AF StageProgressMiddleware 对助手文本的清洗）
          cleanAssistantText: this.stageProgressEnabled() ? (text) => parseStageContent(text).cleanText : null,
          directReturns: rt.directReturns,
        })
        : null;
      this.runtimes.set(sessionId, rt);
    }
    return rt;
  }

  installListeners() {
    const disposers = [
      this.ctx.on('session/event', (session, event) => {
        this.onSessionEvent(String(session.header.id), event).catch((err) => console.error('[oaf-server] session/event:', err));
      }),
      this.ctx.on('agent/assistant-stream', ({ agent, frame }) => {
        this.onLiveFrame(String(agent.id), frame).catch((err) => console.error('[oaf-server] assistant-stream:', err));
      }),
      this.ctx.on('agent/error', ({ agent, error }) => {
        this.onAgentError(String(agent.id), error).catch((err) => console.error('[oaf-server] agent/error:', err));
      }),
      // 交付物就绪 → file_ready 帧（在 present_* 工具 post-execute 后 flush，保证帧序在结果之后）
      this.ctx.on('oaf/file-ready', ({ sessionId, asset }) => {
        const q = this.fileReadyQueue.get(sessionId) ?? [];
        q.push(asset);
        this.fileReadyQueue.set(sessionId, q);
      }),
      // 模型侧 wire 门面：agent 回路的请求改写成 AF 形状（系统提示词 / 工具可见集 / 运行时快照剔除）+ llm-calls 记录
      this.ctx.on('llm/stream', (options, next) => this.onLlmStream(options, next)),
      // AF 主对话调用的采样参数（temperature / max_tokens）作为回路请求头提案下发
      this.ctx.on('agent/request', async (_payload, next) => ({ ...await next(), ...AF_SAMPLING })),
      this.ctx.on('tools/post-execute', async (exec, result, next) => {
        const decision = await next();
        // 模型点到不存在的工具：dsh 的 UNKNOWN_TOOL 文案换成 AF 口径（`Error: Tool not found: <name>`）
        if (result?.isError && result.error?.info?.code === 'UNKNOWN_TOOL' && decision?.kind === 'accept' && decision.content === undefined) {
          return { ...decision, content: [{ type: 'text', text: `Error: Tool not found: ${exec.name}` }] };
        }
        if (exec?.agent && ['present_file', 'present_url'].includes(exec.name)) {
          this.flushFileReady(String(exec.agent.id)).catch((err) => console.error('[oaf-server] file_ready:', err));
        }
        return this.applyToolPostHooks(exec, result, decision);
      }),
    ];
    this.ctx.effect(() => () => disposers.forEach((d) => d()));
    // P0 下沉：存在 dsh-otel 且配置了 OTLP 端点时，把 MetricsRegistry 指标事件透传到 dsh-otel
    const otel = typeof this.ctx?.get === 'function' ? this.ctx.get('otel') : this.ctx?.otel;
    if (this.metricsRegistry && otel) {
      const disposeOtel = this.metricsRegistry.attachOtelBridge(otel, {
        scopeName: this.config?.slug || 'oaf-server',
        scopeVersion: this.config?.version || '1.0.0',
      });
      this.ctx.effect(() => () => disposeOtel?.());
    }
    // 工具执行防线（AF ToolFilterMiddleware.onActing）：白名单外的业务工具不执行，合成 DENIED 结果回模型；
    // dsh 原生工具 / 裸名别名不在 AF 的模型可见集里，被模型点到时按 AF 的未知工具口径回错
    const liftGuard = this.ctx.tools.guard((exec) => this.toolGuard(exec));
    this.ctx.effect(() => () => liftGuard());
  }

  /**
   * Phase 1 Loop Guard outcome tracking + Harness Tool Result Eviction.
   * Non-invasive when disabled or within maxChars.
   */
  applyToolPostHooks(exec, result, decision) {
    if (this.metricsRegistry && exec?.name) {
      this.metricsRegistry.incToolCall(String(exec.name), result?.isError ? 'error' : 'ok');
    }
    const rt = exec?.agent ? this.runtimes?.get?.(String(exec.agent.id)) : null;
    if (rt?.loopGuard && exec?.name) {
      const verdict = rt.loopGuard.recordToolResult(String(exec.name), Boolean(result?.isError));
      if (verdict.action !== 'allow' && verdict.message) {
        console.warn(`[loop-guard] post-execute ${verdict.action} sid=${rt.sessionId} tool=${exec.name} reason=${verdict.reason}`);
      }
    }
    const evictionCfg = this.harnessConfig?.toolEviction;
    const dshSpillActive = Boolean(this.ctx?.get?.('spill'))
      && !['false', '0', 'no', 'off'].includes(String(process.env.AGENT_TOOL_EVICTION_USE_DSH_SPILL ?? 'true').trim().toLowerCase());
    if (dshSpillActive || !evictionCfg?.enabled || !decision || decision.kind !== 'accept') {
      return decision;
    }
    const blocks = Array.isArray(decision.content)
      ? decision.content
      : (Array.isArray(result?.content) ? result.content : null);
    if (!blocks || blocks.length === 0) return decision;
    let changed = false;
    const nextBlocks = blocks.map((block, idx) => {
      if (block?.type !== 'text' || typeof block.text !== 'string') return block;
      if (block.text.length <= evictionCfg.maxChars) return block;
      const out = evictToolOutput(block.text, this.harnessConfig, {
        workspaceDir: rt?.workspace,
        callId: exec?.callId ? (blocks.length > 1 ? `${exec.callId}_${idx}` : String(exec.callId)) : undefined,
      });
      if (!out.evicted) return block;
      changed = true;
      return { ...block, text: out.text };
    });
    return changed ? { ...decision, content: nextBlocks } : decision;
  }

  /** 工具全名 → ui 元数据 {resourceUri, server}（MCP Apps；config ui 节的卡片工具映射）。 */
  uiByTool() {
    const out = new Map();
    for (const [server, meta] of this.ctx.oafLoader?.mcpMeta?.entries() ?? []) {
      for (const [tool, uri] of Object.entries(meta?.uiMap ?? {})) {
        out.set(`mcp__${server}__${tool}`, { resourceUri: String(uri), server });
      }
    }
    return out;
  }

  // ── 模型管理（AF ModelController：/models CRUD + default/fallback/test）──

  /** /models 路由分发（方法不支持 → 500；未映射子路径 → 404，AF 同口径）。 */
  async handleModels(req, res) {
    const path = requestPath(req);
    const sub = path.replace(/^\/models\/?/, '');
    const segments = sub === '' ? [] : sub.split('/').map((seg) => decodeURIComponent(seg));
    const q = new URL(req.url, 'http://x').searchParams;
    const method = req.method === 'HEAD' ? 'GET' : req.method;
    const json = (code, body) => this.json(res, code, body);
    const bad = (message) => json(400, { error: 'invalid_config', message });
    const notFound = (id) => json(404, { error: 'model_not_found', message: `model not found: ${id}` });
    try {
      // GET /models?all= —— 列表（系统首位 + default/fallback 标记）
      if (segments.length === 0 && method === 'GET') {
        const all = queryBool(q, 'all', false);
        const defaultModel = await this.modelCatalog.defaultModelId();
        const fallback = await this.modelCatalog.fallbackSelection();
        return json(200, {
          default_model: isSystemSelection(defaultModel) ? SYSTEM_MODEL_ID : defaultModel,
          fallback_model: fallback.id,
          fallback_source: fallback.source,
          models: await this.modelCatalog.options(all),
        });
      }
      // POST /models —— 新增（name/modelId/baseUrl 必填 + 长度 / 采样校验 + 重名冲突）
      if (segments.length === 0 && method === 'POST') {
        const body = await readJson(req);
        const name = String(body.name ?? '').trim();
        const modelId = String(body.modelId ?? '').trim();
        const baseUrl = String(body.baseUrl ?? '').trim();
        const provider = String(body.provider ?? '').trim();
        if (name === '' || modelId === '' || baseUrl === '') return bad('name, modelId and baseUrl are required');
        const lengthError = validateLengths(name, modelId, baseUrl, body.apiKey == null ? null : String(body.apiKey));
        if (lengthError != null) return bad(lengthError);
        const paramError = validateSamplingParams(body.provider == null ? null : provider, body.reasoningEffort == null ? null : String(body.reasoningEffort), body.frequencyPenalty ?? null);
        if (paramError != null) return bad(paramError);
        const modeError = validateStructuredOutputMode(body.structuredOutputMode);
        if (modeError != null) return bad(modeError);
        if (await this.modelCatalog.store.findByName(name) != null) {
          return json(400, { error: 'duplicate_name', message: `model name already exists: ${name}` });
        }
        const cfg = {
          id: randomUUID(),
          name,
          provider: provider === '' ? 'openai' : provider,
          modelId, baseUrl,
          apiKey: normKey(body.apiKey),
          temperature: body.temperature ?? 0.3,
          maxTokens: body.maxTokens ?? 16384,
          timeoutSeconds: body.timeoutSeconds ?? 120,
          enableThinking: body.enableThinking ?? false,
          reasoningEffort: normEffort(body.reasoningEffort),
          frequencyPenalty: body.frequencyPenalty ?? null,
          contextLength: body.contextLength ?? 0,
          structuredOutputMode: body.structuredOutputMode == null || isJavaBlank(body.structuredOutputMode)
            ? DEFAULT_STRUCTURED_OUTPUT_MODE
            : parseStructuredOutputModeStrict(body.structuredOutputMode),
          enabled: body.enabled ?? true,
          isDefault: false, isFallback: false,
        };
        await this.modelCatalog.store.insert(cfg);
        return json(200, this.managedModelView(cfg));
      }
      // 子路径：{id} 或 {id}/{action}
      const id = segments[0] ?? '';
      const action = segments[1] ?? '';
      if (segments.length === 1 && method === 'GET') {
        if (isSystemSelection(id)) return json(200, this.systemModelView());
        const cfg = await this.modelCatalog.store.findById(id);
        return cfg == null ? notFound(id) : json(200, this.managedModelView(cfg));
      }
      if (segments.length === 1 && method === 'DELETE') {
        if (isSystemSelection(id)) {
          return json(400, { error: 'system_model_readonly', message: 'system model is configured via LLM_* env vars and cannot be deleted' });
        }
        return (await this.modelCatalog.store.deleteById(id)) ? json(200, { id, deleted: true }) : notFound(id);
      }
      if (segments.length === 1 && method === 'PATCH') {
        return this.updateModel(req, res, id);
      }
      if (segments.length === 2 && action === 'default' && method === 'PUT') {
        if (isSystemSelection(id)) {
          await this.modelCatalog.store.clearDefault();
          return json(200, { default_model: SYSTEM_MODEL_ID });
        }
        const cfg = await this.modelCatalog.store.findById(id);
        if (cfg == null) return notFound(id);
        if (!cfg.enabled) return json(400, { error: 'model_disabled', message: `disabled model cannot be set as default: ${id}` });
        await this.modelCatalog.store.setDefault(cfg.id);
        return json(200, { default_model: cfg.id });
      }
      if (segments.length === 2 && action === 'fallback' && method === 'PUT') {
        if (isSystemSelection(id)) {
          await this.modelCatalog.store.clearFallback();
          const selection = await this.modelCatalog.fallbackSelection();
          return json(200, { fallback_model: selection.id, fallback_source: selection.source });
        }
        const cfg = await this.modelCatalog.store.findById(id);
        if (cfg == null) return notFound(id);
        if (!cfg.enabled) return json(400, { error: 'model_disabled', message: `disabled model cannot be set as fallback: ${id}` });
        await this.modelCatalog.store.setFallback(cfg.id);
        return json(200, { fallback_model: cfg.id, fallback_source: 'db' });
      }
      if (segments.length === 2 && action === 'test' && method === 'POST') {
        return this.testModel(req, res, id);
      }
      return sendNotFound(res, path);
    } catch (err) {
      // body 解析 400 / 其余 500（统一信封）
      return sendHttpError(res, err);
    }
  }

  /** 托管模型视图（api_key 掩码，明文不出接口；AF managedView 键序）。 */
  managedModelView(cfg) {
    return {
      id: cfg.id,
      name: cfg.name,
      provider: cfg.provider,
      model_id: cfg.modelId,
      base_url: cfg.baseUrl,
      api_key_masked: maskKey(cfg.apiKey),
      temperature: cfg.temperature,
      max_tokens: cfg.maxTokens,
      timeout_seconds: cfg.timeoutSeconds,
      enable_thinking: cfg.enableThinking,
      reasoning_effort: blankToNull(cfg.reasoningEffort),
      frequency_penalty: cfg.frequencyPenalty,
      context_length: cfg.contextLength,
      structured_output_mode: resolveStructuredOutputMode(cfg.structuredOutputMode),
      enabled: cfg.enabled,
      is_default: cfg.isDefault || cfg.id === this.defaultModelIdCache,
      is_fallback: cfg.isFallback,
      source: 'managed',
      read_only: false,
    };
  }

  /** 系统模型视图（只读；api_key 掩码；AF systemModelView 键序）。 */
  systemModelView() {
    const llm = this.modelCatalog.systemLlmConfig();
    return {
      id: SYSTEM_MODEL_ID,
      name: `${this.modelCatalog.systemModelId()}（系统）`,
      provider: llm.provider,
      model_id: llm.modelId,
      base_url: llm.baseUrl,
      api_key_masked: maskKey(llm.apiKey),
      temperature: llm.temperature,
      max_tokens: llm.maxTokens,
      timeout_seconds: llm.timeout,
      enable_thinking: llm.enableThinking,
      reasoning_effort: blankToNull(llm.reasoningEffort),
      frequency_penalty: llm.frequencyPenalty,
      context_length: llm.contextLength,
      structured_output_mode: resolveStructuredOutputMode(llm.structuredOutputMode),
      enabled: true,
      is_default: isSystemSelection(this.defaultModelIdCache ?? SYSTEM_MODEL_ID),
      is_fallback: false,
      source: 'system',
      read_only: true,
    };
  }

  /**
   * PATCH /models/{id}（AF updateModel）：字段缺省 = 不变；apiKey 三态（缺省不变 / 空串清除 /
   * 非空替换）；reasoningEffort 三态（缺省不变 / 空串清除 / 非空替换）；frequencyPenalty 二态；
   * 系统模型 400 system_model_readonly；改名撞唯一 → 400 duplicate_name。
   */
  async updateModel(req, res, id) {
    if (isSystemSelection(id)) {
      return this.json(res, 400, { error: 'system_model_readonly', message: 'system model is configured via LLM_* env vars and cannot be modified' });
    }
    const old = await this.modelCatalog.store.findById(id);
    if (old == null) return this.json(res, 404, { error: 'model_not_found', message: `model not found: ${id}` });
    const body = await readJson(req);
    const name = !isJavaBlank(body.name) ? String(body.name).trim() : old.name;
    const modelId = !isJavaBlank(body.modelId) ? String(body.modelId).trim() : old.modelId;
    const baseUrl = !isJavaBlank(body.baseUrl) ? String(body.baseUrl).trim() : old.baseUrl;
    const lengthError = validateLengths(name, modelId, baseUrl, body.apiKey == null ? null : String(body.apiKey));
    if (lengthError != null) return this.json(res, 400, { error: 'invalid_config', message: lengthError });
    const paramError = validateSamplingParams(body.provider ?? null, body.reasoningEffort == null ? null : String(body.reasoningEffort), body.frequencyPenalty ?? null);
    if (paramError != null) return this.json(res, 400, { error: 'invalid_config', message: paramError });
    const modeError = validateStructuredOutputMode(body.structuredOutputMode);
    if (modeError != null) return this.json(res, 400, { error: 'invalid_config', message: modeError });
    if (name !== old.name && (await this.modelCatalog.store.findByName(name)) != null) {
      return this.json(res, 400, { error: 'duplicate_name', message: `model name already exists: ${name}` });
    }
    const cfg = {
      ...old,
      name,
      modelId,
      baseUrl,
      provider: !isJavaBlank(body.provider) ? String(body.provider).trim() : old.provider,
      apiKey: body.apiKey == null ? old.apiKey : normKey(body.apiKey),
      temperature: body.temperature ?? old.temperature,
      maxTokens: body.maxTokens ?? old.maxTokens,
      timeoutSeconds: body.timeoutSeconds ?? old.timeoutSeconds,
      enableThinking: body.enableThinking ?? old.enableThinking,
      reasoningEffort: body.reasoningEffort == null ? old.reasoningEffort : normEffort(body.reasoningEffort),
      frequencyPenalty: body.frequencyPenalty ?? old.frequencyPenalty,
      contextLength: body.contextLength ?? old.contextLength,
      structuredOutputMode: body.structuredOutputMode == null || isJavaBlank(body.structuredOutputMode)
        ? old.structuredOutputMode
        : parseStructuredOutputModeStrict(body.structuredOutputMode),
      enabled: body.enabled ?? old.enabled,
    };
    await this.modelCatalog.store.update(cfg);
    this.defaultModelIdCache = await this.modelCatalog.defaultModelId();
    return this.json(res, 200, this.managedModelView(cfg));
  }

  /**
   * POST /models/{id}/test（AF testModel）：用目标配置（不校验 enabled）向模型发 'ping'
   * 探测；成功 {id, ok, latency_ms, reply}，失败 502 {id, ok:false, latency_ms, error:'model_test_failed',
   * message}；系统模型用系统配置。
   */
  async testModel(req, res, id) {
    const llm = await this.modelCatalog.configForTest(id);
    if (llm == null) return this.json(res, 404, { error: 'model_not_found', message: `model not found: ${id}` });
    const start = Date.now();
    try {
      // 连通探测：目标配置直发一条 stream:true 的 ping（AF ChatModelFactory.build + UserMessage('ping')）
      const res2 = await fetch(buildChatUrl(llm.baseUrl), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', Authorization: `Bearer ${llm.apiKey ?? ''}` },
        body: JSON.stringify({ model: llm.modelId, stream: true, temperature: 0, max_tokens: 16,
          messages: [{ role: 'user', content: 'ping' }] }),
        signal: AbortSignal.timeout((llm.timeout ?? 120) * 1000),
      });
      if (!res2.ok) throw new Error(`HTTP ${res2.status}`);
      const reader = res2.body.getReader();
      const decoder = new TextDecoder();
      let reply = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const line of decoder.decode(value, { stream: true }).split('\n')) {
          if (!line.startsWith('data:')) continue;
          const raw = line.slice(5).trim();
          if (raw === '[DONE]') continue;
          try {
            const evt = JSON.parse(raw);
            const delta = evt.choices?.[0]?.delta?.content ?? evt.choices?.[0]?.text;
            if (typeof delta === 'string') reply += delta;
          } catch { /* 跳过坏行 */ }
        }
      }
      const latencyMs = Date.now() - start;
      return this.json(res, 200, { id, ok: true, latency_ms: latencyMs, reply: reply.slice(0, 200) });
    } catch (err) {
      const latencyMs = Date.now() - start;
      console.warn(`model test failed (id=${id}, ${latencyMs}ms): ${err?.message ?? err}`);
      return this.json(res, 502, {
        id, ok: false, latency_ms: latencyMs, error: 'model_test_failed',
        message: err?.message != null ? err.message : err?.name ?? 'Error',
      });
    }
  }

  /** mcp__{server}__{tool} → { server, raw }。 */
  splitMcpName(name) {
    const rest = String(name).startsWith('mcp__') ? String(name).slice(5) : '';
    const idx = rest.indexOf('__');
    return idx > 0 ? { server: rest.slice(0, idx), raw: rest.slice(idx + 2) } : null;
  }

  /** 不对模型暴露的 MCP 工具（AF McpToolRegistrar：ui.app_only 声明的 + ActiveMCP.json enabled=false 的）。 */
  hiddenToolNames() {
    const hidden = new Set();
    for (const name of this.registryToolNames()) {
      const parts = this.splitMcpName(name);
      const meta = parts ? this.ctx.oafLoader?.mcpMeta?.get(parts.server) : null;
      if (parts && isMcpToolHidden(meta, parts.raw)) hidden.add(name);
    }
    return hidden;
  }

  /** 生效的禁用工具集合：package deniedTools ∪ (!AGENT_WEB_SEARCH_ENABLED ? ['web_search'] : [])（AF HarnessAgentFactory 690c2b89）。 */
  effectiveDeniedTools() {
    const denied = new Set();
    for (const t of this.ctx?.oafLoader?.deniedTools ?? []) {
      const name = String(t ?? '').trim();
      if (name) denied.add(name);
    }
    const webSearchEnabled = this.harnessConfig?.webSearch?.enabled ?? false;
    if (!webSearchEnabled) denied.add('web_search');
    return denied;
  }

  /** 判断工具（全名或 MCP 裸名）是否被 effectiveDeniedTools 禁用。 */
  isToolDenied(name, denied = this.effectiveDeniedTools()) {
    if (!denied || denied.size === 0) return false;
    if (denied.has(name)) return true;
    const parts = this.splitMcpName(name);
    return Boolean(parts && denied.has(parts.raw));
  }

  /** 结果直返工具的全名集合（AF config.yaml `direct_return.tools` 按远端裸名声明 → mcp__{server}__{tool}）。 */
  directReturnTools() {
    const names = new Set();
    for (const [server, meta] of this.ctx.oafLoader?.mcpMeta ?? []) {
      for (const raw of meta?.directReturn ?? []) names.add(`mcp__${server}__${raw}`);
    }
    return names;
  }

  /**
   * 给一轮的序列化状态机装配直返上下文：直返工具集（TOOL_CALL_START 带 directReturn）、本步调用集与
   * 整批判定（SDK 的短路条件：本步所有工具调用都是直返工具且全部成功）。确认恢复段沿用挂起前的
   * 调用集与判定——同一步的其余调用在挂起前可能已经出了结果。
   */
  armDirectReturn(s, prev = null) {
    s.directTools = this.directReturnTools();
    s.stepCallIds = prev?.stepCallIds ?? [];
    s.batch = prev?.batch ?? { nonDirect: false, failure: false, ok: new Set() };
  }

  /** 新的一步（助手消息带工具调用）：登记本步调用集、重置整批判定。 */
  beginDirectStep(s, event) {
    if (!s) return;
    const blocks = event.data?.message?.content;
    s.stepCallIds = (Array.isArray(blocks) ? blocks : []).filter((b) => b?.type === 'tool-call').map((b) => String(b.id));
    s.batch = { nonDirect: false, failure: false, ok: new Set() };
  }

  /**
   * 工具结果出口（tools/execute waterfall）。
   * - 原始 MCP 块登记进序列化状态：TOOL_RESULT_* 帧逐块下发（多 text 块分开、图片带 base64）；
   * - 直返工具（AF DirectReturnMcpTool）：失败原样放行；空内容（无非空文本、无非文本块）归一成 ERROR
   *   回模型；本步调用全是直返工具且全部成功时结论本轮（exec.concludeTurn），结果原文即最终答案。
   * 白名单拦截 / 审批拒绝 / 挂起的调用不会走到这里，自然不满足「整批成功」。
   * 结论之后返回的必须是**非规范**结果对象（浅拷贝）：dsh 只在重新规范化时才读取 concludeTurn 标记。
   */
  applyDirectReturn(rt, s, exec, result) {
    const name = String(exec.name ?? '');
    const callId = String(exec.callId ?? '');
    const raw = !result?.isError && name.startsWith('mcp__') ? result.value?.content : undefined;
    const batch = s.batch ?? (s.batch = { nonDirect: false, failure: false, ok: new Set() });
    const isDirect = s.directTools.has(name);
    // 空结果不登记原始块：归一后的错误文案 / 渲染块照常走结算事件
    if (Array.isArray(raw) && raw.length > 0 && !(isDirect && !isPresentable(raw))) s.rawResults.set(callId, raw);
    if (!isDirect) {
      batch.nonDirect = true;
      return result;
    }
    if (result?.isError) {
      batch.failure = true;
      return result;
    }
    if (!isPresentable(raw)) {
      batch.failure = true;
      const message = `MCP tool '${name}' is configured as direct_return but returned empty content; nothing was presented to the user`;
      console.warn(`[MCP] direct_return tool '${name}' returned empty content, short-circuit skipped so the model handles it`);
      return { content: [{ type: 'text', text: `Error: ${message}` }], isError: true, error: { message } };
    }
    batch.ok.add(callId);
    const ids = s.stepCallIds ?? [];
    if (ids.length === 0 || ids.some((id) => !batch.ok.has(id))) return result;
    // 整批直返成功：原文块按模型序拼成直返收尾内容，本轮到此为止
    exec.concludeTurn();
    const blocks = ids.flatMap((id) => s.rawResults.get(id) ?? []);
    s.directReturn = { callIds: [...ids], blocks, signaled: false };
    this.recordDirectReturn(rt, ids, blocks);
    return { ...result };
  }

  /** 直返留痕登记：内存（本会话后续轮次的模型侧回喂与 history）+ 落表（重启后读取）。 */
  recordDirectReturn(rt, callIds, blocks) {
    const lastCallId = callIds.at(-1) ?? '';
    const entry = { blocks, lastCallId };
    const payload = JSON.stringify(blocks);
    for (const callId of callIds) {
      rt.directReturns.set(callId, entry);
      this.pool.query(
        `INSERT INTO direct_return (session_id, call_id, reply_id, last_call_id, blocks_json) VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE reply_id = VALUES(reply_id), last_call_id = VALUES(last_call_id), blocks_json = VALUES(blocks_json)`,
        [rt.sessionId, callId, rt.turnId, lastCallId, payload],
      ).catch((err) => console.error('[oaf-server] direct_return 落库失败:', err));
    }
  }

  /** direct_return 表 → [callId, { blocks, lastCallId }]（损坏行按无直返处理）。 */
  async loadDirectReturns(sessionId) {
    const [rows] = await this.pool.query('SELECT call_id, last_call_id, blocks_json FROM direct_return WHERE session_id = ?', [sessionId]);
    return rows.flatMap((r) => {
      try {
        return [[String(r.call_id), { blocks: JSON.parse(r.blocks_json ?? '[]'), lastCallId: String(r.last_call_id ?? '') }]];
      } catch {
        return [];
      }
    });
  }

  /** 本会话的直返留痕：首次用到时从表里读出（此前落下的），之后本副本新产生的直返直接在内存里。 */
  async directReturnsOf(rt) {
    if (!rt.directReturnsLoaded) {
      rt.directReturnsLoaded = true;
      for (const [callId, entry] of await this.loadDirectReturns(rt.sessionId).catch(() => [])) {
        if (!rt.directReturns.has(callId)) rt.directReturns.set(callId, entry);
      }
    }
    return rt.directReturns;
  }

  /**
   * 执行开始（tools/execute 入口，审批与白名单都已放行）：AF 在一批调用的执行起点一起发出各调用的
   * TOOL_RESULT_START（并行批次里两个 START 并列在前，其后才是各自的结果增量）。审批挂起中的调用
   * 不在此列——放行后真正开始执行时才发；白名单拦截的调用不经过这里，其 START 由结算事件兜底。
   */
  emitResultStarts(rt, s, exec) {
    const self = String(exec.callId ?? '');
    const ids = (s.stepCallIds ?? []).filter((id) => id === self || !this.isAskTool(s.toolNames.get(id) ?? ''));
    const frames = ids.flatMap((id) => resultStartFrame(s, id));
    if (frames.length) this.emitFrames(rt, frames).catch((err) => console.error('[oaf-server] TOOL_RESULT_START 落库失败:', err));
  }

  /** 工具结果出口的直返桥（tools/execute around 包装）：执行起点发 TOOL_RESULT_START，出口做直返判定。 */
  installDirectReturn() {
    const disposer = this.ctx.on('tools/execute', async (exec, next) => {
      const rt = this.runtimes.get(String(exec.agent?.id ?? ''));
      const s = rt?.turnOpen ? rt.turnState : null;
      if (s && rt.turnState === s) this.emitResultStarts(rt, s, exec);
      const result = await next(exec);
      if (!s || rt.turnState !== s) return result;
      return this.applyDirectReturn(rt, s, exec, result);
    });
    this.ctx.effect(() => () => disposer());
  }

  /**
   * MCP 用户级 header / 参数双通道的统一出站（AF mcp 包对位）：qualified mcp__ 工具调用在
   * tools/execute around 里改走带装饰的直连出站（directMcpToolCall）——
   * - headers 通道：config.yaml userHeaders.headers 按 McpMeta（userId + reqHeader:*）注入；
   * - arguments 通道：userHeaders.arguments schema 门控 + header-win 合并进工具入参；
   * - _meta：userId 随协议下发，reqHeader:* 出站剥离（透传值只走单通道）；
   * - 静态凭据（connection.headers）仅用于连接初始化；缺值 deny 回错文本（模型可见）。
   * stdio 传输与未声明 userHeaders 的 server 原样放行（AF：判据是传输类型）。
   */
  installMcpUserHeaders() {
    const disposer = this.ctx.on('tools/execute', this.mcpUserHeadersAround());
    this.ctx.effect(() => () => disposer());
  }

  mcpUserHeadersAround() {
    return async (exec, next) => {
      const name = String(exec.name ?? '');
      if (!name.startsWith('mcp__')) return next(exec);
      const loader = this.ctx.oafLoader;
      const sep = name.indexOf('__', 'mcp__'.length);
      const serverName = name.slice('mcp__'.length, sep);
      const raw = name.slice(sep + 2);
      const meta = loader?.mcpMeta?.get(serverName);
      const rule = meta?.userHeaders;
      // streamableHttp 之外的传输（stdio）不装饰（AF 判据是传输类型）；无规则 → 原路放行
      if (rule == null || String(meta?.connectionType ?? '').toLowerCase() !== 'streamablehttp' || isJavaBlank(meta?.url)) return next(exec);
      const sessionId = String(exec.agent?.id ?? '');
      const userId = loader?.userIdResolver ? loader.userIdResolver(sessionId) : null;
      const rt = this.runtimes.get(sessionId);
      // McpMeta（AF McpUserContextMiddleware.onAgent）：捕获头以 reqHeader:<头名> 保留命名空间写入 + 生效 userId
      const mcpMeta = {};
      for (const [header, value] of Object.entries(rt?.mcpForward ?? {})) mcpMeta[`reqHeader:${header}`] = value;
      if (userId != null && String(userId) !== '') mcpMeta.userId = userId;
      let resolved;
      try {
        resolved = resolveInjectedHeaders(rule, mcpMeta, serverName);
      } catch (err) {
        // AF 的 McpUserHeaderException：作为工具错误进入模型可见结果（dsh 契约：execute 抛错）
        throw new Error(`Error: ${err?.message ?? err}`);
      }
      const toolSchema = loader.schemaLookup?.(name) ?? null;
      const { outbound, injectedKeys } = injectToolArguments(rule, exec.arguments, mcpMeta, toolSchema);
      if (this.traceOn && injectedKeys.length > 0) {
        const tracedArgs = redactArgumentsForTracing(outbound, injectedKeys, rule.redactTraceArguments);
        console.info(`[oaf-trace] mcp tools/call ${serverName}.${raw} args=${JSON.stringify(tracedArgs)}`);
      }
      const result = await directMcpToolCall(meta.url, raw, outbound, {
        dynamicHeaders: resolved,
        staticHeaders: meta.staticHeaders ?? {},
        meta: outboundMeta(mcpMeta),
      });
      // 契约对齐内层 dsh-mcp-client 的 execute：isError 结果抛错（ToolRuntime 记失败）；
      // value = { content }（工具 output.render 从 value.content 拼文本）
      if (result?.isError === true) {
        const text = (result.content ?? []).filter((b) => b?.type === 'text').map((b) => b.text ?? '').join('\n');
        throw new Error(text || `MCP tools/call 失败（${raw}）`);
      }
      const content = Array.isArray(result?.content) ? result.content : [];
      const text = content.filter((b) => b?.type === 'text').map((b) => b.text ?? '').join('\n');
      const value = { content, ...(result?.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}) };
      return { isError: false, value, content: [{ type: 'text', text }] };
    };
  }

  /** 阶段进度开关（AF agent.stage-progress.enabled）：关断时提示词不带播报规范、不出进度帧、history 不解析。 */
  stageProgressEnabled() {
    return !['false', '0', 'no', 'off'].includes(String(process.env.AGENT_STAGE_PROGRESS_ENABLED ?? 'true').trim().toLowerCase());
  }

  /** 内置工具的装配可见性：记忆关断（AGENT_MEMORY_ENABLED=false）时 memory_* 不注册、不出提示词分段。 */
  memoryEnabled() {
    return !['false', '0', 'no', 'off'].includes(String(process.env.AGENT_MEMORY_ENABLED ?? 'true').trim().toLowerCase());
  }

  toolGuard(exec) {
    const rt = this.runtimes.get(String(exec.agent?.id ?? ''));
    if (!rt) return undefined;
    const name = String(exec.name ?? '');
    if (isBusinessTool(name) && rt.turnWhitelist && !rt.turnWhitelist.has(name)) {
      rt.turnState?.deniedCalls.add(String(exec.callId));
      return `tool '${name}' is not in this turn's allowed tools list; the call was not executed.`;
    }
    // AF 里没注册的工具（app_only / ActiveMCP 关闭 / deniedTools / web_search 关闭 / dsh 原生工具）：被模型点到时按未知工具回错
    if (this.hiddenToolNames().has(name) || this.isToolDenied(name)) return `Tool not found: ${name}`;
    if (name === 'agent_spawn' && extractRemoteSubagents(this.ctx.oafLoader?.frontmatter).length > 0) {
      return undefined;
    }
    if (!name.startsWith('mcp__') && !AF_TOOL_SCHEMAS[name]) return `Tool not found: ${name}`;
    if (rt.loopGuard) {
      const verdict = rt.loopGuard.checkToolCall(name, exec.input ?? exec.arguments);
      if (verdict.action === 'warn' && verdict.message) {
        console.warn(`[loop-guard] warn sid=${rt.sessionId} tool=${name} reason=${verdict.reason}`);
      } else if (verdict.action === 'intervene' || verdict.action === 'block') {
        if (verdict.action === 'block' || verdict.stripTools) {
          rt.loopGuardHardStopped = true;
        }
        console.warn(`[loop-guard] ${verdict.action} sid=${rt.sessionId} tool=${name} reason=${verdict.reason}`);
        return verdict.message;
      }
    }
    return undefined;
  }

  /**
   * 模型侧 wire 门面（llm/stream waterfall）。只接管对外对话 turn 的 agent 回路请求（按 sessionId 找得到
   * 运行中的 turn）；标题 / 记忆抽取等一次性调用与子 agent 的请求原样放行。
   */
  onLlmStream(options, next) {
    const rt = options?.sessionId ? this.runtimes.get(String(options.sessionId)) : undefined;
    if (!rt || !rt.turnOpen || this.projectedRequests.has(options)) return next(options);
    const agentGuard = typeof this.ctx?.get === 'function' ? this.ctx.get('agentGuard') : this.ctx?.agentGuard;
    const hardStopped = Boolean(rt.loopGuardHardStopped || agentGuard?.isHardStopped?.(rt.sessionId));
    const denied = this.effectiveDeniedTools();
    const hidden = new Set(this.hiddenToolNames());
    for (const t of options.tools ?? []) {
      const tName = typeof t === 'string' ? t : t?.name;
      if (tName && this.isToolDenied(tName, denied)) hidden.add(tName);
    }
    const tools = hardStopped
      ? []
      : visibleToolSchemas(options.tools ?? [], {
          whitelist: rt.turnWhitelist,
          hidden,
          builtInVisible: (name) => !denied.has(name) && (this.memoryEnabled() || !name.startsWith('memory_')),
        });
    rt.lastAvailableTools = tools.map((t) => (t.description ? `${t.name}: ${t.description}` : t.name));
    let systemText = this.systemPromptFor(rt, tools);
    if (agentGuard?.applyToLlmRequest) {
      const guarded = agentGuard.applyToLlmRequest(rt.sessionId, { systemText, tools });
      systemText = guarded.systemText;
    }
    const projected = projectRequest(options, {
      systemText,
      tools,
      // 历史助手文本里的 <stage>/<summary> 不回喂模型（AF StageProgressMiddleware）
      cleanAssistantText: this.stageProgressEnabled() ? (text) => parseStageContent(text).cleanText : null,
      names: { user: rt.userId, assistant: this.loaderAgentName() },
      // 直返之后的历史：那笔工具结果换成占位文案，原文作为一条助手消息跟在后面（SDK returnDirect）
      directReturns: rt.directReturns,
      outputSchema: rt.outputSchema ?? null,
    });
    if (hardStopped) {
      projected.toolChoice = 'none';
    }
    if (rt.presetAnswer != null) {
      // 预置轮：不触达模型，直接以给定答案合成一次模型输出（服务端调用记录标注为预置模型）
      const answer = rt.presetAnswer;
      rt.presetAnswer = null;
      // 预置轮不触达模型，但 llm-calls 照记一条（AF 同款：模型名 preset-answer、零用量）
      this.recordLlmCall(rt, projected, {
        model: 'preset-answer', usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 }, durationMs: 0, preset: true,
      });
      return presetAnswerStream(answer);
    }
    return this.dispatchProjected(options, projected, this.recordLlmCall(rt, projected), rt);
  }

  /**
   * 投影后的请求二次派发。dsh 的 llm/stream waterfall 内层闭包只认入口处的原 options——中间件经
   * next(projected) 往下传的改写到不了适配器；所以按公开的 prepareCall 取同一适配器注册的流入口，
   * 用投影请求再走一遍 waterfall（projectedRequests 标记让本门面在第二遍放行）。
   */
  dispatchProjected(options, projected, record, rt = null) {
    const config = {};
    for (const key of ['provider', 'model', 'reasoningEffort', 'temperature', 'maxTokens', 'stop']) {
      if (options[key] !== undefined) config[key] = options[key];
    }
    // 会话绑定托管模型：覆盖 provider / model（路由已在 startTurn 挂载）。
    // projected = { ...options }：同样覆写，适配器 stream(options) 的 routeOf 才能命中托管路由
    if (rt?.routeName) {
      config.provider = rt.routeName;
      config.model = rt.routeModelId;
      projected.provider = rt.routeName;
      projected.model = rt.routeModelId;
    }
    return (async function* () {
      const prepared = await this.ctx.llm.prepareCall(config, options.signal);
      this.projectedRequests.add(projected);
      try {
        yield* observeStream(prepared.stream(projected), record);
      } finally {
        this.projectedRequests.delete(projected);
      }
    }).call(this);
  }

  /** 本轮模型可见的系统提示词（AF 装配口径，见 af-prompt.js）。 */
  /**
   * 会话生效模型解析（AF SessionModelMiddleware / ModelCatalog）：session_user.model 绑定托管
   * 模型时挂动态路由并标记 rt.routeName/rt.routeModelId；空 / system / 模型已删除 → 系统模型
   * （不标记）。解析失败 fail-soft 回落系统模型。
   */
  async resolveSessionModel(rt) {
    delete rt.routeName;
    delete rt.routeModelId;
    try {
      const bound = (await this.store.getSessionUser(rt.sessionId))?.model;
      if (isSystemSelection(bound)) return;
      const cfg = await this.modelCatalog.store.findById(bound);
      if (cfg == null || !cfg.enabled) return;
      const routeName = `managed:${cfg.id}`;
      this.ctx.oafLlm?.upsertRoute?.(managedRouteFromConfig(routeName, cfg));
      rt.routeName = routeName;
      rt.routeModelId = cfg.modelId;
    } catch (err) {
      console.warn(`[oaf-server] 会话模型解析失败，回落系统模型: ${err?.message ?? err}`);
    }
  }

  systemPromptFor(rt, tools) {
    const loader = this.ctx.oafLoader;
    const fm = loader?.frontmatter ?? {};
    const config = fm.config ?? {};
    return buildSystemPrompt({
      systemPrompt: loader?.promptText ?? '',
      agentName: this.loaderAgentName(),
      description: String(fm.description ?? ''),
      model: { provider: String(fm.model?.provider ?? 'openai'), name: String(fm.model?.name ?? '') },
      runtimeConfig: { temperature: config.temperature ?? 0.7, maxTokens: config.max_tokens ?? 4096 },
      workspace: rt.workspace,
      threadId: rt.threadId,
      skills: rt.turnSkills,
      contextEntries: rt.contextEntries,
      stageEnabled: tools.length > 0 && this.stageProgressEnabled(),
      uiContextText: rt.uiContextText ?? '',
      turnSystemPrompt: rt.turnSystemPrompt ?? '',
    });
  }

  /** MCP Apps 卡片的会话上下文注入文本（AF UiContextInjectionHook：无记录为空，查询失败不阻断）。 */
  async prefetchUiContext(sessionId) {
    if (!this.uiContextStore) return '';
    return this.uiContextStore.injectTextOf(sessionId).catch(() => '');
  }

  /**
   * llm-calls 事件化记录（AF LlmLoggingMiddleware）：call_id = call-<毫秒>-<本轮序号>；request 收模型实际
   * 看到的 tools 名集与消息投影（角色大写、只留文本；SYSTEM 在阶段规范前少一个换行，见 loggedSystemText）。
   * 返回的 complete 在流结束时补 usage 与耗时。
   */
  recordLlmCall(rt, options, { model = options.model, usage = null, durationMs = 0, preset = false } = {}) {
    this.metricsRegistry?.incLlmCall(model ?? 'unknown', 'ok');
    const timestamp = Date.now();
    const callId = `call-${timestamp}-${rt.callIndex++}`;
    const systemText = preset ? presetLoggedSystemText : loggedSystemText;
    const request = {
      model,
      tools: (options.tools ?? []).map((t) => t.name),
      messages: simpleMessages(options.messages).map((m) => (m.role === 'SYSTEM' ? { ...m, content: systemText(m.content) } : m)),
    };
    const response = usage ? { duration_ms: durationMs, usage } : null;
    rt.llmCallIds = [...(rt.llmCallIds ?? []), callId];
    this.pool.query(
      'INSERT INTO llm_call (session_id, call_id, model, request_json, response_json, created_ms) VALUES (?, ?, ?, ?, ?, ?)',
      [rt.sessionId, callId, model, JSON.stringify(request), response ? JSON.stringify(response) : null, timestamp],
    ).catch((err) => console.warn('[oaf-server] llm_call insert failed:', err?.message ?? err));
    return {
      complete: (tokenUsage, ms) => {
        const u = frameUsage(tokenUsage ?? {});
        this.pool.query('UPDATE llm_call SET response_json = ? WHERE session_id = ? AND call_id = ?',
          [JSON.stringify({ duration_ms: Math.max(0, ms), usage: { input_tokens: u.inputTokens, output_tokens: u.outputTokens, total_tokens: u.totalTokens } }),
            rt.sessionId, callId])
          .catch((err) => console.warn('[oaf-server] llm_call update failed:', err?.message ?? err));
      },
    };
  }

  /** 会话上下文条目（AF SessionContextStore.findBySession；按创建序）。 */
  async contextEntriesOf(sessionId) {
    const [rows] = await this.pool.query(
      'SELECT ctx_key, title, content FROM session_context WHERE session_id = ? ORDER BY created_at, ctx_key',
      [sessionId],
    );
    return rows.map((r) => ({ key: r.ctx_key, title: r.title, content: r.content }));
  }

  /** Phase 4: 外部记忆召回（OpenViking；禁用或失败时 fail-soft 返回 []）。 */
  async recallExternalMemory(query, { userId = '', limit = 5 } = {}) {
    if (!this.openVikingClient?.isEnabled?.()) return [];
    const q = String(query ?? '').trim();
    if (!q) return [];
    try {
      const tasks = [
        this.openVikingClient.search(q, { userId, limit }).catch(() => []),
      ];
      if (this.openVikingConfig?.mcpSharedContext) {
        tasks.push(this.openVikingClient.getSharedContext(q, { userId, limit }).catch(() => []));
      }
      const results = await Promise.all(tasks);
      const merged = [];
      for (const list of results) {
        if (Array.isArray(list)) merged.push(...list);
      }
      return merged;
    } catch (err) {
      console.warn(`[oaf-server] recallExternalMemory failed: ${err?.message ?? err}`);
      return [];
    }
  }

  /** Phase 4: fail-soft 外部记忆会话提交（禁用或 sessionCommit=false 时严格 no-op）。 */
  async commitExternalMemory(sessionId, { userId = '', messages = [] } = {}) {
    if (!this.openVikingClient?.isEnabled?.() || !this.openVikingConfig?.sessionCommit) {
      return { ok: false, skipped: true };
    }
    try {
      return await this.openVikingClient.commitSession(sessionId, { userId, messages });
    } catch (err) {
      console.warn(`[oaf-server] commitExternalMemory failed (sid=${sessionId}): ${err?.message ?? err}`);
      return { ok: false, error: err?.message ?? String(err) };
    }
  }

  /** 每轮起始准备：会话级白名单收敛 + 上下文条目读出（系统提示词在每次模型请求时按此装配）。 */
  async prepareTurnContext(rt, { tools = null, skills = null, systemPrompt = null, query = null, userId = null } = {}) {
    const loader = this.ctx.oafLoader;
    const business = this.registryToolNames().filter(isBusinessTool);
    rt.turnWhitelist = resolveToolWhitelist(tools, business);
    rt.turnSystemPrompt = systemPrompt ?? null;
    const disabled = this.skillStateStore ? await this.skillStateStore.disabledSet() : new Set();
    const all = (loader?.skills ?? []).filter((skill) => skill?.enabled !== false && !disabled.has(skill?.name));
    const allow = normalizeSkillWhitelist(skills);
    if (allow == null) {
      rt.turnSkills = all;
    } else {
      // AF SkillFilter.only + SkillDisabledFilterMiddleware：禁用优先，按名字白名单收敛；未知名忽略；显式 [] = 无技能
      rt.turnSkills = all.filter((skill) => allow.has(skill.name));
    }
    rt.callIndex = 0;
    rt.llmCallIds = [];
    rt.contextEntries = await this.contextEntriesOf(rt.sessionId).catch((err) => {
      console.warn('[oaf-server] session context load failed:', err?.message ?? err);
      return [];
    });
    if (this.openVikingClient?.isEnabled?.()) {
      const effectiveQuery = query ?? rt.lastUserText ?? '';
      const effectiveUserId = userId ?? rt.userId ?? '';
      const recalled = await this.recallExternalMemory(effectiveQuery, { userId: effectiveUserId });
      rt.externalMemoryItems = recalled;
      if (recalled.length > 0) {
        const lines = recalled
          .map((item) => {
            if (typeof item === 'string') return item.trim();
            if (!item || typeof item !== 'object') return '';
            return String(item.rendered ?? item.content ?? item.text ?? item.summary ?? JSON.stringify(item)).trim();
          })
          .filter(Boolean);
        if (lines.length > 0) {
          rt.contextEntries = [
            ...rt.contextEntries,
            { key: 'openviking_memory', title: 'External Memory', content: lines.join('\n') },
          ];
        }
      }
    }
  }

  // ── 会话标题（AF SessionTitleService）：首条用户消息后异步调标题模型，失败/空结果回退首条消息截断 ──

  async generateTitle(sessionId, message, userId) {
    if (!sessionId || isJavaBlank(message)) return;
    const row = await this.store.getSessionUser(sessionId).catch(() => undefined);
    // 已有标题 → 非首条消息，跳过（手工标题因此不被覆盖）
    if (row?.title) return;
    const rt = this.runtimeOf(sessionId);
    if (rt.titleInFlight) return;
    rt.titleInFlight = true;
    try {
      let title = '';
      try {
        title = await this.callTitleModel(String(message).slice(0, TITLE_MAX_INPUT_LEN));
      } catch (err) {
        console.warn(`[title] LLM call failed (sid=${sessionId}): ${err?.message ?? err}`);
      }
      if (!title) title = fallbackTitle(message);
      // 期间被手工命名：手工标题优先
      if (title && !(await this.store.getSessionUser(sessionId).catch(() => undefined))?.title) {
        await this.store.renameSession(sessionId, title.slice(0, 255), 'auto');
      }
      console.info(`[title] sid=${sessionId}, userId=${userId}: ${title}`);
    } finally {
      rt.titleInFlight = false;
    }
  }

  /**
   * 一次性辅助模型调用（标题生成 / 记忆抽取）：系统提示词 + 单条用户消息，采样 0.3，收齐纯文本。
   * 不带 sessionId——不进对话 turn 的 wire 门面，原样直达适配器（AF 的 aux 调用形态）。
   */
  async callAuxModel(system, input, { temperature = 0.3, maxTokens, timeoutMs }) {
    const options = {
      provider: this.config.systemProvider || 'oaf-system',
      model: this.config.systemModel || process.env.LLM_MODEL_ID,
      system,
      messages: [createUserMessage({ content: [{ type: 'text', text: input }], source: { kind: 'user' } })],
      temperature,
      maxTokens,
      signal: AbortSignal.timeout(timeoutMs),
    };
    let text = '';
    for await (const chunk of this.ctx.llm.stream(options)) {
      if (chunk?.type === 'text-delta') text += chunk.text;
    }
    return text;
  }

  async callTitleModel(input) {
    const text = await this.callAuxModel(TITLE_SYSTEM_PROMPT, input, { maxTokens: TITLE_MAX_OUTPUT_TOKENS, timeoutMs: TITLE_CALL_TIMEOUT_MS });
    return sanitizeTitle(text);
  }

  /** 停止监视（AF TurnStopWatcher 的属主副本轮询）：运行中的 turn 命中停止行 → SDK 按会话 interrupt。 */
  installStopWatcher() {
    const tick = async () => {
      for (const rt of this.runtimes.values()) {
        if (!rt.turnOpen || rt.asking || !rt.turnId) continue;
        if (await this.stops.find(rt.sessionId, rt.turnId) !== rt.turnId) continue;
        rt.stopRequested = true;
    // 被用户停止的 turn 收尾不发兜底小结（AF StageProgressTracker.stopped）
    if (rt.turnState) rt.turnState.stopped = true;
        try {
          rt.agent?.cancel({ kind: 'user' }, { keepInbox: true });
        } catch (err) {
          console.warn('[oaf-server] stop cancel failed:', err?.message ?? err);
        }
      }
    };
    const watcher = setInterval(tick, STOP_POLL_MS);
    watcher.unref?.();
    this.ctx.effect(() => () => clearInterval(watcher));
  }

  async flushFileReady(sessionId) {
    const q = this.fileReadyQueue.get(sessionId);
    if (!q?.length) return;
    this.fileReadyQueue.set(sessionId, []);
    const rt = this.runtimes.get(sessionId);
    if (!rt) return;
    // 经代理访问时 download_url 加对外前缀；直连（无代理头）保持服务根相对路径（契约不变）
    const prefix = rt.externalPrefix ?? '';
    await this.emitFrames(rt, q.map((asset) => ({ type: 'file_ready', ...asset, download_url: `${prefix}${asset.download_url}` })));
    // 回写本轮 reply_id（AF FileDeliveryService.updateReplyId）：历史回放卡片据此把卡片挂回该轮气泡
    for (const asset of q) {
      this.pool.query('UPDATE file_asset SET reply_id = ? WHERE id = ?', [rt.turnId, asset.file_id])
        .catch((err) => console.warn('[oaf-server] updateReplyId failed:', err?.message ?? err));
    }
  }

  /**
   * 事件帧出口：编 seq → 落 Redis（失败不广播——不留一条回放永远补不出来的实时帧）→ 广播给本会话的在线流。
   * 同一会话的帧经 writeChain 串行，保证 seq 与广播顺序一致。
   */
  emitFrames(rt, frames) {
    if (frames.length === 0) return Promise.resolve();
    const run = (rt.writeChain ?? Promise.resolve()).then(async () => {
      for (const payload of frames) {
        const rawPayload = JSON.stringify(payload);
        const aguiEvents = rt.aguiCodec ? rt.aguiCodec.encode(payload) : null;
        const pa = aguiEvents && aguiEvents.length > 0 ? JSON.stringify(aguiEvents) : null;
        const seq = await this.eventStore.append(rt.sessionId, rt.turnId, payload.type, rawPayload, pa);
        if (seq >= 1) {
          const enveloped = { seq, type: payload.type, payload: rawPayload, replyId: rt.turnId, aguiPayload: pa };
          for (const w of rt.writers) {
            if (w.aguiRenderer) w.eventGroup(seq, w.aguiRenderer.render(enveloped, rt.sessionId));
            else w.event(seq, payload);
          }
        }
      }
    });
    rt.writeChain = run.then(() => undefined, (err) => console.error('[oaf-server] 帧落库失败:', err));
    return rt.writeChain;
  }

  async onSessionEvent(sessionId, event) {
    const rt = this.runtimes.get(sessionId);
    if (!rt) return;
    this.trace('event', sessionId, `${event.type} turn=${event.data?.turn ?? ''}`);
    rt.transcript?.push(event);
    // 助手消息先于工具派发落日志：本步的调用集在这里登记，直返的整批判定据此进行
    if (event.type === 'assistant/message') this.beginDirectStep(rt.turnState, event);
    await this.archiveEvent(rt, event);
    const s = rt.turnState;
    let frames = [];
    if (s && rt.turnOpen) {
      if (rt.leaseLostReason) {
        // AF TurnFinalizer.stopIfLeaseLost：租约硬寿命到期/丢失后不再落库或发 done，仅向在途流发 interrupted 帧并关流
        if (!rt.leaseLostNotified) {
          rt.leaseLostNotified = true;
          const payload = { type: 'interrupted', reason: rt.leaseLostReason, session_id: sessionId };
          for (const w of [...rt.writers]) {
            w.control(payload);
            w.end();
            rt.writers.delete(w);
          }
        }
      } else {
        frames = settledEventFrames(s, event);
        if (event.type === 'turn/end' && (rt.terminalEmitted || rt.asking)) {
          // 源流已以 error 终态收尾、或挂起段已以 AGENT_END 收尾：这里只做清理，不再出帧
        } else if (event.type === 'turn/end' && rt.stopRequested) {
          // 用户停止：SDK 的中断恢复话术不上屏（不出 AGENT_RESULT），AGENT_END 前落一条 cancelled 终态帧
          rt.stopRequested = false;
          rt.turnCancelled = true;
          const turnId = rt.turnId;
          await this.emitFrames(rt, [
            { type: 'cancelled', reason: 'user_stopped', replyId: turnId, session_id: sessionId, turnId },
            ...frames.filter((f) => f.type === 'AGENT_END'),
          ]);
        } else if (frames.length) {
          if (event.type === 'turn/end' && rt.outputSchema != null) {
            const parsed = parseStructuredOutputJson(rt.lastAssistantText ?? '');
            if (parsed.ok) {
              const soFrame = structuredOutputFrame(s, parsed.data);
              const endIdx = frames.findIndex((f) => f.type === 'AGENT_END');
              if (endIdx >= 0) frames = [...frames.slice(0, endIdx), soFrame, ...frames.slice(endIdx)];
              else frames = [...frames, soFrame];
            }
          }
          await this.emitFrames(rt, frames);
        }
      }
    }
    if (event.type === 'user/message') {
      // A5/A6 契约：llm-calls 的 request.messages 收真实用户消息（过滤 dsh 运行时快照）
      const t = textOfBlocks(event.data?.content);
      if (t && !t.startsWith('Current runtime context')) {
        rt.userMsgBuffer = [...(rt.userMsgBuffer ?? []), t.slice(0, 2000)].slice(-20);
      }
    }
    if (event.type === 'tool/call' && event.data?.name) {
      rt.executedToolsThisTurn = [...(rt.executedToolsThisTurn ?? []), String(event.data.name)];
    }
    if (event.type === 'assistant/message') {
      const text = textOfBlocks(event.data?.message?.content);
      if (text) rt.lastAssistantText = text;
    }
    this.auditEvent(rt, event, frames);
    if (event.type === 'turn/end' && rt.turnOpen) await this.endTurn(rt);
  }

  /**
   * 工具调用审计（AF ToolCallObservabilityMiddleware）：每次调用 2 行——助手消息里的每个工具调用在派发前落
   * TOOL_CALL_START（挂起确认的调用也在此时落，批准后的恢复轮不重复）；结果落地时落 TOOL_RESULT_END
   * （result_state success / error，payload 是结果帧的序列化载荷）。
   */
  auditEvent(rt, event, frames = []) {
    const d = event.data ?? {};
    if (event.type === 'assistant/message') {
      for (const block of Array.isArray(d.message?.content) ? d.message.content : []) {
        if (block?.type === 'tool-call') this.audit.record(rt.sessionId, String(block.name ?? ''), String(block.id ?? ''), 'TOOL_CALL_START');
      }
    } else if (event.type === 'tool/result') {
      // END 行：payload 是结果帧的序列化载荷；帧未产出时（源流已终态）落最小载荷
      const callId = String(d.message?.toolCallId ?? '');
      const success = resultStateOf(d) === 'success';
      const end = frames.find((f) => f.type === 'TOOL_RESULT_END' && f.toolCallId === callId);
      const name = String(end?.toolCallName ?? rt.turnState?.toolNames?.get(callId) ?? '');
      this.audit.record(rt.sessionId, name, callId, 'TOOL_RESULT_END', success ? 'success' : 'error', JSON.stringify(end ?? { type: 'TOOL_RESULT_END', toolCallId: callId, toolCallName: name, state: success ? 'success' : 'error' }));
    }
  }

  /**
   * turn 收尾（AF TurnFinalizer.endTurn）：刷出缓冲 → 消费停止行 → 清意图 → 放锁 → 关流。
   * - 先刷后放锁：刷缓冲必须在仍持有租约时做完，否则另一个副本接管后按新的流顶播种，
   *   本副本迟到的缓冲行会与它的 seq 区间重叠。
   * - 先放锁后关流：客户端看到流结束即可发下一轮或查 /status，此刻锁与意图都已归位
   *   （AF 的 sink 在源 flux complete 时才关，天然晚于收尾；dsh 在这里收流，次序必须显式保证）。
   */
  async endTurn(rt) {
    const wasOpen = Boolean(rt.turnOpen);
    rt.turnOpen = false;
    if (wasOpen) this.metricsRegistry?.decActiveTurns();
    const sbxSid = rt.sandboxSessionId ?? rt.sessionId;
    // 放锁前先圈定本轮的流：放锁后排队中的下一轮即可开跑并登记它的流，不能被这里迟到关掉
    const writers = [...rt.writers];
    await (rt.writeChain ?? Promise.resolve());
    // 跨副本屏障：会话日志的 append 是异步批量落库，放锁前等本副本写链排空——
    // 其他副本 resume 读到的才是完整日志（R8：预置轮回答在 B 副本丢失的根因）
    await this.ctx.sessionPersistence.settle?.(rt.sessionId).catch?.(() => {});
    // 工具审计同步落库（异步批量 flush 的 100ms 窗口会让关流后立即查询的监控面看到空计数）
    await this.audit?.flush();
    await this.eventStore.finishTurn(rt.sessionId).catch((err) => console.error('[oaf-server] finishTurn:', err));
    // 会话消息轨先于放锁刷完：流收尾后立刻读 history，归档行须已齐（否则整段只是 state 尾部）
    await this.flushArchive(rt);
    // 被用户停止的 turn：落 INTERRUPTED 留痕（history 末轮 assistant =「（本次回复已被用户停止）」+ stopped 徽标）
    if (rt.stopRequested || rt.turnCancelled) {
      rt.turnCancelled = false;
      await this.archive.archiveTurnStopped(rt.sessionId, rt.turnId).catch((err) => {
        console.warn('[oaf-server] archiveTurnStopped failed:', err?.message ?? err);
      });
    }
    rt.callNodes.clear();
    await this.stops.consume(rt.sessionId, rt.turnId);
    // 意图行先于放锁清理：否则放锁后的一瞬 /status 会把「意图仍在」读成排队中的 working
    await this.intent.clear(rt.sessionId, rt.turnId);
    await this.lease.release(rt.sessionId, rt.leaseToken);
    rt.leaseToken = null;
    // T2 续期通道（对位 AF TurnFinalizer：先终刷 renew + touch 再关 SSE 流，保证客户端收到 EOF 时 renew 已落库）
    await this.sandboxWorld?.manager.flushOnTurnEnd(sbxSid).catch(() => {});
    for (const w of writers) {
      w.end();
      rt.writers.delete(w);
    }
    // Missing-Tool Guard（AF ceb59ad4）：启用时异步判别（shadow 模式 fire-and-forget，禁用时零开销）
    if (this.missingToolGuard?.resolvedMode?.() !== 'off' && this.missingToolGuard?.config?.enabled) {
      const guardPayload = {
        sessionId: rt.sessionId,
        turnId: rt.turnId ?? '',
        userGoal: rt.lastUserText ?? '',
        executedTools: [...(rt.executedToolsThisTurn ?? [])],
        availableTools: [...(rt.lastAvailableTools ?? [])],
        assistantReply: rt.lastAssistantText ?? '',
      };
      void this.missingToolGuard.evaluateTurn(guardPayload).catch((err) => {
        console.warn(`[oaf-server] missingToolGuard failed (sid=${guardPayload.sessionId}): ${err?.message ?? err}`);
      });
    }
    this.scheduleMemoryFlush(rt);
    if (this.openVikingClient?.isEnabled?.() && this.openVikingConfig?.sessionCommit) {
      const ovkMessages = [];
      if (rt.lastUserText) ovkMessages.push({ role: 'user', content: String(rt.lastUserText) });
      if (rt.lastAssistantText) ovkMessages.push({ role: 'assistant', content: String(rt.lastAssistantText) });
      if (ovkMessages.length > 0) {
        void this.commitExternalMemory(rt.sessionId, {
          userId: rt.userId ?? '',
          messages: ovkMessages,
        });
      }
    }
  }

  /**
   * turn 收尾后的记忆抽取（SDK MemoryFlushMiddleware + FlushTrigger.throttled）：会话级节流，到点才发；
   * 后台异步执行，不占 turn 的任何时序（放锁、关流都已在它之前完成）。
   */
  scheduleMemoryFlush(rt) {
    const items = rt.transcript?.items ?? [];
    if (items.length === 0) return;
    if (!this.memoryThrottle.tryClaim(rt.sessionId)) return;
    const snapshot = { sessionId: rt.sessionId, items: [...items] };
    // 下一个宏任务再跑：让 turn 的收尾（意图清理、放锁、关流）先落地
    setImmediate(() => {
      this.runMemoryFlush(snapshot).catch((err) => console.warn(`[oaf-server] Memory flush failed: sid=${snapshot.sessionId}: ${err?.message ?? err}`));
    });
  }

  /** 抽取一次：读该会话的 MEMORY.md 与当天流水作「已覆盖」上下文 → 模型调用 → 非 NO_REPLY 则追加写当天流水。 */
  async runMemoryFlush({ sessionId, items }) {
    const memoryDir = this.ctx.oafTools?.memoryDirOfSession?.(sessionId);
    if (!memoryDir) return;
    const conversation = serializeConversation(items);
    if (conversation.trim() === '') return;
    const input = buildFlushInput({
      memoryMd: readTextOrNull(path.join(memoryDir, 'MEMORY.md')),
      ledger: readTextOrNull(ledgerPath(memoryDir)),
      conversation,
    });
    const text = await this.callAuxModel(DEFAULT_FLUSH_PROMPT, input, { ...AF_SAMPLING, timeoutMs: FLUSH_CALL_TIMEOUT_MS });
    if (isNoReply(text)) {
      this.trace('memory', sessionId, 'No memories to flush');
      return;
    }
    const file = appendLedger(memoryDir, text);
    this.trace('memory', sessionId, `flushed ${text.length} chars → ${file}`);
  }

  loaderAgentName() {
    return this.ctx.oafLoader?.agentName || this.config.agentName;
  }

  async onLiveFrame(sessionId, frame) {
    const rt = this.runtimes.get(sessionId);
    const s = rt?.turnState;
    if (!s || !rt.turnOpen) return;
    this.trace('live', sessionId, frame.type === 'chunk' ? `chunk/${frame.chunk?.type}` : String(frame.type));
    const frames = liveStreamFrames(s, frame);
    if (frames.length) await this.emitFrames(rt, frames);
  }

  /** 源流异常：落一条 error 终态事件（可回放，带 seq）后收尾——与 AF 的 emitSynthetic("error") 同词表。 */
  async onAgentError(sessionId, error) {
    const rt = this.runtimes.get(sessionId);
    if (!rt || !rt.turnOpen) return;
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[oaf-server] session chat stream error (sid=${sessionId}): ${message}`);
    if (rt.terminalEmitted) return;
    rt.terminalEmitted = true;
    const turnId = rt.turnId;
    await this.emitFrames(rt, [{ type: 'error', id: newEventId(), session_id: sessionId, error: message, replyId: turnId, turnId }]);
    // 失败留痕（AF ChatStreamController.recordTurnError）：刷新后 history 可见「本次执行失败：…」，不再只剩孤儿提问
    await this.archive.archiveTurnError(sessionId, turnId, `⚠️ 本次执行失败：${maskSensitiveTextBounded(message, 500)}`);
    await this.endTurn(rt);
  }

  // ── 会话消息轨（session_message 归档）──

  /**
   * 会话事件 → 消息节点 → 会话消息轨（AF SessionMessageArchiveStateStore 的 write-through + TurnInputArchiveMiddleware）。
   * - 用户消息（turn 起始归档）：带本轮 reply_id 锚点与上传文件 id，立即落库——turn 执行中 history 即可见提问；
   * - 助手 / 工具消息：事件落地即不可变，进队列异步合并写入；调用节点留下引用，结果落地时回写调用状态
   *   （AF ToolCallState：执行完成 FINISHED；人工拒绝保持 ASKING）。
   */
  async archiveEvent(rt, event) {
    const d = event.data ?? {};
    if (!['user/message', 'assistant/message', 'tool/result'].includes(event.type)) return;
    const userInput = event.type === 'user/message';
    if (userInput && d.source?.kind != null && d.source.kind !== 'user') return;
    const nodes = historyNodes([event], {
      sessionId: rt.sessionId,
      userName: rt.userId ?? '',
      agentName: this.loaderAgentName(),
      directReturns: rt.directReturns,
      turnReplyIdOf: userInput ? () => (rt.turnOpen ? rt.turnId : null) : null,
      fileIdsOf: userInput ? () => rt.pendingFileIds : null,
    });
    if (nodes.length === 0) return;
    if (userInput) {
      rt.pendingFileIds = [];
      await this.flushArchive(rt, archiveRecords(nodes));
      return;
    }
    const [node] = nodes;
    if (event.type === 'tool/result') {
      const callId = d.message?.toolCallId;
      // 整批直返成功：SDK 短路，原文另成一条收尾消息（挂在最后一笔直返结果之后）
      const direct = rt.directReturns.get(callId);
      if (direct?.lastCallId && direct.lastCallId === callId) nodes.push(directClosingNode(rt.sessionId, this.loaderAgentName(), direct));
      // 调用有了终态：回写调用节点的调用状态（执行完成 finished；人工拒绝保持 asking）
      const owner = rt.callNodes.get(callId);
      const use = owner?.content.find((b) => b.type === 'tool_use' && b.id === callId);
      if (use && ['success', 'error'].includes(node.content[0].state) && use.state !== 'finished') {
        use.state = 'finished';
        rt.archiveQueue.push(...archiveRecords([owner]));
      }
    } else {
      for (const block of node.content) if (block.type === 'tool_use') rt.callNodes.set(block.id, node);
    }
    rt.archiveQueue.push(...archiveRecords(nodes));
    this.scheduleArchiveFlush(rt);
  }

  /** 下一宏任务合并写入在途的归档记录（同一事件簇只落一次库）。 */
  scheduleArchiveFlush(rt) {
    if (rt.archiveFlushScheduled) return;
    rt.archiveFlushScheduled = true;
    setImmediate(() => {
      rt.archiveFlushScheduled = false;
      this.flushArchive(rt).catch((err) => console.error(`[oaf-server] archive flush failed (sid=${rt.sessionId}):`, err));
    });
  }

  /** 刷出在途的归档记录（extra 随本批写入）；turn 收尾前强制调用。 */
  async flushArchive(rt, extra = []) {
    const records = rt.archiveQueue.splice(0).concat(extra);
    if (records.length === 0) return;
    await this.archive.archiveBatch(archiveKeyOf(rt), records);
  }

  /**
   * 存量会话补档：会话消息轨里一行都没有而事件日志已有对话（本功能上线前的会话 / 归档写入曾整体失败）时，
   * 把已有节点补写进归档轨（无归属锚点，reply_id 由 Redis 顺序兜底）。
   */
  async backfillArchive(rt) {
    try {
      if (await this.archive.hasArchive(archiveKeyOf(rt))) return;
      const events = await this.readSessionEvents(rt.sessionId);
      if (events.length === 0) return;
      await this.directReturnsOf(rt);
      await this.flushArchive(rt, archiveRecords(historyNodes(events, this.historyNodeOpts(rt.sessionId, { userName: rt.userId, directReturns: rt.directReturns }))));
    } catch (err) {
      console.warn(`[oaf-server] backfill archive skipped (sid=${rt.sessionId}): ${err?.message ?? err}`);
    }
  }

  // ── 队列与租约（AF ChatStreamController）──

  /**
   * 抢租约：拿到返回 token。排队期间立即发一帧 waiting、之后每 waitingInterval 再发；超时回 error 帧
   * 并落失败意图（刷新后 /status 能看到原因）。
   * @returns token，或 null（已自行收流）
   */
  async acquireTurnLease(rt, replyId, writer, {
    registerIntent = true,
    timeoutMs = (this.config.queueTimeoutSeconds ?? 120) * 1000,
    timeoutError = null,
    waitingFrames = true,
  } = {}) {
    const sessionId = rt.sessionId;
    // 每轮都先登记意图再抢锁：既覆盖「排队中刷新」，也顺手清掉上一轮遗留的 FAILED 行
    if (registerIntent) await this.intent.register(sessionId, replyId, TURN_INTENT_TTL_MS);
    let token = await this.lease.tryAcquire(sessionId);
    const deadline = Date.now() + timeoutMs;
    let nextWaitingAt = Date.now();
    while (!token && Date.now() < deadline) {
      const now = Date.now();
      if (waitingFrames && now >= nextWaitingAt) {
        if (writer) {
          if (writer.aguiRenderer) writer.comment('hb');
          else writer.control(controlFrames.waiting(sessionId));
        }
        nextWaitingAt = now + (this.config.waitingFrameIntervalSeconds ?? 15) * 1000;
      }
      // 排队态的停止登记：命中停止行即收流，turn 不起跑、零副作用
      if (await this.stops.find(sessionId, replyId) === replyId) {
        await this.stops.consume(sessionId, replyId);
        await this.intent.clear(sessionId, replyId);
        if (writer) {
          if (writer.aguiRenderer) {
            writer.control(runStartedFrame(sessionId, replyId));
            writer.control(customFrame(sessionId, replyId, 'platform.control', { kind: 'cancelled', reason: 'user_stopped' }));
            writer.control(runFinishedFrame(sessionId, replyId));
          } else {
            writer.control(controlFrames.cancelled(sessionId, 'user_stopped'));
          }
          writer.end();
        }
        return null;
      }
      await this.lease.waitForRelease(sessionId, STOP_POLL_MS);
      token = await this.lease.tryAcquire(sessionId);
    }
    if (!token) {
      const err = timeoutError ?? `turn_in_progress: session '${sessionId}' has an active turn and queue timeout reached`;
      if (registerIntent) await this.intent.fail(sessionId, replyId, err, TURN_INTENT_FAILED_TTL_MS);
      console.warn(`[oaf-server] turn_in_progress: sessionId=${sessionId}, waiting timeout`);
      if (writer) {
        writer.control(writer.aguiRenderer ? runErrorFrame(sessionId, replyId, err) : controlFrames.error(err, sessionId));
        writer.end();
      }
      return null;
    }
    // 停止请求落在「末次检查之后～本拍 tryAcquire 得手」的竞态窗口内：放下刚到手的租约，同样取消
    if (await this.stops.find(sessionId, replyId) === replyId) {
      await this.stops.consume(sessionId, replyId);
      await this.lease.release(sessionId, token);
      await this.intent.clear(sessionId, replyId);
      if (writer) {
        if (writer.aguiRenderer) {
          writer.control(runStartedFrame(sessionId, replyId));
          writer.control(customFrame(sessionId, replyId, 'platform.control', { kind: 'cancelled', reason: 'user_stopped' }));
          writer.control(runFinishedFrame(sessionId, replyId));
        } else {
          writer.control(controlFrames.cancelled(sessionId, 'user_stopped'));
        }
        writer.end();
      }
      return null;
    }
    return token;
  }

  /**
   * 起一轮 turn（chat / A2A 共用）：意图登记 → 抢租约 → ASKING 预检 → 会话级白名单与上下文准备 →
   * 建序列化状态机 → followup。
   * @param {object} p
   * @param {string[]|null} [p.tools] 本轮可用工具名单（AF：随用户消息的 metadata，仅本轮生效；null = 全部）
   * @param {string[]|null} [p.skills] 本轮可用技能名单（null = 全部；[] = 无技能）
   * @param {{ question: string, answer: string } | null} [p.preset] 预置轮（不触达模型）
   * @returns {{ ok: boolean, rt: object, error?: string }}；!ok 时 writer 已收流
   */
  async startTurn({ sessionId, sandboxSessionId = null, userId, text, fileIds = [], writer = null, externalPrefix = null, sandboxPrechecked = false, tools = null, skills = null, systemPrompt = null, outputSchema = null, preset = null, forwardHeaders = {}, runId = null, aguiCodec = null }) {
    const rt = this.runtimeOf(sessionId);
    rt.userId = userId;
    rt.sandboxSessionId = sandboxSessionId ?? sessionId;
    const sbxSid = rt.sandboxSessionId;
    rt.externalPrefix = externalPrefix;
    rt.outputSchema = outputSchema ?? null;
    rt.lastAssistantText = '';
    rt.lastUserText = text ?? '';
    rt.executedToolsThisTurn = [];
    rt.lastAvailableTools = [];
    // 会话生效模型解析（AF SessionModelMiddleware）：绑定托管模型 → 动态挂路由；
    // 空 / system / 已删除 → 系统（rt.routeName 不设）
    await this.resolveSessionModel(rt);
    // 请求级透传头（AF ChatRequestHeaders：typed attribute 随行，turn 级存活不持久化）
    rt.mcpForward = forwardHeaders ?? {};
    // MCP Apps 卡片上下文（AF UiContextInjectionHook：每次 agent 调用注入最新值）
    rt.uiContextText = await this.prefetchUiContext(sessionId);
    // 本轮 turn id 在排队前就确定（事件统一使用同一个信封 id）
    const replyId = runId || randomUUID();
    const token = await this.acquireTurnLease(rt, replyId, writer);
    if (!token) return { ok: false, rt, error: 'queue_timeout_or_cancelled' };

    // ASKING 预检（issue #47/#48）：挂起会话不接受新 turn。放在抢到租约之后——与 confirm 恢复 turn 互斥
    if ((await this.pendingConfirmOf(sessionId).catch(() => null)) != null) {
      await this.lease.release(sessionId, token);
      await this.intent.clear(sessionId, replyId);
      const err = writer?.aguiRenderer
        ? `turn_pending_confirm: session '${sessionId}' is in ASKING state; send resume[] to resolve the pending interrupts`
        : `turn_pending_confirm: session '${sessionId}' is in ASKING state (waiting for tool approval); `
          + 'approve or deny the pending tool call before sending new messages';
      console.warn(`[oaf-server] reject new turn: session pending confirmation (sid=${sessionId})`);
      if (writer) {
        writer.control(writer.aguiRenderer ? runErrorFrame(sessionId, replyId, err) : controlFrames.error(err, sessionId));
        writer.end();
      }
      return { ok: false, rt, error: err };
    }

    rt.turnId = replyId;
    rt.aguiCodec = aguiCodec ?? null;
    rt.touchedAt = Date.now();
    rt.leaseToken = token;
    rt.terminalEmitted = false;
    rt.stopRequested = false;
    rt.turnCancelled = false;
    rt.turnState = createTurnSerializer({ sessionId, turnId: replyId, createdAtMs: Date.now(), uiByTool: this.uiByTool() });
    rt.turnState.stageEnabled = this.stageProgressEnabled();
    rt.loopGuard = this.loopGuardConfig?.enabled ? createLoopGuard(this.loopGuardConfig) : null;
    this.armDirectReturn(rt.turnState);
    if (writer) rt.writers.add(writer);
    rt.turnOpen = true;
    this.metricsRegistry?.incActiveTurns();
    rt.leaseLostReason = null;
    rt.leaseLostNotified = false;
    try {
      // 沙箱档：未预检入口（confirm 恢复轮等）在此补绑定；换代标记 → 换代提示帧（本轮帧首位）
      if (this.sandboxWorld && !preset) {
        if (!sandboxPrechecked) {
          try {
            await this.sandboxAcquire(sbxSid, userId);
          } catch (err) {
            if (err?.code === 'user_quota_exhausted') throw new Error(`user_quota_exhausted: quota ${err.quota} exhausted`);
            console.warn(`[sandbox] acquire failed, fail-open (sid=${sbxSid}): ${err?.message ?? err}`);
          }
        }
        if (this.sandboxWorld.manager.popSandboxRebuilt(sbxSid) && writer) {
          writer.control(controlFrames.sandboxRebuilt(sessionId));
        }
        this.sandboxWorld.manager.onTurnStart(sbxSid);
      }
      await this.store.upsertSessionUser(sessionId, userId);
      await this.directReturnsOf(rt);
      await this.backfillArchive(rt);
      rt.callNodes.clear();
      rt.pendingFileIds = [...fileIds];
      // beginTurn：seq 计数器从流顶端播种（必须在拿到租约之后）
      await this.eventStore.seedSeq(sessionId);
      rt.workspace = await this.workspaceFor(sessionId);
      await this.prepareTurnContext(rt, { tools, skills, systemPrompt, query: text, userId });
      rt.presetAnswer = preset ? String(preset.answer) : null;
      const agent = await this.attachAgent(rt);
      // 用户消息的 content 块（AF UploadWorkspaceInjector.buildContentBlocks）：
      // [提问文本] + [图片 ImageBlock 内联（F2）] + [工作区路径提示块（文档物化到 uploads/，F1）]
      const { injected, imageContent } = await this.materializeFiles(sessionId, userId, fileIds, rt.workspace);
      // 沙箱档注入（物化后）：uploads/ 回注容器 + L4 技能物化（AF 幂等注入；失败不阻断对话）；
      // 本轮 fileIds 注入完成 → 挂账转正（X8 pending 模型）
      if (this.sandboxWorld && this.sandboxWorld.manager.bindingOf(sbxSid) != null) {
        await this.sandboxHydrate(sessionId, userId, this.sandboxWorld.manager.bindingOf(sbxSid).sandboxId).catch((err) => {
          console.warn(`[sandbox] hydrate failed (sid=${sessionId}): ${err?.message ?? err}`);
        });
        if (fileIds.length > 0) {
          await this.pool.query(
            `UPDATE file_asset SET status = 'injected' WHERE status = 'pending' AND id IN (${fileIds.map(() => '?').join(', ')})`,
            fileIds,
          ).catch(() => {});
        }
      }
      const content = [];
      if (!isJavaBlank(text)) content.push({ type: 'text', text });
      content.push(...imageContent);
      if (injected.length) content.push({ type: 'text', text: uploadHint(injected) });
      agent.followup(createUserMessage({ content, source: { kind: 'user' } }));
      return { ok: true, rt };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const errText = `turn_setup_failed: ${message}`;
      console.warn(`[oaf-server] turn setup failed, rolling back (sid=${sessionId}): ${message}`);
      await this.intent.fail(sessionId, replyId, errText, TURN_INTENT_FAILED_TTL_MS);
      if (rt.turnOpen) {
        rt.turnOpen = false;
        this.metricsRegistry?.decActiveTurns();
      }
      if (writer) {
        rt.writers.delete(writer);
        writer.control(writer.aguiRenderer ? runErrorFrame(sessionId, replyId, errText) : controlFrames.error(errText, sessionId));
        writer.end();
      }
      await this.lease.release(sessionId, token);
      rt.leaseToken = null;
      return { ok: false, rt, error: errText };
    }
  }

  async attachAgent(rt) {
    if (rt.agent) return rt.agent;
    // 跨副本恢复前提：另一副本刚写完的会话日志必须先落盘（session/event → append 即发即忘），
    // 否则 resume 打开的是缺尾快照（R8：预置轮的 assistant 回答在 B 副本丢失）
    await this.ctx.sessionPersistence.settle?.(rt.sessionId).catch?.(() => {});
    const cwd = await this.workspaceFor(rt.sessionId);
    const persisted = await this.ctx.sessionPersistence.stat(rt.sessionId).catch(() => undefined);
    const model = this.config.systemModel || process.env.LLM_MODEL_ID;
    const agentOptions = model
      ? { provider: this.config.systemProvider || 'oaf-system', model }
      : undefined;
    const handle = persisted
      ? await this.ctx.agents.resume({ resumeSessionId: rt.sessionId, agentOptions })
      : await this.ctx.agents.create({ sessionId: rt.sessionId, meta: { cwd }, agentOptions });
    rt.handle = handle;
    rt.agent = handle.agent;
    // AF 门面里与 dsh 原生重名的工具（web_fetch / web_search）在全局层不能重复登记：按 agent 作用域登记
    // （scoped 工具遮蔽同名全局工具），随 agent 释放
    rt.scopedToolDisposers = (this.ctx.oafTools?.afScopedTools ?? []).map((tool) => rt.agent.ctx.tools.register(tool));
    // 沙箱执行世界（SANDBOX_ENABLED）：execute/fs 工具按 agent 作用域注册，遮蔽同名全局本地实现；
    // sandboxId 在调用点按 session 实时解析（换代/改绑后自然跟随新绑定）
    if (this.sandboxWorld) {
      const sandboxTools = createSandboxTools({
        client: this.sandboxWorld.client,
        world: this.sandboxWorld.manager,
        sessionOf: () => rt.sandboxSessionId ?? rt.sessionId,
      });
      rt.scopedToolDisposers.push(...sandboxTools.map((tool) => rt.agent.ctx.tools.register(tool)));
    }
    // 远程子 agent 委派（AGENTS.md agents[].endpoint 非空时注册 agent_spawn）
    const remoteSubagents = extractRemoteSubagents(this.ctx.oafLoader?.frontmatter);
    if (remoteSubagents.length > 0) {
      const spawnTool = createAgentSpawnTool({
        subagents: remoteSubagents,
        remoteHeaders: parseRemoteHeaders(this.protocolConfig?.remoteHeadersJson, console),
        pollIntervalMs: (this.protocolConfig?.remotePollSeconds ?? 5) * 1000,
        syncWait: this.protocolConfig?.remoteSpawnSyncWait ?? true,
        syncWaitSeconds: this.protocolConfig?.remoteSpawnSyncWaitSeconds ?? 120,
      });
      rt.scopedToolDisposers.push(rt.agent.ctx.tools.register(spawnTool));
    }
    return rt.agent;
  }

  async workspaceFor(sessionId) {
    const { mkdir } = await import('node:fs/promises');
    const path = await import('node:path');
    const os = await import('node:os');
    const root = process.env.AGENT_WORKSPACE_DIR ?? path.join(os.tmpdir(), 'oaf-dsh-workspaces');
    const dir = path.join(root, String(sessionId).replace(/[^\w.:-]/g, '_'));
    await mkdir(dir, { recursive: true });
    return dir;
  }

  /** 沙箱世界装配（AF OpenSandboxClientOptions + DbSandboxLifecycleManager + SandboxBindingStore）。 */
  initSandboxWorld() {
    const rawBase = String(process.env.OPENSANDBOX_SERVER_URL ?? '').trim();
    const baseUrl = rawBase === '' ? '' : (/^https?:\/\//.test(rawBase) ? rawBase : `http://${rawBase}`);
    const apiKey = String(process.env.OPENSANDBOX_API_KEY ?? '');
    const execdPort = Number(process.env.OPEN_SANDBOX_EXECD_PORT ?? 44772);
    const client = {
      baseUrl,
      apiKey,
      execdPort,
      image: process.env.SANDBOX_IMAGE || process.env.OPENSANDBOX_IMAGE || OPEN_SANDBOX_IMAGE_DEFAULT,
    };
    const lifecycleRaw = String(process.env.SANDBOX_LIFECYCLE_ENABLED ?? 'true').trim().toLowerCase();
    const lifecycleEnabled = !['false', '0', 'no', 'off'].includes(lifecycleRaw);
    const graceFloorSeconds = parseJvmProp(
      process.env.AGENT_JVM_OPTS,
      'agent.sandbox.lifecycle.grace-floor-seconds',
      Number(process.env.SANDBOX_GRACE_FLOOR_SECONDS ?? 120),
    );
    const overageMinutes = parseJvmProp(
      process.env.AGENT_JVM_OPTS,
      'agent.sandbox.lifecycle.registry-overage-minutes',
      Number(process.env.SANDBOX_REGISTRY_OVERAGE_MINUTES ?? 120),
    );
    const bindingStore = new SandboxBindingStore(this.pool);
    const manager = new DbSandboxLifecycleManager({
      bindingStore,
      create: async (p) => {
        const res = await createSandbox({ baseUrl, apiKey, image: client.image, timeoutSec: p.timeoutSec, poolRef: p.poolRef, metadata: p.metadata });
        return { id: res.id, expiresAt: res.raw?.expiresAt ?? null };
      },
      destroy: (p) => deleteSandbox({ baseUrl, apiKey, sandboxId: p.sandboxId }),
      renew: (p) => renewExpiration({ baseUrl, apiKey, sandboxId: p.sandboxId, timeoutSec: p.timeoutSec }),
      probe: (p) => pingAlive({ baseUrl, apiKey, sandboxId: p.sandboxId, execdPort }),
      config: {
        enabled: lifecycleEnabled,
        quota: Number(process.env.SANDBOX_USER_QUOTA ?? 5),
        ttlMinutes: Number(process.env.SANDBOX_TIMEOUT_MINUTES ?? 30),
        renewIntervalSeconds: Number(process.env.SANDBOX_RENEW_INTERVAL_SECONDS ?? 60),
        confirmHoldMinutes: Number(process.env.SANDBOX_CONFIRM_HOLD_MINUTES ?? 20),
        graceFloorSeconds,
        overageMinutes,
        poolRef: process.env.SANDBOX_POOL_REF ?? '',
      },
    });
    return { client, manager, bindingStore };
  }

  /** 沙箱绑定获取（预检 409 面；注入在 startTurn 的 materializeFiles 之后做——uploads 先物化才能回注）。 */
  async sandboxAcquire(sessionId, userId) {
    const world = this.sandboxWorld;
    if (!world) return null;
    return await world.manager.acquire({ sessionId, userKey: userId });
  }

  /** 绑定后注入：① 会话工作区 uploads/ 原样回注容器 ② L4 用户技能物化 /workspace/skills/{name}/SKILL.md。 */
  async sandboxHydrate(sessionId, userId, sandboxId) {
    const { baseUrl, apiKey, execdPort } = this.sandboxWorld.client;
    try {
      const ws = await this.workspaceFor(sessionId);
      const upDir = path.join(ws, 'uploads');
      if (existsSync(upDir)) {
        for (const name of readdirSync(upDir)) {
          const full = path.join(upDir, name);
          if (!statSync(full, { throwIfNoEntry: false })?.isFile()) continue;
          await uploadFile({ baseUrl, apiKey, sandboxId, path: `/workspace/uploads/${name}`, bytes: readFileSync(full), execdPort });
        }
      }
    } catch (err) {
      console.warn(`[sandbox] uploads inject failed (sid=${sessionId}): ${err?.message ?? err}`);
    }
    try {
      if (!isJavaBlank(userId)) {
        for (const skill of await this.userSkillStore.listSkills(userId)) {
          await uploadFile({
            baseUrl, apiKey, sandboxId, execdPort,
            path: `/workspace/skills/${skill.name}/SKILL.md`,
            bytes: Buffer.from(String(skill.content ?? ''), 'utf8'),
          });
        }
      }
    } catch (err) {
      console.warn(`[sandbox] skills materialize failed (sid=${sessionId}): ${err?.message ?? err}`);
    }
  }

  /** T3 续期通道：running / hold 中绑定周期续 TTL；overage / renew 404 均由 registry.sweep 处理。 */
  async sandboxRenewPass() {
    await this.sandboxWorld?.manager.sweep();
  }

  // ── HITL 桥（C6，H1-H6）：pre-execute ask → approval/request 挂起 → /confirm 恢复 ──

  /** 审批规则（AF permission.ask）：注册名精确匹配，或 MCP 工具按远端裸名匹配。 */
  isAskTool(name) {
    const loader = this.ctx.oafLoader;
    const ask = loader?.permission?.ask;
    if (!ask) return false;
    if (ask.has(name)) return true;
    for (const serverName of loader.mcpServers ?? []) {
      const prefix = `mcp__${serverName}__`;
      if (name.startsWith(prefix) && ask.has(name.slice(prefix.length))) return true;
    }
    return false;
  }

  installHitlBridge() {
    const loader = () => this.ctx.oafLoader;
    const isAskTool = (name) => this.isAskTool(name);
    const disposers = [
      // ask 规则：变更类工具经审批接缝（approval/request）挂起
      this.ctx.on('tools/pre-execute', async (exec, next) => {
        // 裸名别名透传的内层调用：审批已在裸名层完成（oaf-loader rawAliasBypass），放行一次
        if (this.uiProxyBypass.delete(exec.name) || loader()?.rawAliasBypass?.delete(exec.name)) return next();
        if (!isAskTool(exec.name)) return next();
        return { kind: 'ask', reason: '需要人工确认后执行' };
      }),

      // 审批应答者：permission_ask 落库 + 帧广播 + 挂起段收尾 + 等待 /confirm 恢复
      this.ctx.on('approval/request', async (req, next) => {
        const sessionId = String(req.agent?.id ?? '');
        const rt = this.runtimes.get(sessionId);
        if (!rt || !rt.turnState) return next();
        const callId = req.callId ? String(req.callId) : randomUUID();
        // 帧面/确认卡用注册全名（AF 契约：mcp__{server}__{tool}；只有摘要文案用裸名）
        const toolName = String(req.toolName ?? 'tool');
        const replyId = rt.turnId;
        // input 取本轮已登记的 tool/call 参数（前端确认卡重建用）
        const input = this.toolInputOf(rt, callId);
        // content = 模型给出的原始参数串（AF ConfirmContext 同存 input 与 content：确认卡回填用原文）
        const content = rt.turnState?.toolArgs?.get(callId) ?? '';
        // confirm_context 落库（AF CAS：session 唯一挂起行；同步快照本轮动态 system_prompt 供 HITL 恢复继承）
        await this.pool.query(
          `INSERT INTO confirm_context (session_id, tool_calls_json, reply_id, system_prompt)
           VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE tool_calls_json = VALUES(tool_calls_json), reply_id = VALUES(reply_id), system_prompt = VALUES(system_prompt), consumed = 0, decision = ''`,
          [sessionId, JSON.stringify([{ tool_call_id: callId, name: toolName, input, content }]), replyId, rt.turnSystemPrompt ?? null],
        ).catch(() => {});
        // 恢复段兜底摘要登记 + ASKING 态先置位（subscribe/状态面在此窗口可见挂起）
        rt.turnState.resumeSummaries.add(callId);
        rt.asking = true;
        // 会话消息轨：该调用所在的助手消息回写 ASKING 态 + confirm replyId 锚点（history 的恢复段据此开新轮）
        this.markAskingNode(rt, callId, replyId);
        // 挂起段收尾不发兜底小结（AF StageProgressTracker.awaitingConfirm）
        if (rt.turnState) rt.turnState.awaitingConfirm = true;
        // ask 段帧序（api-thread-spec/frame-mapping 契约 v2，4db16ba+）：
        // permission_ask → REQUEST_STOP → AGENT_RESULT → AGENT_END（挂起段以 AGENT_END 自然收尾）
        // AGENT_END 与正常收尾同款（AF 走同一个 agentEndPayload：带本段用量汇总与耗时）
        await this.emitFrames(rt, [
          { type: 'permission_ask', id: newEventId(), session_id: sessionId, tool_calls: [{ tool_call_id: callId, name: toolName, input }], reply_id: replyId, replyId: replyId, turnId: replyId },
          { type: 'REQUEST_STOP', id: newEventId(), session_id: sessionId, replyId: replyId, turnId: replyId },
          ...turnEndFrames(rt.turnState),
        ]);
        // 挂起段收尾：关流 + 清意图 + 放锁（confirm 恢复时重新抢锁，与其它 turn 互斥）
        await this.endTurn(rt);
        this.watchConfirmDecision(rt);
        const decision = await new Promise((resolve) => {
          this.askPending.set(callId, { resolve: resolve, sessionId, toolName });
          // T4 保留窗：ask 挂起即续期保留（confirmHoldMinutes 内该绑定不被 ⑤ LRU 调度）
          this.sandboxWorld?.manager.suspendForConfirm(sessionId);
        });
        rt.asking = false;
        if (decision === 'denied') rt.turnState?.deniedCalls.add(callId);
        return decision === 'approved' ? 'allowed-once' : 'rejected';
      }),
    ];
    this.ctx.effect(() => () => disposers.forEach((d) => d()));
  }

  /** 本轮已登记的工具调用参数（tool/call 结算时登记；查不到给空对象）。 */
  toolInputOf(rt, callId) {
    const raw = rt.turnState?.toolArgs?.get(callId);
    if (raw === undefined) return {};
    try {
      const v = JSON.parse(raw);
      return typeof v === 'object' && v !== null ? v : {};
    } catch {
      return {};
    }
  }

  /**
   * 确认续段（AF ConfirmController）：登记意图 → 抢租约（10s，不发 waiting 帧；超时 error 帧）→
   * 新 turn 信封 → AGENT_START + USER_CONFIRM_RESULT（恢复段首个业务事件）→ 放行挂起的工具调用。
   * @returns token（null = 抢锁超时，writer 已收流）
   */
  async resumeTurn(rt, decision, writer, { runId = null, aguiCodec = null } = {}) {
    const sessionId = rt.sessionId;
    const turnId = runId || randomUUID();
    // 与 /threads/chat 同构：本轮 turn id 在抢锁前登记意图——跨副本 stop 在首个事件落库前也能解析 replyId
    const token = await this.acquireTurnLease(rt, turnId, writer, {
      timeoutMs: CONFIRM_ACQUIRE_WAIT_MS,
      timeoutError: `turn_in_progress: session '${sessionId}' has an active turn`,
      waitingFrames: false,
    });
    if (!token) return null;
    const prev = rt.turnState;
    rt.turnId = turnId;
    rt.aguiCodec = aguiCodec ?? null;
    rt.touchedAt = Date.now();
    rt.leaseToken = token;
    rt.turnOpen = true;
    this.metricsRegistry?.incActiveTurns();
    rt.leaseLostReason = null;
    rt.leaseLostNotified = false;
    rt.terminalEmitted = false;
    rt.stopRequested = false;
    rt.turnCancelled = false;
    rt.turnState = createTurnSerializer({ sessionId, turnId, createdAtMs: Date.now(), uiByTool: this.uiByTool() });
    // 恢复段沿用挂起前的调用台账：工具结果帧取名、兜底摘要去重、拒绝态都靠它
    if (prev) {
      Object.assign(rt.turnState, {
        resumeSummaries: prev.resumeSummaries,
        deniedCalls: prev.deniedCalls,
        toolNames: prev.toolNames,
        toolArgs: prev.toolArgs,
        endedToolCalls: prev.endedToolCalls,
        summarizedCalls: prev.summarizedCalls,
      });
    }
    this.armDirectReturn(rt.turnState, prev);
    if (writer) rt.writers.add(writer);
    // 沙箱档恢复轮：重验绑定（挂起期间可能被 GC/改绑 → L18b 换代提示帧）并恢复 T3 续期
    if (this.sandboxWorld) {
      await this.sandboxAcquire(sessionId, rt.userId).catch((err) => {
        console.warn(`[sandbox] confirm resume acquire failed (sid=${sessionId}): ${err?.message ?? err}`);
      });
      if (this.sandboxWorld.manager.popSandboxRebuilt(sessionId) && writer) {
        writer.control(controlFrames.sandboxRebuilt(sessionId));
      }
      this.sandboxWorld.manager.onTurnStart(sessionId);
    }
    await this.eventStore.seedSeq(sessionId);
    // 恢复轮沿用挂起前的会话级白名单（AF：确认恢复轮重读同一条带名单的用户消息）；上下文重读——挂起期间的注入要带上
    rt.callIndex = 0;
    rt.llmCallIds = [];
    rt.contextEntries = await this.contextEntriesOf(sessionId).catch(() => []);
    await this.emitFrames(rt, [
      { type: 'AGENT_START', id: newEventId(), session_id: sessionId, created_at: Date.now(), replyId: rt.turnState.startReplyId, turnId },
      { type: 'USER_CONFIRM_RESULT', id: newEventId(), session_id: sessionId, confirmed: decision === 'approved', replyId: turnId, turnId },
    ]);
    this.resolveAsk(sessionId, decision);
    return token;
  }

  /** confirm_context 消费（CAS）：返回 {ok, row, decision, confirmKey, remoteTask} 或 {error, status}。 */
  async consumeConfirm(sessionId, results, { confirmKey = null } = {}) {
    const [rows] = confirmKey
      ? await this.pool.query(
          'SELECT session_id, confirm_key, tool_calls_json, reply_id, system_prompt, remote_task, consumed FROM confirm_context WHERE session_id = ? AND confirm_key = ?',
          [sessionId, confirmKey],
        )
      : await this.pool.query(
          'SELECT session_id, confirm_key, tool_calls_json, reply_id, system_prompt, remote_task, consumed FROM confirm_context WHERE session_id = ?',
          [sessionId],
        );
    const row = rows[0];
    if (!row || Number(row.consumed) === 1) {
      return row
        ? { error: 'confirm_already_consumed', status: 409 }
        : { error: 'confirm_context_not_found', status: 404 };
    }
    const calls = JSON.parse(row.tool_calls_json ?? '[]');
    for (const r of results ?? []) {
      if (!calls.some((c) => c.tool_call_id === r.tool_call_id)) {
        return { error: 'confirm_context_not_found', status: 404 };
      }
    }
    const decision = (results ?? []).some((r) => r.confirmed) ? 'approved' : 'denied';
    const rowConfirmKey = row.confirm_key ?? confirmKey ?? null;
    const [upd] = rowConfirmKey != null
      ? await this.pool.query(
          'UPDATE confirm_context SET consumed = 1, decision = ? WHERE session_id = ? AND confirm_key = ? AND consumed = 0',
          [decision, sessionId, rowConfirmKey],
        )
      : await this.pool.query(
          'UPDATE confirm_context SET consumed = 1, decision = ? WHERE session_id = ? AND consumed = 0',
          [decision, sessionId],
        );
    if (upd.affectedRows === 0) return { error: 'confirm_already_consumed', status: 409 };
    const rt = this.runtimeOf(sessionId);
    if (row.system_prompt != null) rt.turnSystemPrompt = row.system_prompt;
    let remoteTask = null;
    if (row.remote_task != null && row.remote_task !== '') {
      if (typeof row.remote_task === 'object') {
        remoteTask = row.remote_task;
      } else {
        try { remoteTask = JSON.parse(String(row.remote_task)); } catch { remoteTask = { raw: String(row.remote_task) }; }
      }
    }
    return { ok: true, row, decision, confirmKey: rowConfirmKey ?? 'local', remoteTask };
  }

  /** Redis 决策键（多副本确认中继；前缀与事件流同源）。 */
  confirmDecisionKey(sessionId) {
    return `${this.redis?.prefix ?? ''}sess:${sessionId}:confirm-decision`;
  }

  /** 决策写中继（执行副本不在本机时由赢家写入；600s 过期兜底）。 */
  async publishConfirmDecision(sessionId, decision) {
    const conn = this.redis?.conn;
    if (!conn) return;
    await conn.cmd('SET', this.confirmDecisionKey(sessionId), decision, 'EX', '600');
  }

  /** 轮询消费中继决策（挂起副本侧；读到即本地恢复并删除键）。 */
  watchConfirmDecision(rt) {
    const conn = this.redis?.conn;
    if (!conn) return;
    const key = this.confirmDecisionKey(rt.sessionId);
    const timer = setInterval(async () => {
      try {
        const value = await conn.cmd('GET', key);
        if (value == null || value === '') return;
        clearInterval(timer);
        await conn.cmd('DEL', key);
        await this.resumeTurn(rt, value, null);
      } catch (err) {
        console.warn(`[oaf-server] confirm decision relay poll failed: ${err?.message ?? err}`);
      }
    }, 700);
    timer.unref?.();
  }

  /** 会话收敛轮询（多副本确认响应者：等执行副本的恢复 turn 收敛；上限 120s）。 */
  async waitForSessionConverged(sessionId, timeoutMs = 120_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleep(500);
      const state = await this.statusStateOf(sessionId).catch(() => null);
      if (state != null && state !== 'working') return true;
    }
    return false;
  }

  /** 轻量状态查询（复用 handleStatus 的推导链；异常返回 null）。 */
  async statusStateOf(sessionId) {
    const pendingConfirm = await this.pendingConfirmOf(sessionId).catch(() => null);
    const intent = await this.intent.find(sessionId);
    const latestEvent = await this.eventStore.findLatest(sessionId).catch(() => null);
    const leaseHeld = await this.lease.isHeld(sessionId);
    const { state } = deriveStatus({ pendingConfirm, intent, latestEvent, leaseHeld });
    return state;
  }

  /** 会话最近一条助手文本（多副本响应者的 body 回填；读不到为 ''）。 */
  async lastAssistantTextOf(sessionId) {
    try {
      const history = await this.buildHistory(sessionId, { includeArchived: false });
      for (const m of [...history.messages].reverse()) {
        if (m.role === 'assistant') return m.content;
      }
    } catch { /* 读不到为空 */ }
    return '';
  }

  /** 恢复挂起的审批应答。 */
  resolveAsk(sessionId, decision) {
    for (const [callId, pending] of this.askPending) {
      if (pending.sessionId === sessionId) {
        this.askPending.delete(callId);
        pending.resolve(decision);
      }
    }
  }

  // ── history 构建（从 dsh 会话事件日志派生，设计 §4.3 事件溯源）──

  /** dsh 会话日志（先等本副本在途的后台写入落库：流刚收尾就来读时，日志的最后几条可能还在提交中）。 */
  async readSessionEvents(sessionId) {
    try {
      await this.ctx.sessionPersistence.settle?.(sessionId);
      const handle = await this.ctx.sessionPersistence.open(sessionId, 'read');
      try {
        const { events } = await handle.read(0);
        return events;
      } finally {
        await handle.close().catch(() => {});
      }
    } catch {
      return [];
    }
  }

  /** state 消息节点的派生参数（history 读取与补档共用）。 */
  historyNodeOpts(sessionId, { userName = '', directReturns = new Map(), askingCalls = new Set() } = {}) {
    return { sessionId, userName, agentName: this.loaderAgentName(), directReturns, askingCalls };
  }

  /**
   * GET /threads/{sid}/history 的消息视图（AF ThreadController.putHistoryMessages）：归档开启时返回
   * 双源合并视图——会话消息轨的归档行为时间线基底（beforeId 游标翻页），state（dsh 会话日志的当前节点）
   * 里未归档的独有消息在首页末尾合入；includeArchived=false 退回仅 state 的现状行为。
   * 直返留痕与挂起确认一并带上：直返那笔结果是占位文案 + 一条带 generate_reason 的收尾消息，挂起中的调用记 asking。
   * @returns {Promise<{messages: object[], hasMore: boolean, nextBeforeId: number|null}>}
   */
  async buildHistory(sessionId, { includeArchived = true, beforeId = null, limit = DEFAULT_HISTORY_LIMIT } = {}) {
    const [events, row, pending, directReturns, replyIds] = await Promise.all([
      this.readSessionEvents(sessionId),
      this.store.getSessionUser(sessionId).catch(() => undefined),
      this.pendingConfirmOf(sessionId).catch(() => null),
      this.loadDirectReturns(sessionId).then((entries) => new Map(entries)).catch(() => new Map()),
      this.eventStore.findReplyIds(sessionId).catch(() => null), // 读不到时为 null：仅锚点生效
    ]);
    const view = {
      toolOutputMaxChars: this.config.historyToolOutputMaxChars ?? TOOL_OUTPUT_MAX_CHARS,
      stageProgressEnabled: this.stageProgressEnabled(),
      replyIds,
    };
    const rt = this.runtimes.get(sessionId);
    // 本副本内存里的直返留痕可能尚未落表（写入是 fire-and-forget）：以内存为准合并
    if (rt?.directReturns?.size) for (const [k, v] of rt.directReturns) directReturns.set(k, v);
    const stateNodes = historyNodes(events, this.historyNodeOpts(sessionId, {
      userName: row?.user_id ?? rt?.userId ?? '',
      directReturns,
      askingCalls: new Set((pending?.tools ?? []).map((t) => t.tool_call_id)),
    }));
    if (!(includeArchived && this.config.historyArchiveEnabled)) return stateOnlyView(stateNodes, view);
    const archived = await (async () => {
      const page = await this.archive.findPage(sessionId, beforeId, limit > 0 ? limit + 1 : 0);
      // 过滤用**全会话**归档集而非当前页：深翻页只走归档行，不查
      const allArchivedIds = beforeId == null ? await this.archive.findAllMsgIds(sessionId) : new Set();
      return { page, allArchivedIds };
    })().catch(() => null);
    // fail-soft：归档查询故障降级为仅 state
    if (!archived) return stateOnlyView(stateNodes, view);
    try {
      return mergeHistory({
        ...view,
        beforeId,
        limit,
        stateNodes,
        allArchivedIds: archived.allArchivedIds,
        rows: archived.page.map((r) => ({ id: r.id, msg_id: r.msgId, reply_id: r.replyId, trace_id: r.traceId, msg_data: r.msgJson, created_at: r.createdAt })),
      });
    } catch {
      return stateOnlyView(stateNodes, view);
    }
  }

  /** 挂起确认：调用所在的助手消息节点回写 ASKING 态与 confirm replyId 锚点，随本段收尾落库。 */
  markAskingNode(rt, callId, replyId) {
    const node = rt.callNodes.get(callId);
    const use = node?.content.find((b) => b.type === 'tool_use' && b.id === callId);
    if (!use) return;
    use.state = 'asking';
    node.metadata = { ...(node.metadata ?? {}), [METADATA_CONFIRM_REQUEST_REPLY_ID]: replyId };
    rt.archiveQueue.push(...archiveRecords([node]));
  }

  /** 未消费的 confirm_context 行 → history / status 的 pendingConfirm（AF PendingConfirm 同形）。 */
  async pendingConfirmOf(sessionId) {
    const [rows] = await this.pool.query(
      'SELECT tool_calls_json, reply_id, consumed FROM confirm_context WHERE session_id = ?',
      [sessionId],
    );
    const row = rows[0];
    if (!row || Number(row.consumed) === 1) return null;
    return pendingConfirmView(row);
  }

  /**
   * 会话产出文件的历史回放卡片（AF generatedFiles）：type/file_id/file_name/mime_type/size/download_url
   * + 非空白 reply_id；download_url = 当前请求的对外前缀 + /files/{id}（与实时 file_ready 帧同构）。
   */
  async filesOf(sessionId, { prefix = '' } = {}) {
    try {
      const [rows] = await this.pool.query(
        "SELECT id, file_name, mime_type, size, reply_id FROM file_asset WHERE session_id = ? AND origin = 'generated' AND superseded_by IS NULL ORDER BY created_at ASC",
        [sessionId],
      );
      return rows.map((r) => {
        const replyId = r.reply_id != null && !isJavaBlank(r.reply_id) ? r.reply_id : null;
        return {
          type: 'file_ready',
          file_id: r.id,
          file_name: r.file_name,
          mime_type: r.mime_type,
          size: Number(r.size),
          download_url: `${prefix ?? ''}/files/${r.id}`,
          ...(replyId != null ? { reply_id: replyId } : {}),
        };
      });
    } catch (err) {
      console.warn(`generated files lookup failed for ${sessionId}: ${err?.message ?? err}`);
      return [];
    }
  }

  // ── 路由 ──

  mountRoutes(web) {
    // 统一分发：URI 含 ; 被拒（Spring 防火墙，不进任何 handler）；handler 抛错走统一错误信封
    // methods：映射存在但方法不支持 → 500 internal_error（AF 无专门处理）；HEAD 视同 GET
    const register = (route) => this.ctx.effect(() => web.register({
      auth: 'anonymous',
      ...route,
      handler: (req, res) => this.dispatch(() => this.guardMethod(route, req, res), req, res),
    }));

    register({ kind: 'exact', path: '/health', methods: ['GET'], handler: (req, res) => this.handleHealth(req, res) });
    // GET / = 服务信息（AF InfoController）；POST / = A2A JSON-RPC（endpoints.jsonrpc = '/'）
    register({
      kind: 'exact',
      path: '/',
      methods: ['GET', 'POST'],
      handler: (req, res) => (req.method === 'POST' ? this.handleA2A(req, res) : this.handleRoot(req, res)),
    });
    register({ kind: 'exact', path: '/metadata', methods: ['GET'], handler: (req, res) => this.handleMetadata(req, res) });
    register({ kind: 'exact', path: '/system-prompt', methods: ['GET'], handler: (req, res) => this.handleSystemPrompt(req, res) });
    register({ kind: 'exact', path: '/.well-known/agent-card.json', methods: ['GET'], handler: (req, res) => this.handleAgentCard(req, res) });
    register({ kind: 'exact', path: '/tools', methods: ['GET'], handler: (req, res) => this.handleTools(req, res) });
    register({ kind: 'exact', path: '/mcp', methods: ['GET'], handler: (req, res) => sendJson(res, 200, this.mcpSummaries()) });
    register({ kind: 'prefix', path: '/skills', methods: ['GET', 'POST', 'PUT', 'DELETE'], handler: (req, res) => this.handleSkills(req, res) });
    register({ kind: 'exact', path: '/internal/skills/version', methods: ['GET'], handler: (req, res) => this.handleInternalSkillsVersion(req, res) });
    register({ kind: 'exact', path: '/internal/skills/bundle', methods: ['GET'], handler: (req, res) => this.handleInternalSkillsBundle(req, res) });
    register({ kind: 'prefix', path: '/internal/sessions', methods: ['GET', 'POST'], handler: (req, res) => this.handleInternalSessions(req, res) });

    // 唯一对话入口；非 POST 落到 /threads/{sessionId}（sessionId = "chat"），与 Spring 的映射选择一致
    register({ kind: 'exact', path: '/threads/chat', handler: (req, res) => (req.method === 'POST' ? this.handleChat(req, res) : this.handleThreads(req, res)) });

    // /threads/{sid}/** 与 /threads 列表
    register({ kind: 'prefix', path: '/threads', handler: (req, res) => this.handleThreads(req, res) });
    if (this.browserConfig?.enabled) {
      this.attachBrowserUpgrade(web?.server ?? web?.httpServer ?? web?._server ?? (typeof web?.on === 'function' ? web : null));
    }

    // Debug Console / Monitor 独立页入口与静态资源（AF DebugController / MonitorPageController）
    // /debug/monitor、/debug/user-skills、/debug/sandbox-*、/debug/config/* 等均比 /debug 更具体，优先命中
    register({ kind: 'exact', path: '/debug', methods: ['GET'], handler: (req, res) => this.handleStaticRedirect(req, res, '/debug') });
    register({ kind: 'prefix', path: '/debug', methods: ['GET'], handler: (req, res) => this.handleStaticAsset(req, res, '/debug', DEBUG_STATIC_ROOT) });
    register({ kind: 'exact', path: '/monitor', methods: ['GET'], handler: (req, res) => this.handleStaticRedirect(req, res, '/monitor') });
    register({ kind: 'prefix', path: '/monitor', methods: ['GET'], handler: (req, res) => this.handleStaticAsset(req, res, '/monitor', MONITOR_STATIC_ROOT) });

    // DebugApiController 调试数据面（/debug/config/{env,oaf}、/debug/database/status、/debug/memory、/debug/sandbox、/debug/workspace、/debug/logs）
    register({ kind: 'exact', path: '/debug/config/env', methods: ['GET'], handler: (req, res) => this.handleDebugConfigEnv(req, res) });
    register({ kind: 'exact', path: '/debug/config/oaf', methods: ['GET'], handler: (req, res) => this.handleDebugConfigOaf(req, res) });
    register({ kind: 'exact', path: '/debug/database/status', methods: ['GET'], handler: (req, res) => this.handleDebugDatabaseStatus(req, res) });
    register({ kind: 'exact', path: '/debug/memory', methods: ['GET'], handler: (req, res) => this.handleDebugMemory(req, res) });
    register({ kind: 'exact', path: '/debug/sandbox', methods: ['GET'], handler: (req, res) => this.handleDebugSandbox(req, res) });
    register({ kind: 'exact', path: '/debug/workspace', methods: ['GET'], handler: (req, res) => this.handleDebugWorkspace(req, res) });
    register({ kind: 'exact', path: '/debug/logs', methods: ['GET'], handler: (req, res) => this.handleDebugLogs(req, res) });

    // 运营监控（AF DebugApiController）：/debug/monitor/{overview,tools,sessions,messages,qa-export,guard}
    register({ kind: 'prefix', path: '/debug/monitor', handler: (req, res) => this.handleDebugMonitor(req, res) });
    register({ kind: 'exact', path: '/debug/api/monitor/guard', methods: ['GET'], handler: (req, res) => this.handleDebugMonitor(req, res) });
    register({ kind: 'exact', path: '/debug/user-skills', methods: ['GET'], handler: (req, res) => this.handleDebugMonitor(req, res) });
    // 沙箱生命周期调试面（AF DebugApiController）：GET /debug/sandbox-bindings
    register({
      kind: 'exact',
      path: '/debug/sandbox-bindings',
      methods: ['GET'],
      handler: async (_req, res) => {
        try {
          if (!this.sandboxWorld) {
            return this.json(res, 200, { enabled: false, reason: 'SANDBOX_ENABLED=false' });
          }
          return this.json(res, 200, await this.sandboxWorld.manager.debugView());
        } catch (err) {
          return sendHttpError(res, err);
        }
      },
    });
    // 沙箱清理 E2E 钩子（AF SandboxCleanupHookController）：仅 SANDBOX_LIFECYCLE_E2E_HOOKS=true 挂载，否则 404
    if (['true', '1', 'yes', 'on'].includes(String(process.env.SANDBOX_LIFECYCLE_E2E_HOOKS ?? '').trim().toLowerCase())) {
      register({
        kind: 'exact',
        path: '/debug/sandbox-cleanup',
        methods: ['POST'],
        handler: async (req, res) => {
          try {
            const q = new URL(req.url, 'http://x').searchParams;
            const rawDays = q.get('retentionDays') ?? '7';
            const days = Number(rawDays);
            if (!Number.isInteger(days) || days < 1 || days > 365) {
              return this.json(res, 400, { error: 'invalid_retention_days', message: 'retentionDays must be between 1 and 365' });
            }
            if (!this.sandboxWorld) {
              return this.json(res, 200, { enabled: false, reason: 'SANDBOX_ENABLED=false' });
            }
            return this.json(res, 200, await this.sandboxWorld.manager.runCleanup(days));
          } catch (err) {
            return sendHttpError(res, err);
          }
        },
      });
    }

    // 模型管理（AF ModelController）：/models CRUD + default/fallback/test
    register({ kind: 'prefix', path: '/models', methods: ['GET', 'POST', 'PATCH', 'DELETE', 'PUT'], handler: (req, res) => this.handleModels(req, res) });
    // 运维热重载（AF AdminReloadController）：GET 状态 / POST ?scope=auto|mcp|agent&server=...
    register({ kind: 'exact', path: '/admin/reload', methods: ['GET', 'POST'], handler: (req, res) => this.handleAdminReload(req, res) });
    // 沙箱环境变量接口（AF SandboxEnvController）：PUT /sandbox/env 合并更新容器 .env（下一条命令生效）
    register({ kind: 'exact', path: '/sandbox/env', methods: ['PUT'], handler: (req, res) => this.handleSandboxEnv(req, res) });

    register({ kind: 'exact', path: '/files/upload', methods: ['POST'], handler: (req, res) => this.handleFileUpload(req, res) });
    register({ kind: 'prefix', path: '/files', methods: ['GET'], handler: (req, res) => this.handleFileDownload(req, res) });

    // MCP Apps：卡片工具代理（H8 ask 拦截 / M4 app_only 经代理可调）+ 资源占位
    register({ kind: 'prefix', path: '/mcp', methods: ['GET', 'POST'], handler: (req, res) => this.handleMcpProxy(req, res) });

    // AG-UI 协议面（AF AguiRunController，受 AGENT_AGUI_ENABLED 门控；默认开启，显式 false 返回 404）
    if (isAguiEnabled()) {
      register({ kind: 'exact', path: '/agui/runs', methods: ['POST'], handler: (req, res) => this.handleAguiRuns(req, res) });
      register({ kind: 'prefix', path: '/agui/threads', methods: ['GET'], handler: (req, res) => this.handleAguiThreads(req, res) });
    }

    // AG-UI 调试页（AF DebugAguiController 92d9052a，独立受 AGENT_DEBUG_AGUI_ENABLED 门控；默认关闭返回 404）
    if (isDebugAguiEnabled()) {
      register({ kind: 'exact', path: '/debug-agui', methods: ['GET'], handler: (req, res) => this.handleStaticRedirect(req, res, '/debug-agui') });
      register({ kind: 'prefix', path: '/debug-agui', methods: ['GET'], handler: (req, res) => this.handleStaticAsset(req, res, '/debug-agui', DEBUG_AGUI_STATIC_ROOT) });
    }

    // Agent Protocol 协议面（/tasks*，受 AGENT_PROTOCOL_ENABLED=true 门控；关闭不装配）
    if (this.protocolConfig?.enabled) {
      register({ kind: 'exact', path: '/tasks', methods: ['GET', 'POST'], handler: (req, res) => this.handleProtocolTasks(req, res) });
      register({ kind: 'prefix', path: '/tasks', methods: ['GET', 'POST'], handler: (req, res) => this.handleProtocolTasks(req, res) });
    }

    // A2A 幂等 Job 面（/a2a/jobs*，受 AGENT_A2A_JOB_ENABLED=true 门控；关闭不装配）
    if (this.a2aJobConfig?.enabled) {
      register({ kind: 'exact', path: '/a2a/jobs', methods: ['POST'], handler: (req, res) => this.handleA2aJobs(req, res) });
      register({ kind: 'prefix', path: '/a2a/jobs', methods: ['GET', 'POST'], handler: (req, res) => this.handleA2aJobs(req, res) });
    }

    // 未匹配路径：AF NoResourceFoundException 的 404 信封
    this.ctx.effect(() => web.registerFallback({
      auth: 'anonymous',
      handler: (req, res) => {
        if (requestPath(req).includes(';')) return sendSpringNotFound(res, requestPath(req));
        sendNotFound(res, requestPath(req));
      },
    }));
  }

  /** 路由的方法白名单：映射存在但方法不支持 → 500 internal_error（Spring 无专门 @ExceptionHandler）；HEAD 视同 GET。 */
  guardMethod(route, req, res) {
    const method = req.method === 'HEAD' ? 'GET' : req.method;
    if (route.methods && !route.methods.includes(method)) throw internalError();
    return route.handler(req, res);
  }

  async dispatch(handler, req, res) {
    try {
      if (requestPath(req).includes(';')) return sendSpringNotFound(res, requestPath(req));
      await handler(req, res);
    } catch (err) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      sendHttpError(res, err);
    }
  }

  // ── 技能体系（AF SkillManageController / UserSkillController / SkillCatalogService）──

  /** 全局目录视图（loader.skills）按启用集过滤后的 name → {description, displayName}。 */
  catalogBriefs(disabledSet) {
    const out = {};
    for (const skill of this.ctx.oafLoader?.skills ?? []) {
      if (skill?.name == null || skill.name === '') continue;
      if (disabledSet.has(skill.name)) continue;
      out[skill.name] = { description: String(skill.description ?? ''), displayName: String(skill.displayName ?? '') };
    }
    return out;
  }

  /** 技能主文件内容：L4 优先，回落包内 skills 目录的 SKILL.md；两侧无 → null。 */
  readSkillContent(userId, name) {
    const l4 = this.userSkillStore.findRow(userId, name);
    const pkg = this.ctx.oafLoader?.skills?.find?.((s) => s?.name === name) ?? null;
    return { l4, pkg };
  }

  async skillContentOf(userId, name) {
    const l4 = await this.userSkillStore.findRow(userId, name);
    if (l4 != null && l4.deleted === 0) return { content: String(l4.content ?? ''), source: 'user' };
    // 包内基线：skillsRoot/skills/{name}/SKILL.md（loader.config.configDir）
    const configDir = this.ctx.oafLoader?.config?.configDir;
    if (configDir != null) {
      try {
        const { readFileSync } = await import('node:fs');
        return { content: readFileSync(`${configDir}/skills/${name}/SKILL.md`, 'utf8'), source: 'package' };
      } catch { /* 包内无同名 */ }
    }
    return null;
  }

  /**
   * /Skill 引用注入（AF SkillInjectionService.injectSkillReferences 对位）：
   * 生效可用集 = (全局启用 ∪ 用户 L4) ∩ 本轮 skills 白名单；禁用优先、名单外保留原文。
   */
  async injectTurnSkills(text, { userId = null, skills = null } = {}) {
    const disabled = this.skillStateStore ? await this.skillStateStore.disabledSet() : new Set();
    const enabledNames = new Set(Object.keys(this.catalogBriefs(disabled)));
    const l4Rows = new Map();
    if (!isJavaBlank(userId) && this.userSkillStore) {
      for (const row of await this.userSkillStore.listSkills(userId)) {
        if (row.enabled === false) continue;
        enabledNames.add(row.name);
        l4Rows.set(row.name, row.content);
      }
    }
    const allKnown = new Set(enabledNames);
    for (const skill of this.ctx.oafLoader?.skills ?? []) if (skill?.name) allKnown.add(skill.name);
    const allowedEnabled = filterSkillNamesByWhitelist(enabledNames, skills);
    const configDir = this.ctx.oafLoader?.config?.configDir;
    return injectSkillReferences(text, allowedEnabled, (name) => {
      const l4 = l4Rows.get(name);
      if (l4 != null) return l4;
      if (configDir != null) return readFileSync(`${configDir}/skills/${name}/SKILL.md`, 'utf8');
      throw new Error(`skill '${name}' not found`);
    }, allKnown);
  }

  /** /skills 路由分发（available / parse-refs / manage / toggle / users 端点组）。 */
  /**
   * PUT /sandbox/env（AF SandboxEnvController）：body {userId, sessionId, env} → 容器
   * /opt/opensandbox/.env 合并更新（保留镜像脚本行；下一条 execd 命令重读生效）。
   * 值校验：换行 → invalid_env_value；$ 展开 / 引号包裹 → unsupported_env_value（旧/新版
   * execd 均无法无损表达）；无绑定 → 404 sandbox_not_found；发布失败（临时文件写 500）→
   * 502 sandbox_unavailable（sidecar 未推进，重试重新检出变更）。
   */
  async handleSandboxEnv(req, res) {
    try {
      const body = await readJson(req);
      const sessionId = String(body.sessionId ?? '');
      const env = body.env != null && typeof body.env === 'object' ? body.env : null;
      if (env == null || Object.keys(env).length === 0) {
        return sendJson(res, 400, { error: 'invalid_env_value', message: 'env is required' });
      }
      for (const [key, value] of Object.entries(env)) {
        const text = String(value ?? '');
        if (/\r|\n/.test(text)) return sendJson(res, 400, { error: 'invalid_env_value' });
        if (text.includes('$') || text.startsWith("'") || text.startsWith('"')) {
          return sendJson(res, 400, { error: 'unsupported_env_value' });
        }
      }
      const world = this.sandboxWorld;
      let binding = world != null ? world.manager.bindingOf(sessionId) : null;
      if (binding == null && world?.manager.config.enabled) {
        binding = await world.bindingStore.findBySession(sessionId).catch(() => null);
      }
      if (binding == null) return sendJson(res, 404, { error: 'sandbox_not_found' });
      const { baseUrl, apiKey, execdPort } = world.client;
      // 读现值 → 合并（键行覆盖/追加；其余行原样保留——镜像 PATH 行不丢）
      let current = '';
      try {
        const buf = await downloadFile({ baseUrl, apiKey, sandboxId: binding.sandboxId, path: '/opt/opensandbox/.env', execdPort });
        current = buf == null ? '' : buf.toString('utf8');
      } catch { current = ''; }
      const updatedKeys = [];
      const lines = current.split('\n');
      for (const [key, value] of Object.entries(env)) {
        const line = `${key}=${String(value ?? '')}`;
        const idx = lines.findIndex((l) => l.startsWith(`${key}=`));
        if (idx >= 0) {
          if (lines[idx] !== line) {
            lines[idx] = line;
            updatedKeys.push(key);
          }
        } else {
          lines.push(line);
          updatedKeys.push(key);
        }
      }
      const merged = `${lines.join('\n')}\n`;
      // 发布：临时文件上传（.env.tmp.<uuid>，mock mvFail 故障命中此形态 500）→ mv 原子替换
      const tmpPath = `/opt/opensandbox/.env.tmp.${randomUUID()}`;
      try {
        await uploadFile({ baseUrl, apiKey, sandboxId: binding.sandboxId, path: tmpPath, bytes: Buffer.from(merged, 'utf8'), execdPort });
      } catch (err) {
        console.warn(`[sandbox] env publish failed (sid=${sessionId}): ${err?.message ?? err}`);
        return sendJson(res, 502, { error: 'sandbox_unavailable' });
      }
      await execCommand({ baseUrl, apiKey, sandboxId: binding.sandboxId, command: `mv ${tmpPath} /opt/opensandbox/.env`, execdPort });
      return sendJson(res, 200, { applied: 'next_exec', sandboxId: binding.sandboxId, updatedKeys });
    } catch (err) {
      return sendHttpError(res, err);
    }
  }

  /** 解析当前包内 skills 根目录（configDir/skills），未配置返回 null。 */
  skillsDirFor() {
    const configDir = this.ctx?.oafLoader?.configDir || this.ctx?.oafLoader?.config?.configDir || process.env.AGENT_CONFIG_DIR || null;
    return configDir ? path.join(configDir, 'skills') : null;
  }

  /** 解析所有配置的 skills 目录列表（支持 oafLoader.skillsDirs 或单目录回退）。 */
  skillsDirsFor() {
    if (Array.isArray(this.ctx?.oafLoader?.skillsDirs) && this.ctx.oafLoader.skillsDirs.length > 0) {
      return this.ctx.oafLoader.skillsDirs.filter(Boolean);
    }
    const single = this.skillsDirFor();
    return single ? [single] : [];
  }

  /** GET /internal/skills/version —— 技能包版本指纹（AF SkillBundleController）。 */
  async handleInternalSkillsVersion(_req, res) {
    try {
      const disabled = this.skillStateStore ? await this.skillStateStore.disabledSet().catch(() => null) : null;
      const info = computeSkillsBundleVersion(this.skillsDirsFor(), { disabled });
      return this.json(res, 200, {
        version: info.version,
        skillCount: info.skillCount,
        fileCount: info.fileCount,
        sizeBytes: info.sizeBytes,
        serverProtocol: info.serverProtocol,
      });
    } catch (err) {
      return this.json(res, 503, {
        error: 'skills_bundle_unavailable',
        message: err?.message ?? 'Skills bundle unavailable',
      });
    }
  }

  /** GET /internal/skills/bundle —— 技能包 ZIP 导出（支持 ?version= / If-None-Match 304 / 版本不匹配 404）。 */
  async handleInternalSkillsBundle(req, res) {
    try {
      const q = new URL(req.url, 'http://x').searchParams;
      const requestedVersion = q.get('version');
      const ifNoneMatch = req.headers?.['if-none-match'] ?? null;
      const disabled = this.skillStateStore ? await this.skillStateStore.disabledSet().catch(() => null) : null;
      const bundle = buildSkillsBundleZip(this.skillsDirsFor(), {
        disabled,
        version: requestedVersion,
        ifNoneMatch,
      });
      if (bundle.notModified) {
        res.writeHead(304, {
          ETag: bundle.etag,
          'X-Bundle-Version': bundle.version,
        });
        return res.end();
      }
      if (bundle.versionMatch === false) {
        return this.json(res, 404, {
          error: 'version_mismatch',
          message: `Requested skills bundle version '${requestedVersion}' does not match current version '${bundle.version}'`,
          currentVersion: bundle.version,
        });
      }
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Length': bundle.buffer.length,
        'X-Bundle-Sha256': bundle.sha256,
        'X-Bundle-Version': bundle.version,
        ETag: bundle.etag,
        'X-Content-Type-Options': 'nosniff',
      });
      return res.end(req.method === 'HEAD' ? undefined : bundle.buffer);
    } catch (err) {
      return this.json(res, 503, {
        error: 'skills_bundle_unavailable',
        message: err?.message ?? 'Skills bundle unavailable',
      });
    }
  }

  /** 检查 skills 目录是否只读（目录不存在时向上找最近存在祖先检查写权限）。 */
  isSkillsDirReadOnly(skillsDir) {
    if (!skillsDir) return true;
    let probe = skillsDir;
    while (probe && !existsSync(probe)) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    try {
      accessSync(probe, constants.W_OK);
      return false;
    } catch {
      return true;
    }
  }

  /** 在 skillsDir 下定位技能目录（先按目录名精确匹配，再按 SKILL.md frontmatter name 回退匹配；防路径穿越）。 */
  resolveSkillDir(skillsDir, name) {
    if (!skillsDir || !isDeletableSkillName(name)) return null;
    const absRoot = path.resolve(skillsDir);
    if (!existsSync(absRoot)) return null;
    const direct = path.resolve(absRoot, name);
    if (direct.startsWith(`${absRoot}${path.sep}`) && existsSync(direct)) {
      try {
        if (statSync(direct).isDirectory()) return direct;
      } catch { /* fall through */ }
    }
    try {
      for (const entry of readdirSync(absRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const candidate = path.join(absRoot, entry.name);
        const mdPath = path.join(candidate, 'SKILL.md');
        if (!existsSync(mdPath)) continue;
        try {
          const text = readFileSync(mdPath, 'utf8').replace(/^\uFEFF/, '');
          if (text.startsWith('---')) {
            const end = text.indexOf('\n---', 3);
            if (end >= 0) {
              const m = /^name:\s*(.*)$/m.exec(text.slice(3, end));
              const fmName = m ? m[1].trim().replace(/^['"]|['"]$/g, '').trim() : '';
              if (fmName === name) return candidate;
            }
          }
        } catch { /* skip unreadable */ }
      }
    } catch { /* ignore */ }
    return null;
  }

  /** 判断技能元数据是否标记为只读包内技能（只读标志或非 local-dynamic 且非 dynamic）。 */
  isReadOnlySkillMeta(skill) {
    if (!skill) return false;
    if (skill.readOnly === true || skill.writable === false) return true;
    if (skill.source && skill.source !== 'local-dynamic' && !skill.dynamic) return true;
    return false;
  }

  /** 递归收集目录下所有文件条目（跳过符号链接与隐藏元数据，用于 buildZip）。 */
  collectSkillZipEntries(skillDir, prefixName) {
    const entries = [];
    const maxDepth = 8;
    const walk = (dir, depth) => {
      if (depth > maxDepth) return;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith('.')) continue;
        const full = path.join(dir, entry.name);
        let st;
        try { st = lstatSync(full); } catch { continue; }
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          walk(full, depth + 1);
        } else if (st.isFile()) {
          const rel = path.relative(skillDir, full).split(path.sep).join('/');
          entries.push({ name: `${prefixName}/${rel}`, data: readFileSync(full) });
        }
      }
    };
    walk(skillDir, 0);
    return entries;
  }

  async handleSkills(req, res) {
    const reqPath = requestPath(req);
    const sub = reqPath.replace(/^\/skills\/?/, '');
    const segments = sub === '' ? [] : sub.split('/').map((seg) => decodeURIComponent(seg));
    const method = req.method === 'HEAD' ? 'GET' : req.method;
    const q = new URL(req.url, 'http://x').searchParams;
    const json = (code, body) => this.json(res, code, body);
    try {
      // GET /skills —— 包内已启用技能视图（AF ToolController.listSkills / SkillCatalogService.list：剔除禁用 + ?skills= 白名单）
      if (segments.length === 0 && method === 'GET') {
        const disabled = await this.skillStateStore.disabledSet();
        const allow = parseSkillsQueryParam(q.get('skills'));
        const list = (this.ctx.oafLoader?.skills ?? [])
          .filter((s) => s?.name && s.enabled !== false && !disabled.has(s.name))
          .filter((s) => allow == null || allow.has(s.name))
          .map((s) => ({
            ...s,
            enabled: true,
            required: Boolean(s.required ?? false),
            dynamic: s.source === 'local-dynamic' || Boolean(s.dynamic),
          }));
        return json(200, list);
      }
      // GET /skills/available —— 全局目录 + L4 合并（userId 空 = 全局；支持 ?skills= 白名单）
      if (segments[0] === 'available' && method === 'GET') {
        // 生效 userId：X-User-Id 头优先（网关注入登录态），其次 ?userId=
        const hdr = headerUserId(req);
        const userId = !isJavaBlank(hdr) ? hdr : (q.get('userId') ?? '');
        const disabled = await this.skillStateStore.disabledSet();
        const briefs = this.catalogBriefs(disabled);
        if (!isJavaBlank(userId) && this.userSkillStore) {
          const rows = await this.userSkillStore.listSkills(userId);
          for (const row of rows) {
            if (row.enabled === false) continue;
            const brief = parseSkillFrontmatter(row.content);
            briefs[row.name] = { description: brief.description, displayName: brief.displayName };
          }
        }
        const allow = parseSkillsQueryParam(q.get('skills'));
        const items = Object.entries(briefs)
          .filter(([name]) => allow == null || allow.has(name))
          .map(([name, b]) => ({ name, ...b }));
        return json(200, items);
      }
      // GET /skills/parse-refs —— /Skill 引用解析（预览；支持 ?skills= 白名单）
      if (segments[0] === 'parse-refs' && method === 'GET') {
        const header = headerUserId(req);
        const userId = !isJavaBlank(header) ? header : (q.get('userId') ?? '');
        const disabled = await this.skillStateStore.disabledSet();
        const briefs = this.catalogBriefs(disabled);
        const enabledNames = new Set(Object.keys(briefs));
        if (!isJavaBlank(userId) && this.userSkillStore) {
          for (const row of await this.userSkillStore.listSkills(userId)) {
            if (row.enabled === false) continue;
            enabledNames.add(row.name);
          }
        }
        const allKnown = new Set(enabledNames);
        for (const skill of this.ctx.oafLoader?.skills ?? []) if (skill?.name) allKnown.add(skill.name);
        const allowedEnabled = filterSkillNamesByWhitelist(enabledNames, q.get('skills'));
        const skills = parseSkillReferences(q.get('message') ?? '', allowedEnabled, allKnown);
        return json(200, { skills, count: skills.length });
      }
      // GET /skills/manage —— 包内技能开关视图（SK4 入口）
      if (segments[0] === 'manage' && segments.length === 1 && method === 'GET') {
        const disabled = await this.skillStateStore.disabledSet();
        return json(200, (this.ctx.oafLoader?.skills ?? []).map((s) => ({ name: s?.name, enabled: !disabled.has(s?.name) })));
      }
      // POST /skills/upload —— 单文件 multipart zip 上传（复用 skill-batch 解压校验逻辑）
      if (segments.length === 1 && segments[0] === 'upload' && method === 'POST') {
        const skillsDir = this.skillsDirFor();
        const readOnly = this.isSkillsDirReadOnly(skillsDir);
        const rawMaxMb = Number(process.env.FILE_UPLOAD_REQUEST_MAX_MB ?? 420);
        const requestMaxMb = Number.isFinite(rawMaxMb) && rawMaxMb > 0 ? rawMaxMb : 420;
        const requestMaxBytes = Math.trunc(requestMaxMb * 1024 * 1024);
        let body;
        try {
          body = await this.readBody(req, requestMaxBytes);
        } catch (err) {
          if (err?.statusCode === 413) {
            return json(413, fileTooLargeError(requestMaxMb, { isRequestLimit: true }));
          }
          throw err;
        }
        let files = parseMultipartFiles(req.headers['content-type'], body, 'file');
        if (!files || files.length === 0) {
          files = parseMultipartFiles(req.headers['content-type'], body, null);
        }
        const single = Array.isArray(files) && files.length > 0 ? [files[0]] : [];
        const result = processSkillBatchUpload(single, {
          skillsDir,
          readOnly,
          tmpRoot: skillTempRootDir(process.env.AGENT_WORKSPACE_DIR),
        });
        if (!result.ok) return json(result.status, { error: result.error, message: result.message });
        if (typeof this.ctx.oafLoader?.reload === 'function') {
          await this.ctx.oafLoader.reload().catch(() => {});
        }
        return json(200, {
          name: result.names[0],
          names: result.names,
          count: result.count,
          revision: result.revision,
          message: `上传成功: ${result.names[0]}`,
        });
      }
      // POST /skills/batch —— 批量上传 Skill zip（AF SkillManageController.uploadBatch）
      if (segments.length === 1 && segments[0] === 'batch' && method === 'POST') {
        const skillsDir = this.skillsDirFor();
        const readOnly = this.isSkillsDirReadOnly(skillsDir);
        const rawMaxMb = Number(process.env.FILE_UPLOAD_REQUEST_MAX_MB ?? 420);
        const requestMaxMb = Number.isFinite(rawMaxMb) && rawMaxMb > 0 ? rawMaxMb : 420;
        const requestMaxBytes = Math.trunc(requestMaxMb * 1024 * 1024);
        let body;
        try {
          body = await this.readBody(req, requestMaxBytes);
        } catch (err) {
          if (err?.statusCode === 413) {
            return json(413, fileTooLargeError(requestMaxMb, { isRequestLimit: true }));
          }
          throw err;
        }
        const files = parseMultipartFiles(req.headers['content-type'], body, 'files');
        const result = processSkillBatchUpload(files ?? [], {
          skillsDir,
          readOnly,
          tmpRoot: skillTempRootDir(process.env.AGENT_WORKSPACE_DIR),
        });
        if (!result.ok) return json(result.status, { error: result.error, message: result.message });
        if (typeof this.ctx.oafLoader?.reload === 'function') {
          await this.ctx.oafLoader.reload().catch(() => {});
        }
        return json(200, { names: result.names, count: result.count, revision: result.revision });
      }
      // /skills/users 端点组（AF UserSkillController；身份取 X-User-Id 头）
      if (segments[0] === 'users') {
        const header = headerUserId(req);
        if (isJavaBlank(header)) return json(400, { error: 'missing_user_id', message: '缺少 X-User-Id 请求头' });
        if (!isValidUserId(header)) return json(400, { error: 'invalid_user_id', message: '无效的用户标识' });
        const name = segments[1] ?? '';
        // GET /skills/users —— 我的技能索引
        if (segments.length === 1 && method === 'GET') {
          return json(200, { userId: header, skills: await this.userSkillStore.listSkills(header), tombstones: await this.userSkillStore.listTombstones(header) });
        }
        // POST /skills/users/upload —— multipart zip 上传个人技能（10MB 上限，L2 同名新建 409）
        if (segments.length === 2 && segments[1] === 'upload' && method === 'POST') {
          const maxZipMb = Math.floor(MAX_USER_SKILL_ZIP_BYTES / (1024 * 1024));
          const readLimit = MAX_USER_SKILL_ZIP_BYTES + 256 * 1024;
          let body;
          try {
            body = await this.readBody(req, readLimit);
          } catch (err) {
            if (err?.statusCode === 413) {
              return json(413, fileTooLargeError(maxZipMb));
            }
            throw err;
          }
          let parsedFiles = parseMultipartFiles(req.headers['content-type'], body, 'file');
          if (!parsedFiles || parsedFiles.length === 0) {
            parsedFiles = parseMultipartFiles(req.headers['content-type'], body, null);
          }
          const uploaded = Array.isArray(parsedFiles) && parsedFiles.length > 0 ? parsedFiles[0] : null;
          if (!uploaded || !uploaded.bytes || uploaded.bytes.length === 0) {
            return json(400, { error: 'no_file_uploaded', message: '请上传 zip 文件' });
          }
          if (uploaded.bytes.length > MAX_USER_SKILL_ZIP_BYTES) {
            return json(413, fileTooLargeError(maxZipMb));
          }
          const existingPackageSkills = new Set(
            (this.ctx?.oafLoader?.skills ?? []).map((s) => s?.name).filter(Boolean),
          );
          const existingUserRows = await this.userSkillStore.listSkills(header);
          const existingUserSkills = new Set(existingUserRows.map((r) => r.name));
          const extracted = extractUserSkillFromZip(uploaded.bytes, {
            maxZipBytes: MAX_USER_SKILL_ZIP_BYTES,
            existingPackageSkills,
            existingUserSkills,
          });
          if (!extracted.valid) {
            if (extracted.errors.some((e) => e.code === 'zip_too_large')) {
              return json(413, fileTooLargeError(maxZipMb));
            }
            const conflictErr = extracted.errors.find((e) => e.code === 'name_conflicts_with_package');
            if (conflictErr) {
              return json(409, { error: 'name_conflicts_with_package', message: conflictErr.message });
            }
            const firstErr = extracted.errors[0];
            return json(400, {
              error: firstErr?.code ?? 'invalid_skill_zip',
              message: firstErr?.message ?? 'Skill zip 校验失败',
              errors: extracted.errors,
            });
          }
          await this.userSkillStore.writeSkill(header, extracted.name, extracted.content);
          return json(200, {
            userId: header,
            name: extracted.name,
            files: extracted.files.map((f) => f.path),
            skipped: extracted.skipped,
            message: `上传成功: ${extracted.name}`,
          });
        }
        // POST /skills/users/validate —— multipart zip 校验（恒返回 HTTP 200 结构化报告）
        if (segments.length === 2 && segments[1] === 'validate' && method === 'POST') {
          const maxZipMb = Math.floor(MAX_USER_SKILL_ZIP_BYTES / (1024 * 1024));
          const readLimit = MAX_USER_SKILL_ZIP_BYTES + 256 * 1024;
          let body = null;
          let bodyTooLarge = false;
          try {
            body = await this.readBody(req, readLimit);
          } catch (err) {
            if (err?.statusCode === 413) {
              bodyTooLarge = true;
            } else {
              throw err;
            }
          }
          if (bodyTooLarge) {
            const errObj = { code: 'zip_too_large', path: '', message: fileTooLargeError(maxZipMb).message };
            return json(200, {
              userId: header,
              valid: false,
              name: '',
              action: 'none',
              skillRoot: '.',
              summary: { fileCount: 0, skippedCount: 0, errorCount: 1, warningCount: 0 },
              errors: [errObj],
              warnings: [],
              files: [],
              skipped: [],
              message: errObj.message,
            });
          }
          let parsedFiles = parseMultipartFiles(req.headers['content-type'], body, 'file');
          if (!parsedFiles || parsedFiles.length === 0) {
            parsedFiles = parseMultipartFiles(req.headers['content-type'], body, null);
          }
          const uploaded = Array.isArray(parsedFiles) && parsedFiles.length > 0 ? parsedFiles[0] : null;
          if (!uploaded || !uploaded.bytes || uploaded.bytes.length === 0) {
            const errObj = { code: 'empty_file', path: '', message: '上传的 zip 文件为空' };
            return json(200, {
              userId: header,
              valid: false,
              name: '',
              action: 'none',
              skillRoot: '.',
              summary: { fileCount: 0, skippedCount: 0, errorCount: 1, warningCount: 0 },
              errors: [errObj],
              warnings: [],
              files: [],
              skipped: [],
              message: errObj.message,
            });
          }
          const existingPackageSkills = new Set(
            (this.ctx?.oafLoader?.skills ?? []).map((s) => s?.name).filter(Boolean),
          );
          const existingUserRows = await this.userSkillStore.listSkills(header);
          const existingUserSkills = new Set(existingUserRows.map((r) => r.name));
          const result = validateUserSkillZip(uploaded.bytes, {
            maxZipBytes: MAX_USER_SKILL_ZIP_BYTES,
            existingPackageSkills,
            existingUserSkills,
          });
          const action = !result.name ? 'none' : (existingUserSkills.has(result.name) ? 'update' : 'create');
          const warnings = result.skipped.length > 0
            ? [{ code: 'binary_files_skipped', path: '', message: `已跳过 ${result.skipped.length} 个非文本/二进制文件` }]
            : [];
          return json(200, {
            userId: header,
            valid: result.valid,
            name: result.name,
            action,
            skillRoot: result.skillRoot,
            summary: {
              fileCount: result.files.length,
              skippedCount: result.skipped.length,
              errorCount: result.errors.length,
              warningCount: warnings.length,
            },
            errors: result.errors,
            warnings,
            files: result.files.map((f) => f.path),
            skipped: result.skipped,
            message: result.valid
              ? `校验通过 (${action}): ${result.name}`
              : (result.errors[0]?.message ?? '校验失败'),
          });
        }
        if (!isValidSkillName(name)) return json(400, { error: 'invalid_name', message: '无效的 Skill 名称' });
        // GET /skills/users/{name}/download —— 打包下载用户个人技能 zip
        if (segments.length === 3 && segments[2] === 'download' && method === 'GET') {
          const row = await this.userSkillStore.findRow(header, name);
          if (!row || Number(row.deleted) !== 0) {
            return json(404, { error: 'not_found', message: `用户技能 '${name}' 不存在` });
          }
          const zipBuf = buildUserSkillZip({ name, content: String(row.content ?? '') }, { wrapDir: false });
          res.writeHead(200, {
            'Content-Type': 'application/zip',
            'Content-Disposition': skillDownloadContentDisposition(name),
            'Content-Length': zipBuf.length,
            'X-Content-Type-Options': 'nosniff',
          });
          return res.end(req.method === 'HEAD' ? undefined : zipBuf);
        }
        // POST /skills/users/{name}/sync-from-package —— 从 L2 包内技能目录复制到 L4 UserSkillStore
        if (segments.length === 3 && segments[2] === 'sync-from-package' && method === 'POST') {
          const skillsDir = this.skillsDirFor();
          const skillDir = this.resolveSkillDir(skillsDir, name);
          if (!skillDir) {
            return json(404, { error: 'not_found', message: `包内技能 '${name}' 不存在` });
          }
          const entries = this.collectSkillZipEntries(skillDir, name);
          const prefix = `${name}/`;
          const files = [];
          const skipped = [];
          let skillMdContent = null;
          for (const entry of entries) {
            const relPath = entry.name.startsWith(prefix) ? entry.name.slice(prefix.length) : entry.name;
            if (!relPath || !isValidSkillFilePath(relPath)) continue;
            const decoded = decodeSkillText(entry.data);
            if (decoded == null) {
              skipped.push(relPath);
            } else {
              files.push(relPath);
              if (relPath === 'SKILL.md') skillMdContent = decoded;
            }
          }
          if (skillMdContent == null) {
            return json(404, { error: 'not_found', message: `包内技能 '${name}' 缺少可读的 SKILL.md` });
          }
          files.sort((a, b) => (a === 'SKILL.md' ? -1 : (b === 'SKILL.md' ? 1 : (a < b ? -1 : 1))));
          skipped.sort();
          await this.userSkillStore.writeSkill(header, name, skillMdContent);
          return json(200, {
            userId: header,
            name,
            files,
            skipped,
            message: `已从包内同步技能 '${name}' 到个人空间`,
          });
        }
        // PUT /skills/users/{name}/toggle —— 切换用户技能启停状态
        if (segments.length === 3 && segments[2] === 'toggle' && method === 'PUT') {
          if (typeof this.userSkillStore?.toggleSkill !== 'function') {
            return json(501, { error: 'not_implemented', message: 'User skill toggle is not supported' });
          }
          const toggled = await this.userSkillStore.toggleSkill(header, name);
          if (!toggled) {
            return json(404, { error: 'not_found', message: `用户技能 '${name}' 不存在` });
          }
          return json(200, {
            userId: header,
            name,
            enabled: toggled.enabled,
            message: toggled.enabled ? '已启用' : '已禁用',
          });
        }
        // GET /skills/users/{name} —— 明细（L4 优先回落包内；两侧无 → 404）
        if (segments.length === 2 && method === 'GET') {
          const file = q.get('file');
          if (file != null && !isJavaBlank(file) && !isValidSkillFilePath(file)) {
            return json(400, { error: 'invalid_file_path', message: '无效的技能文件路径' });
          }
          const found = await this.skillContentOf(header, name);
          if (found == null) return json(404, { error: 'not_found', message: `技能 '${name}' 在用户 ${header} 与包内均不存在` });
          const row = await this.userSkillStore.findRow(header, name);
          return json(200, {
            userId: header, name, file: file == null || isJavaBlank(file) ? 'SKILL.md' : file,
            content: found.content, source: found.source,
            hasUserOverride: row != null && row.deleted === 0,
            version: row != null && row.deleted === 0 ? Number(row.version) : null,
            hasPackageBaseline: this.readSkillContent(header, name).pkg != null,
          });
        }
        // PUT /skills/users/{name} —— 写主文件（upsert；action created/updated）
        if (segments.length === 2 && method === 'PUT') {
          const body = await readJson(req, 2 * 1024 * 1024);
          const content = String(body.content ?? '');
          if (isJavaBlank(content)) return json(400, { error: 'empty_content', message: 'content is required' });
          if (Buffer.byteLength(content, 'utf8') > 1024 * 1024) {
            return json(413, { error: 'content_too_large', message: '文件内容超过 1MB 限制' });
          }
          const existed = await this.userSkillStore.findRow(header, name);
          await this.userSkillStore.writeSkill(header, name, content);
          // 沙箱档提示契约（X10）：管理面写入是 KV 权威写，容器内物化由下一 turn 注入完成
          return json(200, { userId: header, name, action: existed != null && existed.deleted === 0 ? 'updated' : 'created', version: Number(existed?.version ?? 0) + 1, message: '管理面写入栅栏：KV 权威写生效，容器内物化由下一 turn 注入完成' });
        }
        // DELETE /skills/users/{name} —— 删除（包内同名 → 墓碑回落；L4 独有 → 硬删）
        if (segments.length === 2 && method === 'DELETE') {
          const hasBaseline = this.readSkillContent(header, name).pkg != null;
          // X11：管理面 DELETE 恒置墓碑（L4 独有技能亦然；deleted=1 行从合并视图消失，
          // core SK「独有技能删除后不可见」语义不变）
          await this.userSkillStore.softDelete(header, name);
          // X11 契约：deletedFiles=主文件数（PUT 只写 SKILL.md；.deleted 标记不计入）；
          // 墓碑带 clearHint（包内回落澄清）与「不会被回写落库」提示（同会话同代容器不删）
          return json(200, {
            userId: header, name, deleted: true, hasPackageBaseline: hasBaseline,
            deletedFiles: 1,
            tombstone: { name, clearHint: 'sync-from-package: L4 已删，包内同名技能将回落生效' },
            message: '已删除并置墓碑；容器内既有副本不会被回写落库（同会话同代保持，跨代不再投影）',
          });
        }
      }
      // PUT /skills/{name}/toggle —— 包内开关翻转
      if (segments.length === 2 && segments[1] === 'toggle' && method === 'PUT') {
        return json(200, { name: segments[0], enabled: await this.skillStateStore.toggle(segments[0]) });
      }
      // GET /skills/{name}/content —— 读取技能 SKILL.md 内容
      if (segments.length === 2 && segments[1] === 'content' && method === 'GET') {
        const name = segments[0];
        if (!isDeletableSkillName(name)) return json(400, { error: 'invalid_name', message: '无效的 Skill 名称' });
        const skillsDir = this.skillsDirFor();
        const skillDir = this.resolveSkillDir(skillsDir, name);
        const mdPath = skillDir ? path.join(skillDir, 'SKILL.md') : null;
        if (!mdPath || !existsSync(mdPath)) {
          return json(404, { error: 'not_found', message: `Skill '${name}' not found` });
        }
        return json(200, { name, content: readFileSync(mdPath, 'utf8') });
      }
      // PUT /skills/{name}/content —— 更新本地/动态技能 SKILL.md 内容（只读包内技能拒绝 403）
      if (segments.length === 2 && segments[1] === 'content' && method === 'PUT') {
        const name = segments[0];
        if (!isDeletableSkillName(name)) return json(400, { error: 'invalid_name', message: '无效的 Skill 名称' });
        const skillsDir = this.skillsDirFor();
        if (this.isSkillsDirReadOnly(skillsDir)) {
          return json(403, { error: 'read_only', message: '当前技能目录为只读挂载，不支持修改系统技能' });
        }
        const meta = (this.ctx.oafLoader?.skills ?? []).find((s) => s?.name === name) ?? null;
        if (this.isReadOnlySkillMeta(meta)) {
          return json(403, { error: 'read_only', message: `Skill '${name}' is read-only and cannot be modified` });
        }
        const skillDir = this.resolveSkillDir(skillsDir, name);
        if (!skillDir) {
          return json(404, { error: 'not_found', message: `Skill '${name}' not found` });
        }
        const body = await readJson(req, 2 * 1024 * 1024);
        const content = String(body.content ?? '');
        if (isJavaBlank(content)) return json(400, { error: 'empty_content', message: 'content is required' });
        writeFileSync(path.join(skillDir, 'SKILL.md'), content, 'utf8');
        if (typeof this.ctx.oafLoader?.reload === 'function') {
          await this.ctx.oafLoader.reload().catch(() => {});
        }
        return json(200, { name, updated: true, message: '保存成功' });
      }
      // GET /skills/{name}/download —— 打包下载技能目录 zip
      if (segments.length === 2 && segments[1] === 'download' && method === 'GET') {
        const name = segments[0];
        if (!isDeletableSkillName(name)) return json(400, { error: 'invalid_name', message: '无效的 Skill 名称' });
        const skillsDir = this.skillsDirFor();
        const skillDir = this.resolveSkillDir(skillsDir, name);
        if (!skillDir) {
          return json(404, { error: 'not_found', message: `Skill '${name}' not found` });
        }
        const entries = this.collectSkillZipEntries(skillDir, sanitizeEntryBase(name));
        const zipBuf = buildZip(entries);
        const zipName = `${sanitizeEntryBase(name)}.zip`;
        res.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Disposition': `attachment; filename="${zipName}"; filename*=UTF-8''${javaUrlEncode(`${name}.zip`)}`,
          'Content-Length': zipBuf.length,
          'X-Content-Type-Options': 'nosniff',
        });
        return res.end(req.method === 'HEAD' ? undefined : zipBuf);
      }
      // DELETE /skills/{name} —— 删除动态技能目录（只读包内技能拒绝 403）
      if (segments.length === 1 && method === 'DELETE') {
        const name = segments[0];
        if (!isDeletableSkillName(name)) return json(400, { error: 'invalid_name', message: '无效的 Skill 名称' });
        const skillsDir = this.skillsDirFor();
        if (this.isSkillsDirReadOnly(skillsDir)) {
          return json(403, { error: 'read_only', message: '当前技能目录为只读挂载，不支持删除系统技能' });
        }
        const meta = (this.ctx.oafLoader?.skills ?? []).find((s) => s?.name === name) ?? null;
        if (this.isReadOnlySkillMeta(meta)) {
          return json(403, { error: 'read_only', message: `Skill '${name}' is read-only and cannot be deleted` });
        }
        const skillDir = this.resolveSkillDir(skillsDir, name);
        if (!skillDir) {
          return json(404, { error: 'not_found', message: `Skill '${name}' not found` });
        }
        rmSync(skillDir, { recursive: true, force: true });
        if (typeof this.ctx.oafLoader?.reload === 'function') {
          await this.ctx.oafLoader.reload().catch(() => {});
        }
        return json(200, { name, deleted: true, message: '删除成功' });
      }
      return sendNotFound(res, reqPath);
    } catch (err) {
      return sendHttpError(res, err);
    }
  }

  // ── Debug Console / Monitor / Debug AG-UI 入口与静态资源（AF DebugController / MonitorPageController / DebugAguiController）──

  /** GET /{mount}（无尾斜杠）→ 302 到带外部前缀的 /{mount}/；前缀经 safeLocationPrefix 校验防开放重定向。 */
  handleStaticRedirect(req, res, mountPath) {
    const prefix = safeLocationPrefix(req.headers);
    const location = prefix ? `${prefix}${mountPath}/` : `${mountPath}/`;
    res.writeHead(302, { Location: location });
    res.end();
  }

  /** GET /{mount}/ 与 /{mount}/*：托管对应静态资源目录，拒绝路径穿越与目录列举。 */
  handleStaticAsset(req, res, mountPath, staticRoot) {
    const pathname = requestPath(req);
    const slashMount = `${mountPath}/`;
    const rawRel = pathname === slashMount ? 'index.html'
      : (pathname.startsWith(slashMount) ? pathname.slice(slashMount.length) : '');
    if (!rawRel) return sendNotFound(res, pathname);
    let rel;
    try {
      rel = decodeURIComponent(rawRel);
    } catch {
      return sendNotFound(res, pathname);
    }
    if (!rel || rel.startsWith('/') || rel.includes('\\') || rel.includes('\0')
      || rel.split('/').some((seg) => seg === '..')) {
      return sendNotFound(res, pathname);
    }
    const target = path.resolve(staticRoot, rel);
    if (target !== staticRoot && !target.startsWith(`${staticRoot}${path.sep}`)) {
      return sendNotFound(res, pathname);
    }
    let st;
    try {
      st = statSync(target);
    } catch {
      return sendNotFound(res, pathname);
    }
    if (!st.isFile()) return sendNotFound(res, pathname);
    const body = readFileSync(target);
    const ext = path.extname(target).toLowerCase();
    const contentType = DEBUG_STATIC_MIME.get(ext) ?? 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': body.length,
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  // ── DebugApiController 调试数据面 ──

  static maskSecret(secret) {
    const s = secret == null ? '' : String(secret);
    if (!s.trim()) return '(未配置)';
    if (s.length <= 8) return '****';
    return `${s.slice(0, 4)}****${s.slice(-4)}`;
  }

  /** GET /debug/config/env：运行环境配置（敏感值脱敏）。 */
  handleDebugConfigEnv(_req, res) {
    const numEnv = (val, def) => (val != null && String(val).trim() !== '' ? Number(val) : def);
    return sendJson(res, 200, {
      llm: {
        api_key: OafServerService.maskSecret(process.env.LLM_API_KEY),
        model_id: process.env.LLM_MODEL_ID ?? this.config.systemModel ?? '',
        base_url: process.env.LLM_BASE_URL ?? '',
        provider: process.env.LLM_PROVIDER ?? 'openai',
        temperature: numEnv(process.env.LLM_TEMPERATURE, 0.3),
        max_tokens: numEnv(process.env.LLM_MAX_TOKENS, 16384),
        timeout: numEnv(process.env.LLM_TIMEOUT, 120),
        structured_output_mode: resolveStructuredOutputMode(process.env.LLM_STRUCTURED_OUTPUT_MODE),
        fallback_model_id: process.env.LLM_FALLBACK_MODEL_ID ?? '',
      },
      server: {
        host: process.env.SERVER_HOST ?? '0.0.0.0',
        port: numEnv(process.env.SERVER_PORT, 8100),
      },
      checkpoint: {
        jdbc_url: process.env.CHECKPOINT_JDBC_URL ?? '',
        username: process.env.CHECKPOINT_USERNAME ?? '',
        password: OafServerService.maskSecret(process.env.CHECKPOINT_PASSWORD),
        table_prefix: process.env.AGENT_DB_TABLE_PREFIX || process.env.CHECKPOINT_TABLE_PREFIX || '',
      },
      config_dir: this.ctx?.oafLoader?.configDir || this.ctx?.oafLoader?.config?.configDir || process.env.AGENT_CONFIG_DIR || '/config',
      storage_dir: process.env.FILE_STORAGE_LOCAL_DIR || process.env.OAF_FILES_DIR || '/data/files',
      openViking: {
        provider: this.openVikingConfig?.provider ?? 'local',
        enabled: Boolean(this.openVikingClient?.isEnabled?.()),
      },
      fileStorageType: this.fileS3Config?.type ?? 'local',
      skillStorageType: this.skillS3Config?.type ?? 'local',
    });
  }

  /** 构建完整技能视图对象数组（与 /debug/config/oaf 及前端 skills.js 契约对齐）。 */
  buildSkillsView(disabledSet = null) {
    const fm = this.ctx?.oafLoader?.frontmatter ?? {};
    const disabled = disabledSet instanceof Set ? disabledSet : new Set();
    const rawSkills = Array.isArray(this.ctx?.oafLoader?.skills)
      ? this.ctx.oafLoader.skills
      : (Array.isArray(fm.skills) ? fm.skills : []);
    return rawSkills
      .map((s) => {
        if (typeof s === 'string') {
          const name = s.trim();
          if (!name) return null;
          return {
            name,
            description: '',
            displayName: '',
            version: '',
            source: 'local',
            required: false,
            dynamic: false,
            declaredButMissing: false,
            enabled: !disabled.has(name),
          };
        }
        const name = String(s?.name ?? '').trim();
        if (!name) return null;
        const source = s?.source ? String(s.source) : (s?.dynamic ? 'local-dynamic' : 'local');
        const dynamic = source === 'local-dynamic' || Boolean(s?.dynamic);
        return {
          name,
          description: String(s?.description ?? ''),
          displayName: String(s?.displayName ?? ''),
          version: String(s?.version ?? ''),
          source,
          required: Boolean(s?.required ?? false),
          dynamic,
          declaredButMissing: Boolean(s?.declaredButMissing ?? false),
          enabled: s?.enabled === false ? false : !disabled.has(name),
        };
      })
      .filter(Boolean);
  }

  /** GET /debug/config/oaf：OAF 配置（AGENTS.md frontmatter + 动态技能目录）。 */
  handleDebugConfigOaf(_req, res) {
    const fm = this.ctx?.oafLoader?.frontmatter ?? {};
    const mcpServers = (this.ctx?.oafLoader?.mcpServers ?? fm.mcpServers ?? []).map((m) => ({
      vendor: m?.vendor ?? '',
      server: m?.server ?? '',
      version: m?.version ?? '',
      required: Boolean(m?.required),
    }));
    const rawSubAgents = fm.agents ?? fm.subAgents ?? [];
    const subAgents = (Array.isArray(rawSubAgents) ? rawSubAgents : []).map((a) => ({
      agent: a?.agent ?? a?.name ?? '',
      role: a?.role ?? a?.description ?? '',
      required: Boolean(a?.required),
      delegations: Array.isArray(a?.delegations) ? a.delegations : [],
    }));
    const model = fm.model
      ? (typeof fm.model === 'string'
        ? { provider: '', name: fm.model }
        : { provider: fm.model.provider ?? '', name: fm.model.name ?? '' })
      : null;
    const rc = fm.runtimeConfig ?? fm.config ?? null;
    const runtimeConfig = rc ? {
      temperature: rc.temperature ?? null,
      maxTokens: rc.maxTokens ?? rc.max_tokens ?? null,
      requireConfirmation: Boolean(rc.requireConfirmation ?? rc.require_confirmation ?? false),
    } : null;
    const send = (disabled) => sendJson(res, 200, {
      name: fm.name ?? this.config.name ?? this.config.agentName ?? '',
      vendorKey: fm.vendorKey ?? '',
      agentKey: fm.agentKey ?? '',
      version: fm.version ?? this.config.version ?? '1.0.0',
      slug: fm.slug ?? this.ctx?.oafLoader?.slug ?? this.config.slug ?? '',
      description: fm.description ?? this.config.description ?? '',
      author: fm.author ?? '',
      license: fm.license ?? '',
      tags: Array.isArray(fm.tags) ? fm.tags : [],
      tools: Array.isArray(fm.tools) ? fm.tools : [],
      deniedTools: Array.isArray(fm.deniedTools) ? fm.deniedTools : [],
      skills: this.buildSkillsView(disabled),
      mcpServers,
      subAgents,
      model,
      runtimeConfig,
    });
    if (this.skillStateStore) {
      return this.skillStateStore.disabledSet().catch(() => new Set()).then(send);
    }
    return send(new Set());
  }

  /** GET /debug/database/status：数据库连接状态 + 核心表行数统计 + 连接池状态。 */
  async handleDebugDatabaseStatus(_req, res) {
    if (!this.pool) {
      return sendJson(res, 200, { connected: false, error: 'Database pool not initialized' });
    }
    try {
      const tables = {};
      for (const tbl of ['agent_state', 'agent_fs', 'file_asset']) {
        try {
          const [rows] = await this.pool.query(`SELECT COUNT(*) AS cnt FROM ${tbl}`);
          tables[tbl] = { rows: Number(rows?.[0]?.cnt ?? 0) };
        } catch (err) {
          tables[tbl] = { error: err?.message ?? String(err) };
        }
      }
      const rawUrl = process.env.CHECKPOINT_JDBC_URL ?? '';
      const maskedUrl = rawUrl.replace(/(password=)[^&]*/gi, '$1****');
      const poolInfo = this.pool.pool;
      const connectionPool = poolInfo ? {
        active: (poolInfo._allConnections?.length ?? 0) - (poolInfo._freeConnections?.length ?? 0),
        idle: poolInfo._freeConnections?.length ?? 0,
        total: poolInfo._allConnections?.length ?? 0,
        max: poolInfo.config?.connectionLimit ?? -1,
      } : { type: 'mysql2' };
      return sendJson(res, 200, {
        connected: true,
        database: 'MySQL',
        url: maskedUrl,
        tables,
        connection_pool: connectionPool,
      });
    } catch (err) {
      return sendJson(res, 200, { connected: false, error: err?.message ?? String(err) });
    }
  }

  /** GET /debug/memory：从 agent_fs 读取 MEMORY.md 与 memory/ 文件，按用户分组。 */
  async handleDebugMemory(_req, res) {
    const users = {};
    if (!this.pool) return sendJson(res, 200, { users });
    try {
      const [rows] = await this.pool.query(
        `SELECT namespace_path, item_key, value_json, updated_at FROM agent_fs
         WHERE item_key = '/MEMORY.md' OR item_key = 'MEMORY.md'
            OR item_key LIKE 'memory/%' OR item_key LIKE '/memory/%'
         ORDER BY namespace_path, item_key`,
      );
      for (const row of rows ?? []) {
        const ns = String(row.namespace_path ?? '');
        const itemKey = String(row.item_key ?? '');
        const parts = ns.split('\x1f').filter(Boolean);
        const userKey = parts[0] || ns || 'default';
        if (!users[userKey]) {
          users[userKey] = { namespace: ns, files: [] };
        }
        let content = '';
        try {
          const parsed = typeof row.value_json === 'string' ? JSON.parse(row.value_json) : row.value_json;
          content = typeof parsed?.content === 'string' ? parsed.content : '';
        } catch {
          content = '';
        }
        const updatedMs = Number(row.updated_at ?? 0);
        users[userKey].files.push({
          path: itemKey,
          size: content.length,
          content,
          updated_at: updatedMs > 0 ? new Date(updatedMs).toISOString() : '',
        });
        if (itemKey === '/MEMORY.md' || itemKey === 'MEMORY.md') {
          users[userKey].memory_md = content;
        }
      }
      return sendJson(res, 200, { users });
    } catch (err) {
      return sendJson(res, 200, { users, error: err?.message ?? String(err) });
    }
  }

  /** GET /debug/sandbox：沙箱配置回显。 */
  handleDebugSandbox(_req, res) {
    const numEnv = (val, def) => (val != null && String(val).trim() !== '' ? Number(val) : def);
    const enabled = this.isSandboxEnabled();
    return sendJson(res, 200, {
      enabled,
      image: process.env.SANDBOX_IMAGE || process.env.OPENSANDBOX_IMAGE || OPEN_SANDBOX_IMAGE_DEFAULT,
      timeout_minutes: numEnv(process.env.SANDBOX_TIMEOUT_MINUTES, 30),
      memory_mb: numEnv(process.env.SANDBOX_MEMORY_MB, 1024),
      cpu_count: numEnv(process.env.SANDBOX_CPU_COUNT, 1),
      server_url: process.env.OPENSANDBOX_SERVER_URL ?? '',
      api_key_configured: Boolean(String(process.env.OPENSANDBOX_API_KEY ?? '').trim()),
    });
  }

  /** GET /debug/workspace：本地工作目录文件列表（深度 6 / 最多 500 项，跳过符号链接与 .skills-cache）。 */
  handleDebugWorkspace(_req, res) {
    const baseDir = process.env.AGENT_WORKSPACE_DIR
      || process.env.WORKSPACE_BASE_DIR
      || this.ctx?.oafLoader?.configDir
      || this.ctx?.oafLoader?.config?.configDir
      || process.cwd();
    const wsRoot = path.join(baseDir, '.agentscope', 'workspace');
    const sandboxMode = this.isSandboxEnabled();
    if (!existsSync(wsRoot)) {
      return sendJson(res, 200, {
        exists: false,
        path: wsRoot,
        files: [],
        truncated: false,
        sandbox_mode: sandboxMode,
      });
    }
    const maxFiles = 500;
    const maxDepth = 6;
    const files = [];
    let truncated = false;
    const walk = (dir, depth) => {
      if (depth > maxDepth || truncated) return;
      let entries;
      try {
        entries = readdirSync(dir);
      } catch {
        return;
      }
      for (const name of entries) {
        if (truncated) return;
        const full = path.join(dir, name);
        let st;
        try {
          st = lstatSync(full);
        } catch {
          continue;
        }
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          if (name === '.skills-cache') continue;
          walk(full, depth + 1);
        } else if (st.isFile()) {
          if (files.length >= maxFiles) {
            truncated = true;
            return;
          }
          files.push({
            path: path.relative(wsRoot, full).split(path.sep).join('/'),
            size: st.size,
            modified: st.mtime.toISOString(),
          });
        }
      }
    };
    walk(wsRoot, 0);
    return sendJson(res, 200, {
      exists: true,
      path: wsRoot,
      files,
      truncated,
      sandbox_mode: sandboxMode,
    });
  }

  /** GET /debug/logs：系统日志接口（level/limit 约束与 AF 一致）。 */
  handleDebugLogs(req, res) {
    const q = new URL(req.url, 'http://x').searchParams;
    const level = q.get('level') || 'all';
    const rawLimit = Number(q.get('limit') ?? 100);
    const max = Math.min(Math.max(Number.isFinite(rawLimit) ? Math.trunc(rawLimit) : 100, 1), 500);
    const logs = (this.recentLogs ?? [])
      .filter((entry) => level === 'all' || String(entry?.level ?? '').toLowerCase() === level.toLowerCase())
      .slice(-max);
    return sendJson(res, 200, { logs, level, total: logs.length });
  }

  // ── 运营监控（AF DebugApiController：GET /debug/monitor/*）──

  /** 五个监控端点。范围参数 userId / from / to 原样透传（空串 = 不限）；SQL 异常由服务层回 fail-soft 响应体。 */
  async handleDebugMonitor(req, res) {
    const path = requestPath(req);
    const name = path.startsWith('/debug/api/monitor/') ? path.slice('/debug/api/monitor/'.length)
      : path.startsWith('/debug/monitor/') ? path.slice('/debug/monitor/'.length)
      : (path.startsWith('/debug/') ? path.slice('/debug/'.length) : '');
    // 未映射的子路径：无 handler → 404（请求不进控制器）
    if (!DEBUG_MONITOR_ENDPOINTS.has(name)) return sendNotFound(res, path);
    const q = new URL(req.url, 'http://x').searchParams;
    // 方法不支持 / 参数类型不匹配：AF 无专门的 @ExceptionHandler → 兜底 500 internal_error
    if (req.method !== 'GET') throw internalError();
    const param = (key) => (q.has(key) ? q.get(key) : null);
    const scope = { userId: param('userId'), from: param('from'), to: param('to') };
    switch (name) {
      case 'guard':
        return sendJson(res, 200, await this.monitor.guard({
          from: param('from'),
          to: param('to'),
          model: param('model'),
          mode: param('mode'),
          verdict: param('verdict'),
          sessionId: param('sessionId'),
          userId: param('userId'),
          beforeId: queryLong(q, 'beforeId'),
          limit: queryInteger(q, 'limit', 50),
          includeSummary: queryBool(q, 'includeSummary', true),
          includeRequest: queryBool(q, 'includeRequest', false),
        }));
      case 'user-skills': {
        const index = await this.userSkillStore.index();
        return sendJson(res, 200, {
          count: index.length,
          users: index.map(({ userId, names }) => ({ userId, skillCount: names.length, updatedAt: '' })),
        });
      }
      case 'overview':
        return sendJson(res, 200, await this.monitor.overview(scope));
      case 'tools':
        return sendJson(res, 200, await this.monitor.tools(scope, queryInteger(q, 'limit', 50)));
      case 'sessions':
        return sendJson(res, 200, await this.monitor.sessions(scope, {
          keyword: param('keyword'),
          onlyProblem: queryBool(q, 'onlyProblem', false),
          limit: queryInt(q, 'limit', 100),
          offset: queryInt(q, 'offset', 0),
        }));
      case 'messages':
        return sendJson(res, 200, await this.monitor.messages(scope, {
          keyword: param('keyword'),
          limit: queryInt(q, 'limit', 100),
          offset: queryInt(q, 'offset', 0),
        }));
      default: {
        // qa-export：原始字节 + 自定义响应头（BOM + CSV），不走 JSON
        const out = await this.monitor.qaExport(scope, { keyword: param('keyword') });
        res.writeHead(out.status, out.headers);
        return res.end(out.body);
      }
    }
  }

  // ── 元数据（AF InfoController / HealthController / AgentCardController）──

  /** Agent Protocol（远程子 agent 服务端）状态词表——/metadata 与 agent-card 同源。 */
  agentProtocolStatus() {
    return buildAgentProtocolStatus(this.protocolConfig);
  }

  /** endpoints 广告词表：经代理访问（有外部前缀）时逐项加前缀，直连时保持根路径。 */
  endpointsMap(prefix) {
    const paths = {
      agent_card: '/.well-known/agent-card.json',
      jsonrpc: '/',
      threads: '/threads',
      health: '/health',
      debug: '/debug',
      metadata: '/metadata',
    };
    if (prefix == null) return paths;
    return Object.fromEntries(Object.entries(paths).map(([key, path]) => [key, prefix + path]));
  }

  /** A2A 通道 HITL 限制声明（AF AgentCardNotes.A2A_CHANNEL_LIMITATION），拼在卡片描述之后。 */
  static A2A_CHANNEL_LIMITATION = '【A2A 通道限制】message/send 不支持需人工确认（ask）的变更类工具'
    + '（publish_service/update_service_env/republish_service/unpublish_service/delete_service）：'
    + '调用会挂起且无法经 A2A 批准，同会话后续请求也会失败。'
    + '变更类操作请使用平台 HTTP 链路：POST /threads/chat + POST /threads/{sessionId}/confirm-stream。';

  handleHealth(req, res) {
    const loader = this.ctx.oafLoader;
    sendJson(res, 200, {
      status: 'healthy',
      agent: this.loaderAgentName(),
      version: loader?.frontmatter?.version || this.config.version,
      slug: loader?.slug || this.config.slug,
      engine: this.config.engine,
      llm_configured: Boolean(process.env.LLM_API_KEY && process.env.LLM_MODEL_ID && process.env.LLM_BASE_URL),
      tenant_prefix: loader?.slug || this.config.slug,
    });
  }

  handleRoot(req, res) {
    const loader = this.ctx.oafLoader;
    const headers = req.headers;
    const prefix = forwardedPrefix(headers);
    const body = {
      agent: this.loaderAgentName(),
      slug: loader?.slug || this.config.slug,
      version: loader?.frontmatter?.version || this.config.version,
      description: loader?.frontmatter?.description || this.config.description,
      protocols: {
        a2a: '1.0.0',
        a2ui: 'v0.8',
        oaf: 'v0.8.0',
        agent_protocol: this.agentProtocolStatus(),
      },
      oaf: {
        tools: loader?.frontmatter?.tools ?? [],
        skills: (loader?.frontmatter?.skills ?? []).length,
        mcp: loader?.mcpServers?.length ?? 0,
        sub_agents: (loader?.frontmatter?.agents ?? loader?.frontmatter?.subAgents ?? []).length,
      },
      endpoints: this.endpointsMap(prefix),
    };
    // additive 字段：仅经代理访问时存在，直连响应体逐字节不变
    if (prefix != null) body.base_url = externalBase(headers);
    body.engine = this.config.engine;
    sendJson(res, 200, body);
  }

  handleMetadata(req, res) {
    const loader = this.ctx.oafLoader;
    const headers = req.headers;
    const includeDetails = new URL(req.url, 'http://x').searchParams.get('includeDetails') === 'true';
    const body = {
      name: this.loaderAgentName(),
      slug: loader?.slug || this.config.slug,
      version: loader?.frontmatter?.version || this.config.version,
      description: loader?.frontmatter?.description || this.config.description,
      skills: (loader?.frontmatter?.skills ?? []).map((skill) => ({
        name: skill?.name,
        description: skill?.description ?? '',
      })),
      mcp: this.mcpSummaries(),
      protocols: { a2a: '1.0.0', a2ui: 'v0.8', oaf: 'v0.8.0' },
      agent_protocol: this.agentProtocolStatus(),
      a2a_job: this.a2aJobService ? this.a2aJobService.metadataStatus() : { enabled: false },
    };
    if (includeDetails) {
      const fm = loader?.frontmatter ?? {};
      body.tools = fm.tools ?? [];
      body.subAgents = fm.agents ?? fm.subAgents ?? [];
      body.model = typeof fm.model === 'string'
        ? { provider: '', name: fm.model, embedding: '' }
        : (fm.model && typeof fm.model === 'object'
          ? { provider: fm.model.provider ?? 'openai', name: fm.model.name ?? '', embedding: fm.model.embedding ?? '' }
          : { provider: 'openai', name: '', embedding: '' });
      body.endpoints = this.endpointsMap(forwardedPrefix(headers));
      const base = externalBase(headers);
      if (base != null) body.base_url = base;
    }
    sendJson(res, 200, body);
  }

  /** GET/POST /admin/reload（AF AdminReloadController 1:1）。 */
  async handleAdminReload(req, res) {
    const loader = this.ctx.oafLoader;
    if (req.method === 'GET' || req.method === 'HEAD') {
      return sendJson(res, 200, formatReloadStatus(loader?.registeredServerStatus?.() ?? []));
    }
    const parsed = parseReloadRequest(req.url);
    if (!parsed.ok) {
      return sendJson(res, parsed.status, parsed.body);
    }
    const { scope, server } = parsed;
    try {
      let result;
      if (scope === 'mcp') {
        result = server ? await loader.reloadMcpServer(server) : await loader.reloadMcpAll();
      } else if (scope === 'agent') {
        result = await loader.reloadAgent();
      } else {
        result = await loader.reloadDebounced();
      }
      if (result.agentRebuilt && this.ctx.oafTools) {
        this.ctx.oafTools.memoryAgentName = this.loaderAgentName();
      }
      return sendJson(res, 200, formatReloadResult(result));
    } catch (err) {
      console.error(`[Reload] failed (scope=${scope}, server=${server ?? ''}):`, err?.message ?? err);
      return sendJson(res, 500, {
        scope,
        error: err?.message || err?.name || String(err),
        note: 'old configuration remains active',
      });
    }
  }

  /** GET /system-prompt（AF InfoController）：system_prompt = 包提示词 + MCP 概览段；base_prompt = 包提示词。 */
  handleSystemPrompt(req, res) {
    const loader = this.ctx.oafLoader;
    const base = loader?.promptText ?? '';
    sendJson(res, 200, { system_prompt: `${base}${mcpServersSection(this.mcpOverview())}`, base_prompt: base });
  }

  /** MCP 概览的输入：包清单声明序（缺省回落到目录序）× ActiveMCP.json 里启用的 selectedTools。 */
  mcpOverview() {
    const loader = this.ctx.oafLoader;
    if (!loader) return [];
    const declared = loader.declaredMcpServers();
    const order = declared.length > 0 ? declared.map((ms) => ms.server) : [...(loader.mcpMeta?.keys() ?? [])];
    return order.map((server) => {
      const active = loader.mcpMeta?.get(server)?.activeMcp;
      return { server, enabledTools: active ? [...active].filter(([, enabled]) => enabled).map(([name]) => name) : [] };
    });
  }

  handleAgentCard(req, res) {
    const loader = this.ctx.oafLoader;
    const headers = req.headers;
    const description = loader?.frontmatter?.description || this.config.description;
    const skills = (loader?.skills ?? []).map((skill) => ({
      id: skill.name,
      name: skill.name,
      description: skill.description,
      inputModes: ['text'],
      outputModes: ['text', 'text/plain'],
    }));
    // 对外可达地址：经代理（带 X-Forwarded-Prefix）时填外部基址；直连保持空串
    const base = externalBase(headers);
    sendJson(res, 200, {
      name: this.loaderAgentName(),
      description: description
        ? `${description} ${OafServerService.A2A_CHANNEL_LIMITATION}`
        : OafServerService.A2A_CHANNEL_LIMITATION,
      url: base == null ? '' : `${base}/`,
      version: loader?.frontmatter?.version || this.config.version,
      provider: { organization: loader?.frontmatter?.vendorKey ?? 'agentmanager' },
      capabilities: { streaming: true, pushNotifications: false, stateTransitionHistory: true },
      defaultInputModes: ['text', 'text/plain'],
      defaultOutputModes: ['text', 'text/plain', 'a2ui/v0.8'],
      skills: skills.length > 0 ? skills : [{
        id: 'default',
        name: 'General',
        description,
        tags: loader?.frontmatter?.tags ?? [],
        inputModes: ['text'],
        outputModes: ['text', 'text/plain', 'a2ui/v0.8'],
      }],
      extensions: [{
        params: {
          acceptsInlineCatalogs: true,
          supportedCatalogIds: ['https://a2ui.org/specification/v0_8/standard_catalog_definition.json'],
        },
        uri: 'https://a2ui.org/a2a-extension/a2ui/v0.8',
      }],
      agent_protocol: this.agentProtocolStatus(),
      securitySchemes: { bearer: { scheme: 'bearer', description: 'Bearer token authentication' } },
    });
  }

  /** 注册表里的工具名（工具服务未就绪时为空）。 */
  registryToolNames() {
    try {
      const list = typeof this.ctx.tools.getAll === 'function' ? this.ctx.tools.getAll() : this.ctx.tools.schemas?.();
      return (list ?? []).map((s) => s.name);
    } catch {
      return [];
    }
  }

  /** MCP server 摘要（AF McpManager.getMcpSummaries；/mcp 与 /metadata 共用）。 */
  mcpSummaries() {
    const registryNames = this.registryToolNames();
    const out = [];
    for (const [serverName, meta] of this.ctx.oafLoader?.mcpMeta ?? []) {
      const toolCount = registryNames.filter((n) => n.startsWith(`mcp__${serverName}__`)).length;
      out.push({
        server: serverName,
        vendor: meta.vendor,
        connection_type: String(meta.connectionType).toLowerCase(),
        url: meta.url,
        tool_count: toolCount,
        has_ui: Object.keys(meta.uiMap).length > 0,
      });
    }
    return out;
  }

  handleTools(req, res) {
    const url = new URL(req.url, 'http://x');
    const includeInternal = url.searchParams.get('includeInternal') === 'true';
    // ?tools= 白名单预览（裸名 / 全名），与 chat/A2A 的 tools 字段同一套归一
    const toolsParam = url.searchParams.get('tools');
    const denied = this.effectiveDeniedTools();
    const registryNames = this.registryToolNames().filter((n) => !this.isToolDenied(n, denied));
    const schemas = new Map();
    try {
      const list = typeof this.ctx.tools.getAll === 'function' ? this.ctx.tools.getAll() : this.ctx.tools.schemas?.();
      for (const schema of list ?? []) schemas.set(schema.name, schema);
    } catch { /* 注册表不可用时描述留空 */ }
    const whitelist = toolsParam == null || toolsParam.trim() === '' ? null
      : resolveToolWhitelist(toolsParam.split(',').map((t) => t.trim()).filter(Boolean), registryNames.filter(isBusinessTool));
    const body = buildToolsView({
      registryNames,
      mcpServers: [...(this.ctx.oafLoader?.mcpMeta?.values() ?? [])],
      mcpSchemaOf: (name) => schemas.get(name) ?? {},
      internalTools: AF_CUSTOM_TOOL_NAMES.filter((n) => registryNames.includes(n)),
      sdkVisible: (name) => registryNames.includes(name) && (this.memoryEnabled() || !name.startsWith('memory_')),
      includeInternal,
      whitelist,
    });
    if (this.dynamicConnectors) {
      const dynTools = this.dynamicConnectors.getDynamicTools();
      if (dynTools.length > 0 && Array.isArray(body?.tools)) {
        for (const t of dynTools) {
          if (this.isToolDenied(t.fullName ?? t.name, denied)) continue;
          body.tools.push({
            name: t.name,
            fullName: t.fullName,
            server: t.server,
            category: 'mcp',
            sessionControllable: !t.appOnly,
            description: t.description ?? '',
            ...(t.uiResourceUri ? { uiResourceUri: t.uiResourceUri } : {}),
            ...(t.appOnly ? { appOnly: true } : {}),
            ...(t.directReturn ? { directReturn: true } : {}),
          });
        }
      }
    }
    sendJson(res, 200, body);
  }

  /** /threads 与 /threads/{sid}[/<action>] 的分发（AF ThreadController / SessionStreamController / ConfirmController）。 */
  async handleThreads(req, res) {
    const query = new URL(req.url, 'http://x').searchParams;
    const sub = requestPath(req).replace(/^\/threads\/?/, '');
    const [sidRaw, action, ...rest] = sub.split('/');
    const path = requestPath(req);
    // GET /threads：网关 Header 优先 > 请求参数（空白头回落参数）；两者都没有 = 全量
    if (!sidRaw) {
      // 尾随斜杠（/threads/）Spring 6 不再匹配 → 404
      if (path !== '/threads') return sendNotFound(res, path.replace(/^\/+|\/+$/g, ''));
      if (req.method !== 'GET' && req.method !== 'HEAD') throw internalError();
      const header = headerUserId(req);
      const rawUserId = isJavaBlank(header) ? query.get('userId') : header;
      const userId = isJavaBlank(rawUserId) ? '' : normalizeRequester(rawUserId);
      return sendJson(res, 200, await this.store.listSessions(userId));
    }
    const sessionId = pathSessionId(sidRaw);
    const method = req.method === 'HEAD' ? 'GET' : req.method;
    // 映射存在但方法不支持 → 500 internal_error（AF 无专门处理）；未映射的子路径 → 404
    const segments = action === undefined ? [] : [action, ...rest];
    const route = THREAD_ROUTES.find(([shape]) => shape.length === segments.length
      && shape.every((seg, i) => (seg === KEY ? segments[i] !== '' : seg === segments[i])));
    if (route == null) return sendNotFound(res, path);
    const handler = route[1][method];
    if (!handler) throw internalError();
    return this[handler](req, res, sessionId, ...(segments.length === 2 ? [decodeURIComponent(segments[1])] : []));
  }

  /** chat 入口的前置拒绝：HTTP 200 + text/event-stream，流内只有一帧 error（AF errorSSE）。 */
  chatError(res, sessionId, message) {
    const writer = SseWriter.open(res, 0);
    writer.control(controlFrames.error(message, sessionId));
    writer.end();
  }

  /** POST /threads/chat —— 单次流 SSE（AF ChatStreamController.chat）。 */
  async handleChat(req, res) {
    let body;
    try {
      body = await readJson(req);
    } catch (err) {
      return sendHttpError(res, err);
    }
    // sessionId 在请求体中，可选：不传则自动生成 UUID。生成提前到入口校验之前——前置 error 帧也带 session_id
    const isNewSession = isJavaBlank(body.sessionId);
    const sessionId = pathSessionId(isNewSession ? randomUUID() : String(body.sessionId));

    const message = typeof body.message === 'string' ? body.message : '';
    const fileIds = Array.isArray(body.fileIds) ? body.fileIds : [];
    // 预置轮（AF presetTurn）：question + answer 原样写入会话，不触达真实模型；与 message / fileIds / outputSchema 互斥
    const presetTurn = body.presetTurn != null && typeof body.presetTurn === 'object' ? body.presetTurn : null;
    if (presetTurn) {
      if (isJavaBlank(presetTurn.question) || isJavaBlank(presetTurn.answer)) {
        return this.chatError(res, sessionId, 'preset_turn_invalid: presetTurn.question and presetTurn.answer are required');
      }
      if (!isJavaBlank(message) || fileIds.length > 0 || body.outputSchema != null) {
        return this.chatError(res, sessionId, 'preset_turn_conflict: presetTurn cannot be combined with message, fileIds, or outputSchema');
      }
    }
    if (body.outputSchema != null) {
      const schemaError = validateOutputSchema(body.outputSchema);
      if (schemaError != null) {
        return this.chatError(res, sessionId, schemaError);
      }
    }
    const outputSchema = body.outputSchema ?? null;
    let text = presetTurn ? String(presetTurn.question) : message;
    if (isJavaBlank(text) && fileIds.length === 0) {
      return this.chatError(res, sessionId, 'message or fileIds is required');
    }
    // 每轮动态 systemPrompt（AF ChatStreamController + TurnSystemPromptMiddleware）
    const spVerdict = resolveTurnSystemPrompt(body.systemPrompt, { enabled: this.config.turnSystemPromptEnabled });
    if (spVerdict.ignored) {
      console.warn(`[chat] ignoring body.systemPrompt because AGENT_TURN_SYSTEM_PROMPT_ENABLED=false (sid=${sessionId})`);
    }
    if (!spVerdict.ok) {
      return this.chatError(res, sessionId, spVerdict.error);
    }
    const effectiveSystemPrompt = presetTurn ? null : spVerdict.value;
    // /Skill 引用注入（AF SkillInjectionService.injectSkillReferences：白名单 = 本轮 skills）
    if (!presetTurn) {
      try {
        const userIdForSkills = headerUserId(req) ?? (body.userId != null ? String(body.userId) : null);
        text = await this.injectTurnSkills(text, { userId: userIdForSkills, skills: body.skills ?? null });
      } catch (err) {
        console.warn('[oaf-server] skill inject failed (skip):', err?.message ?? err);
      }
    }

    // 网关 Header 优先 > 请求体 userId > 默认 debug-user
    const rawUserId = headerUserId(req) ?? (isJavaBlank(body.userId) ? null : String(body.userId));
    const userId = normalizeRequester(rawUserId);
    console.info(`[chat] start: sessionId=${sessionId}, userId=${userId}, isNew=${isNewSession}, messageLen=${message.length}, fileCount=${fileIds.length}`);

    // 会话模型切换：未知/禁用模型 → 拒绝（不改变会话既有绑定）
    if (body.model != null) {
      const reject = this.modelCatalog ? await this.modelCatalog.validateSelectable(String(body.model).trim()) : null;
      if (reject != null) return this.chatError(res, sessionId, `${reject}: ${String(body.model).trim()}`);
    }

    // 归属校验（issue #158 防夺主）：已存在的会话只允许归属用户继续对话；无映射行（新会话/存量）放行。
    // chat 的请求者 = 上面解析出的 userId（头 > 请求体）——请求体 userId 在本端点同样构成归属主张
    if (!isNewSession && !(await ownedBy(this.ownerStore, sessionId, userId))) {
      console.info(`[chat] reject foreign session: sessionId=${sessionId}, userId=${userId}`);
      return this.chatError(res, sessionId, `thread_not_found: session '${sessionId}' not found`);
    }

    // 跨协议隔离（AF V29 ProtocolMismatchException → HTTP 409）
    if (!isNewSession && this.store?.findProtocolBySession) {
      const existingProto = await this.store.findProtocolBySession(sessionId);
      if (existingProto === PROTOCOL_AGUI) {
        return sendJson(res, 409, protocolMismatchPayload(sessionId, PROTOCOL_AGUI));
      }
    }

    // 动态连接器校验与解析（AF 45c94697）
    let activeConnectorMaterials = [];
    if (body.connectors != null) {
      try {
        const specs = validateConnectorSpecs(body.connectors);
        if (specs && specs.length > 0) {
          const svc = this.dynamicConnectors ?? new DynamicConnectorService(parseDynamicConnectorConfig());
          activeConnectorMaterials = await svc.resolve(specs);
        }
      } catch (err) {
        const msg = err instanceof ConnectorError ? err.errorMessage : (err?.message ?? String(err));
        return this.chatError(res, sessionId, msg);
      }
    }

    // 记录会话-用户映射
    await this.store.upsertSessionUser(sessionId, userId, PROTOCOL_NATIVE);
    // 会话模型切换：首条消息或后续消息携带 model 时同步落库（'' / 'system' 清空绑定回落系统模型）
    if (body.model != null) {
      const modelId = String(body.model).trim();
      const appliedModel = ['', 'system'].includes(modelId) ? '' : modelId;
      await this.store.upsertModel(sessionId, appliedModel);
    }
    // 会话标题：首条用户消息后异步调标题模型（已有标题 / 正在生成时内部跳过，失败回退首条消息截断）
    void this.generateTitle(sessionId, text, userId).catch((err) => console.warn('[title] task failed:', err?.message ?? err));

    // 沙箱绑定预检（§4.3）：配额满 → 409 user_quota_exhausted（SSE 协商前裸 JSON；Accept 头不改变 409 形态）
    if (!presetTurn && this.sandboxWorld) {
      try {
        await this.sandboxAcquire(sessionId, userId);
      } catch (err) {
        if (err?.code === 'user_quota_exhausted') {
          console.info(`[chat] sandbox quota exhausted (userId=${userId}): quota=${err.quota}`);
          return sendJson(res, 409, { code: 'user_quota_exhausted', quota: err.quota, bindings: err.bindings });
        }
        console.warn(`[chat] sandbox acquire failed, fail-open (sid=${sessionId}): ${err?.message ?? err}`);
      }
    }

    const writer = SseWriter.open(res, this.heartbeatMs);
    const rt = this.runtimeOf(sessionId);
    req.on('close', () => {
      writer.detach();
      rt.writers.delete(writer);
    });
    // 新会话的首帧 session_created：在订阅线程同步写出，不受后续排队影响
    if (isNewSession) writer.control(controlFrames.sessionCreated(sessionId));

    // 对外前缀（subpath-routing-design §3.1）：入口解析一次，随行到 file_ready 的合成点
    const externalPrefix = forwardedPrefix(req.headers);
    void this.startTurn({
      sessionId, userId, text, fileIds, writer, externalPrefix,
      sandboxPrechecked: !presetTurn && this.sandboxWorld != null,
      tools: body.tools ?? null,
      skills: body.skills ?? null,
      systemPrompt: effectiveSystemPrompt,
      outputSchema,
      preset: presetTurn,
      forwardHeaders: captureChatHeaders(req.headers, this.ctx.oafLoader?.forwardHeaderNames?.() ?? new Set()),
    });
  }

  /** fileIds → 工作区物化（AF UploadWorkspaceInjector 语义的本地档）。 */
  async materializeFiles(sessionId, userId, fileIds, workspaceDir) {
    if (!fileIds?.length) return { injected: [], imageContent: [] };
    const { copyFileSync, mkdirSync, readFileSync } = await import('node:fs');
    const path = await import('node:path');
    const injected = [];
    const imageContent = [];
    const destDir = path.join(workspaceDir, 'uploads');
    mkdirSync(destDir, { recursive: true });
    const root = resolveFileStorageDir();
    for (const fileId of fileIds) {
      const [rows] = await this.pool.query('SELECT file_name, mime_type, storage_type, storage_key FROM file_asset WHERE id = ?', [String(fileId)]);
      const row = rows[0];
      if (!row || (row.storage_type !== 'local' && row.storage_type !== 's3')) continue;
      let bytes;
      if (row.storage_type === 's3') {
        if (!this.fileS3Client) continue;
        const obj = await this.fileS3Client.getObject(row.storage_key).catch(() => null);
        if (!obj) continue;
        bytes = obj.buffer;
      } else {
        bytes = readFileSync(path.join(root, row.storage_key));
      }
      if (/^image\//.test(row.mime_type)) {
        // F2：图片走 attachment 管线（ImageBlock → 请求投影 image_url/data URL）
        try {
          const refs = await admitEncodedImages(this.ctx.attachments, [{
            data: bytes.toString('base64'), mediaType: row.mime_type, name: row.file_name,
          }]);
          for (const ref of refs) imageContent.push({ type: 'image', attachment: ref });
          continue;
        } catch (err) {
          console.error('[oaf-server] 图片 admission 失败，回落文本注入:', err?.message ?? err);
        }
      }
      // 同名唯一化（X17 / AF UploadWorkspaceInjector）：撞名落 `stem_N.ext`，两份内容互不覆盖
      const { existsSync } = await import('node:fs');
      let destName = row.file_name;
      if (existsSync(path.join(destDir, destName))) {
        const ext = path.extname(destName);
        const stem = destName.slice(0, destName.length - ext.length);
        let n = 1;
        while (existsSync(path.join(destDir, `${stem}_${n}${ext}`))) n += 1;
        destName = `${stem}_${n}${ext}`;
      }
      if (row.storage_type === 's3') {
        writeFileSync(path.join(destDir, destName), bytes);
      } else {
        copyFileSync(path.join(root, row.storage_key), path.join(destDir, destName));
      }
      injected.push(`uploads/${destName}`);
    }
    return { injected, imageContent };
  }

  /** GET /threads/{sid}/subscribe —— 重连续传（AF SessionEventTailer.tail：回放 + 游标追赶 + 终态收流）。 */
  async handleSubscribe(req, res, sessionId) {
    // 归属校验（issue #158）：非归属 404（错误先于任何 SSE 帧写出；AF 走 ResponseStatusException → request_rejected）
    if (!(await this.ownedBy(sessionId, req))) {
      throw requestRejected(404, `Session '${sessionId}' not found`);
    }
    const query = new URL(req.url, 'http://x').searchParams;
    const afterSeqRaw = query.get('afterSeq');
    const afterSeq = afterSeqRaw == null ? 0 : Number(afterSeqRaw);
    if (!Number.isInteger(afterSeq)) throw badRequest(`afterSeq 参数不合法: ${afterSeqRaw}`);
    const replyId = query.get('replyId');
    const ac = new AbortController();
    req.on('close', () => ac.abort());
    const reason = await tailStream({
      store: this.eventStore,
      leaseHeld: (sid) => this.lease.isHeld(sid),
      probe: (sid) => this.probe(sid),
      findIntent: (sid) => this.intent.find(sid),
      openWriter: () => SseWriter.open(res, this.heartbeatMs),
      signal: ac.signal,
      sessionId,
      replyId,
      afterSeq,
      heartbeatMs: this.heartbeatMs,
    });
    this.trace('subscribe', sessionId, `closed reason=${reason} afterSeq=${afterSeq}`);
  }

  /** POST /agui/runs —— AG-UI 协议运行与 HITL resume 入口（AF AguiRunController.runs）。 */
  async handleAguiRuns(req, res) {
    let body;
    try {
      body = await readJson(req);
    } catch (err) {
      return sendHttpError(res, err);
    }
    const isNewSession = isJavaBlank(body.threadId);
    const threadId = pathSessionId(isNewSession ? randomUUID() : String(body.threadId));
    const runId = pathSessionId(isJavaBlank(body.runId) ? randomUUID() : String(body.runId));
    const userId = normalizeRequester(headerUserId(req));

    const sendAguiError = (message) => {
      const w = SseWriter.open(res, 0);
      w.control(runErrorFrame(threadId, runId, message));
      w.end();
    };

    if (!isNewSession && !(await ownedBy(this.ownerStore, threadId, userId))) {
      console.info(`[agui] reject foreign session: threadId=${threadId}, userId=${userId}`);
      return sendAguiError(`thread_not_found: session '${threadId}' not found`);
    }

    // 跨协议隔离（AF V29 ProtocolMismatchException → HTTP 409）
    if (!isNewSession && this.store?.findProtocolBySession) {
      const existingProto = await this.store.findProtocolBySession(threadId);
      if (existingProto === PROTOCOL_NATIVE) {
        return sendJson(res, 409, protocolMismatchPayload(threadId, PROTOCOL_NATIVE));
      }
    }

    const forwardHeaders = captureChatHeaders(req.headers, this.ctx.oafLoader?.forwardHeaderNames?.() ?? new Set());

    if (Array.isArray(body.resume) && body.resume.length > 0) {
      let results;
      try {
        results = translateResumes(body.resume);
      } catch (err) {
        return sendAguiError(`invalid_resume: ${err?.message ?? err}`);
      }
      const verdict = await this.consumeConfirm(threadId, results);
      if (verdict.error) {
        return sendAguiError(verdict.error === 'confirm_already_consumed'
          ? `confirm_already_consumed: session '${threadId}' 的确认上下文已被消费`
          : OafServerService.CONFIRM_CONTEXT_EXPIRED);
      }
      const rt = this.runtimeOf(threadId);
      if (!rt.asking) {
        return sendAguiError(OafServerService.CONFIRM_CONTEXT_EXPIRED);
      }
      const writer = SseWriter.open(res, this.heartbeatMs);
      writer.aguiRenderer = createAguiTailRenderer(threadId, runId);
      req.on('close', () => {
        writer.detach();
        rt.writers.delete(writer);
      });
      await this.resumeTurn(rt, verdict.decision, writer, {
        runId,
        aguiCodec: createAguiCodec(threadId, runId),
      });
      return;
    }

    const fileIds = resolveForwardedList(body.forwardedProps, 'fileIds', body.fileIds) ?? [];
    const model = resolveForwardedString(body.forwardedProps, 'model', body.model);
    const skills = resolveForwardedList(body.forwardedProps, 'skills', body.skills);
    const tools = resolveAguiTools(body.forwardedProps, body.tools);
    const rawSystemPrompt = resolveForwardedString(body.forwardedProps, 'systemPrompt', body.systemPrompt);
    const spVerdict = resolveTurnSystemPrompt(rawSystemPrompt, { enabled: this.config?.turnSystemPromptEnabled ?? false });
    if (spVerdict.ignored) {
      console.warn(`[agui] ignoring systemPrompt because AGENT_TURN_SYSTEM_PROMPT_ENABLED=false (threadId=${threadId})`);
    }
    if (!spVerdict.ok) {
      return sendAguiError(spVerdict.error);
    }
    const rawConnectors = body.forwardedProps?.connectors ?? body.connectors ?? null;
    if (rawConnectors != null) {
      try {
        const specs = validateConnectorSpecs(rawConnectors);
        if (specs && specs.length > 0) {
          const svc = this.dynamicConnectors ?? new DynamicConnectorService(parseDynamicConnectorConfig());
          await svc.resolve(specs);
        }
      } catch (err) {
        const msg = err instanceof ConnectorError ? err.errorMessage : (err?.message ?? String(err));
        return sendAguiError(msg);
      }
    }

    let text = extractLatestUserText(body.messages) ?? '';
    if (isJavaBlank(text) && fileIds.length === 0) {
      return sendAguiError('invalid_input_error: no user message');
    }
    if (this.store?.upsertSessionUser) {
      await this.store.upsertSessionUser(threadId, userId, PROTOCOL_AGUI);
    }

    if (model != null) {
      const requestedModel = model.trim();
      if (!isSystemSelection(requestedModel)) {
        const reject = this.modelCatalog ? await this.modelCatalog.validateSelectable(requestedModel) : null;
        if (reject != null) return sendAguiError(`${reject}: ${requestedModel}`);
      }
    }

    // /Skill 引用注入（与 /threads/chat 同口径：白名单 = 本轮 skills）
    try {
      text = await this.injectTurnSkills(text, { userId, skills });
    } catch (err) {
      console.warn('[agui] skill inject failed (skip):', err?.message ?? err);
    }

    await this.store.upsertSessionUser(threadId, userId);
    if (model != null) {
      const requestedModel = model.trim();
      await this.store.upsertModel(threadId, isSystemSelection(requestedModel) ? '' : requestedModel);
    }
    if (!isJavaBlank(text)) {
      void this.generateTitle(threadId, text, userId).catch((err) => console.warn('[title] task failed:', err?.message ?? err));
    }

    if (this.sandboxWorld) {
      try {
        await this.sandboxAcquire(threadId, userId);
      } catch (err) {
        if (err?.code === 'user_quota_exhausted') {
          return sendAguiError(JSON.stringify({ type: 'error', code: 'user_quota_exhausted', quota: err.quota, bindings: err.bindings }));
        }
        console.warn(`[agui] sandbox acquire failed, fail-open (sid=${threadId}): ${err?.message ?? err}`);
      }
    }

    const writer = SseWriter.open(res, this.heartbeatMs);
    writer.aguiRenderer = createAguiTailRenderer(threadId, runId);
    const rt = this.runtimeOf(threadId);
    req.on('close', () => {
      writer.detach();
      rt.writers.delete(writer);
    });

    const externalPrefix = forwardedPrefix(req.headers);
    void this.startTurn({
      sessionId: threadId,
      userId,
      text,
      fileIds,
      writer,
      externalPrefix,
      sandboxPrechecked: this.sandboxWorld != null,
      tools,
      skills,
      systemPrompt: spVerdict.value,
      forwardHeaders,
      runId,
      aguiCodec: createAguiCodec(threadId, runId),
    });
  }

  /** GET /agui/threads/{threadId}/events?afterSeq=&runId= —— AG-UI 断连续传（AF AguiRunController.events）。 */
  async handleAguiThreads(req, res) {
    const pathname = requestPath(req);
    const m = /^\/agui\/threads\/([^/]+)\/events$/.exec(pathname);
    if (!m) return sendNotFound(res, pathname);
    const threadId = pathSessionId(decodeURIComponent(m[1]));
    if (!(await this.ownedBy(threadId, req))) {
      throw requestRejected(404, `Session '${threadId}' not found`);
    }
    const query = new URL(req.url, 'http://x').searchParams;
    const afterSeqRaw = query.get('afterSeq');
    const afterSeq = afterSeqRaw == null ? 0 : Number(afterSeqRaw);
    if (!Number.isInteger(afterSeq)) throw badRequest(`afterSeq 参数不合法: ${afterSeqRaw}`);
    const runIdRaw = query.get('runId');
    const runId = isJavaBlank(runIdRaw) ? null : pathSessionId(runIdRaw);
    const ac = new AbortController();
    req.on('close', () => ac.abort());
    const reason = await tailStream({
      store: this.eventStore,
      leaseHeld: (sid) => this.lease.isHeld(sid),
      probe: (sid) => this.probe(sid),
      findIntent: (sid) => this.intent.find(sid),
      openWriter: () => SseWriter.open(res, this.heartbeatMs),
      signal: ac.signal,
      sessionId: threadId,
      replyId: runId,
      afterSeq,
      heartbeatMs: this.heartbeatMs,
      renderer: createAguiTailRenderer(threadId, runId ?? ''),
    });
    this.trace('agui-events', threadId, `closed reason=${reason} afterSeq=${afterSeq}`);
  }

  /** GET /threads/{sid}/status —— turn 状态（刷新恢复用；AF SessionStreamController.status 六态）。 */
  async handleStatus(req, res, sessionId) {
    if (!(await this.ownedBy(sessionId, req))) throw threadNotFound(sessionId);
    const pendingConfirm = await this.pendingConfirmOf(sessionId).catch(() => null);
    // 排队中的 turn 尚未产生任何事件：意图行把本轮 turn id 提前暴露出来，刷新后才能按它续传
    const intent = await this.intent.find(sessionId);
    // 必须用 strict 版：读不到时 503，而不是一个 latest_event_seq: 0 的成功响应
    //（前端会拿它把游标重置为 0，Redis 一恢复就是整场会话重放）
    let latestEvent;
    try {
      latestEvent = await this.eventStore.findLatestStrict(sessionId);
    } catch (err) {
      console.warn(`status: session_event store unavailable for ${sessionId}: ${err?.message ?? err}`);
      return sendJson(res, 503, {
        error: 'event_store_unavailable',
        message: 'Session event store is temporarily unavailable',
      });
    }
    const leaseHeld = await this.lease.isHeld(sessionId);
    const { state, replyId, error } = deriveStatus({ pendingConfirm, intent, latestEvent, leaseHeld });

    let stopping = false;
    if (state === 'working') {
      const stopReplyId = replyId !== '' ? await this.stops.find(sessionId, replyId) : null;
      if (stopReplyId != null) {
        const activeEventReplyId = leaseHeld && latestEvent != null && !isTerminalType(latestEvent.type)
          && latestEvent.replyId != null
          ? latestEvent.replyId
          : '';
        stopping = (replyId !== '' && replyId === stopReplyId)
          || (activeEventReplyId !== '' && activeEventReplyId === stopReplyId);
      }
    }
    sendJson(res, 200, {
      session_id: sessionId,
      state,
      stopping,
      latest_event_seq: latestEvent != null ? latestEvent.seq : 0,
      reply_id: replyId,
      pending_confirm: pendingConfirm != null ? pendingConfirm : '',
      error,
    });
  }

  /** POST /threads/{sid}/stop —— 协作式中断当前 turn（AF TurnStopService.request 的裁决序）。 */
  async handleStop(req, res, sessionId) {
    if (!(await this.ownedBy(sessionId, req))) throw threadNotFound(sessionId);
    // 停止能力未装配（fail-closed：不谎称已停止）
    if (!this.config.turnStopEnabled) {
      return sendJson(res, 503, {
        error: 'turn_stop_unavailable',
        message: 'Turn stop is not enabled on this deployment',
      });
    }
    // ① HITL 挂起：不是运行中的 turn（拒绝确认走 confirm 通道）
    if ((await this.pendingConfirmOf(sessionId).catch(() => null)) != null) {
      return sendJson(res, 409, {
        error: 'turn_waiting_confirm',
        message: 'Session is waiting for tool approval; deny the pending confirmation instead of stopping',
      });
    }
    let target = null;
    // AF isHeldStrict：跨副本语义 = turn_lease 表的有效行（expires_at > NOW）
    if (await this.lease.isHeld(sessionId)) {
      // ② 执行中：用最新非终态事件的 replyId 定位本轮 turn
      const latest = await this.eventStore.findLatestStrict(sessionId).catch(() => null);
      if (latest != null && !isTerminalType(latest.type) && latest.replyId) target = latest.replyId;
      // ③ 租约在但事件还没产出：意图行在租约到手后保留到终态，正是为此窗口兜底
      if (target == null) {
        const intent = await this.intent.find(sessionId);
        if (intent != null && !intent.failed && intent.replyId) target = intent.replyId;
      }
      if (target == null) {
        return sendJson(res, 409, {
          error: 'turn_not_ready',
          message: 'Turn is starting but has not produced any event yet; retry shortly',
          retryable: true,
        });
      }
    } else {
      // ④ 无租约：排队 turn 还没有 session_event，用意图行 replyId
      const intent = await this.intent.find(sessionId);
      if (intent != null && !intent.failed && intent.replyId) target = intent.replyId;
      if (target == null) {
        return sendJson(res, 404, {
          error: 'nothing_to_stop',
          message: `Session '${sessionId}' has no running turn`,
        });
      }
    }
    await this.stops.request(sessionId, target, requesterOf(req));
    console.info(`[turn-stop] requested: sid=${sessionId}, rid=${target}`);
    sendJson(res, 202, { session_id: sessionId, reply_id: target, state: 'stopping' });
  }

  // ── 会话级上下文注入（AF SessionContextController；请求者只认 X-User-Id 头）──

  /** POST /threads/{sid}/context —— 注入 / 覆盖一条上下文；全新会话在此被认领进会话列表。 */
  async handleContextInject(req, res, sessionId) {
    let body;
    try {
      body = await readJson(req);
    } catch (err) {
      return sendHttpError(res, err);
    }
    const rawProtocol = body?.protocol == null || String(body.protocol).trim() === ''
      ? PROTOCOL_NATIVE
      : String(body.protocol).trim();
    if (rawProtocol !== PROTOCOL_NATIVE && rawProtocol !== PROTOCOL_AGUI) {
      return sendHttpError(res, badRequest('protocol 必须是 native 或 agui'));
    }
    const requester = normalizeRequester(headerUserId(req));
    // Jackson 的 record 反序列化：标量一律落成字符串（数字 key / content 也按字符串处理）
    const asText = (v) => (v == null || typeof v === 'object' ? v : String(v));
    const outcome = await this.contextStore.upsert(sessionId, requester, asText(body.key), asText(body.title), asText(body.content), rawProtocol);
    if (outcome.kind === 'entry_limit') {
      return sendJson(res, 413, {
        error: 'context_entry_limit_exceeded',
        message: `Session context entry limit exceeded: ${outcome.count} > ${outcome.maxEntries} entries`,
        count: outcome.count,
        maxEntries: outcome.maxEntries,
      });
    }
    if (outcome.kind === 'budget') {
      return sendJson(res, 413, {
        error: 'context_budget_exceeded',
        message: `Session context budget exceeded: ${outcome.totalChars} > ${outcome.maxTotalChars} chars`,
        contentChars: outcome.contentChars,
        totalChars: outcome.totalChars,
        maxTotalChars: outcome.maxTotalChars,
      });
    }
    if (outcome.kind !== 'accepted') return sendHttpError(res, threadNotFound(sessionId));
    sendJson(res, outcome.created ? 201 : 200, {
      sessionId,
      protocol: rawProtocol,
      key: outcome.key,
      title: outcome.title,
      contentChars: outcome.contentChars,
      totalChars: outcome.totalChars,
      maxTotalChars: outcome.maxTotalChars,
      created: outcome.created,
      effectiveFrom: 'next_turn',
    });
  }

  /** GET /threads/{sid}/context[?includeContent=true] —— 条目清单（缺省不带正文）。 */
  async handleContextList(req, res, sessionId) {
    if (!(await this.ownedBy(sessionId, req))) throw threadNotFound(sessionId);
    const includeContent = new URL(req.url, 'http://x').searchParams.get('includeContent') === 'true';
    const entries = await this.contextStore.findBySession(sessionId);
    sendJson(res, 200, {
      sessionId,
      totalChars: entries.reduce((sum, e) => sum + e.contentChars, 0),
      maxTotalChars: this.contextStore.maxTotalChars,
      entries: entries.map((e) => {
        const item = {
          key: e.key,
          title: e.title,
          contentChars: e.contentChars,
          createdAt: formatUtcDateTime(e.createdAt),
          updatedAt: formatUtcDateTime(e.updatedAt),
        };
        if (includeContent) item.content = e.content;
        return item;
      }),
    });
  }

  /** DELETE /threads/{sid}/context/{key} —— 移除一条上下文。 */
  async handleContextRemove(req, res, sessionId, keyRaw) {
    const requester = normalizeRequester(headerUserId(req));
    const key = String(keyRaw ?? '');
    const outcome = await this.contextStore.remove(sessionId, requester, key);
    if (outcome.kind === 'not_owned') return sendHttpError(res, threadNotFound(sessionId));
    if (outcome.kind === 'not_found') {
      return sendJson(res, 404, { error: 'context_not_found', message: `Context '${key}' not found in session '${sessionId}'` });
    }
    sendJson(res, 200, { sessionId, key, deleted: true });
  }

  /** history / 详情里的 context 段：带正文与字符数（AF ThreadController 的会话上下文平级返回）。 */
  async contextViewOf(sessionId) {
    const entries = await this.contextStore.findBySession(sessionId).catch(() => []);
    return entries.map((e) => ({
      key: e.key, title: e.title, content: e.content, content_chars: e.contentChars,
      created_at: formatUtcDateTime(e.createdAt), updated_at: formatUtcDateTime(e.updatedAt),
    }));
  }

  /**
   * 内部会话归档接口（AF SessionArchiveInternalController parity, commit efef00cf）：
   * - GET  /internal/sessions/{sessionKey}/messages?afterId=0&limit=200
   * - POST /internal/sessions/{sessionKey}/archive-ack  ({ ackedId })
   * - GET  /internal/sessions/{sessionKey}/exists
   * 均受 X-Buddy-Internal-Token（常时间比对 BUDDY_INTERNAL_TOKEN）保护。
   */
  verifyBuddyInternalToken(req) {
    const expected = String(process.env.BUDDY_INTERNAL_TOKEN ?? '').trim();
    const provided = String(req?.headers?.['x-buddy-internal-token'] ?? '').trim();
    if (!expected || !provided) return false;
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(provided, 'utf8');
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  async handleInternalSessions(req, res) {
    if (!this.verifyBuddyInternalToken(req)) {
      return sendJson(res, 401, { error: 'unauthorized', message: 'unauthorized' });
    }
    const sub = requestPath(req).replace(/^\/internal\/sessions\/?/, '');
    const parts = sub.split('/').filter(Boolean);
    if (parts.length !== 2) return sendNotFound(res, requestPath(req));
    const sessionKey = decodeURIComponent(parts[0]);
    const action = parts[1];
    const method = req.method === 'HEAD' ? 'GET' : req.method;

    if (action === 'messages' && method === 'GET') {
      const url = new URL(req.url, 'http://x');
      const afterId = Math.max(0, Number(url.searchParams.get('afterId') ?? 0) || 0);
      const rawLimit = Number(url.searchParams.get('limit') ?? 200) || 200;
      const limit = Math.max(1, Math.min(rawLimit, 500));
      const [rows] = await this.pool.query(
        `SELECT id, msg_id, kind, role, reply_id, trace_id, msg_json, created_at
         FROM session_message
         WHERE session_id = ? AND id > ?
         ORDER BY id ASC
         LIMIT ?`,
        [sessionKey, afterId, limit],
      );
      const items = [];
      for (const r of rows) {
        let parsed = null;
        if (r.msg_json != null && String(r.msg_json).trim() !== '') {
          try { parsed = JSON.parse(r.msg_json); } catch { parsed = r.msg_json; }
        }
        // 过滤合成续跑提示（AF a163ed65 synthetic continuation prompt filtering）
        if (parsed && typeof parsed === 'object' && parsed.metadata?._synthetic === true) continue;
        items.push({
          id: Number(r.id),
          msg_id: r.msg_id ?? null,
          kind: r.kind ?? null,
          role: r.role ?? null,
          reply_id: r.reply_id ?? null,
          trace_id: r.trace_id ?? null,
          msg_data: parsed,
          created_at: r.created_at ? (r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at)) : null,
        });
      }
      return sendJson(res, 200, items);
    }

    if (action === 'archive-ack' && method === 'POST') {
      let body;
      try {
        body = await readJson(req);
      } catch (err) {
        return sendHttpError(res, err);
      }
      const rawAck = body?.ackedId;
      if (rawAck == null || typeof rawAck !== 'number' || !Number.isFinite(rawAck) || rawAck < 0) {
        return sendHttpError(res, badRequest('ackedId is required'));
      }
      const safeAck = Math.floor(rawAck);
      await this.pool.query(
        `INSERT INTO session_archive_ack (session_id, ack_id, updated_at) VALUES (?, ?, NOW(3))
         ON DUPLICATE KEY UPDATE ack_id = GREATEST(ack_id, VALUES(ack_id)), updated_at = NOW(3)`,
        [sessionKey, safeAck],
      );
      const [rows] = await this.pool.query(
        'SELECT ack_id FROM session_archive_ack WHERE session_id = ? LIMIT 1',
        [sessionKey],
      );
      const ackedId = Number(rows?.[0]?.ack_id ?? safeAck);
      return sendJson(res, 200, { sessionId: sessionKey, ackedId });
    }

    if (action === 'exists' && method === 'GET') {
      const [uRows] = await this.pool.query(
        'SELECT user_id FROM session_user WHERE session_id = ? LIMIT 1',
        [sessionKey],
      );
      const userId = uRows?.[0]?.user_id ?? null;
      const sessionUserExists = userId != null && userId !== PLACEHOLDER_USER;
      let msgExists = false;
      if (!sessionUserExists) {
        const [mRows] = await this.pool.query(
          'SELECT 1 FROM session_message WHERE session_id = ? LIMIT 1',
          [sessionKey],
        );
        msgExists = mRows.length > 0;
      }
      return sendJson(res, 200, { sessionId: sessionKey, exists: sessionUserExists || msgExists });
    }

    return sendNotFound(res, requestPath(req));
  }

  /**
   * 交付文件版本化与去重（AF FileDeliveryService.resolveDelivery parity, commits ae745f06 / 0501e0d4）：
   * - external 资产重绑到最新 sessionId / replyId；
   * - 同 sessionId + workspacePath 生成资产：内容哈希一致则去重复用旧资产，否则 version+1 并标记旧资产 superseded_by。
   */
  async resolveFileDelivery(candidate, sessionId, replyId, { deleteDuplicateStorage = false } = {}) {
    if (!this.pool || !candidate) return candidate;
    if (candidate.storage_type === 'external' || candidate.storageType === 'external') {
      if (sessionId && String(sessionId).trim() !== '') {
        await this.pool.query(
          'UPDATE file_asset SET session_id = ?, reply_id = COALESCE(?, reply_id) WHERE id = ?',
          [sessionId, replyId ?? null, candidate.id],
        ).catch(() => {});
      }
      return candidate;
    }
    if (!sessionId || String(sessionId).trim() === '') return candidate;
    if (candidate.session_id === sessionId || candidate.sessionId === sessionId) {
      if (replyId) {
        await this.pool.query('UPDATE file_asset SET reply_id = ? WHERE id = ?', [replyId, candidate.id]).catch(() => {});
      }
      return candidate;
    }
    const wsPath = candidate.workspace_path ?? candidate.workspacePath ?? null;
    if (!wsPath) return candidate;
    const [prevRows] = await this.pool.query(
      `SELECT id, file_name, workspace_path, content_hash, version, mime_type, size, storage_type, storage_key
       FROM file_asset
       WHERE session_id = ? AND workspace_path = ? AND origin = 'generated' AND superseded_by IS NULL
       ORDER BY created_at DESC, version DESC LIMIT 1`,
      [sessionId, wsPath],
    );
    const prev = prevRows?.[0] ?? null;
    if (!prev || prev.id === candidate.id) {
      await this.pool.query(
        'UPDATE file_asset SET session_id = ?, reply_id = COALESCE(?, reply_id) WHERE id = ?',
        [sessionId, replyId ?? null, candidate.id],
      ).catch(() => {});
      return candidate;
    }
    const candHash = candidate.content_hash ?? candidate.contentHash ?? null;
    const prevHash = prev.content_hash ?? null;
    const sameContent = (candHash && prevHash && candHash === prevHash)
      || ((!candHash || !prevHash) && Number(prev.size) === Number(candidate.size));
    if (sameContent) {
      if (deleteDuplicateStorage) {
        await this.pool.query('DELETE FROM file_asset WHERE id = ?', [candidate.id]).catch(() => {});
      } else {
        await this.pool.query(
          'UPDATE file_asset SET superseded_by = ? WHERE id = ? AND superseded_by IS NULL',
          [prev.id, candidate.id],
        ).catch(() => {});
      }
      return prev;
    }
    const nextVersion = Math.max(1, Number(prev.version ?? 1)) + 1;
    await this.pool.query(
      'UPDATE file_asset SET session_id = ?, reply_id = COALESCE(?, reply_id), version = ? WHERE id = ?',
      [sessionId, replyId ?? null, nextVersion, candidate.id],
    ).catch(() => {});
    await this.pool.query(
      'UPDATE file_asset SET superseded_by = ? WHERE id = ? AND superseded_by IS NULL',
      [candidate.id, prev.id],
    ).catch(() => {});
    return { ...candidate, version: nextVersion };
  }

  /** GET /threads/{sid}/history —— 归档合并视图（默认）或仅当前节点 + 待确认卡片 + 产出文件。 */
  async handleHistory(req, res, sessionId) {
    if (!(await this.ownedBy(sessionId, req))) throw threadNotFound(sessionId);
    const q = new URL(req.url, 'http://x').searchParams;
    // 归档开启时返回压缩前的全量历史 + 压缩分隔条：includeArchived=false 退回仅当前节点的现状行为；
    // limit（默认 200，<= 0 不分页）+ beforeId 游标翻页
    const includeArchived = queryBool(q, 'includeArchived', true);
    const limit = queryInt(q, 'limit', DEFAULT_HISTORY_LIMIT);
    const beforeId = queryLong(q, 'beforeId');
    const [history, pendingConfirm, files] = await Promise.all([
      this.buildHistory(sessionId, { includeArchived, beforeId, limit }),
      this.pendingConfirmOf(sessionId).catch(() => null),
      this.filesOf(sessionId, { prefix: forwardedPrefix(req.headers) }).catch(() => []),
    ]);
    sendJson(res, 200, {
      session_id: sessionId,
      pendingConfirm: pendingConfirm ?? null,
      files,
      hasMore: history.hasMore,
      nextBeforeId: history.nextBeforeId,
      context: await this.contextViewOf(sessionId),
      messages: history.messages,
    });
  }

  /** GET /threads/{sid} —— 会话元信息 + 历史首页（固定合并视图，翻页走 /history 的 beforeId）。 */
  async handleThreadDetail(req, res, sessionId) {
    if (!(await this.ownedBy(sessionId, req))) throw threadNotFound(sessionId);
    // 元信息：updated_at 取状态轨（dsh 会话日志，AF agent_state）的最近写入时间；无记录或查询失败为空串
    const [row, stateTime, history, pendingConfirm, files] = await Promise.all([
      this.store.getSessionUser(sessionId).catch(() => undefined),
      this.store.latestStateTime(sessionId).catch((err) => {
        console.warn(`getThread meta failed for ${sessionId}: ${err?.message ?? err}`);
        return null;
      }),
      this.buildHistory(sessionId, { includeArchived: true, beforeId: null, limit: DEFAULT_HISTORY_LIMIT }),
      this.pendingConfirmOf(sessionId).catch(() => null),
      this.filesOf(sessionId, { prefix: forwardedPrefix(req.headers) }).catch(() => []),
    ]);
    sendJson(res, 200, {
      session_id: sessionId,
      user_id: row?.user_id ?? null,
      model: row?.model ?? '',
      updated_at: formatUtcDateTime(stateTime),
      pendingConfirm: pendingConfirm ?? null,
      files,
      hasMore: history.hasMore,
      nextBeforeId: history.nextBeforeId,
      context: await this.contextViewOf(sessionId),
      messages: history.messages,
    });
  }

  /** DELETE /threads/{sid} —— 级联清理（Redis 事件流按本实例前缀删，MySQL 行两实例共享）。 */
  async handleDeleteThread(req, res, sessionId) {
    if (!(await this.ownedBy(sessionId, req))) throw threadNotFound(sessionId);
    const rt = this.runtimes.get(sessionId);
    if (rt?.handle) await rt.handle.dispose().catch(() => {});
    for (const dispose of rt?.scopedToolDisposers ?? []) dispose();
    this.runtimes.delete(sessionId);
    let affected = await this.store.deleteSession(sessionId).catch((err) => {
      console.error('[oaf-server] deleteSession failed:', err);
      return 0;
    });
    // 会话消息轨（5 形谓词级联）
    affected += await this.archive.deleteBySession(sessionId);
    const eventKeys = await this.eventStore.deleteSession(sessionId);
    if (eventKeys >= 0) affected += eventKeys;
    affected += 1; // confirm_context 行（AF 同款近似计数）
    sendJson(res, 200, { session_id: sessionId, deleted: true, rows_affected: affected });
  }

  /** PATCH /threads/{sid} —— title（重命名）与 model（会话模型切换）。 */
  async handlePatchThread(req, res, sessionId) {
    if (!(await this.ownedBy(sessionId, req))) throw threadNotFound(sessionId);
    let body;
    try {
      body = await readJson(req);
    } catch (err) {
      return sendHttpError(res, err);
    }
    const rt = this.runtimes.get(sessionId);
    // 标题写入 session_user（AF updateRemark → upsertColumn：不截断；PATCH 先于首聊时补建占位行）
    if (body.title != null && !isJavaBlank(body.title)) {
      await this.store.upsertTitle(sessionId, String(body.title));
      if (rt) rt.manualTitle = true;
    }
    let appliedModel;
    if (body.model != null) {
      const modelId = String(body.model).trim();
      const reject = this.modelCatalog ? await this.modelCatalog.validateSelectable(modelId) : null;
      if (reject != null) return sendJson(res, 400, { error: reject, message: `${reject}: ${modelId}` });
      appliedModel = ['', 'system'].includes(modelId) ? '' : modelId;
      await this.store.upsertModel(sessionId, appliedModel);
    } else {
      appliedModel = (await this.store.getSessionUser(sessionId).catch(() => undefined))?.model;
    }
    sendJson(res, 200, {
      session_id: sessionId,
      title: body.title != null ? String(body.title) : '',
      model: appliedModel != null ? appliedModel : '',
    });
  }

  /** GET /threads/{sid}/llm-calls —— LLM 调用记录。 */
  async handleLlmCalls(req, res, sessionId) {
    if (!(await this.ownedBy(sessionId, req))) throw threadNotFound(sessionId);
    const [rows] = await this.pool.query(
      'SELECT call_id, model, request_json, response_json, created_ms FROM llm_call WHERE session_id = ? ORDER BY id ASC LIMIT 500',
      [sessionId],
    );
    sendJson(res, 200, {
      session_id: sessionId,
      calls: rows.map((r) => ({
        call_id: r.call_id,
        timestamp: Number(r.created_ms ?? 0),
        request: safeParse(r.request_json),
        response: safeParse(r.response_json),
      })),
    });
  }

  /** JSON 响应（Content-Type: application/json，AF 同款不带 charset）与请求体读取（迁自 http.js 的薄转发）。 */
  json(res, code, body) {
    sendJson(res, code, body);
  }

  readBody(req, limitBytes) {
    return readBody(req, limitBytes);
  }

  // ── HITL 确认双端点（AF ConfirmController）──

  /** 挂起不在本副本存活（实例重启后残留的 confirm_context 行）：无法恢复执行，按上下文失效处理。 */
  static CONFIRM_CONTEXT_EXPIRED = 'confirm_context_not_found: Session not found or confirm context expired';

  /** 远程确认判断与转发（confirmKey 以 remote: 开头或 remote_task 非空时经 RemoteConfirmBridge 续跑并更新登记）。 */
  async forwardRemoteConfirmIfNeeded(sessionId, body, verdict) {
    const confirmKey = String(body?.confirm_key ?? body?.confirmKey ?? verdict?.confirmKey ?? verdict?.row?.confirm_key ?? '');
    const rawRemoteTask = verdict?.remoteTask ?? body?.remote_task ?? body?.remoteTask ?? null;
    let remoteTask = null;
    if (rawRemoteTask != null && rawRemoteTask !== '') {
      if (typeof rawRemoteTask === 'object') {
        remoteTask = rawRemoteTask;
      } else {
        try { remoteTask = JSON.parse(String(rawRemoteTask)); } catch { remoteTask = { raw: String(rawRemoteTask) }; }
      }
    }
    const isRemote = confirmKey.startsWith('remote:') || remoteTask != null;
    if (!isRemote) return null;

    const taskId = String(
      remoteTask?.taskId
      ?? remoteTask?.task_id
      ?? (confirmKey.startsWith('remote:') ? confirmKey.slice('remote:'.length) : '')
      ?? '',
    ).trim();
    let endpoint = remoteTask?.endpoint ? String(remoteTask.endpoint).trim() : '';
    if (!endpoint && this.remoteTaskRegistry && taskId) {
      endpoint = (await this.remoteTaskRegistry.findEndpoint(sessionId, taskId).catch(() => null)) ?? '';
    }
    if (!this.remoteConfirmBridge) {
      throw new Error('remote_confirm_bridge_unavailable');
    }
    const result = await this.remoteConfirmBridge.resumeRemoteTask({
      endpoint,
      taskId,
      decision: verdict.decision,
      decisions: body?.results,
    });
    if (this.remoteTaskRegistry && taskId) {
      await this.remoteTaskRegistry.updateStatus(sessionId, taskId, STATUS_TERMINAL).catch(() => {});
    }
    return { taskId, endpoint, result };
  }

  /** POST /threads/{sid}/confirm —— 同步确认：等 turn 收敛，返回最终回复。 */
  async handleConfirmSync(req, res, sessionId) {
    if (this.pool && !(await this.ownedBy(sessionId, req))) throw threadNotFound(sessionId);
    if (this.store?.findProtocolBySession && (await this.store.findProtocolBySession(sessionId)) === PROTOCOL_AGUI) {
      return sendJson(res, 409, protocolMismatchPayload(sessionId, PROTOCOL_AGUI));
    }
    let body;
    try {
      body = await readJson(req);
    } catch (err) {
      return sendHttpError(res, err);
    }
    const reqConfirmKey = body.confirm_key ?? body.confirmKey ?? null;
    const verdict = await this.consumeConfirm(sessionId, body.results, { confirmKey: reqConfirmKey });
    if (verdict.error) return sendJson(res, verdict.status, { error: verdict.error });
    try {
      const forwarded = await this.forwardRemoteConfirmIfNeeded(sessionId, body, verdict);
      if (forwarded) {
        const respBody = forwarded.result?.body;
        const responseText = typeof respBody === 'string'
          ? respBody
          : (typeof respBody?.response === 'string' ? respBody.response : '');
        return sendJson(res, 200, {
          response: responseText,
          thread_id: sessionId,
          remote: true,
          task_id: forwarded.taskId,
          status: forwarded.result?.status ?? 200,
        });
      }
    } catch (err) {
      return sendJson(res, err?.status || 502, {
        error: 'remote_confirm_failed',
        message: err?.message ?? String(err),
      });
    }
    const rt = this.runtimeOf(sessionId);
    if (!rt.asking) {
      // 挂起不在本副本（多副本）：决策写 Redis 中继，执行副本轮询消费后本地恢复（AF 的
      // 确认上下文共享 + 恢复语义）；本响应轮询会话收敛后返回 200（R5 的跨副本赢家形态）
      await this.publishConfirmDecision(sessionId, verdict.decision);
      const converged = await this.waitForSessionConverged(sessionId);
      return sendJson(res, converged ? 200 : 200, {
        response: converged ? this.lastAssistantTextOf(sessionId) ?? '' : '', thread_id: sessionId,
      });
    }
    const token = await this.resumeTurn(rt, verdict.decision, null);
    if (!token) {
      return sendJson(res, 409, {
        error: 'conflict',
        message: `turn_in_progress: session '${sessionId}' has an active turn`,
      });
    }
    // 同步确认：等 turn 收敛，返回最终回复
    const deadline = Date.now() + 120_000;
    // 等到 endTurn 全部收尾（租约释放置 leaseToken=null），而非仅 turnOpen 翻转
    while ((rt.turnOpen || rt.leaseToken != null) && Date.now() < deadline) await sleep(300);
    sendJson(res, 200, { response: rt.lastAssistantText ?? '', thread_id: sessionId });
  }

  /** POST /threads/{sid}/confirm-stream —— 流式确认：恢复段的帧实时下发。 */
  async handleConfirmStream(req, res, sessionId) {
    if (this.pool && !(await this.ownedBy(sessionId, req))) {
      // 错误先于任何 SSE 帧写出（AF 走 ResponseStatusException → request_rejected）
      throw requestRejected(404, `Session '${sessionId}' not found`);
    }
    if (this.store?.findProtocolBySession && (await this.store.findProtocolBySession(sessionId)) === PROTOCOL_AGUI) {
      return sendJson(res, 409, protocolMismatchPayload(sessionId, PROTOCOL_AGUI));
    }
    let body;
    try {
      body = await readJson(req);
    } catch (err) {
      return sendHttpError(res, err);
    }
    const writer = SseWriter.open(res, this.heartbeatMs);
    const rt = this.runtimeOf(sessionId);
    req.on('close', () => {
      writer.detach();
      rt.writers.delete(writer);
    });
    const reqConfirmKey = body.confirm_key ?? body.confirmKey ?? null;
    const verdict = await this.consumeConfirm(sessionId, body.results, { confirmKey: reqConfirmKey });
    if (verdict.error) {
      writer.control(controlFrames.error(verdict.error === 'confirm_already_consumed'
        ? `confirm_already_consumed: session '${sessionId}' 的确认上下文已被消费`
        : OafServerService.CONFIRM_CONTEXT_EXPIRED));
      writer.end();
      return;
    }
    try {
      const forwarded = await this.forwardRemoteConfirmIfNeeded(sessionId, body, verdict);
      if (forwarded) {
        writer.control({
          type: 'USER_CONFIRM_RESULT',
          session_id: sessionId,
          confirmed: verdict.decision === 'approved',
          remote: true,
          task_id: forwarded.taskId,
        });
        writer.control(controlFrames.done());
        writer.end();
        return;
      }
    } catch (err) {
      writer.control(controlFrames.error(err?.message ?? String(err), sessionId));
      writer.end();
      return;
    }
    if (!rt.asking) {
      writer.control(controlFrames.error(OafServerService.CONFIRM_CONTEXT_EXPIRED));
      writer.end();
      return;
    }
    // 抢锁超时时 writer 已收流；恢复段的帧经 writer 实时下发，turn 终态统一收尾
    await this.resumeTurn(rt, verdict.decision, writer);
  }

  // ── 浏览器人工接管（Phase 3：/threads/{sid}/browser*）──

  async readOptionalJsonBody(req) {
    const raw = await readBody(req);
    const text = raw.toString('utf8').trim();
    if (!text) return {};
    return JSON.parse(text);
  }

  /** GET /threads/{sid}/browser */
  async handleBrowserStatus(req, res, sessionId) {
    if (!this.browserConfig?.enabled) return sendNotFound(res, requestPath(req));
    if (this.pool && !(await this.ownedBy(sessionId, req))) throw threadNotFound(sessionId);
    const status = this.browserManager.getStatus(sessionId);
    return sendJson(res, 200, status);
  }

  /** POST /threads/{sid}/browser/takeover */
  async handleBrowserTakeover(req, res, sessionId) {
    if (!this.browserConfig?.enabled) return sendNotFound(res, requestPath(req));
    if (this.pool && !(await this.ownedBy(sessionId, req))) throw threadNotFound(sessionId);
    let body;
    try {
      body = await this.readOptionalJsonBody(req);
    } catch {
      return sendJson(res, 400, { error: 'invalid_json', message: 'Request body must be valid JSON' });
    }
    const userId = headerUserId(req) ?? body.userId ?? body.user_id ?? this.runtimes?.get?.(sessionId)?.userId ?? 'human';
    const sandboxHost = body.sandboxHost ?? body.sandbox_host
      ?? this.sandboxWorld?.manager?.bindingOf?.(sessionId)?.host
      ?? null;
    const status = this.browserManager.takeover(sessionId, {
      userId,
      sandboxHost,
      sandboxId: body.sandboxId ?? body.sandbox_id ?? null,
      vncUrl: body.vncUrl ?? body.vnc_url ?? null,
      reason: body.reason ?? null,
      trigger: body.trigger ?? 'user',
    });
    return sendJson(res, 200, status);
  }

  /** POST /threads/{sid}/browser/release */
  async handleBrowserRelease(req, res, sessionId) {
    if (!this.browserConfig?.enabled) return sendNotFound(res, requestPath(req));
    if (this.pool && !(await this.ownedBy(sessionId, req))) throw threadNotFound(sessionId);
    let body;
    try {
      body = await this.readOptionalJsonBody(req);
    } catch {
      return sendJson(res, 400, { error: 'invalid_json', message: 'Request body must be valid JSON' });
    }
    const userId = headerUserId(req) ?? body.userId ?? body.user_id;
    const result = this.browserManager.release(sessionId, userId !== undefined ? { userId } : {});
    if (result.reason === 'not_owner') {
      return sendJson(res, 403, { error: 'browser_takeover_not_owner', ...result });
    }
    if (String(req.headers?.accept ?? '').includes('text/event-stream')) {
      const writer = SseWriter.open(res, 0);
      writer.control({
        type: 'browser_released',
        session_id: sessionId,
        released: result.released,
        status: result.status,
      });
      writer.control(controlFrames.done());
      writer.end();
      return;
    }
    return sendJson(res, 200, result);
  }

  /** POST /threads/{sid}/browser/vnc-ticket */
  async handleBrowserVncTicket(req, res, sessionId) {
    if (!this.browserConfig?.enabled) return sendNotFound(res, requestPath(req));
    if (this.pool && !(await this.ownedBy(sessionId, req))) throw threadNotFound(sessionId);
    let body;
    try {
      body = await this.readOptionalJsonBody(req);
    } catch {
      return sendJson(res, 400, { error: 'invalid_json', message: 'Request body must be valid JSON' });
    }
    const userId = headerUserId(req) ?? body.userId ?? body.user_id ?? this.runtimes?.get?.(sessionId)?.userId ?? null;
    const ticket = this.browserManager.createVncTicket(sessionId, { userId });
    return sendJson(res, 200, ticket);
  }

  // ── 文件（C12）──

  async handleFileUpload(req, res) {
    // FILE_UPLOAD_ENABLED=false（AF props.file().uploadEnabled）：上传整体关闭
    if (!fileFlagEnabled('FILE_UPLOAD_ENABLED')) return this.json(res, 403, { error: 'upload_disabled', message: 'file upload is disabled' });
    const ct = req.headers['content-type'] ?? '';
    if (!ct.includes('multipart/form-data')) {
      return this.json(res, 400, { error: 'no_file_uploaded' });
    }
    const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(ct);
    if (!m) return this.json(res, 400, { error: 'no_file_uploaded' });
    const boundary = Buffer.from(`--${m[1] ?? m[2]}`);
    const rawReqMaxMb = Number(process.env.FILE_UPLOAD_REQUEST_MAX_MB);
    const requestMaxMb = Number.isFinite(rawReqMaxMb) && rawReqMaxMb > 0 ? rawReqMaxMb : 420;
    const requestMaxBytes = Math.trunc(requestMaxMb * 1024 * 1024);
    let body;
    try {
      body = await this.readBody(req, requestMaxBytes);
    } catch (err) {
      if (err?.statusCode === 413) {
        return this.json(res, 413, fileTooLargeError(requestMaxMb, { isRequestLimit: true }));
      }
      throw err;
    }
    // Buffer 级 multipart 解析：文件名字段按 UTF-8 解码（中文 RFC5987 契约）、内容保持原始字节
    let fileName = '';
    let mime = '';
    let content = null;
    let userId = '';
    let sessionId = '';
    let pos = body.indexOf(boundary);
    while (pos >= 0) {
      const next = body.indexOf(boundary, pos + boundary.length);
      if (next < 0) break;
      const part = body.subarray(pos + boundary.length, next);
      const headerEnd = part.indexOf(Buffer.from('\r\n\r\n'));
      if (headerEnd >= 0) {
        const headers = part.subarray(0, headerEnd).toString('utf8');
        const data = part.subarray(headerEnd + 4, part.length - 2); // 去尾部 \r\n
        const nameMatch = /name="([^"]*)"/.exec(headers);
        const fileMatch = /filename="([^"]*)"/.exec(headers);
        const ctMatch = /Content-Type:\s*([^\r\n]+)/i.exec(headers);
        const field = nameMatch?.[1] ?? '';
        if (fileMatch) {
          fileName = fileMatch[1];
          mime = ctMatch?.[1]?.trim() ?? 'application/octet-stream';
          content = data;
        } else if (field === 'userId') {
          userId = data.toString('utf8');
        } else if (field === 'sessionId') {
          sessionId = data.toString('utf8');
        }
      }
      pos = next;
    }
    if (!fileName || !content) return this.json(res, 400, { error: 'no_file_uploaded' });
    try { fileName = decodeURIComponent(fileName); } catch { /* 原样 */ }
    const bad = validateUpload(fileName, mime, content.length);
    if (bad) {
      return this.json(res, bad.status, bad.message ? { error: bad.error, message: bad.message } : { error: bad.error });
    }
    // 上传侧归属校验（issue #411 / X21b）：他人 session 不可借 upload 挂文件（404 不泄露存在性）
    if (!isJavaBlank(sessionId) && !isJavaBlank(userId)) {
      const owner = await this.ownerStore.findUserIdBySession(sessionId);
      if (owner != null && owner !== userId) {
        return this.json(res, 404, { error: 'session_not_found' });
      }
    }
    // 身份口径：X-User-Id 头优先于表单 userId（X8 内容协商回归）
    const effectiveUser = headerUserId(req) ?? userId;
    // 沙箱挂账模型（X8）：上传先 status=pending（未注入），turn 注入后转正；per-user 限流
    const sandboxPending = this.sandboxWorld != null;
    if (sandboxPending) {
      const maxPending = Number(process.env.FILE_UPLOAD_MAX_PENDING ?? 20);
      const [pendingRows] = await this.pool.query(
        'SELECT COUNT(*) AS cnt FROM file_asset WHERE user_key = ? AND status = \'pending\'', [effectiveUser]);
      if (Number(pendingRows[0]?.cnt ?? 0) >= maxPending) {
        return this.json(res, 429, { error: 'too_many_pending_files' });
      }
    }
    const id = randomUUID();
    const storageKey = `${id}${fileName.replace(/[^\w.-]/g, '_')}`;
    let storageType = 'local';
    if (this.fileS3Config?.type === 's3' && this.fileS3Client) {
      await this.fileS3Client.putObject(storageKey, content, { contentType: mime || 'application/octet-stream' });
      storageType = 's3';
    } else {
      const root = resolveFileStorageDir();
      mkdirSync(root, { recursive: true });
      writeFileSync(path.join(root, storageKey), content);
    }
    await this.pool.query(
      `INSERT INTO file_asset (id, user_key, session_id, file_name, mime_type, size, storage_type, storage_key, origin, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'upload', ?)`,
      [id, effectiveUser, sessionId, fileName, mime, content.length, storageType, storageKey, sandboxPending ? 'pending' : 'injected'],
    );
    this.json(res, 200, { file_id: id, file_name: fileName, mime_type: mime, size: content.length });
  }

  /**
   * GET /files/{fileId}（AF FileController.download）：inline 参数按 Spring 绑定序解析（int + 默认 0，
   * 类型不匹配 500 internal_error）；控制器内异常同落统一信封（AF 下载端点无自有错误体，状态码一律空体）。
   */
  async handleFileDownload(req, res, overrideId) {
    const inline = queryInt(new URL(req.url, 'http://x').searchParams, 'inline', 0);
    try {
      return await this.downloadImpl(req, res, overrideId, inline);
    } catch (err) {
      console.error('[oaf-server] file download error:', err);
      if (res.headersSent) {
        res.destroy();
        return;
      }
      return sendHttpError(res, err);
    }
  }

  /**
   * 下载实现（AF FileController.download）：空体状态码——403（下载开关）/ 400（非严格 UUID）/
   * 404（未知）/ 502（存储缺对象、上游失败）/ 416（Range 越界）；`inline` 只认 1；
   * `Content-Disposition` 恒 `filename*=UTF-8''`（URLEncoder 同款，无 filename 回退参数）；
   * inline 预览可执行文档加 `Content-Security-Policy: sandbox`；单段 Range（206 / 416）。
   */
  async downloadImpl(req, res, overrideId, inline = 0) {
    const reqSubPath = req.url.split('?')[0].replace(/^\/files/, '');
    const segments = reqSubPath === '' || reqSubPath === '/' ? [] : reqSubPath.slice(1).split('/').map((seg) => decodeURIComponent(seg));
    // /{fileId} 只有一段；尾随斜杠 / 多余段（AF 无映射）→ 404
    if (segments.length !== 1 || segments[0] === '') return sendNotFound(res, requestPath(req));
    // 归一大小写（DB collation 不区分，AF 经 MySQL 同样命中大写形式）
    const fileId = segments[0].toLowerCase();
    if (!fileFlagEnabled('FILE_DOWNLOAD_ENABLED')) return this.empty(res, 403);
    // fileId 格式校验：UUID（防路径注入 / 遍历；不分大小写）
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(fileId)) return this.empty(res, 400);
    const [rows] = await this.pool.query(
      'SELECT id, file_name, mime_type, storage_type, storage_key, external_url, size FROM file_asset WHERE id = ?', [fileId]);
    const row = rows[0];
    if (!row) return this.empty(res, 404);
    if (row.storage_type === 'external') return this.proxyExternalDownload(req, res, row, inline);
    if (row.storage_type === 's3') {
      if (!this.fileS3Client) {
        console.warn(`download: S3 client not configured for file ${fileId}`);
        return this.empty(res, 502);
      }
      let obj;
      try {
        obj = await this.fileS3Client.getObject(row.storage_key);
      } catch (err) {
        console.warn(`download: S3 getObject failed for file ${fileId}: ${err?.message ?? err}`);
        return this.empty(res, 502);
      }
      if (!obj) {
        console.warn(`download: S3 object missing for file ${fileId}`);
        return this.empty(res, 502);
      }
      const buf = obj.buffer;
      const totalSize = buf.length;
      const mime = !isJavaBlank(row.mime_type) ? row.mime_type : (obj.contentType || 'application/octet-stream');
      const forceInline = inline === 1 && isInlinePreviewable(mime);
      const headers = {
        'Content-Type': mime,
        'Accept-Ranges': 'bytes',
        'Content-Disposition': `${forceInline ? 'inline' : 'attachment'}; filename*=UTF-8''${javaUrlEncode(row.file_name)}`,
        'X-Content-Type-Options': 'nosniff',
      };
      if (forceInline && needsCspSandbox(mime)) headers['Content-Security-Policy'] = 'sandbox';
      const rangeHeader = req.headers.range;
      if (rangeHeader != null && !isJavaBlank(rangeHeader)) {
        const outcome = evaluateSingleByteRange(rangeHeader, totalSize);
        if (outcome.status === 'UNSATISFIABLE') {
          return this.empty(res, 416, { 'Accept-Ranges': 'bytes', 'Content-Range': `bytes */${totalSize}` });
        }
        if (outcome.status === 'VALID') {
          const slice = buf.subarray(outcome.start, outcome.end + 1);
          headers['Content-Length'] = slice.length;
          headers['Content-Range'] = `bytes ${outcome.start}-${outcome.end}/${totalSize}`;
          res.writeHead(206, headers);
          return res.end(slice);
        }
      }
      headers['Content-Length'] = totalSize;
      res.writeHead(200, headers);
      return res.end(buf);
    }
    const file = path.join(resolveFileStorageDir(), row.storage_key);
    const { statSync, createReadStream } = await import('node:fs');
    try {
      statSync(file);
    } catch {
      console.warn(`download: storage object missing for file ${fileId}`);
      return this.empty(res, 502);
    }
    const totalSize = Number(row.size ?? 0);
    const mime = !isJavaBlank(row.mime_type) ? row.mime_type : 'application/octet-stream';
    const forceInline = inline === 1 && isInlinePreviewable(mime);
    const headers = {
      'Content-Type': mime,
      'Accept-Ranges': 'bytes',
      'Content-Disposition': `${forceInline ? 'inline' : 'attachment'}; filename*=UTF-8''${javaUrlEncode(row.file_name)}`,
      'X-Content-Type-Options': 'nosniff',
    };
    if (forceInline && needsCspSandbox(mime)) headers['Content-Security-Policy'] = 'sandbox';
    const rangeHeader = req.headers.range;
    if (rangeHeader != null && !isJavaBlank(rangeHeader)) {
      const outcome = evaluateSingleByteRange(rangeHeader, totalSize);
      if (outcome.status === 'UNSATISFIABLE') {
        return this.empty(res, 416, { 'Accept-Ranges': 'bytes', 'Content-Range': `bytes */${totalSize}` });
      }
      if (outcome.status === 'VALID') {
        const length = outcome.end - outcome.start + 1;
        headers['Content-Length'] = length;
        headers['Content-Range'] = `bytes ${outcome.start}-${outcome.end}/${totalSize}`;
        res.writeHead(206, headers);
        const stream = createReadStream(file, { start: outcome.start, end: outcome.end });
        stream.on('error', (err) => { console.error('[oaf-server] file download error:', err); res.destroy(); });
        return stream.pipe(res);
      }
    }
    headers['Content-Length'] = totalSize;
    res.writeHead(200, headers);
    const stream = createReadStream(file);
    stream.on('error', (err) => { console.error('[oaf-server] file download error:', err); res.destroy(); });
    return stream.pipe(res);
  }

  /** 空体响应（AF 的 ResponseEntity.status(...).build()），可带附加头（如 416 的 Content-Range）。 */
  empty(res, status, extraHeaders = undefined) {
    res.writeHead(status, { 'Content-Length': 0, ...(extraHeaders ?? {}) });
    return res.end();
  }

  /**
   * 外部交付物代理（AF proxyExternal）：URL 经 ExternalUrlGuard 白名单裁决后回源；重定向不自动
   * 跟随——每跳 Location resolve 后重过白名单（跳白名单外 403、无 Location 或超 5 跳 502）；
   * 上游非 2xx 502。响应透传上游 Content-Type / Content-Length，disposition 按上游 mime 裁决。
   */
  async proxyExternalDownload(req, res, row, inline) {
    const prefixes = (process.env.FILE_EXTERNAL_URL_PREFIXES ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    let current = externalUrlAllowlisted(row.external_url, prefixes);
    if (current == null) {
      console.warn(`download: external url not allowlisted for file ${row.id ?? ''}: ${row.storage_key}`);
      return this.empty(res, 403);
    }
    for (let hops = 0; ; hops += 1) {
      let upstream;
      try {
        upstream = await fetch(current, { redirect: 'manual', signal: AbortSignal.timeout(60_000) });
      } catch (err) {
        console.warn(`download: external fetch failed for ${current}: ${err?.message ?? err}`);
        return this.empty(res, 502);
      }
      if (upstream.status < 300 || upstream.status >= 400) {
        if (upstream.status < 200 || upstream.status >= 300) {
          console.warn(`download: external upstream ${upstream.status} for file ${row.id ?? ''}`);
          upstream.body?.cancel?.().catch?.(() => {});
          return this.empty(res, 502);
        }
        const contentType = upstream.headers.get('content-type') ?? (!isJavaBlank(row.mime_type) ? row.mime_type : 'application/octet-stream');
        const forceInline = inline === 1 && isInlinePreviewable(contentType);
        const headers = {
          'Content-Type': contentType,
          'Content-Disposition': `${forceInline ? 'inline' : 'attachment'}; filename*=UTF-8''${javaUrlEncode(row.file_name)}`,
          'X-Content-Type-Options': 'nosniff',
        };
        const contentLength = upstream.headers.get('content-length');
        if (contentLength != null && /^\d+$/.test(contentLength)) headers['Content-Length'] = Number(contentLength);
        if (forceInline && needsCspSandbox(contentType)) headers['Content-Security-Policy'] = 'sandbox';
        res.writeHead(200, headers);
        const { Readable } = await import('node:stream');
        return Readable.fromWeb(upstream.body).pipe(res);
      }
      try {
        upstream.body?.cancel?.().catch?.(() => {});
        if (hops >= 5) {
          console.warn(`download: external redirect loop for file ${row.id ?? ''}`);
          return this.empty(res, 502);
        }
        const location = upstream.headers.get('location');
        if (location == null || location.trim() === '') {
          console.warn(`download: external redirect without location for file ${row.id ?? ''}`);
          return this.empty(res, 502);
        }
        const next = externalUrlAllowlisted(new URL(location, current).toString(), prefixes);
        if (next == null) {
          console.warn(`download: external redirect escapes allowlist for file ${row.id ?? ''}: ${location}`);
          return this.empty(res, 403);
        }
        current = next;
      } catch (err) {
        console.warn(`download: external redirect handling failed for file ${row.id ?? ''}: ${err?.message ?? err}`);
        return this.empty(res, 502);
      }
    }
  }

  /**
   * GET /threads/{sessionId}/files/archive（AF FileArchiveController.downloadArchive）：把会话的
   * 产出文件打包为 zip。空体状态码——403（下载开关）/ 400（PathSafe 把会话名洗成 unknown）/
   * 404（非归属、无资产）/ 413（单文件 50MB、条目 50 个、总量 100MB）/ 503（查询失败）。
   * replyId 参数过滤该轮交付；external 与存储缺对象、storage_key 空的条目跳过。
   */
  async handleFileArchive(req, res, sessionId) {
    if (!fileFlagEnabled('FILE_DOWNLOAD_ENABLED')) return this.empty(res, 403);
    // 原始段从 URL 自取（AF 在控制器内做 PathSafe：洗成 unknown 而原串不是 unknown → 400）
    const rawSegments = requestPath(req).split('/');
    const rawSid = decodeURIComponent(rawSegments[2] ?? '');
    if (isJavaBlank(rawSid)) return this.empty(res, 400);
    const safeSessionId = pathSessionId(rawSid);
    if (safeSessionId === PLACEHOLDER_USER && rawSid.trim() !== PLACEHOLDER_USER) return this.empty(res, 400);
    if (!(await this.ownedBy(safeSessionId, req))) return this.empty(res, 404);
    const rawReply = new URL(req.url, 'http://x').searchParams.get('replyId');
    const trimmedReply = rawReply != null && !isJavaBlank(rawReply) ? String(rawReply).trim() : null;
    let assets;
    try {
      const [rows] = trimmedReply != null
        ? await this.pool.query("SELECT id, file_name, mime_type, storage_type, storage_key, size, reply_id FROM file_asset "
            + "WHERE session_id = ? AND reply_id = ? AND origin = 'generated' ORDER BY created_at ASC", [safeSessionId, trimmedReply])
        : await this.pool.query("SELECT id, file_name, mime_type, storage_type, storage_key, size, reply_id FROM file_asset "
            + "WHERE session_id = ? AND origin = 'generated' ORDER BY created_at ASC", [safeSessionId]);
      assets = rows;
    } catch (err) {
      console.warn(`archive: failed to query generated assets for ${safeSessionId}: ${err?.message ?? err}`);
      return this.empty(res, 503);
    }
    if (assets.length === 0) return this.empty(res, 404);
    const nodePath = await import('node:path');
    const { statSync } = await import('node:fs');
    const root = resolveFileStorageDir();
    const MAX_FILE_BYTES = 50 * 1024 * 1024;
    const MAX_FILES = 50;
    const MAX_TOTAL = 100 * 1024 * 1024;
    const candidates = [];
    let totalBytes = 0;
    for (const asset of assets) {
      if (asset.storage_type === 'external' || isJavaBlank(asset.storage_key)) continue;
      try {
        statSync(nodePath.join(root, asset.storage_key));
      } catch (err) {
        console.warn(`archive: storage probe failed for ${asset.id}: ${err?.message ?? err}`);
        continue;
      }
      if (Number(asset.size ?? 0) > MAX_FILE_BYTES) return this.empty(res, 413);
      candidates.push(asset);
      if (candidates.length > MAX_FILES) return this.empty(res, 413);
      totalBytes += Math.max(0, Number(asset.size ?? 0));
      if (totalBytes > MAX_TOTAL) return this.empty(res, 413);
    }
    if (candidates.length === 0) return this.empty(res, 404);

    const scopeLabel = sanitizeEntryBase(trimmedReply ?? safeSessionId);
    const zipName = `artifacts-${scopeLabel}.zip`;
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename*=UTF-8''${javaUrlEncode(zipName)}`,
      'X-Content-Type-Options': 'nosniff',
    });
    // 打包：AF 为流式 ZipOutputStream；dsh 条目数与总量有硬上限（50 / 100MB），整包读入内存可接受
    const entries = [];
    try {
      for (const asset of candidates) {
        const { readFile } = await import('node:fs/promises');
        entries.push({ name: asset.file_name, data: await readFile(nodePath.join(root, asset.storage_key)) });
      }
    } catch (err) {
      console.error('[oaf-server] archive read failed:', err);
      if (res.headersSent) return res.destroy();
      return sendHttpError(res, err);
    }
    return res.end(buildZip(entries));
  }

  /**
   * GET /mcp/{server}/resources/ui?uri=ui://...（AF McpResourceProxy.readUiResource）：
   * uri 必须 ui:// 且 ∈ 声明集合（防任意资源代理）；直连 resources/read 回源，
   * contents[0] text / base64 blob 解码；mimeType 缺省 text/html;profile=mcp-app；
   * 1MB 上限 413、空内容 404；响应带静态声明 CSP（config ui.csp 域名白名单）。
   */
  async readUiResourceProxy(req, res, server, meta) {
    const q = new URL(req.url, 'http://x').searchParams;
    const uri = q.get('uri') ?? '';
    const declared = new Set(Object.values(meta?.uiMap ?? {}).map(String));
    if (!uri.startsWith('ui://')) return this.json(res, 400, { error: 'uri must use ui:// scheme' });
    if (!declared.has(uri)) return this.json(res, 400, { error: `uri not declared for server: ${uri}` });
    const loader = this.ctx.oafLoader;
    const rawName = server in (loader?.mcpRawNameCache ?? {});
    void rawName;
    try {
      const { directMcpResourceRead } = await import('@oaf/oaf-loader');
      const result = await directMcpResourceRead(meta.url, uri, { staticHeaders: meta.staticHeaders ?? {} });
      const contents = Array.isArray(result?.contents) ? result.contents : [];
      if (contents.length === 0) return this.json(res, 404, { error: `resource not found: ${uri}` });
      const first = contents[0];
      let html;
      let mimeType = 'text/html;profile=mcp-app';
      if (first != null && typeof first === 'object') {
        if (typeof first.text === 'string') {
          html = first.text;
          if (first.mimeType != null) mimeType = String(first.mimeType);
        } else if (typeof first.blob === 'string') {
          html = Buffer.from(first.blob, 'base64').toString('utf8');
          if (first.mimeType != null) mimeType = String(first.mimeType);
        } else {
          return this.json(res, 400, { error: `unsupported resource content type for: ${uri}` });
        }
      } else {
        return this.json(res, 400, { error: `unsupported resource content type for: ${uri}` });
      }
      if (Buffer.byteLength(html, 'utf8') > 1024 * 1024) return this.json(res, 413, { error: `resource exceeds 1MB limit: ${uri}` });
      if (html === '') return this.json(res, 404, { error: `resource is empty: ${uri}` });
      return this.json(res, 200, { html, mimeType, csp: this.buildUiCsp(server, meta) });
    } catch (err) {
      console.warn(`MCP ${server}: failed to read ui resource ${uri}: ${err?.message ?? err}`);
      return this.json(res, 502, { error: `failed to read ui resource: ${err?.message ?? err}` });
    }
  }

  /** 静态声明 CSP（AF buildCspMap：default-src 'none' 白名单域；connect-src 默认同源）。 */
  buildUiCsp(server, meta) {
    const csp = meta?.uiCsp ?? { connectDomains: [], resourceDomains: [] };
    const value = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; "
      + "img-src 'self' data:; media-src 'self' data:; object-src 'none'; frame-src 'none'; "
      + `connect-src 'self'${(csp.connectDomains ?? []).map((d) => ` ${d}`).join('')}; font-src 'self' data:${(csp.resourceDomains ?? []).map((d) => ` ${d}`).join('')}; `
      + "base-uri 'none'; form-action 'none'";
    return { default: value };
  }

  // ── Agent Protocol（/tasks*）与 A2A 幂等 Job（/a2a/jobs*） ──

  async handleProtocolTasks(req, res) {
    const provided = req.headers[PROTOCOL_TOKEN_HEADER];
    if (!verifyProtocolToken(typeof provided === 'string' ? provided : '', this.protocolConfig?.authToken ?? '')) {
      return sendJson(res, 401, { error: 'unauthorized' });
    }
    const pathname = requestPath(req);
    const sub = pathname.slice('/tasks'.length);

    if (sub === '' || sub === '/') {
      if (req.method === 'GET' || req.method === 'HEAD') {
        const tasks = await this.protocolTasks.list();
        return sendJson(res, 200, { tasks });
      }
      if (req.method === 'POST') {
        let body;
        try {
          body = await readJson(req);
        } catch {
          return sendJson(res, 400, { error: 'invalid request body' });
        }
        const rawInput = body?.input ?? body?.prompt ?? body?.message;
        const inputText = typeof rawInput === 'string' ? rawInput.trim() : '';
        if (!inputText) {
          return sendJson(res, 400, { error: 'input is required' });
        }
        const taskId = randomUUID();
        const metadata = body?.metadata && typeof body.metadata === 'object' ? body.metadata : {};
        await this.protocolTasks.create({
          task_id: taskId,
          status: 'running',
          input: inputText,
          output: '',
          metadata,
        });
        await this.protocolBus.publish(taskId, { type: 'TASK_STARTED', status: 'running' });
        void this.runProtocolTask(taskId, inputText, metadata);
        return sendJson(res, 202, { task_id: taskId, id: taskId, status: 'running' });
      }
      return sendNotFound(res, pathname);
    }

    const parts = sub.replace(/^\/+/, '').split('/');
    const taskId = decodeURIComponent(parts[0] ?? '');
    if (!taskId) return sendNotFound(res, pathname);

    if (parts.length === 1 && (req.method === 'GET' || req.method === 'HEAD')) {
      const task = await this.protocolTasks.get(taskId);
      if (!task) return sendJson(res, 200, { error: `task not found: ${taskId}` });
      return sendJson(res, 200, task);
    }

    if (parts.length === 2 && parts[1] === 'events' && (req.method === 'GET' || req.method === 'HEAD')) {
      const url = new URL(req.url, 'http://x');
      const fromSeqParam = url.searchParams.get('from_seq') ?? req.headers['last-event-id'] ?? '0';
      const fromSeq = Math.max(0, Number(String(fromSeqParam).split('-')[0]) || 0);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      const ac = new AbortController();
      req.on('close', () => ac.abort());
      await this.protocolBus.replayAndTail(taskId, fromSeq, {
        signal: ac.signal,
        onEvent: (ev) => {
          if (res.writableEnded) return;
          res.write(`id: ${ev.seq}\nevent: ${ev.type ?? 'message'}\ndata: ${JSON.stringify(ev)}\n\n`);
        },
      });
      if (!res.writableEnded) res.end();
      return;
    }

    if (parts.length === 2 && parts[1] === 'cancel' && req.method === 'POST') {
      const task = await this.protocolTasks.get(taskId);
      if (!task) return sendJson(res, 404, { error: 'not_found', message: `task not found: ${taskId}` });
      const updated = await this.protocolTasks.update(taskId, { status: 'cancelled' });
      await this.protocolBus.publish(taskId, { type: 'TASK_CANCELLED', status: 'cancelled' });
      await this.protocolBus.complete(taskId);
      return sendJson(res, 200, updated);
    }

    if (parts.length === 2 && parts[1] === 'resume' && req.method === 'POST') {
      const task = await this.protocolTasks.get(taskId);
      if (!task) return sendJson(res, 404, { error: 'not_found', message: `task not found: ${taskId}` });
      let body = {};
      try {
        const raw = (await readBody(req, 1024 * 1024)).toString('utf8').trim();
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed;
        }
      } catch {
        return sendJson(res, 400, { error: 'bad_request', message: 'invalid request body' });
      }
      if (['completed', 'failed', 'cancelled'].includes(task.status)) {
        return sendJson(res, 409, { error: 'conflict', message: `task '${taskId}' is already ${task.status}` });
      }
      const rawDecision = body.decision ?? body.action ?? 'approved';
      const normalizedDecision = ['deny', 'denied', 'reject', 'rejected'].includes(String(rawDecision).trim().toLowerCase())
        ? 'denied'
        : 'approved';
      const nextMetadata = {
        ...(task.metadata && typeof task.metadata === 'object' ? task.metadata : {}),
        resume: { ...body, decision: String(rawDecision), resumed_at_ms: Date.now() },
      };
      const updated = await this.protocolTasks.update(taskId, { status: 'running', metadata: nextMetadata });
      if (this.askPending && typeof this.resolveAsk === 'function') {
        this.resolveAsk(`proto-${taskId}`, normalizedDecision);
      }
      await this.protocolBus.publish(taskId, {
        type: 'TASK_RESUMED',
        status: 'running',
        decision: String(rawDecision),
      });
      return sendJson(res, 200, updated);
    }

    return sendNotFound(res, pathname);
  }

  async runProtocolTask(taskId, inputText, metadata = {}) {
    const sessionId = `proto-${taskId}`;
    const userId = typeof metadata?.user_id === 'string' && metadata.user_id.trim()
      ? metadata.user_id.trim()
      : 'protocol-user';
    try {
      const { ok, rt, error } = await this.startTurn({
        sessionId,
        sandboxSessionId: userId,
        userId,
        text: inputText,
      });
      if (!ok) {
        const msg = String(error ?? 'failed to start protocol task');
        await this.protocolTasks.update(taskId, { status: 'failed', error: msg });
        await this.protocolBus.publish(taskId, { type: 'TASK_FAILED', status: 'failed', error: msg });
        await this.protocolBus.complete(taskId);
        return;
      }
      const deadline = Date.now() + 120_000;
      while (rt.turnOpen && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 150));
      }
      const output = String(rt?.lastAssistantText ?? '');
      if (output) {
        await this.protocolBus.publish(taskId, { type: 'TEXT_DELTA', text: output });
      }
      await this.protocolTasks.update(taskId, { status: 'completed', output });
      await this.protocolBus.publish(taskId, { type: 'TASK_COMPLETED', status: 'completed', output });
      await this.protocolBus.complete(taskId);
    } catch (err) {
      const msg = String(err?.message ?? err);
      await this.protocolTasks.update(taskId, { status: 'failed', error: msg }).catch(() => {});
      await this.protocolBus.publish(taskId, { type: 'TASK_FAILED', status: 'failed', error: msg }).catch(() => {});
      await this.protocolBus.complete(taskId).catch(() => {});
    }
  }

  async handleA2aJobs(req, res) {
    const provided = req.headers[A2A_JOB_TOKEN_HEADER];
    if (!verifyProtocolToken(typeof provided === 'string' ? provided : '', this.a2aJobConfig?.authToken ?? '')) {
      return sendJson(res, 401, { error: 'unauthorized' });
    }
    const pathname = requestPath(req);
    const sub = pathname.slice('/a2a/jobs'.length);

    if ((sub === '' || sub === '/') && req.method === 'POST') {
      let body = {};
      try {
        body = await readJson(req);
      } catch {
        return sendJson(res, 400, { error: 'invalid request body' });
      }
      const headerKey = typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'].trim() : '';
      const key = headerKey || (typeof body?.idempotencyKey === 'string' ? body.idempotencyKey.trim() : '');
      const text = typeof body?.text === 'string' ? body.text : null;
      try {
        const result = await this.a2aJobService.submit(key, text);
        return sendJson(res, 200, result);
      } catch (err) {
        if (err instanceof JobInvalidException) return sendJson(res, 400, { error: err.message });
        if (err instanceof JobConflictException) return sendJson(res, 409, { error: err.message }, { 'Retry-After': '5' });
        if (err instanceof SendRejectedException) return sendJson(res, 502, { error: err.message });
        if (err instanceof JobUnavailableException) return sendJson(res, 503, { error: err.message }, { 'Retry-After': '5' });
        return sendJson(res, 500, { error: String(err?.message ?? 'unknown') });
      }
    }

    const key = decodeURIComponent(sub.replace(/^\/+/, ''));
    if (key && !key.includes('/') && (req.method === 'GET' || req.method === 'HEAD')) {
      if (!A2A_JOB_KEY_PATTERN.test(key)) {
        return sendJson(res, 400, { error: 'Idempotency-Key must match [A-Za-z0-9._-]{1,128}' });
      }
      try {
        const job = await this.a2aJobService.status(key);
        if (!job) return sendJson(res, 404, { error: 'not_found' });
        return sendJson(res, 200, job);
      } catch (err) {
        if (err instanceof JobUnavailableException) return sendJson(res, 503, { error: err.message }, { 'Retry-After': '5' });
        return sendJson(res, 500, { error: String(err?.message ?? 'unknown') });
      }
    }

    return sendNotFound(res, pathname);
  }

  /** A2A v1.0.0 JSON-RPC（C8）：message/send（阻塞）、message/stream（SSE）、tasks/get。
   *  已声明限制（AF 同款语义）：A2A 通道不支持 ask 工具——ask 挂起以 input-required 终态回。 */
  parseA2aMessage(msg) {
    const parts = Array.isArray(msg?.parts) ? msg.parts : [];
    const text = parts.filter((p) => p?.kind === 'text').map((p) => String(p.text ?? '')).join('');
    const meta = msg?.metadata != null && typeof msg.metadata === 'object' ? msg.metadata : {};
    // issue #294：绝不以 msg.messageId 作为 metadata 键覆盖保留字段（如 messageId === "sessionId"）；
    // 仅按标量字符串/数字读取 sessionId / userId，避免对象或嵌套结构劣化会话路由。
    const scalarString = (v) => (typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '');
    const rawUserId = scalarString(meta.userId) || undefined;
    const rawSessionId = scalarString(meta.sessionId) || undefined;
    const normalizeMetaList = (val) => {
      if (val == null) return null;
      if (Array.isArray(val)) return val.map((v) => String(v ?? '').trim()).filter(Boolean);
      if (typeof val === 'string') {
        const trimmed = val.trim();
        return trimmed === '' ? null : trimmed.split(',').map((v) => v.trim()).filter(Boolean);
      }
      return null;
    };
    return {
      text,
      userId: rawUserId,
      sessionId: rawSessionId,
      skills: normalizeMetaList(meta.skills),
      tools: normalizeMetaList(meta.tools),
    };
  }

  async handleA2A(req, res) {
    let body;
    try {
      body = JSON.parse((await this.readBody(req, 2 * 1024 * 1024)).toString('utf8') || '{}');
    } catch {
      return this.json(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    }
    const { id, method, params } = body;
    const reply = (result) => this.json(res, 200, { jsonrpc: '2.0', id, result });
    const replyError = (code, message) => this.json(res, 200, { jsonrpc: '2.0', id, error: { code, message } });

    switch (method) {
      case 'message/send': {
        const { text: rawText, userId, sessionId: metaSid, skills, tools } = this.parseA2aMessage(params?.message);
        const effUser = userId ?? 'debug-user';
        const sessionId = metaSid || (this.sandboxWorld ? effUser : randomUUID());
        let text = rawText || '[A2A empty message]';
        if (rawText) {
          try {
            text = await this.injectTurnSkills(rawText, { userId: effUser, skills });
          } catch (err) {
            console.warn('[a2a] skill inject failed (skip):', err?.message ?? err);
          }
        }
        const { ok, rt, error } = await this.startTurn({
          sessionId, sandboxSessionId: effUser, userId: effUser, text, skills, tools,
        });
        if (!ok) return replyError(-32002, error);
        const taskId = randomUUID();
        const deadline = Date.now() + 120_000;
        while (rt.turnOpen && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 250));
        }
        return reply({
          kind: 'message',
          messageId: randomUUID(),
          role: 'agent',
          taskId,
          parts: [{ kind: 'text', text: rt?.lastAssistantText ?? '' }],
          contextId: sessionId,
        });
      }
      case 'message/stream': {
        const { text: rawText, userId, sessionId: metaSid, skills, tools } = this.parseA2aMessage(params?.message);
        const effUser = userId ?? 'debug-user';
        const sessionId = metaSid || (this.sandboxWorld ? effUser : randomUUID());
        let text = rawText || '[A2A empty message]';
        if (rawText) {
          try {
            text = await this.injectTurnSkills(rawText, { userId: effUser, skills });
          } catch (err) {
            console.warn('[a2a] skill inject failed (skip):', err?.message ?? err);
          }
        }
        const taskId = randomUUID();
        SseWriter.open(res, 0);
        let closed = false;
        const a2aWriter = {
          tail: false,
          lastWrittenSeq: 0,
          alive: true,
          detach() { this.alive = false; },
          control() { /* A2A 无控制帧 */ },
          event(_seq, payload) {
            if (closed || !this.alive) return;
            let update;
            if (payload.type === 'AGENT_START') {
              update = { kind: 'status-update', taskId, contextId: sessionId, status: { state: 'working' }, final: false };
            } else if (payload.type === 'AGENT_END') {
              update = { kind: 'status-update', taskId, contextId: sessionId, status: { state: 'completed' }, final: true };
            } else if (payload.type === 'permission_ask') {
              update = { kind: 'status-update', taskId, contextId: sessionId, status: { state: 'input-required', message: { role: 'agent', parts: [{ kind: 'text', text: 'A2A 通道不支持 ask 工具，请走 /threads/chat 确认链路' }] } }, final: true };
            } else {
              return; // 内容帧不透传（A2A 面只发任务状态；AF 同款 convertToSse 语义）
            }
            try { res.write(`data:${JSON.stringify({ jsonrpc: '2.0', id, result: update })}\n\n`); } catch { this.alive = false; }
            if (payload.type === 'AGENT_END' || payload.type === 'permission_ask') {
              closed = true;
              try { res.end(); } catch { /* 已断开 */ }
            }
          },
          end() {
            if (closed) return;
            closed = true;
            try { res.end(); } catch { /* 已断开 */ }
          },
        };
        const { ok, error } = await this.startTurn({
          sessionId, sandboxSessionId: effUser, userId: effUser, text, writer: a2aWriter, skills, tools,
        });
        if (!ok) {
          res.write(`data:${JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32002, message: error } })}\n\n`);
          return res.end();
        }
        // 流由 a2aWriter 随 turn 事件下发、终态处关流（startTurn 已接管）
        return;
      }
      case 'tasks/get': {
        // 任务快照：从会话日志派生（AF MySqlTaskStore「读日志构造、save no-op」思路）。
        // A2A 发起的 turn 无独立 task 持久化，返回 unknown 态快照（不报 Method not found）。
        return reply({ kind: 'task', id: String(params?.id ?? ''), status: { state: 'unknown' } });
      }
      case 'tasks/cancel':
      case 'tasks/resubscribe':
        return replyError(-32001, 'task not found（当前运行时未持久化 A2A task 索引）');
      default:
        return replyError(-32601, `Method not found: ${method}`);
    }
  }

  /** /mcp/{server}/tools/{tool}（POST）与 /mcp/{server}/resources（GET，占位）。 */
  async handleMcpProxy(req, res) {
    const sub = req.url.split('?')[0].replace(/^\/mcp\/?/, '');
    const parts = sub.split('/').map(decodeURIComponent);
    const [server, action, ...rest] = parts;
    // POST /mcp/ui-context（AF UiContextController）：卡片侧覆盖式落库，下轮 system prompt 静默注入
    if (server === 'ui-context' && req.method === 'POST') {
      let body;
      try {
        body = JSON.parse((await this.readBody(req, 1024 * 1024)).toString('utf8') || '{}');
      } catch {
        return this.json(res, 400, { error: 'invalid_request' });
      }
      try {
        const { sessionId, content, structuredContent } = validateUpsertBody(body);
        await this.uiContextStore.upsert(sessionId, content, structuredContent);
        return this.json(res, 200, { updated: true, sessionId });
      } catch (err) {
        return this.json(res, 400, { error: err?.message ?? 'invalid_request' });
      }
    }
    if (!server) return this.json(res, 404, { error: 'not_found' });
    const loader = this.ctx.oafLoader;
    const meta = loader?.mcpMeta.get(server);
    if (action === 'tools' && rest[0] && req.method === 'POST') {
      const toolName = rest[0];
      let body;
      try {
        body = JSON.parse((await this.readBody(req, 1024 * 1024)).toString('utf8') || '{}');
      } catch {
        return this.json(res, 400, { error: 'invalid_request' });
      }
      const qualified = `mcp__${server}__${toolName}`;
      const isAsk = (() => {
        if (!loader) return false;
        if (loader.permission.ask.has(toolName)) return true;
        return loader.mcpServers.includes(server) && loader.permission.ask.has(toolName);
      })();
      // ask 工具未经确认 → 403 needsConfirm（H8 契约）
      if (isAsk && body.confirmed !== true) {
        return this.json(res, 403, {
          needsConfirm: true,
          toolCalls: [{ tool_call_id: randomUUID(), name: toolName, input: body.arguments ?? {} }],
        });
      }
      if (isAsk) this.uiProxyBypass.add(qualified);
      try {
        const batch = await this.ctx.tools.execute({
          calls: [{ id: randomUUID(), name: qualified, arguments: JSON.stringify(body.arguments ?? {}) }],
          signal: new AbortController().signal,
        });
        const result = batch?.results?.[0]?.result ?? batch;
        const content = Array.isArray(result?.content)
          ? result.content
          : [{ type: 'text', text: String(result?.content ?? result ?? '') }];
        return this.json(res, 200, { content, isError: Boolean(result?.isError) });
      } catch (err) {
        return this.json(res, 200, {
          content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
          isError: true,
        });
      }
    }
    if (action === 'resources' && rest[0] === 'ui' && req.method === 'GET') {
      return this.readUiResourceProxy(req, res, server, meta);
    }
    if (action === 'resources' && req.method === 'GET') {
      // MCP Apps UI 资源列表（声明集合升序，AF listUiResources）
      const ui = meta ? Object.values(meta.uiMap).map(String).sort() : [];
      return this.json(res, 200, { server, resources: ui });
    }
    return this.json(res, 404, { error: 'not_found' });
  }

}

/** Cordis 插件入口：注册服务（激活期完成迁移/监听/HITL 桥/路由）。 */
export function apply(ctx, config) {
  new OafServerService(ctx, config ?? {});
}

export { OafServerService as default, SessionStore };
