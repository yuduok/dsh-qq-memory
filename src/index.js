/**
 * dsh-qq-memory —— QQ 群聊长期记忆系统（Cordis 插件入口）。
 *
 * 依赖 fork 版 @tencent-connect/dsh-qqbot 广播的两个事件：
 *   qqbot/inbound       每条入站消息（含未 @、含附件 URL）
 *   qqbot/session-bound dsh session ↔ QQ peer 绑定
 * 未安装 fork 插件时本插件安全空转（只提供可视化与手动能力）。
 */
import Schema from '@deepseek-ai/schemastery';
import { createMemoryPlugin } from './host/createPlugin.js';
import { INTENT_DEFAULTS } from './host/extract/intent.js';

export const name = 'qq-memory';

/** 依赖宿主 agents 服务（其余服务按需探测）。 */
export const inject = ['agents'];

const DataSchema = Schema.object({
  dataDir: Schema.string().default('').description('数据根目录（空 = ~/.dsh/qq-memory）'),
  dbPath: Schema.string().default('').description('SQLite 数据库路径（空 = <dataDir>/memory.db）'),
  mediaDir: Schema.string().default('').description('媒体目录（空 = <dataDir>/media）'),
  enabled: Schema.boolean().default(true).description('是否启用记忆系统'),
  retentionDays: Schema.number().default(90).description('L0 原始消息/媒体保留天数（0 = 永久）'),
  debug: Schema.boolean().default(false),
});

const CaptureSchema = Schema.object({
  storeMedia: Schema.boolean().default(true).description('是否把群图片/文件转存到本地'),
  maxMediaMB: Schema.number().default(20).description('单个媒体文件大小上限（MB）'),
  groupAllow: Schema.array(Schema.string()).default([]).description('只采集这些群 openid（空 = 全部）'),
  captionImages: Schema.boolean().default(false).description('是否用视觉模型给图片生成文字描述（预留，默认关）'),
  skipCommands: Schema.union([Schema.boolean(), Schema.array(Schema.string())]).default(true)
    .description('是否跳过机器人斜杠命令；也可传命令名数组自定义（false=不跳过）'),
});

const IntentTriggerSchema = Schema.object({
  enabled: Schema.boolean().default(INTENT_DEFAULTS.enabled)
    .description('有人显式/隐式让机器人评价话题或群聊时，立即触发一次提炼（跳过条数阈值）'),
  cooldownMs: Schema.number().default(INTENT_DEFAULTS.cooldownMs)
    .description('同群意图触发的最小间隔(ms)，防止连续刷提炼'),
  keywords: Schema.array(Schema.string()).default([...INTENT_DEFAULTS.keywords])
    .description('追加的意图关键词（子串匹配；内置评价/看法/总结/群聊近况等模式）'),
});

const ExtractionSchema = Schema.object({
  enabled: Schema.boolean().default(true).description('是否启用后台提炼'),
  provider: Schema.string().default('').description('提炼用 LLM provider（空 = 跟随宿主默认模型）'),
  model: Schema.string().default('').description('提炼用 LLM model（空 = 跟随宿主默认模型）'),
  batchMessages: Schema.number().default(100).description('累计多少条新消息触发一次提炼'),
  batchTokens: Schema.number().default(6000).description('未提炼消息估算 token 达到多少触发'),
  maxMessagesPerRun: Schema.number().default(120).description('单次提炼最多纳入的消息条数'),
  maxInputChars: Schema.number().default(12000).description('单次提炼输入字符上限'),
  maxOutputTokens: Schema.number().default(6000).description('提炼输出 token 上限'),
  maxRunsPerDay: Schema.number().default(24).description('每群每日提炼次数上限'),
  temperature: Schema.number().default(0.2).description('提炼温度'),
  reasoningEffort: Schema.union(['off', 'low', 'high', 'max']).default('off')
    .description('提炼调用的思考档位（off=不思考，避免思考 token 吃满输出预算导致 JSON 截断）'),
  intentTrigger: IntentTriggerSchema.default({
    enabled: INTENT_DEFAULTS.enabled,
    cooldownMs: INTENT_DEFAULTS.cooldownMs,
    keywords: [...INTENT_DEFAULTS.keywords],
  }),
});

const StickerSchema = Schema.object({
  enabled: Schema.boolean().default(true).description('是否收集/使用群表情包'),
  maxMB: Schema.number().default(2).description('可收录为表情包的图片大小上限（MB）'),
  backfill: Schema.boolean().default(true).description('启动时从历史消息回填表情包'),
  poolFallback: Schema.boolean().default(true).description('本群表情包为空时是否借用其它群的池子'),
  tagging: Schema.object({
    enabled: Schema.boolean().default(true).description('是否允许在群记 UI 点按钮调用视觉模型给未打标表情包打标签'),
    provider: Schema.string().default('').description('打标签视觉模型 provider（空 = 跟随宿主默认模型）'),
    model: Schema.string().default('').description('打标签视觉模型 model（空 = 跟随宿主默认模型）'),
    maxTokens: Schema.number().default(400).description('打标签输出 token 上限'),
    temperature: Schema.number().default(0.2).description('打标签温度'),
    timeoutMs: Schema.number().default(120000).description('单次打标签超时时间（毫秒）'),
    reasoningEffort: Schema.union(['off', 'low', 'high', 'max']).default('off')
      .description('打标签思考档位（off=不思考，避免思考 token 吃满输出预算）'),
  }).default({
    enabled: true, provider: '', model: '', maxTokens: 400, temperature: 0.2,
    timeoutMs: 120000, reasoningEffort: 'off',
  }),
});

const InjectionSchema = Schema.object({
  enabled: Schema.boolean().default(true).description('回复时是否自动注入记忆'),
  maxChars: Schema.number().default(1400).description('注入文本字符预算'),
  maxMembers: Schema.number().default(8).description('注入的成员画像上限'),
  maxMemories: Schema.number().default(6).description('注入的相关记忆上限'),
  maxMemes: Schema.number().default(6).description('注入的热梗上限（0=不注入）'),
  cacheTtlMs: Schema.number().default(60000).description('注入内容缓存时长(ms)'),
});

const CompactionSchema = Schema.object({
  enabled: Schema.boolean().default(true).description('是否在会话 token 过多时自动压缩 QQ 会话上下文'),
  compactTokens: Schema.number().default(60000).description('累计输入 token 达到多少触发压缩'),
  minIntervalMinutes: Schema.number().default(30).description('两次压缩的最小间隔（分钟）'),
});

export const Config = Schema.object({
  enabled: Schema.boolean().default(true),
  dataDir: Schema.string().default(''),
  dbPath: Schema.string().default(''),
  mediaDir: Schema.string().default(''),
  retentionDays: Schema.number().default(90),
  debug: Schema.boolean().default(false),
  capture: CaptureSchema.default({
    storeMedia: true,
    maxMediaMB: 20,
    groupAllow: [],
    captionImages: false,
    skipCommands: true,
  }),
  extraction: ExtractionSchema.default({
    enabled: true,
    provider: '',
    model: '',
    batchMessages: 100,
    batchTokens: 6000,
    maxMessagesPerRun: 120,
    maxInputChars: 12000,
    maxOutputTokens: 6000,
    maxRunsPerDay: 24,
    temperature: 0.2,
    reasoningEffort: 'off',
    intentTrigger: {
      enabled: INTENT_DEFAULTS.enabled,
      cooldownMs: INTENT_DEFAULTS.cooldownMs,
      keywords: [...INTENT_DEFAULTS.keywords],
    },
  }),
  injection: InjectionSchema.default({
    enabled: true,
    maxChars: 1400,
    maxMembers: 8,
    maxMemories: 6,
    maxMemes: 6,
    cacheTtlMs: 60000,
  }),
  compaction: CompactionSchema.default({
    enabled: true,
    compactTokens: 60000,
    minIntervalMinutes: 30,
  }),
  stickers: StickerSchema.default({
    enabled: true,
    maxMB: 2,
    backfill: true,
    poolFallback: true,
    tagging: {
      enabled: true,
      provider: '',
      model: '',
      maxTokens: 400,
      temperature: 0.2,
      timeoutMs: 120000,
      reasoningEffort: 'off',
    },
  }),
  tools: Schema.object({
    enabled: Schema.boolean().default(true),
  }).default({ enabled: true }),
  ui: Schema.object({
    graphMaxNodes: Schema.number().default(150),
  }).default({ graphMaxNodes: 150 }),
});

/** Cordis 插件主体。 */
export async function apply(ctx, config) {
  const logger = ctx.logger ?? console;
  try {
    await createMemoryPlugin({ ctx, config, logger });
  } catch (err) {
    // 记忆系统初始化失败不得阻塞宿主启动/QQ 机器人本体
    logger.error?.(`[qq-memory] 初始化失败：${err instanceof Error ? err.stack ?? err.message : err}`);
  }
}
