/**
 * 配置解析与默认值。
 *
 * 宿主通过 Schemastery 校验后传入的 config 已经带默认值；这里再做一次
 * 归一化/派生（路径展开、绝对化、边界裁剪），保证核心逻辑拿到的是确定形状。
 * 单测/脚本也可以不经过宿主直接调用 resolveConfig。
 */
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { INTENT_DEFAULTS } from './extract/intent.js';

export const DEFAULT_DATA_DIR = join(homedir(), '.dsh', 'qq-memory');

function expandHome(value) {
  const text = String(value ?? '').trim();
  if (text === '~') return homedir();
  if (text.startsWith('~/') || text.startsWith('~\\')) return join(homedir(), text.slice(2));
  return text;
}

function toAbsolute(value, fallback) {
  const expanded = expandHome(value);
  const target = expanded.length > 0 ? expanded : fallback;
  return isAbsolute(target) ? target : resolve(target);
}

function clampInt(value, min, max, fallback) {
  const number = Math.trunc(Number(value));
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function bool(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

/** 提炼/判断调用的 reasoning effort（只接受 deepseek 适配器支持的四档）。 */
const REASONING_EFFORTS = new Set(['off', 'low', 'high', 'max']);
function reasonEffort(value, fallback) {
  const text = String(value ?? '').trim().toLowerCase();
  return REASONING_EFFORTS.has(text) ? text : fallback;
}

function strArray(value) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item ?? '').trim()).filter(Boolean);
}

/**
 * @param {any} raw 插件配置（可缺省字段）
 * @returns 归一化后的配置对象
 */
export function resolveConfig(raw = {}) {
  const dataDir = toAbsolute(raw.dataDir ?? process.env.QQ_MEMORY_DATA_DIR ?? '', DEFAULT_DATA_DIR);
  const dbPath = toAbsolute(raw.dbPath ?? '', join(dataDir, 'memory.db'));
  const mediaDir = toAbsolute(raw.mediaDir ?? '', join(dataDir, 'media'));
  const capture = raw.capture ?? {};
  const extraction = raw.extraction ?? {};
  const injection = raw.injection ?? {};
  const compaction = raw.compaction ?? {};
  const stickers = raw.stickers ?? {};

  return {
    enabled: bool(raw.enabled, true),
    dataDir,
    dbPath,
    mediaDir,
    debug: bool(raw.debug, false),
    retentionDays: clampInt(raw.retentionDays, 0, 3650, 90),
    capture: {
      storeMedia: bool(capture.storeMedia, true),
      maxMediaMB: clampInt(capture.maxMediaMB, 1, 500, 20),
      groupAllow: strArray(capture.groupAllow),
      captionImages: bool(capture.captionImages, false),
      // false=不跳过；true/缺省=默认命令集；数组=自定义命令名（大小写不敏感）
      skipCommands: capture.skipCommands === false
        ? false
        : (Array.isArray(capture.skipCommands) ? strArray(capture.skipCommands) : true),
    },
    extraction: {
      enabled: bool(extraction.enabled, true),
      provider: String(extraction.provider ?? '').trim(),
      model: String(extraction.model ?? '').trim(),
      batchMessages: clampInt(extraction.batchMessages, 10, 5000, 100),
      batchTokens: clampInt(extraction.batchTokens, 500, 200000, 6000),
      maxMessagesPerRun: clampInt(extraction.maxMessagesPerRun, 10, 5000, 120),
      maxInputChars: clampInt(extraction.maxInputChars, 1000, 100000, 12000),
      maxOutputTokens: clampInt(extraction.maxOutputTokens, 200, 16000, 6000),
      maxRunsPerDay: clampInt(extraction.maxRunsPerDay, 1, 500, 24),
      temperature: clampNumber(extraction.temperature, 0, 2, 0.2),
      // 'off' 关闭思考：deepseek-flash 默认 effort=high，思考 token 会吃满 maxOutputTokens，
      // 导致「没有返回文本」或 JSON 被截断（2026-10-30 实测 failed run）。
      reasoningEffort: reasonEffort(extraction.reasoningEffort, 'off'),
      // 评价/总结意图触发：显式或隐式让人评价话题/群聊时立即提炼（不等 100 条阈值）。
      intentTrigger: {
        enabled: bool(extraction.intentTrigger?.enabled, INTENT_DEFAULTS.enabled),
        cooldownMs: clampInt(extraction.intentTrigger?.cooldownMs, 5_000, 3_600_000, INTENT_DEFAULTS.cooldownMs),
        keywords: strArray(extraction.intentTrigger?.keywords ?? INTENT_DEFAULTS.keywords),
      },
    },
    injection: {
      enabled: bool(injection.enabled, true),
      maxChars: clampInt(injection.maxChars, 200, 20000, 1400),
      maxMembers: clampInt(injection.maxMembers, 1, 30, 8),
      maxMemories: clampInt(injection.maxMemories, 1, 30, 6),
      maxMemes: clampInt(injection.maxMemes, 0, 30, 6),
      cacheTtlMs: clampInt(injection.cacheTtlMs, 1000, 600000, 60000),
    },
    compaction: {
      enabled: bool(compaction.enabled, true),
      compactTokens: clampInt(compaction.compactTokens, 4000, 2000000, 60000),
      minIntervalMinutes: clampInt(compaction.minIntervalMinutes, 1, 1440, 30),
    },
    stickers: {
      enabled: bool(stickers.enabled, true),
      maxMB: clampInt(stickers.maxMB, 1, 20, 2),
      backfill: bool(stickers.backfill, true),
      poolFallback: bool(stickers.poolFallback, true),
      tagging: {
        enabled: bool(stickers.tagging?.enabled, true),
        provider: String(stickers.tagging?.provider ?? '').trim(),
        model: String(stickers.tagging?.model ?? '').trim(),
        maxTokens: clampInt(stickers.tagging?.maxTokens, 64, 4000, 400),
        temperature: clampNumber(stickers.tagging?.temperature, 0, 2, 0.2),
        timeoutMs: clampInt(stickers.tagging?.timeoutMs, 5_000, 300_000, 120_000),
        reasoningEffort: reasonEffort(stickers.tagging?.reasoningEffort, 'off'),
      },
    },
    tools: {
      enabled: bool(raw.tools?.enabled, true),
    },
    ui: {
      graphMaxNodes: clampInt(raw.ui?.graphMaxNodes, 10, 1000, 150),
    },
  };
}
