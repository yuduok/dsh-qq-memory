/**
 * 宿主适配层：收口 dsh 版本漂移点（对齐 dsh-qqbot 0.5.6 的 host/adapter.ts）。
 *
 * 已确认的漂移：
 * - `session/event`：根作用域监听必须 `{ global: true }` 才能收到桌面恢复出来的
 *   agent（qqbot 0.5.6 起明确）；
 * - `agentPresets.serviceFor`：旧宿主是实例方法，新宿主改为模块函数
 *   `serviceForAgent(ctx, agent, name)`（qqbot 0.5.6 的 adapter 双路径探测）；
 * - 归档判定：`workspaceRegistry.archivedSessionIds` 只读 getter，可能不存在。
 *
 * 所有能力 fail-soft：探测不到就降级，绝不影响聊天。
 */

/** 安全读取 Cordis 服务（ctx.get 可能受 inject 守卫或服务未注册影响）。 */
function safeGet(ctx, name) {
  try {
    const value = typeof ctx?.get === 'function' ? ctx.get(name) : undefined;
    if (value !== undefined && value !== null) return value;
  } catch {
    /* 服务未注册或访问被拒 */
  }
  try {
    return ctx?.[name];
  } catch {
    return undefined;
  }
}

/**
 * @param {{ ctx: any, logger?: any }} deps
 */
export function createMemoryHostAdapter({ ctx, logger } = {}) {
  let resolvedKind = null;

  /**
   * 解析 agent 作用域服务（如 compaction）。
   * 先走旧宿主实例方法，再动态 import 新宿主模块函数。
   */
  async function serviceFor(agent, name) {
    if (!agent) return undefined;

    if (resolvedKind !== 'module') {
      const presets = safeGet(ctx, 'agentPresets');
      if (presets && typeof presets.serviceFor === 'function') {
        try {
          const found = presets.serviceFor(agent, name);
          if (found) {
            resolvedKind = 'legacy';
            return found;
          }
        } catch (err) {
          logger?.debug?.(`[qq-memory] agentPresets.serviceFor 失败（尝试模块函数）：${err instanceof Error ? err.message : err}`);
        }
      }
    }

    resolvedKind = 'module';
    try {
      const mod = await import('@deepseek-ai/dsh-agent-presets');
      const fn = mod?.serviceForAgent;
      if (typeof fn !== 'function') return undefined;
      return fn(ctx, agent, name) ?? undefined;
    } catch {
      // 模块不可解析/接口不符：保持静默，调用方按 unavailable 处理
      return undefined;
    }
  }

  /**
   * 注册全局 `session/event` 监听（新宿主必须带 global，否则桌面恢复的 agent 收不到）。
   * @returns {() => void} disposer
   */
  function onSessionEvent(handler) {
    const on = ctx?.on;
    if (typeof on !== 'function') return () => {};
    try {
      return on.call(ctx, 'session/event', handler, { global: true }) ?? (() => {});
    } catch {
      // 旧宿主不认识 options：退回普通监听
      try {
        return on.call(ctx, 'session/event', handler) ?? (() => {});
      } catch {
        return () => {};
      }
    }
  }

  /** 会话是否处于宿主归档集合；无 registry / 无 getter 视为未归档。 */
  function isArchived(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return false;
    const registry = safeGet(ctx, 'workspaceRegistry');
    const archived = registry?.archivedSessionIds;
    return Array.isArray(archived) && archived.includes(sessionId);
  }

  /**
   * 会话是否存在于持久化层。
   * @returns {Promise<boolean | undefined>} undefined = 宿主没有 stat 能力（不等于不存在）
   */
  async function sessionExists(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return false;
    const persistence = safeGet(ctx, 'sessionPersistence');
    if (!persistence || typeof persistence.stat !== 'function') return undefined;
    try {
      return (await persistence.stat(sessionId)) !== undefined;
    } catch {
      return undefined;
    }
  }

  return {
    serviceFor,
    onSessionEvent,
    isArchived,
    sessionExists,
    get capabilities() {
      return {
        serviceFor: resolvedKind ?? 'unprobed',
        globalSessionEvents: true,
      };
    },
  };
}
