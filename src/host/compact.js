/**
 * 会话上下文压缩：监听 `session/event` 的 `turn/end`，用官方 tokenMeter 测当前
 * 上下文占用，达到阈值且 agent 空闲时调用 dsh 的 CompactionEngine.compactNow。
 *
 * 依据 docs/runtime-api.md §6（0.2.1 实测）：
 * - 不要自己累加 assistant/message.usage（那是累计消耗，不是当前占用）；
 * - `ctx.get('tokenMeter').measure(session)` → `{totalTokens, ...}`；
 * - 压缩引擎：`ctx.get('agentPresets')?.serviceFor(agent,'compaction') ?? ctx.get('compaction')`；
 * - `compactNow({session, options:{provider,model}, runMaintenance}, signal)`；
 * - 预期错误 code ∈ busy|cancelled|changed|summary|commit|persistence，
 *   summary 表示历史不足以压缩（正常），其余 warn 后冷却。
 *
 * 本模块是纯 JS、零运行时依赖；所有失败都静默降级，不影响聊天。
 */

const DEFAULT_COMPACT_TOKENS = 60_000;
const DEFAULT_MIN_INTERVAL_MINUTES = 30;
const DEFAULT_FAILURE_COOLDOWN_MS = 5 * 60_000;
const EXPECTED_ERROR_CODES = new Set(['busy', 'cancelled', 'changed', 'summary', 'commit', 'persistence']);

function intOr(value, fallback, min = 0) {
  const number = Math.trunc(Number(value));
  return Number.isFinite(number) ? Math.max(min, number) : fallback;
}

/**
 * @param {{
 *   ctx: any,
 *   repo: any,
 *   config: any,
 *   logger: any,
 *   getAgent?: (sessionId: string) => any | Promise<any>,
 *   now?: () => number,
 *   failureCooldownMs?: number,
 * }} deps
 */
export function createCompactor(deps) {
  const { ctx, repo, config, logger, serviceFor, onSessionEvent, isArchived } = deps ?? {};
  if (!repo) throw new Error('createCompactor 需要 repo');
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const compaction = config?.compaction ?? {};
  const compactTokens = intOr(compaction.compactTokens, DEFAULT_COMPACT_TOKENS, 1_000);
  const minIntervalMinutes = intOr(compaction.minIntervalMinutes, DEFAULT_MIN_INTERVAL_MINUTES, 1);
  const minIntervalMs = minIntervalMinutes * 60_000;
  const failureCooldownMs = intOr(deps.failureCooldownMs, DEFAULT_FAILURE_COOLDOWN_MS, 1_000);

  /** sessionId → 冷却截止时间（压缩失败/无服务时避免每轮重试）。 */
  const cooldown = new Map();
  let disposed = false;
  let disposer = null;

  function safeGet(name) {
    try {
      return ctx?.get?.(name);
    } catch {
      return undefined;
    }
  }

  /** agent 优先用 createPlugin 注入的 getAgent(sessionId)；再退到 session/agents 服务。 */
  async function resolveAgent(session) {
    const sessionId = session?.id;
    if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
    let agent = null;
    if (typeof deps.getAgent === 'function') {
      try {
        agent = await deps.getAgent(sessionId);
      } catch (err) {
        logger?.debug?.(`[qq-memory] getAgent 失败：${err instanceof Error ? err.message : err}`);
      }
    }
    if (!agent && session?.agent) agent = session.agent;
    if (!agent) {
      const agents = safeGet('agents');
      try {
        agent = agents?.get?.(sessionId) ?? null;
      } catch {
        agent = null;
      }
    }
    return agent ?? null;
  }

  /** 当前上下文占用（官方 tokenMeter 口径）；不可用返回 null。 */
  async function measureTokens(session) {
    const meter = safeGet('tokenMeter');
    if (!meter || typeof meter.measure !== 'function') return null;
    try {
      const measured = await meter.measure(session);
      const total = Number(measured?.totalTokens);
      return Number.isFinite(total) ? total : null;
    } catch (err) {
      logger?.debug?.(`[qq-memory] tokenMeter.measure 失败：${err instanceof Error ? err.message : err}`);
      return null;
    }
  }

  function markCooldown(sessionId) {
    cooldown.set(sessionId, now() + failureCooldownMs);
  }

  function recordCompactAt(groupId) {
    try {
      repo.patchState(groupId, { lastCompactAt: now(), compactedTokens: 0 });
    } catch (err) {
      logger?.warn?.(`[qq-memory] 记录压缩时间失败：${err instanceof Error ? err.message : err}`);
    }
  }

  /**
   * 检查并压缩一个会话（`handleEvent` 里 turn/end 调用，也可手动/测试直调）。
   * @returns {Promise<{ok: boolean, reason: string, [key: string]: any}>}
   */
  async function compactSession(session) {
    if (disposed) return { ok: false, reason: 'disposed' };
    if (compaction.enabled === false) return { ok: false, reason: 'disabled' };
    const sessionId = session?.id;
    if (typeof sessionId !== 'string' || sessionId.length === 0) return { ok: false, reason: 'no-session' };

    // 只有映射到 QQ 群的会话才压缩；普通 dsh 会话完全不动。
    const group = repo.groupForSession(sessionId);
    if (!group) return { ok: false, reason: 'not-qq' };

    const stamp = now();
    const coolUntil = Number(cooldown.get(sessionId) ?? 0);
    if (coolUntil > stamp) return { ok: false, reason: 'cooldown' };

    const state = repo.getState(group.id);
    const lastCompactAt = Number(state?.lastCompactAt ?? 0);
    if (lastCompactAt > 0 && stamp - lastCompactAt < minIntervalMs) {
      return { ok: false, reason: 'interval' };
    }

    const tokens = await measureTokens(session);
    if (tokens === null) return { ok: false, reason: 'no-meter' };
    if (tokens < compactTokens) return { ok: false, reason: 'below-threshold', tokens };

    const agent = await resolveAgent(session);
    if (!agent) return { ok: false, reason: 'no-agent', tokens };
    if (agent.status !== 'idle') return { ok: false, reason: 'busy', tokens };

    // 归档会话的回合会被宿主 pre-step 直接拒绝，压缩没有意义。
    if (typeof isArchived === 'function' && isArchived(sessionId)) {
      return { ok: false, reason: 'archived' };
    }

    let engine = null;
    try {
      // 新宿主：agentPresets.serviceFor 已变模块函数，统一走适配层双路径。
      engine = typeof serviceFor === 'function'
        ? await serviceFor(agent, 'compaction')
        : safeGet('agentPresets')?.serviceFor?.(agent, 'compaction');
      if (!engine) engine = safeGet('compaction') ?? null;
    } catch (err) {
      logger?.debug?.(`[qq-memory] 解析 compaction 服务失败：${err instanceof Error ? err.message : err}`);
      engine = safeGet('compaction') ?? null;
    }
    if (!engine || typeof engine.compactNow !== 'function') {
      markCooldown(sessionId);
      logger?.debug?.('[qq-memory] 压缩服务不可用，跳过会话压缩');
      return { ok: false, reason: 'unavailable' };
    }

    const agentContext = {
      session: agent.session ?? session,
      options: {
        provider: agent.options?.provider,
        model: agent.options?.model,
      },
      runMaintenance: typeof agent.runMaintenance === 'function'
        ? agent.runMaintenance.bind(agent)
        : async () => undefined,
    };

    try {
      const signal = typeof deps.createSignal === 'function'
        ? deps.createSignal()
        : new AbortController().signal;
      const result = await engine.compactNow(agentContext, signal);
      const shadowed = result === null ? 0 : Number(result?.shadowedSeqs?.length ?? 0);
      const shadowedTokens = result === null ? 0 : Number(result?.shadowedTokenCount ?? 0);
      cooldown.delete(sessionId);
      recordCompactAt(group.id);
      logger?.info?.(`[qq-memory] 会话压缩完成 session=${sessionId} shadowed=${shadowed} tokens=${shadowedTokens}`);
      return { ok: true, reason: 'compacted', groupId: group.id, shadowed, tokens: shadowedTokens };
    } catch (err) {
      const code = err?.code;
      const message = err instanceof Error ? err.message : String(err);
      // summary = 摘要没有更小 = 历史不足以压缩，属正常结果而非失败。
      if (code === 'summary') {
        recordCompactAt(group.id);
        return { ok: true, reason: 'nothing-to-compact', groupId: group.id, shadowed: 0, tokens: 0 };
      }
      markCooldown(sessionId);
      if (EXPECTED_ERROR_CODES.has(code)) {
        logger?.warn?.(`[qq-memory] 压缩未执行（${code}，冷却 ${Math.round(failureCooldownMs / 1000)}s）：${message}`);
        return { ok: false, reason: 'failed', code, message };
      }
      logger?.warn?.(`[qq-memory] 压缩失败（冷却 ${Math.round(failureCooldownMs / 1000)}s）：${message}`);
      return { ok: false, reason: 'failed', code, message };
    }
  }

  /**
   * `session/event` 监听器体（单独导出便于测试直接调用，不依赖真实 Cordis）。
   * 只在 turn/end 后检查；assistant/message.usage 仅记录 debug 日志，不再累加。
   */
  async function handleEvent(session, event) {
    try {
      if (disposed) return { ok: false, reason: 'disposed' };
      if (event?.type === 'assistant/message') {
        const usage = event?.data?.message?.usage ?? event?.data?.usage ?? null;
        if (usage) {
          logger?.debug?.(
            `[qq-memory] assistant usage input=${usage.inputTokens ?? 0} output=${usage.outputTokens ?? 0}（仅日志，不累加）`,
          );
        }
        return { ok: false, reason: 'ignored' };
      }
      if (event?.type !== 'turn/end') return { ok: false, reason: 'ignored' };
      return await compactSession(session);
    } catch (err) {
      logger?.warn?.(`[qq-memory] 压缩检查异常（已忽略）：${err instanceof Error ? err.message : err}`);
      return { ok: false, reason: 'error', message: err instanceof Error ? err.message : String(err) };
    }
  }

  const listen = (handler) => {
    if (typeof onSessionEvent === 'function') return onSessionEvent(handler);
    if (typeof ctx?.on === 'function') return ctx.on('session/event', handler);
    return undefined;
  };
  disposer = listen((session, event) => {
    void handleEvent(session, event).catch((err) => {
      logger?.warn?.(`[qq-memory] 压缩事件处理异常：${err instanceof Error ? err.message : err}`);
    });
  });

  function dispose() {
    disposed = true;
    try {
      disposer?.();
    } catch {
      /* 忽略 */
    }
    disposer = null;
    cooldown.clear();
  }

  return {
    handleEvent,
    compactSession,
    dispose,
    /** 便于测试/状态展示。 */
    get cooldownCount() {
      return cooldown.size;
    },
  };
}
