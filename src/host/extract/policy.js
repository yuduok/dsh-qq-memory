/**
 * 提炼触发策略：纯函数，零依赖（只依赖 util 的估算/日期工具）。
 *
 * 设计（docs/memory-design.md §5.1）：
 * - 新增未提炼消息数 ≥ batchMessages → count
 * - 未提炼消息估算 token ≥ batchTokens → token
 * - （刻意不做「闲置时长兜底」：没有达到条数/token 的消息，只在手动提炼时处理）
 * - 每群每日最多 maxRunsPerDay 次，失败指数退避（1→2→4…→30 分钟）
 *
 * 上层（extract/index.js）只负责取数据、调本模块、执行，测试可毫秒级覆盖全分支。
 */
import { dayKey, estimateTokens } from '../util/util.js';

/** 单条消息的固定估算开销（昵称 + 时间戳 + 格式字符）。 */
export const MESSAGE_OVERHEAD_TOKENS = 8;

export const POLICY_DEFAULTS = {
  batchMessages: 200,
  batchTokens: 6000,
  maxRunsPerDay: 24,
  backoffBaseMs: 60_000,
  backoffMaxMs: 30 * 60_000,
};

function intOr(value, fallback) {
  const number = Math.trunc(Number(value));
  return Number.isFinite(number) ? number : fallback;
}

/** 本轮待提炼消息的估算 token（含固定开销，保守估值）。 */
export function estimateBatchTokens(messages, overhead = MESSAGE_OVERHEAD_TOKENS) {
  if (!Array.isArray(messages)) return 0;
  let total = 0;
  for (const message of messages) {
    const content = typeof message === 'string' ? message : message?.content ?? '';
    total += estimateTokens(content) + overhead;
  }
  return total;
}

/**
 * 失败退避：failCount=1 → 1 分钟，2 → 2 分钟，3 → 4 分钟…上限 30 分钟。
 * @param {number} failCount 连续失败次数（0 表示没有失败）
 * @param {{baseMs?: number, maxMs?: number}} [opts]
 */
export function backoffMs(failCount, opts = {}) {
  const count = Math.max(0, intOr(failCount, 0));
  if (count === 0) return 0;
  const baseMs = Math.max(1, intOr(opts.baseMs, POLICY_DEFAULTS.backoffBaseMs));
  const maxMs = Math.max(baseMs, intOr(opts.maxMs, POLICY_DEFAULTS.backoffMaxMs));
  return Math.min(maxMs, baseMs * 2 ** Math.min(count - 1, 30));
}

/**
 * 每日运行计数：跨天时从 0 重新计数。
 * @returns {{runsToday: number, runsDay: string}}
 */
export function bumpDailyRuns(state, now = Date.now()) {
  const day = dayKey(now);
  const today = state?.runsDay === day ? Math.max(0, intOr(state?.runsToday, 0)) : 0;
  return { runsToday: today + 1, runsDay: day };
}

/** 当前是今天第几次运行（跨天归零）。 */
export function runsToday(state, now = Date.now()) {
  const day = dayKey(now);
  return state?.runsDay === day ? Math.max(0, intOr(state?.runsToday, 0)) : 0;
}

/**
 * 判定是否应该立刻提炼。
 *
 * 「意图触发」（pending.intent）跳过条数/token 阈值：有人显式/隐式让机器人评价
 * 话题或群聊时，不应死等 100 条；但仍尊重 backoff（失败退避）与每日上限。
 *
 * @param {{
 *   config: any,
 *   state?: any,
 *   pending: {count: number, tokens?: number, oldestTs?: number|null, intent?: boolean},
 *   now?: number,
 * }} input
 * @returns {{ok: true, trigger: 'count'|'token'|'intent'} | {ok: false, reason: 'disabled'|'empty'|'backoff'|'daily-limit'|'not-enough'}}
 */
export function decideExtraction(input) {
  const { config, state, pending } = input ?? {};
  const now = Number.isFinite(Number(input?.now)) ? Number(input.now) : Date.now();
  const extraction = config?.extraction ?? {};

  if (extraction.enabled === false) return { ok: false, reason: 'disabled' };

  const count = Math.max(0, intOr(pending?.count, 0));
  if (count === 0) return { ok: false, reason: 'empty' };

  // 失败退避优先于触发条件：退避期内不再打模型。
  const nextExtractAt = Number(state?.nextExtractAt ?? 0);
  if (Number.isFinite(nextExtractAt) && nextExtractAt > now) return { ok: false, reason: 'backoff' };

  const maxRuns = Math.max(1, intOr(extraction.maxRunsPerDay, POLICY_DEFAULTS.maxRunsPerDay));
  if (runsToday(state, now) >= maxRuns) return { ok: false, reason: 'daily-limit' };

  // 评价/总结意图：不等条数/token 阈值，立即让位给一次提炼。
  if (pending?.intent === true) return { ok: true, trigger: 'intent' };

  const batchMessages = Math.max(1, intOr(extraction.batchMessages, POLICY_DEFAULTS.batchMessages));
  if (count >= batchMessages) return { ok: true, trigger: 'count' };

  const batchTokens = Math.max(1, intOr(extraction.batchTokens, POLICY_DEFAULTS.batchTokens));
  const tokens = Math.max(0, intOr(pending?.tokens, 0));
  if (tokens >= batchTokens) return { ok: true, trigger: 'token' };

  return { ok: false, reason: 'not-enough' };
}
