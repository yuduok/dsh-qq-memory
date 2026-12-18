/**
 * 提炼调度器：后台串行执行「取窗口 → 调模型 → JSON 解析 → 事务写入」。
 *
 * 关键约束（docs/memory-design.md §5 + docs/runtime-api.md）：
 * - 每群同一时刻最多一个 run；失败指数退避；每日限额；
 * - 提炼失败绝不影响聊天（noteMessage/定时器都吞异常 + warn）；
 * - 任何写入失败都不推水位（由 apply 的事务保证）；
 * - 模型不可用时只 warn 一次并暂停自动提炼；
 * - 运行时零 `@deepseek-ai/*` import：直接消费 llm.stream 的 chunk（profile 里
 *   Node 解析到的是 0.1.1-rc.2 旧包，与宿主 0.2.x 不兼容，见 runtime-api.md §10.4）。
 *
 * 纯函数（策略/提示词/写入）分别在 policy.js / prompt.js / apply.js，
 * 本文件只做编排，便于测试注入假 llm / 假时钟。
 */
import { backoffMs, bumpDailyRuns, decideExtraction, estimateBatchTokens } from './policy.js';
import { buildExtractionInput, parseExtractionOutput } from './prompt.js';
import { applyExtraction } from './apply.js';

const DEFAULT_DEBOUNCE_MS = 1_500;
const MIN_RETRY_DELAY_MS = 2_000;
const MAX_RETRY_DELAY_MS = 30 * 60_000;
const DEFAULT_RECHECK_MS = 5 * 60_000;
/** 群会话正在跑回合时，提炼推迟多久再检查（避免和聊天抢模型/限流）。 */
const DEFER_WHILE_RUNNING_MS = 30_000;

/** 模型路由不可用（配置缺失 / resolveModel 没返回 provider+model）。 */
export class ModelUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ModelUnavailableError';
    this.code = 'MODEL_UNAVAILABLE';
  }
}

/** 模型返回文本不是合法提炼 JSON（会以 temperature 0 重试一次）。 */
export class ExtractionJsonError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = 'ExtractionJsonError';
    this.code = 'EXTRACTION_JSON';
    this.cause = cause;
  }
}

/** 安全读取 Cordis 服务：优先 ctx.get（不受 inject 守卫限制），回退属性访问。 */
function probeService(ctx, name) {
  try {
    const service = typeof ctx?.get === 'function' ? ctx.get(name) : undefined;
    if (service !== undefined && service !== null) return service;
  } catch {
    /* ctx.get 不可用或服务未注册 */
  }
  try {
    return ctx?.[name];
  } catch {
    return undefined;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return null;
}

/**
 * 解析提炼模型路由。
 * 外层（index.js / createPlugin）已经解析好 config.extraction.* 与宿主默认模型，
 * 通过 resolveModel 回调返回 `{provider, model}`；本模块不再自己读 agentDefaultModel。
 *
 * @param {{config?: any, resolveModel?: Function}} deps
 * @returns {Promise<{provider: string, model: string}>}
 * @throws {ModelUnavailableError}
 */
export async function resolveExtractionRoute({ config, resolveModel } = {}) {
  if (typeof resolveModel === 'function') {
    let value;
    try {
      value = await resolveModel();
    } catch (err) {
      throw new ModelUnavailableError(`resolveModel 调用失败：${err instanceof Error ? err.message : err}`);
    }
    const provider = firstString(value?.provider);
    const model = firstString(value?.model);
    if (provider && model) return { provider, model };
    throw new ModelUnavailableError('resolveModel 未返回有效的 provider/model');
  }
  const provider = firstString(config?.extraction?.provider);
  const model = firstString(config?.extraction?.model);
  if (provider && model) return { provider, model };
  throw new ModelUnavailableError('未提供 resolveModel，且 config.extraction.provider/model 未配置');
}

/**
 * @param {{
 *   ctx: any,
 *   repo: any,
 *   config: any,
 *   logger: any,
 *   resolveModel?: () => Promise<{provider: string, model: string}|null> | {provider: string, model: string}|null,
 *   onExtracted?: (groupId: string, summary: any) => void,
 *   now?: () => number,
 *   setTimer?: typeof setTimeout,
 *   clearTimer?: typeof clearTimeout,
 *   debounceMs?: number,
 *   signal?: AbortSignal,
 * }} deps
 */
export function createExtractor(deps) {
  const { ctx, repo, config, logger } = deps ?? {};
  if (!repo) throw new Error('createExtractor 需要 repo');
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const setTimer = typeof deps.setTimer === 'function' ? deps.setTimer : setTimeout;
  const clearTimer = typeof deps.clearTimer === 'function' ? deps.clearTimer : clearTimeout;
  const debounceMs = Number.isFinite(Number(deps.debounceMs)) ? Math.max(0, Number(deps.debounceMs)) : DEFAULT_DEBOUNCE_MS;
  const extractionConfig = config?.extraction ?? {};

  /** groupId → {timer, running, dirty, intent, lastIntentAt} */
  const groups = new Map();
  let disposed = false;
  let modelDisabled = false;
  let warnedModel = false;

  function groupEntry(groupId) {
    let entry = groups.get(groupId);
    if (!entry) {
      entry = { timer: null, running: false, dirty: false, intent: false, lastIntentAt: 0 };
      groups.set(groupId, entry);
    }
    return entry;
  }

  function clearEntryTimer(entry) {
    if (entry?.timer !== null && entry?.timer !== undefined) {
      try {
        clearTimer(entry.timer);
      } catch {
        /* 忽略 */
      }
      entry.timer = null;
    }
  }

  function canWork() {
    return !disposed && extractionConfig.enabled !== false && !modelDisabled;
  }

  /**
   * 调一次提炼模型。运行时零 import：直接消费 llm.stream 的 chunk。
   * 只取 text-delta 文本、usage、finish；finish 为 error/aborted 时抛错。
   */
  async function callLlm(route, system, user, temperature) {
    // 注意：Cordis 有服务访问守卫，插件未在 inject 里声明 'llm' 时直接读 ctx.llm 会抛
    // `cannot get property "llm" without inject`；用 ctx.get('llm') 绕过守卫（运行时实测）。
    const llm = probeService(ctx, 'llm');
    if (!llm || typeof llm.stream !== 'function') {
      throw new Error('llm 服务不可用（ctx.get(\'llm\').stream 缺失）');
    }
    const messages = [{ role: 'user', content: [{ type: 'text', text: user }] }];
    const options = {
      provider: route.provider,
      model: route.model,
      system,
      messages,
      temperature,
      maxTokens: extractionConfig.maxOutputTokens,
    };
    // 关键：deepseek-flash 适配器默认 reasoningEffort=high，思考 token 与正文共享 maxTokens。
    // 2026-10-30 实测：3000 token 全被思考吃满 → 「没有返回文本」；加大后又把 JSON 截断。
    // 提炼是结构化抽取，不需要长思考，默认 off（可用 extraction.reasoningEffort 覆盖）。
    if (typeof extractionConfig.reasoningEffort === 'string' && extractionConfig.reasoningEffort.length > 0) {
      options.reasoningEffort = extractionConfig.reasoningEffort;
    }
    if (extractionConfig.topP !== undefined) options.topP = extractionConfig.topP;
    if (deps.signal !== undefined) options.signal = deps.signal;

    let text = '';
    let usage = null;
    let finish = null;
    for await (const chunk of llm.stream(options)) {
      if (chunk?.type === 'text-delta') text += chunk.text ?? '';
      else if (chunk?.type === 'usage') usage = chunk.usage ?? null;
      else if (chunk?.type === 'finish') finish = chunk.reason ?? null;
      else if (chunk?.type === 'block-end' && isPlainObject(chunk.block) && chunk.block.type === 'text') {
        // 兼容只发 block-end、不发 text-delta 的适配器
        if (!text) text = String(chunk.block.text ?? '');
      }
    }
    if (finish?.kind === 'error' || finish?.kind === 'aborted') {
      throw new Error(finish?.failure?.message ?? `提炼模型请求失败（${finish.kind}）`);
    }
    text = text.trim();
    if (!text) {
      const detail = finish?.kind === 'length'
        ? `输出达到 maxOutputTokens=${extractionConfig.maxOutputTokens} 上限，思考/输出 token 用尽`
        : '模型没有输出任何文本（可能全部消耗在思考块）';
      throw new Error(`提炼模型没有返回文本：${detail}`);
    }
    return { text, usage, finish };
  }

  async function routeForRun() {
    return resolveExtractionRoute({ config, resolveModel: deps.resolveModel });
  }

  function markModelUnavailable(error) {
    modelDisabled = true;
    if (!warnedModel) {
      warnedModel = true;
      const message = error instanceof Error ? error.message : String(error);
      // 外层 createPlugin 的 resolveModel 已经负责 warn；这里只在没有外层回调时补一条。
      const log = typeof deps.resolveModel === 'function' ? logger?.debug : logger?.warn;
      log?.call(
        logger,
        `[qq-memory] 提炼模型不可用，自动提炼已暂停（聊天不受影响）：${message}`,
      );
    }
  }

  function scheduleRetry(groupId, delayMs) {
    const entry = groupEntry(groupId);
    if (!canWork() || entry.running) return;
    clearEntryTimer(entry);
    const delay = Math.min(MAX_RETRY_DELAY_MS, Math.max(0, Math.trunc(Number(delayMs) || 0)));
    if (delay <= 0) return;
    entry.timer = setTimer(() => {
      entry.timer = null;
      void runScheduled(groupId);
    }, delay);
    entry.timer?.unref?.();
  }

  function scheduleGroup(groupId, delayMs = debounceMs) {
    if (!canWork()) return;
    const entry = groupEntry(groupId);
    if (entry.timer !== null || entry.running) return;
    entry.timer = setTimer(() => {
      entry.timer = null;
      void runScheduled(groupId);
    }, Math.max(0, Math.trunc(Number(delayMs) || 0)));
    entry.timer?.unref?.();
  }

  async function runScheduled(groupId) {
    if (!canWork()) return;
    const entry = groupEntry(groupId);
    if (entry.running) return;
    // 本轮是否由「评价/总结意图」触发：execute 前消费掉，避免失败重试时一直强触发。
    const intent = entry.intent === true;
    entry.intent = false;
    let outcome;
    try {
      outcome = await execute(groupId, 'auto', { manual: false, intent });
    } catch (err) {
      logger?.warn?.(`[qq-memory] 提炼调度异常：${err instanceof Error ? err.message : err}`);
      return;
    }
    try {
      if (modelDisabled || disposed) return;
      if (outcome.ok) {
        if (repo.countPending(groupId) > 0) entry.dirty = true;
        if (entry.dirty) scheduleGroup(groupId, 50);
        return;
      }
      if (outcome.reason === 'error') {
        scheduleRetry(groupId, outcome.nextExtractAt ? outcome.nextExtractAt - now() : MIN_RETRY_DELAY_MS);
        return;
      }
      if (outcome.reason === 'backoff') {
        const state = repo.getState(groupId);
        scheduleRetry(groupId, (Number(state?.nextExtractAt ?? 0) || now()) - now());
        return;
      }
      // not-enough：不设时间兜底（已移除闲置触发）。未达条数/token 的消息只会在
      // 新消息继续累积、或用户手动触发时处理。
      if (outcome.reason === 'not-enough') return;
    } catch (err) {
      logger?.debug?.(`[qq-memory] 安排下次提炼失败：${err instanceof Error ? err.message : err}`);
    } finally {
      if (entry.dirty && canWork() && !entry.running) scheduleGroup(groupId, 50);
    }
  }

  /**
   * 执行一次提炼（policy 检查 + 取窗口 + LLM + 写入）。
   * JSON 解析失败会以 temperature=0 重试一次；仍失败则不写库、不推水位。
   * @returns {Promise<{ok: boolean, reason: string, [key: string]: any}>}
   */
  async function execute(groupId, trigger, opts = {}) {
    const manual = opts.manual === true;
    if (disposed) return { ok: false, reason: 'disposed' };
    if (extractionConfig.enabled === false) return { ok: false, reason: 'disabled' };
    if (modelDisabled) return { ok: false, reason: 'model-unavailable' };
    const entry = groupEntry(groupId);
    if (entry.running) return { ok: false, reason: 'busy' };

    const group = repo.getGroup(groupId);
    if (!group) return { ok: false, reason: 'unknown-group' };

    // interrupt 模式同一 turn 可含多条消息；主回合 running 时先让路（手动 run 除外）。
    if (!manual && typeof deps.isSessionBusy === 'function' && deps.isSessionBusy(groupId) === true) {
      scheduleGroup(groupId, DEFER_WHILE_RUNNING_MS);
      return { ok: false, reason: 'session-running' };
    }

    entry.running = true;
    entry.dirty = false;
    try {
      const state = repo.getState(groupId);
      const batch = repo.pendingMessages(groupId, extractionConfig.maxMessagesPerRun ?? 500);
      if (!manual) {
        const stats = repo.pendingStats(groupId);
        const decision = decideExtraction({
          config,
          state,
          pending: {
            count: stats.count,
            tokens: estimateBatchTokens(batch),
            oldestTs: stats.oldestTs,
            intent: opts.intent === true,
          },
          now: now(),
        });
        if (!decision.ok) return { ok: false, reason: decision.reason };
        trigger = decision.trigger;
      } else if (batch.length === 0) {
        return { ok: false, reason: 'empty' };
      }

      const { system, user, window } = buildExtractionInput({
        group,
        members: repo.topMembers(groupId, 12),
        episodes: repo.recentEpisodeSummaries(groupId, 3),
        memories: repo.listMemories(groupId, { limit: 20 }),
        messages: batch,
        config,
      });
      if (window.length === 0) return { ok: false, reason: 'empty' };

      let route;
      try {
        route = await routeForRun();
      } catch (err) {
        markModelUnavailable(err);
        return { ok: false, reason: 'model-unavailable' };
      }

      const startedAt = now();
      const lastWindowMessage = window[window.length - 1];
      let runId = null;
      let usage = null;
      try {
        runId = repo.startRun({
          groupId,
          trigger,
          fromMessageId: window[0].id,
          toMessageId: lastWindowMessage.id,
          messageCount: window.length,
          model: `${route.provider}/${route.model}`,
        });

        // 第一次尝试用配置温度；JSON 解析失败则 temperature=0 重试一次。
        let response;
        let parsed;
        try {
          response = await callLlm(route, system, user, extractionConfig.temperature);
          usage = mergeUsage(usage, response.usage);
          parsed = parseJsonOrThrow(response.text);
        } catch (err) {
          if (!(err instanceof ExtractionJsonError)) throw err;
          logger?.warn?.(`[qq-memory] 提炼 JSON 解析失败，temperature=0 重试一次：${err.message}`);
          response = await callLlm(route, system, user, 0);
          usage = mergeUsage(usage, response.usage);
          parsed = parseJsonOrThrow(response.text);
        }
        if (parsed && parsed.__salvaged === true) {
          logger?.warn?.(
            `[qq-memory] 提炼输出被截断，已按最后一个完整字段修复（group=${groupId}，`
            + `建议调小 extraction.maxMessagesPerRun 或调大 maxOutputTokens）`,
          );
        }

        const applied = applyExtraction({
          repo,
          group,
          messages: window,
          extraction: parsed,
          runId,
          now: now(),
          state,
          trigger,
        });
        try {
          repo.finishRun(runId, {
            status: 'ok',
            inputTokens: usage?.inputTokens ?? null,
            outputTokens: usage?.outputTokens ?? null,
          });
        } catch (err) {
          logger?.warn?.(`[qq-memory] 记录提炼运行状态失败：${err instanceof Error ? err.message : err}`);
        }
        logger?.info?.(
          `[qq-memory] 提炼完成 group=${groupId} trigger=${trigger} messages=${window.length} `
          + `memories=${applied.memoryIds.length} entities=${applied.entityIds.length} relations=${applied.relationIds.length}`,
        );
        if (typeof deps.onExtracted === 'function') {
          try {
            deps.onExtracted(groupId, applied);
          } catch (err) {
            logger?.warn?.(`[qq-memory] 提炼完成回调异常：${err instanceof Error ? err.message : err}`);
          }
        }
        return {
          ok: true,
          reason: 'ok',
          trigger,
          runId,
          episodeId: applied.episodeId,
          messageCount: window.length,
          memoryCount: applied.memoryIds.length,
          durationMs: now() - startedAt,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (runId !== null) {
          try {
            repo.finishRun(runId, {
              status: 'failed',
              error: message,
              inputTokens: usage?.inputTokens ?? null,
              outputTokens: usage?.outputTokens ?? null,
            });
          } catch {
            /* 运行状态记录失败不覆盖主错误 */
          }
        }
        const failCount = Number(state?.failCount ?? 0) + 1;
        const delay = backoffMs(failCount);
        const daily = bumpDailyRuns(state, now());
        try {
          repo.patchState(groupId, {
            failCount,
            lastExtractAt: startedAt,
            nextExtractAt: now() + delay,
            runsToday: daily.runsToday,
            runsDay: daily.runsDay,
          });
        } catch (stateErr) {
          logger?.warn?.(`[qq-memory] 更新失败退避状态失败：${stateErr instanceof Error ? stateErr.message : stateErr}`);
        }
        logger?.warn?.(`[qq-memory] 提炼失败（第 ${failCount} 次，${Math.round(delay / 1000)}s 后重试）：${message}`);
        return { ok: false, reason: 'error', error: message, runId, failCount, nextExtractAt: now() + delay };
      }
    } finally {
      entry.running = false;
    }
  }

  function parseJsonOrThrow(text) {
    try {
      return parseExtractionOutput(text);
    } catch (err) {
      throw new ExtractionJsonError(err instanceof Error ? err.message : String(err), err);
    }
  }

  /** 采集侧逐条调用：只计数/置 dirty 并安排一次延迟检查，不同步重算。 */
  function noteMessage(groupId) {
    if (!canWork() || typeof groupId !== 'string' || groupId.length === 0) return;
    const entry = groupEntry(groupId);
    entry.dirty = true;
    scheduleGroup(groupId);
  }

  /**
   * 「有人显式/隐式让机器人评价话题或群聊」时调用：跳过条数/token 阈值，
   * 立即安排一次提炼（受每群 cooldownMs 冷却、每日上限与失败退避约束）。
   * @returns {boolean} 是否真的安排了意图触发（冷却中返回 false，但仍会正常排一次检查）
   */
  function noteIntent(groupId) {
    if (!canWork() || typeof groupId !== 'string' || groupId.length === 0) return false;
    const intentConfig = extractionConfig.intentTrigger ?? {};
    if (intentConfig.enabled === false) return false;
    const entry = groupEntry(groupId);
    const at = now();
    const cooldownMs = Math.max(0, Number(intentConfig.cooldownMs) || 0);
    if (entry.lastIntentAt > 0 && at - entry.lastIntentAt < cooldownMs) {
      // 冷却中：不额外打模型，但把消息记为 dirty，等正常阈值或下一次意图再处理。
      entry.dirty = true;
      scheduleGroup(groupId);
      return false;
    }
    entry.lastIntentAt = at;
    entry.intent = true;
    entry.dirty = true;
    // 清掉 noteMessage 排的 debounce 定时器，立刻跑（延迟 0）。
    clearEntryTimer(entry);
    scheduleGroup(groupId, 0);
    logger?.debug?.(`[qq-memory] 评价意图触发提炼：group=${groupId}`);
    return true;
  }

  /** 手动/测试触发一次提炼（HTTP POST /extract 用）。 */
  async function runNow(groupId, trigger = 'manual') {
    if (typeof groupId !== 'string' || groupId.length === 0) return { ok: false, reason: 'invalid-group' };
    if (disposed) return { ok: false, reason: 'disposed' };
    if (extractionConfig.enabled === false) return { ok: false, reason: 'disabled' };
    if (modelDisabled) return { ok: false, reason: 'model-unavailable' };
    const group = repo.getGroup(groupId);
    if (!group) return { ok: false, reason: 'unknown-group' };
    if (groupEntry(groupId).running) return { ok: false, reason: 'busy' };
    const outcome = await execute(groupId, trigger || 'manual', { manual: trigger === 'manual' || trigger === 'backfill' });
    // 手动 run 不经过 runScheduled 的 finally：执行期间 noteIntent/noteMessage 攒下的
    // intent/dirty 必须补一次调度，否则安静群要等下一条消息才会提炼。
    const entry = groupEntry(groupId);
    if ((entry.intent || entry.dirty) && canWork() && !entry.running) scheduleGroup(groupId, 0);
    return outcome;
  }

  function dispose() {
    disposed = true;
    for (const entry of groups.values()) {
      clearEntryTimer(entry);
      entry.dirty = false;
    }
    groups.clear();
  }

  return {
    noteMessage,
    noteIntent,
    scheduleGroup,
    runNow,
    dispose,
    /** 便于测试/状态展示。 */
    get disabled() {
      return disposed || modelDisabled;
    },
    get modelDisabled() {
      return modelDisabled;
    },
  };
}

/** 汇总两次尝试的 usage（重试时都记录，便于成本排查）。 */
function mergeUsage(previous, next) {
  if (!next) return previous;
  if (!previous) {
    return {
      inputTokens: Number(next.inputTokens ?? 0),
      outputTokens: Number(next.outputTokens ?? 0),
    };
  }
  return {
    inputTokens: Number(previous.inputTokens ?? 0) + Number(next.inputTokens ?? 0),
    outputTokens: Number(previous.outputTokens ?? 0) + Number(next.outputTokens ?? 0),
  };
}
