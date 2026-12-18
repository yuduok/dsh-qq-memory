/**
 * 评价/总结意图检测：纯函数，零依赖。
 *
 * 用户要求（2026-11-14）：群里「显式或隐式地让机器人评价上述话题/群聊」时，
 * 记忆提炼不再死等 100 条阈值，应当马上归纳。
 *
 * 显式：评价/点评/锐评/怎么看/如何评价/看法/观点/总结/归纳/梳理/复盘/回顾/给点意见…
 * 隐式：①问群聊近况（最近大家在聊什么 / 群里最近怎么样）
 *       ②对「上述话题」（游戏/动漫/科技/投资）要看法（这版本怎么样 / 这手机值得买吗）
 *       ③向机器人征求看法（你觉得…怎么样 / 锐评一下）
 *
 * 只做文本启发式：宁可多触发（有每群冷却 + 每日上限兜底），也别漏掉真正要评价的场合。
 * 配置可通过 `extraction.intentTrigger.keywords` 追加自定义关键词（子串匹配）。
 */

/** 意图触发默认值（config.js 归一化与单测共用同一事实源）。 */
export const INTENT_DEFAULTS = {
  enabled: true,
  cooldownMs: 120_000,
  keywords: [],
};

/** 明确的「评价/点评」动词。 */
const EVAL_RE = /(评价|点评|锐评)/;

/** 征询看法的句式（含「看法/观点」、请人说说看）。
 * 「怎么看/如何看」不能裸匹配（「上课怎么看」是误判），要求有称呼前缀或指示宾语。 */
const OPINION_RE = /(如何评价|怎么评价|怎样评价|(你|你们|大家|各位|群友).{0,6}(怎么看|如何看)|(怎么看|如何看)(这个|这波|这事|这件事|此事|这|那|上述|我们)|怎么看待|如何看待|有什么看法|有啥看法|什么看法|什么观点|有啥观点|你的看法|你的观点|看法|观点|意见如何|有什么意见|(说说|聊聊)(一下|看|你对|你的))/;

/** 总结/归纳类请求（要求是「做一下」的口吻，避免「你总结的很好」这种陈述误触发）。 */
const SUMMARY_RE = /((总结|归纳|梳理|复盘|回顾)(一下|下|吧|一下呗)|(重新|再)(总结|归纳|梳理)|给点意见|提点建议)/;

/** 问群聊近况/群本身。 */
const GROUP_RE = /((这个群|咱们群|咱群|我们群|本群|群里|群友|大家).{0,12}(在聊|聊什么|聊啥|聊了啥|怎么样|咋样|如何|评价|看法|印象|氛围|风评|口碑)|(群友|群里|大家).{0,12}(都)?(串|聊|说)了?(什么|啥))/;

/** 「最近/今天 群里/大家 聊什么」的倒序表达。 */
const RECENT_CHAT_RE = /(最近|这两天|这几天|今天|这段时间).{0,8}(群里|大家|群友).{0,8}(聊|说|讨论)/;

/** 对具体话题（人设主场：游戏/动漫/科技/投资）问「怎么样/值不值/推荐吗」。 */
const TOPIC_ASK_RE = /(游戏|番剧|番|动漫|二次元|版本|卡池|皮肤|手机|电脑|显卡|芯片|智能家居|汽车|车|A股|美股|股票|基金|期货|投资|原神|崩铁|鸣潮|绝区零).{0,12}(怎么样|如何|咋样|值不值|值得|推荐|好玩|好看|行不行|能不能买|能入|该不该|好不好|靠谱吗)/;

/** 直接向机器人征求看法（你/你们 + 觉得/认为 + 看法类疑问）。 */
const BOT_OPINION_RE = /(你|你们)(觉得|认为|看来|感觉).{0,16}(怎么样|如何|咋样|看法|观点|评价|值不值|值得|好不好|行不行|好看|好用|好玩)/;

/** 追加的自定义关键词：字面子串匹配（不区分大小写）。 */
function matchesCustomKeyword(text, keywords) {
  if (!Array.isArray(keywords) || keywords.length === 0) return undefined;
  const lower = text.toLowerCase();
  for (const keyword of keywords) {
    const needle = String(keyword ?? '').trim().toLowerCase();
    if (needle.length === 0) continue;
    if (lower.includes(needle)) return `keyword:${needle}`;
  }
  return undefined;
}

/**
 * 判断一条消息是否在「让机器人评价/总结话题或群聊」。
 * @param {unknown} rawText 消息文本（已清洗或原始均可，marker 不影响匹配）
 * @param {{keywords?: string[]}} [options]
 * @returns {{intent: boolean, reason?: string}}
 */
export function detectEvaluationIntent(rawText, options = {}) {
  const text = String(rawText ?? '').trim();
  if (text.length === 0) return { intent: false };
  // 纯斜杠命令不当作评价请求
  if (text.startsWith('/')) return { intent: false };

  const custom = matchesCustomKeyword(text, options.keywords);
  if (custom !== undefined) return { intent: true, reason: custom };
  if (EVAL_RE.test(text)) return { intent: true, reason: 'eval' };
  if (OPINION_RE.test(text)) return { intent: true, reason: 'opinion' };
  if (SUMMARY_RE.test(text)) return { intent: true, reason: 'summary' };
  if (GROUP_RE.test(text)) return { intent: true, reason: 'group' };
  if (RECENT_CHAT_RE.test(text)) return { intent: true, reason: 'recent-chat' };
  if (TOPIC_ASK_RE.test(text)) return { intent: true, reason: 'topic' };
  if (BOT_OPINION_RE.test(text)) return { intent: true, reason: 'bot-opinion' };
  return { intent: false };
}

/**
 * 一批消息里只要有一条命中就返回命中信息（便于日志）。
 * @param {Array<{content?: string}>} messages
 * @param {{keywords?: string[]}} [options]
 */
export function scanMessagesForIntent(messages, options = {}) {
  if (!Array.isArray(messages)) return { intent: false };
  for (const item of messages) {
    const content = typeof item === 'string' ? item : item?.content;
    const result = detectEvaluationIntent(content, options);
    if (result.intent) {
      return { ...result, sample: String(content ?? '').slice(0, 80) };
    }
  }
  return { intent: false };
}
