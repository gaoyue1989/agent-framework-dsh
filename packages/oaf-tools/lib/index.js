/**
 * AF 工具面对位：模型可见的 AF 工具（SDK 内置 + 包自定义工具）在 dsh 注册表按同名登记，
 * 描述 / 参数 schema / 结果文本逐条对齐 AF（见 af-tool-facade.js）。交付物类工具
 * （present_file / present_files / present_url）在这里落 file_asset 并广播 `oaf/file-ready`
 * （oaf-server 据此合成 file_ready 帧）；present_url 登记侧执行 FILE_EXTERNAL_URL_PREFIXES
 * 前缀白名单，下载侧代理回源二次校验。
 *
 * @module @oaf/oaf-tools
 */
import { randomUUID } from 'node:crypto';
import { readFileSync, mkdirSync, copyFileSync, accessSync, constants as fsConstants } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename, dirname } from 'node:path';
import { Service } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import { createPool, ensureDatabase, migrate } from '@oaf/oaf-common';
import { createAfToolFacade } from './af-tool-facade.js';
import { memoryDirOf } from './memory-tools.js';

/** Cordis 插件名（Loader 诊断用）。 */
export const name = 'oaf-tools';

const MIGRATIONS = [
  {
    version: 1,
    name: 'oaf-tools-file-asset-v1',
    sql: `CREATE TABLE IF NOT EXISTS file_asset (
            id VARCHAR(36) NOT NULL PRIMARY KEY,
            user_key VARCHAR(255) NOT NULL DEFAULT '',
            session_id VARCHAR(255) NOT NULL DEFAULT '',
            file_name VARCHAR(255) NOT NULL,
            workspace_path VARCHAR(512) NOT NULL DEFAULT '',
            mime_type VARCHAR(128) NOT NULL DEFAULT 'application/octet-stream',
            size BIGINT NOT NULL DEFAULT 0,
            storage_type VARCHAR(16) NOT NULL DEFAULT 'local',
            storage_key VARCHAR(512) NOT NULL DEFAULT '',
            external_url VARCHAR(1024) NOT NULL DEFAULT '',
            origin VARCHAR(16) NOT NULL DEFAULT 'generated',
            status VARCHAR(16) NOT NULL DEFAULT 'injected',
            created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
            KEY idx_session (session_id, created_at)
          ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  },
  {
    version: 2,
    name: 'oaf-tools-file-reply-v2',
    // AF V1 基线的 reply_id：file_ready 合成时由控制器层回写（工具层无此信息），历史回放卡片据此挂回该轮
    sql: 'ALTER TABLE file_asset ADD COLUMN reply_id VARCHAR(64) DEFAULT NULL AFTER session_id',
  },
];

/** 本地文件存储根（local 后端；s3 列 M3 file-asset 完整版）。 */
export function fileStorageRoot() {
  const preferred = (process.env.FILE_STORAGE_LOCAL_DIR || process.env.OAF_FILES_DIR || '').trim() || '/data/files';
  try {
    mkdirSync(preferred, { recursive: true });
    accessSync(preferred, fsConstants.W_OK);
    return preferred;
  } catch {
    const fallback = '/tmp/oaf-dsh-files';
    mkdirSync(fallback, { recursive: true });
    return fallback;
  }
}

/**
 * 记忆根目录：落在工作区根（AGENT_WORKSPACE_DIR）下的隐藏段 `.memory`——与会话工作区目录互不可见
 * （模型按会话工作区列目录时看不到记忆文件）；OAF_MEMORY_DIR 可单独指定。
 */
export function memoryRoot() {
  return process.env.OAF_MEMORY_DIR
    ?? join(process.env.AGENT_WORKSPACE_DIR ?? join(tmpdir(), 'oaf-dsh-workspaces'), '.memory');
}

class OafToolsService extends Service {
  static inject = {
    tools: { required: true },
    fileReference: { required: false },
  };
  static Config = z.object({
    jdbcUrl: z.string().default(''),
    username: z.string().default(''),
    password: z.string().default(''),
  });

  constructor(ctx, config) {
    super(ctx, 'oafTools');
    this.config = config;
    this.pool = undefined;
    /** 包内技能目录（oaf-server 启动时按 AGENT_CONFIG_DIR 注入；load_skill_through_path 用）。 */
    this.skillsRoot = undefined;
    /** 会话 → 用户 id 解析器（oaf-server 注入；交付物登记的 user_key 用）。 */
    this.sessionUserOf = undefined;
    /** agent 名（oaf-server 注入；会话记忆目录的 agent 段，缺省 agent）。 */
    this.memoryAgentName = undefined;
  }

  /**
   * 会话记忆目录（AF Channel 链路下 SDK 的用户隔离档以会话键为键：每个会话一份 MEMORY.md 与 memory/）；
   * memory_* 工具与 turn 结束后的记忆抽取共用。
   */
  memoryDirOfSession(sessionId) {
    const dir = memoryDirOf(memoryRoot(), this.memoryAgentName, sessionId);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  async [Service.init]() {
    const jdbcUrl = this.config.jdbcUrl || process.env.CHECKPOINT_JDBC_URL;
    if (!jdbcUrl) throw new Error('oaf-tools: 缺少 CHECKPOINT_JDBC_URL');
    const poolOpts = { jdbcUrl, username: this.config.username || process.env.CHECKPOINT_USERNAME, password: this.config.password || process.env.CHECKPOINT_PASSWORD };
    await ensureDatabase(poolOpts);
    this.pool = createPool(poolOpts);
    await migrate(this.pool, MIGRATIONS, 'oaf_schema_version_oaf_tools');
    this.registerTools();
  }

  /** 登记交付物（file_asset 落库 + file-ready 事件广播给 oaf-server）。 */
  async presentAsset({ sessionId, userId, fileName, mimeType, size, sourcePath, externalUrl }) {
    const id = randomUUID();
    const storageKey = sourcePath ? `${id}${fileName.replace(/[^\w.-]/g, '_')}` : '';
    if (sourcePath) {
      const dest = join(fileStorageRoot(), storageKey);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(sourcePath, dest);
    }
    await this.pool.query(
      `INSERT INTO file_asset (id, user_key, session_id, file_name, mime_type, size, storage_type, storage_key, external_url, origin, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'generated', 'injected')`,
      [id, userId ?? '', sessionId ?? '', fileName, mimeType, size, externalUrl ? 'external' : 'local', storageKey, externalUrl ?? ''],
    );
    let dshFileRef = null;
    if (sourcePath && this.ctx?.fileReference && typeof this.ctx.fileReference.create === 'function') {
      try {
        dshFileRef = await this.ctx.fileReference.create({ path: sourcePath, mimeType, fileName });
      } catch { /* fail-soft: file_asset remains authoritative */ }
    }
    this.ctx.emit('oaf/file-ready', {
      sessionId,
      asset: {
        file_id: id,
        file_name: fileName,
        mime_type: mimeType,
        size,
        download_url: `/files/${id}`,
        ...(dshFileRef ? { dsh_file_ref: dshFileRef } : {}),
      },
    });
    return { file_id: id, file_name: fileName, mime_type: mimeType, size };
  }

  registerTools() {
    const sessionIdOf = (exec) => this.currentSessionId(exec);
    const userIdOf = (exec) => (this.sessionUserOf ? this.sessionUserOf(sessionIdOf(exec)) : '') ?? '';
    // 晚绑定 hook 面（oaf-server 在 init 时注入 sandboxReadOf 等沙箱回灌回调）
    this.facadeHooks = {};
    this.facade = createAfToolFacade({
      presentAsset: (asset) => this.presentAsset(asset),
      sessionIdOf,
      userIdOf,
      skillsRoot: this.skillsRoot,
      memoryDirOf: (exec) => this.memoryDirOfSession(sessionIdOf(exec)),
      hooks: this.facadeHooks,
    });
    // 与 dsh 原生工具重名的几个（web_fetch / web_search）不能在全局层重复登记：留给 oaf-server
    // 在挂载 agent 时按 agent 作用域注册（scoped 工具遮蔽同名全局工具）
    this.afScopedTools = this.facade.scoped;
    const disposers = this.facade.global.map((tool) => this.ctx.tools.register(tool));
    this.ctx.effect(() => () => disposers.forEach((d) => d()));
  }

  /** 会话键：dsh SessionId 即创建 agent 时传入的 AF 会话键（file_asset.session_id 绑定业务会话，不得是网关 hash）。 */
  currentSessionId(exec) {
    return String(exec?.agent?.id ?? '');
  }
}

/** 扩展名 → MIME（AF 上传白名单子集）。 */
export function guessMime(fileName) {
  const ext = fileName.split('.').pop()?.toLowerCase() ?? '';
  const map = {
    txt: 'text/plain', md: 'text/markdown', csv: 'text/csv',
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
    pdf: 'application/pdf',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    zip: 'application/zip',
  };
  return map[ext] ?? 'application/octet-stream';
}

/** Cordis 插件入口：注册服务（表迁移/工具注册在激活期完成）。 */
export function apply(ctx, config) {
  new OafToolsService(ctx, config ?? {});
}

export { OafToolsService as default };
