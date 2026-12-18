/**
 * 插件装配层：把采集、提炼、注入、压缩、工具、HTTP、清理串起来。
 *
 * 独立于 Schemastery（index.js 负责 Schema 校验），便于用假 ctx 做集成测试。
 * 所有能力都是「旁路」：任何一处初始化失败只降级该能力并 warn，不影响 QQ 机器人回复。
 */
import { openDatabase } from './db/db.js';
import { createRepo } from './db/repo.js';
import { resolveConfig } from './config.js';
import { createCaptureService, removeMediaFile } from './capture.js';
import { createExtractor } from './extract/index.js';
import { createInjector } from './inject.js';
import { createCompactor } from './compact.js';
import { createHttpRoutes } from './http.js';
import { createMemoryTools } from './tools.js';
import { createStickerService, backfillStickers } from './sticker.js';
import { createStickerTagger } from './sticker-tagger.js';
import { scanMessagesForIntent } from './extract/intent.js';
import { createMemoryHostAdapter } from './hostAdapter.js';

const RETENTION_INTERVAL_MS = 6 * 3600 * 1000;
/** 启动后多久开始异步回填表情包（不阻塞启动，也不和首屏/提炼抢资源）。 */
const STICKER_BACKFILL_DELAY_MS = 1500;

/**
 * @param {{ctx: any, config: any, logger: any}} deps
 * @returns {Promise<{dispose: () => Promise<void>} >}
 */
export async function createMemoryPlugin({ ctx, config: rawConfig, logger }) {
  const config = resolveConfig(rawConfig ?? {});
  if (!config.enabled) {
    logger.info?.('[qq-memory] 已禁用（config.enabled=false）');
    return { dispose: async () => {} };
  }

  logger.info?.(`[qq-memory] 启动：db=${config.dbPath}`);
  const handle = openDatabase({ dbPath: config.dbPath, logger });
  const repo = createRepo(handle, { logger });
  const host = createMemoryHostAdapter({ ctx, logger });
  logger.debug?.(`[qq-memory] host adapter: ${JSON.stringify(host.capabilities)}`);

  const disposers = [];
  const timers = [];
  const knownAppIds = new Set();

  // ── 表情包服务（fork 侧通过 ctx.get('qqbotStickers') 动态取用，契约 §2.4）──
  // 初始化失败只 warn 且不 provide：fork 侧拿不到服务会自然降级。
  let stickerService = null;
  let stickerTagger = null;
  if (config.stickers.enabled === false) {
    logger.info?.('[qq-memory] 表情包功能已禁用（config.stickers.enabled=false）');
  } else {
    try {
      stickerService = createStickerService({ repo, config, logger, mediaDir: config.mediaDir });
      if (typeof ctx.provide === 'function') {
        ctx.provide('qqbotStickers', stickerService);
      } else {
        stickerService = null;
        logger.warn?.('[qq-memory] ctx.provide 不可用，qqbotStickers 服务未注册（表情包发送不可用）');
      }
    } catch (err) {
      stickerService = null;
      logger.warn?.(`[qq-memory] 表情包服务初始化失败，qqbotStickers 未注册：${err instanceof Error ? err.message : err}`);
    }
    // 历史回填：异步、容错、不阻塞启动（契约 §2.2）
    if (stickerService !== null && config.stickers.backfill === true) {
      const timer = setTimeout(() => {
        try {
          backfillStickers({ repo, logger, mediaDir: config.mediaDir, config });
        } catch (err) {
          logger.warn?.(`[qq-memory] 表情包回填失败：${err instanceof Error ? err.message : err}`);
        }
      }, STICKER_BACKFILL_DELAY_MS);
      timer.unref?.();
      timers.push(timer);
    }
  }
  try {
    stickerTagger = createStickerTagger({
      ctx,
      repo,
      config,
      logger,
      mediaDir: config.mediaDir,
    });
  } catch (err) {
    stickerTagger = null;
    logger.warn?.(`[qq-memory] 表情包按需打标初始化失败：${err instanceof Error ? err.message : err}`);
  }

  function trackAppId(appId) {
    if (typeof appId === 'string' && appId.length > 0) knownAppIds.add(appId);
  }
  function guessAppId() {
    if (knownAppIds.size === 1) return [...knownAppIds][0];
    return 'unknown';
  }

  // ── 注入（先于提炼创建：提炼完成时需刷新注入缓存）──
  let injector = null;
  try {
    injector = createInjector({ repo, config, logger });
    ctx.on('system-prompt/assemble', injector.handler);
  } catch (err) {
    logger.error?.(`[qq-memory] 注入模块初始化失败，回复将不带记忆：${err instanceof Error ? err.message : err}`);
  }

  // ── 提炼 ──
  let extractor = null;
  try {
    extractor = createExtractor({
      ctx,
      repo,
      config,
      logger,
      resolveModel: createModelResolver(ctx, config, logger),
      getAgent: (sessionId) => {
        try {
          return ctx.agents?.get?.(sessionId) ?? null;
        } catch {
          return null;
        }
      },
      // interrupt 模式下主回合可能正在跑：推迟提炼，别和聊天抢模型/限流。
      isSessionBusy: (groupId) => {
        try {
          for (const mapping of repo.sessionMappings()) {
            if (mapping?.group_id !== groupId) continue;
            const agent = ctx.agents?.get?.(mapping.session_id);
            if (agent?.status === 'running') return true;
          }
        } catch {
          /* 服务不可用按空闲处理 */
        }
        return false;
      },
      onExtracted: (groupId) => {
        try {
          injector?.invalidate?.(groupId);
        } catch {
          /* 忽略缓存失效异常 */
        }
      },
    });
  } catch (err) {
    logger.error?.(`[qq-memory] 提炼模块初始化失败，记忆将只采集不提炼：${err instanceof Error ? err.message : err}`);
  }

  // ── 会话压缩 ──
  let compactor = null;
  try {
    compactor = createCompactor({
      ctx,
      repo,
      config,
      logger,
      serviceFor: host.serviceFor,
      onSessionEvent: host.onSessionEvent,
      isArchived: host.isArchived,
      getAgent: (sessionId) => {
        try {
          return ctx.agents?.get?.(sessionId) ?? null;
        } catch {
          return null;
        }
      },
    });
  } catch (err) {
    logger.error?.(`[qq-memory] 压缩模块初始化失败：${err instanceof Error ? err.message : err}`);
  }

  // ── 采集 ──
  const capture = createCaptureService({
    repo,
    config,
    logger,
    mediaDir: config.mediaDir,
    onMessages: (groupId, messages, group) => {
      try {
        trackAppId(group?.appId);
        injector?.invalidate?.(groupId);
        // 评价/总结意图：有人显式或隐式让机器人评价话题/群聊时，立即提炼（不等 100 条）。
        const intent = extractor !== null
          ? scanMessagesForIntent(messages, config.extraction.intentTrigger)
          : { intent: false };
        // noteIntent 在「功能关闭 / 冷却中 / 服务不可用」时会返回 false：
        // 这时必须回退到 noteMessage，否则这批消息既不计入 dirty 也不排定提炼检查。
        const noted = intent.intent === true && extractor?.noteIntent?.(groupId) === true;
        if (noted) {
          logger.debug?.(`[qq-memory] 命中评价意图（${intent.reason}）：${intent.sample ?? ''}`);
        } else {
          extractor?.noteMessage?.(groupId);
        }
      } catch (err) {
        logger.warn?.(`[qq-memory] 采集后处理失败：${err instanceof Error ? err.message : err}`);
      }
    },
  });
  ctx.on('qqbot/inbound', (payload) => {
    try {
      trackAppId(payload?.appId);
      capture.ingest(payload);
    } catch (err) {
      logger.warn?.(`[qq-memory] inbound 处理失败：${err instanceof Error ? err.message : err}`);
    }
  });

  // ── sessionId → 群 映射 ──
  // 事件是主通道；fork 0.5.6-fork.3 起 rebuilt 会带 previousSessionId。
  function applySessionBinding(payload) {
    if (!payload?.sessionId || !payload?.peerId) return false;
    if (payload.reason === 'removed' || payload.reason === 'evicted') {
      repo.unbindSession(payload.sessionId);
      return true;
    }
    if (payload.reason === 'rebuilt'
      && typeof payload.previousSessionId === 'string'
      && payload.previousSessionId !== payload.sessionId) {
      // 旧 sessionId 不再活跃：先解除，避免 session_map 永久残留。
      repo.unbindSession(payload.previousSessionId);
    }
    const appId = payload.appId ?? guessAppId();
    const group = repo.getGroupByPeer(appId, payload.scope, payload.peerId)
      ?? repo.upsertGroup({ appId, scope: payload.scope, peerId: payload.peerId });
    repo.bindSession({ sessionId: payload.sessionId, groupId: group.id, sessionKey: payload.sessionKey ?? null });
    injector?.invalidate?.(group.id);
    return true;
  }

  ctx.on('qqbot/session-bound', (payload) => {
    try {
      applySessionBinding(payload);
    } catch (err) {
      logger.warn?.(`[qq-memory] session 绑定失败：${err instanceof Error ? err.message : err}`);
    }
  });

  // 启动回填：记忆插件后加载/宿主热重载会漏收事件；fork 提供只读会话目录兜底。
  function backfillSessionBindings(directory) {
    if (!directory || typeof directory.list !== 'function') return;
    let bindings = [];
    try {
      bindings = directory.list() ?? [];
    } catch (err) {
      logger.warn?.(`[qq-memory] 会话目录读取失败：${err instanceof Error ? err.message : err}`);
      return;
    }
    let bound = 0;
    for (const binding of bindings) {
      try {
        if (applySessionBinding({
          appId: directory.appId ?? guessAppId(),
          reason: 'resumed',
          timestamp: Date.now(),
          ...binding,
        })) bound += 1;
      } catch (err) {
        logger.warn?.(`[qq-memory] 回填会话绑定失败：${err instanceof Error ? err.message : err}`);
      }
    }
    logger.info?.(`[qq-memory] 会话绑定回填完成：${bound}/${bindings.length} 条`);
  }

  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['qqbotSessionDirectory'], (scopedCtx) => {
        try {
          backfillSessionBindings(scopedCtx.get?.('qqbotSessionDirectory'));
        } catch (err) {
          logger.warn?.(`[qq-memory] 会话目录服务不可用：${err instanceof Error ? err.message : err}`);
        }
      });
    } catch (err) {
      logger.warn?.(`[qq-memory] qqbotSessionDirectory 注入失败：${err instanceof Error ? err.message : err}`);
    }
  }

  // ── 模型工具 ──
  if (config.tools.enabled) {
    try {
      const tools = ctx.get('tools');
      if (tools?.register) {
        for (const definition of createMemoryTools({ repo, config, logger })) {
          try {
            tools.register(definition);
          } catch (err) {
            logger.warn?.(`[qq-memory] 工具注册失败 ${definition.name}：${err instanceof Error ? err.message : err}`);
          }
        }
      } else {
        logger.warn?.('[qq-memory] tools 服务不可用，记忆查询工具未注册');
      }
    } catch (err) {
      logger.warn?.(`[qq-memory] tools 服务获取失败：${err instanceof Error ? err.message : err}`);
    }
  }

  // ── HTTP 路由（可视化）──
  // 注意：Cordis 有服务访问守卫，未在 inject 里声明的服务不能直接读；且 webServer
  // 的激活时机可能晚于本插件 apply。用 ctx.inject(['webServer'], scoped => ...) 装配，
  // 服务就绪/替换时回调重跑，路由作用域随 fiber 自动清理（与官方 qqbot 做法一致）。
  function setupHttpRoutes(scopedCtx) {
    try {
      if (typeof createHttpRoutes !== 'function') return;
      const dispose = createHttpRoutes({ ctx: scopedCtx, repo, logger, extractor, stickerTagger, config });
      if (typeof dispose === 'function') {
        if (typeof scopedCtx?.effect === 'function') {
          scopedCtx.effect(() => dispose, 'qq-memory.http');
        } else {
          disposers.push(dispose);
        }
      } else if (typeof dispose?.dispose === 'function') {
        disposers.push(() => dispose.dispose());
      }
    } catch (err) {
      logger.warn?.(`[qq-memory] HTTP 路由注册失败（可视化不可用）：${err instanceof Error ? err.message : err}`);
    }
  }
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['webServer'], (scopedCtx) => {
        setupHttpRoutes(scopedCtx);
      });
    } catch (err) {
      logger.warn?.(`[qq-memory] webServer 注入失败：${err instanceof Error ? err.message : err}`);
    }
  } else {
    setupHttpRoutes(ctx);
  }

  // ── 保留期清理 ──
  function retentionSweep() {
    if (config.retentionDays <= 0) return;
    const cutoff = Date.now() - config.retentionDays * 24 * 3600 * 1000;
    try {
      for (const group of repo.listGroups()) {
        const mediaPaths = repo.pruneOldMessages(group.id, cutoff);
        for (const path of mediaPaths) removeMediaFile(config.mediaDir, path);
      }
    } catch (err) {
      logger.warn?.(`[qq-memory] 保留期清理失败：${err instanceof Error ? err.message : err}`);
    }
  }
  const retentionTimer = setTimeout(() => {
    retentionSweep();
    const interval = setInterval(retentionSweep, RETENTION_INTERVAL_MS);
    interval.unref?.();
    timers.push(interval);
  }, 30_000);
  retentionTimer.unref?.();
  timers.push(retentionTimer);

  // ── 生命周期 ──
  const lifecycle = ctx.effect(() => () => {
    for (const timer of timers) clearTimeout(timer);
    for (const dispose of disposers.reverse()) {
      try {
        dispose();
      } catch {
        /* 忽略 */
      }
    }
    try {
      capture.dispose();
    } catch {
      /* 忽略 */
    }
    try {
      extractor?.dispose?.();
    } catch {
      /* 忽略 */
    }
    try {
      injector?.dispose?.();
    } catch {
      /* 忽略 */
    }
    try {
      compactor?.dispose?.();
    } catch {
      /* 忽略 */
    }
    try {
      handle.close();
      logger.info?.('[qq-memory] 已停止，数据库已关闭');
    } catch (err) {
      logger.warn?.(`[qq-memory] 关闭数据库失败：${err instanceof Error ? err.message : err}`);
    }
  }, 'qq-memory.lifecycle');

  return {
    config,
    repo,
    capture,
    extractor,
    injector,
    compactor,
    stickerService,
    stickerTagger,
    dispose: async () => {
      lifecycle?.();
    },
  };
}

/** 提炼模型解析：显式配置 > 宿主默认模型 > null（停用提炼）。 */
function createModelResolver(ctx, config, logger) {
  let warned = false;
  const explicit = { provider: config.extraction.provider, model: config.extraction.model };
  return () => {
    if (explicit.provider && explicit.model) return explicit;
    try {
      const service = ctx.get('agentDefaultModel');
      const selection = service?.currentSelection?.();
      if (selection?.provider && selection?.model) return { provider: selection.provider, model: selection.model };
    } catch {
      /* 服务不存在或无权限 */
    }
    if (!warned) {
      warned = true;
      logger.warn?.('[qq-memory] 无法解析提炼模型（config.extraction.provider/model 为空且宿主默认模型不可读），自动提炼暂停；可显式配置 provider/model');
    }
    return null;
  };
}
