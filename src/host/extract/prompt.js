/**
 * 提炼提示词：把消息窗口 + 已有群/成员/记忆上下文渲染成一次 LLM 输入，
 * 并容错解析模型返回的严格 JSON。
 *
 * 本文件全部是纯函数（无 IO、无运行时依赖），便于单测。
 */
import { oneLine, truncate, wellFormed } from '../util/util.js';

/** 提炼输出 JSON 的字段说明（同时写进 system prompt，作为模型侧 schema）。 */
export const EXTRACTION_SCHEMA = {
  episode: {
    summary: 'string，本轮对话 2-4 句摘要（必填）',
    topics: ['string，主题关键词'],
    mood: 'string，可选：氛围/情绪',
  },
  group: {
    summary: 'string，可选：更新后的群概况',
    style: 'string，可选：群说话风格/氛围',
    preferences: ['string，群整体偏好'],
    conventions: ['string，群内约定/梗/黑话'],
  },
  members: [
    {
      openid: 'string，消息里成员的 openid/尾号/昵称（必填）',
      display_name: 'string，昵称',
      identity: 'string，身份/角色',
      traits: ['string，性格/特征'],
      preferences: ['string，个人偏好'],
      profile_summary: 'string，2-3 句画像',
      confidence: 'number 0-1',
    },
  ],
  memories: [
    {
      subject: { type: 'member | group | entity', id: 'openid / 群 / 实体名' },
      layer: 'member | group | relation | episode',
      kind: 'identity | preference | event | fact | convention | joke',
      content: 'string，一条独立可读的事实（必填）',
      importance: 'number 1-5',
      confidence: 'number 0-1',
      evidence_message_ids: ['string，QQ messageId'],
      supersedes: ['string，可选：要取代的旧 mem_ id'],
      replace: 'boolean，可选：同 subject 同 kind 的旧结论全部取代',
    },
  ],
  entities: [{ type: 'topic | interest | game | person | place | thing | member | group', name: 'string，必填', attributes: 'object' }],
  relations: [
    {
      src: { type: 'member | entity | topic | …', id: 'openid 或实体名' },
      dst: { type: 'member | entity | topic | …', id: 'openid 或实体名' },
      type: 'likes | dislikes | knows | member_of | discussed | plays | related_to',
      strength: 'number 0-1',
    },
  ],
  supersedes: ['string，可选：全局要取代的旧 mem_ id'],
};

export const EXTRACTION_SYSTEM_PROMPT = [
  '你是 QQ 群聊的长期记忆提炼器。输入是一段群聊消息和已有记忆上下文。',
  '请只输出一个 JSON 对象（不要 Markdown 代码围栏之外的解释文字），结构如下：',
  JSON.stringify(EXTRACTION_SCHEMA, null, 2),
  '',
  '硬性约束：',
  '1. 只根据本轮消息与给出的上下文提炼，不要编造身份、关系或事件。',
  '2. episode.summary 必填；没有值得记的内容时，memories 可以为空数组。',
  '3. memories[].content 要写成脱离上下文也能看懂的独立句子（含主体昵称）。',
  '4. 同一事实不要重复输出；不确定的 importance 用 2-3。',
  '5. 关系边两端必须是本轮出现过的成员或实体；strength 表示确信度。',
  '6. 若新事实取代旧记忆，可在对应 memory 里带 supersedes（旧 id 列表）或 replace: true。',
  '7. 输出必须是合法 JSON：不要尾逗号、不要注释、不要用单引号；输出单行紧凑 JSON，不要缩进美化。',
  '8. 输出预算有限，宁少勿多：episode.summary ≤ 3 句；members ≤ 8 个；memories ≤ 12 条；entities ≤ 12 个；relations ≤ 12 条；只保留对长期记忆有价值的信息。',
  '9. 字段顺序固定为 episode → group → members → memories → entities → relations → supersedes；写完最后一个字段立即停止，不要输出任何结尾说明。',
].join('\n');

const DEFAULT_MAX_MESSAGES = 500;
const DEFAULT_MAX_INPUT_CHARS = 12_000;
const CONTEXT_MAX_CHARS = 3_000;

function two(n) {
  return String(n).padStart(2, '0');
}

/** 统一时间展示：MM-DD HH:mm（本地时区）。 */
export function formatTimestamp(ts) {
  const date = new Date(Number(ts) || Date.now());
  if (Number.isNaN(date.getTime())) return '--';
  return `${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

/** openid 尾号（JSON/日志里不暴露完整 openid）。 */
export function openidTail(openid, length = 6) {
  const text = String(openid ?? '');
  if (text.length <= length) return text;
  return text.slice(-length);
}

/** 单条消息渲染：`[MM-DD HH:mm] 昵称(尾号): 内容`。 */
export function formatMessageLine(message) {
  const name = oneLine(message?.senderName ?? message?.sender_name ?? '未知', 40) || '未知';
  const tail = openidTail(message?.senderId ?? message?.sender_id);
  const content = oneLine(message?.content ?? '', 500) || '（空消息）';
  return `[${formatTimestamp(message?.ts)}] ${name}${tail ? `(${tail})` : ''}: ${content}`;
}

/**
 * 从待提炼消息（升序）里选出本轮窗口：满足条数上限与字符预算。
 * 至少保留第一条，避免单条超长消息导致永远无法推进水位。
 */
export function selectMessageWindow(messages, opts = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const maxMessages = Math.max(1, Math.trunc(Number(opts.maxMessages) || DEFAULT_MAX_MESSAGES));
  const maxInputChars = Math.max(1, Math.trunc(Number(opts.maxInputChars) || DEFAULT_MAX_INPUT_CHARS));
  const window = [];
  let chars = 0;
  for (const message of list) {
    if (window.length >= maxMessages) break;
    const line = formatMessageLine(message);
    if (window.length > 0 && chars + line.length + 1 > maxInputChars) break;
    window.push(message);
    chars += line.length + 1;
  }
  return window;
}

function formatGroupContext(group) {
  if (!group) return '';
  const lines = [`群：${oneLine(group.title || group.id || '未命名群', 80)}`];
  if (group.summary) lines.push(`已有群概况：${oneLine(group.summary, 500)}`);
  if (group.style) lines.push(`群风格：${oneLine(group.style, 200)}`);
  if (Array.isArray(group.preferences) && group.preferences.length > 0) {
    lines.push(`群偏好：${group.preferences.slice(0, 8).map((item) => oneLine(item, 60)).join('、')}`);
  }
  if (Array.isArray(group.conventions) && group.conventions.length > 0) {
    lines.push(`群约定/梗：${group.conventions.slice(0, 8).map((item) => oneLine(item, 60)).join('、')}`);
  }
  return lines.join('\n');
}

function formatMemberContext(members, limit = 12) {
  const list = Array.isArray(members) ? members.slice(0, limit) : [];
  if (list.length === 0) return '';
  const lines = list.map((member) => {
    const name = member?.displayName || member?.openid || '未知';
    const tail = openidTail(member?.openid);
    const traits = [
      member?.identity ? `身份:${oneLine(member.identity, 40)}` : '',
      member?.profileSummary ? `画像:${oneLine(member.profileSummary, 120)}` : '',
      Array.isArray(member?.preferences) && member.preferences.length > 0
        ? `偏好:${member.preferences.slice(0, 3).map((item) => oneLine(item, 30)).join('、')}`
        : '',
    ].filter(Boolean).join('；');
    return `- ${name}${tail ? `(${tail})` : ''}${traits ? ` — ${traits}` : ''}`;
  });
  return `已知成员：\n${lines.join('\n')}`;
}

function formatEpisodeContext(episodes, limit = 3) {
  const list = Array.isArray(episodes) ? episodes.slice(0, limit) : [];
  if (list.length === 0) return '';
  const lines = list.map((episode) => {
    const topics = Array.isArray(episode?.topics) && episode.topics.length > 0
      ? `（主题：${episode.topics.slice(0, 4).map((item) => oneLine(item, 20)).join('、')}）`
      : '';
    return `- [${formatTimestamp(episode?.endedAt)}] ${oneLine(episode?.summary, 260)}${topics}`;
  });
  return `最近事件摘要：\n${lines.join('\n')}`;
}

function formatMemoryContext(memories, limit = 20) {
  const list = Array.isArray(memories) ? memories.slice(0, limit) : [];
  if (list.length === 0) return '';
  const lines = list.map((memory) => `- [${memory?.kind ?? 'fact'}·${memory?.importance ?? 3}] ${oneLine(memory?.content, 160)}`);
  return `已有相关记忆（避免重复；新结论可取代旧条）：\n${lines.join('\n')}`;
}

/** 组装已有上下文（≤ CONTEXT_MAX_CHARS）。 */
export function formatContextBlock({ group, members, episodes, memories } = {}) {
  const blocks = [
    formatGroupContext(group),
    formatMemberContext(members),
    formatEpisodeContext(episodes),
    formatMemoryContext(memories),
  ].filter(Boolean);
  return truncate(blocks.join('\n\n'), CONTEXT_MAX_CHARS);
}

/**
 * 构造一次提炼输入。
 * @returns {{system: string, user: string, window: object[]}}
 */
export function buildExtractionInput(input = {}) {
  const { group, members, episodes, memories, messages, config } = input;
  const extraction = config?.extraction ?? {};
  const window = selectMessageWindow(messages, {
    maxMessages: extraction.maxMessagesPerRun,
    maxInputChars: extraction.maxInputChars,
  });
  const context = formatContextBlock({ group, members, episodes, memories });
  const messageLines = window.map((message) => formatMessageLine(message)).join('\n');
  // wellFormed：兜底保证任何素材（含截断边界）都不会把孤立代理项送进请求 JSON，
  // 否则网关会以 `unexpected end of hex escape` 拒绝整个请求（2026-11-14 实测）。
  const user = wellFormed([
    '## 已有上下文',
    context || '（暂无）',
    '',
    '## 本轮消息（按时间升序）',
    messageLines || '（本轮没有消息）',
    '',
    '## 任务',
    '请按 system 里的 JSON 结构输出提炼结果，只输出 JSON。',
  ].join('\n'));
  return { system: wellFormed(EXTRACTION_SYSTEM_PROMPT), user, window };
}

/** 修复常见的非严格 JSON：尾逗号、注释、单引号字符串；尽量不做危险改写。 */
export function repairJson(text) {
  let output = String(text ?? '');
  // 去掉 // 行注释（只在字符串外；简单状态机避免破坏 URL）
  let inString = false;
  let quote = '';
  let escaped = false;
  let withoutComments = '';
  for (let i = 0; i < output.length; i += 1) {
    const ch = output[i];
    if (inString) {
      withoutComments += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) inString = false;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = true;
      quote = ch;
      withoutComments += ch;
      continue;
    }
    if (ch === '/' && output[i + 1] === '/') {
      while (i < output.length && output[i] !== '\n') i += 1;
      withoutComments += '\n';
      continue;
    }
    if (ch === '/' && output[i + 1] === '*') {
      i += 2;
      while (i < output.length && !(output[i] === '*' && output[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    withoutComments += ch;
  }
  output = withoutComments;
  // 尾逗号：,} / ,]
  for (let round = 0; round < 3; round += 1) {
    const next = output.replace(/,\s*([}\]])/g, '$1');
    if (next === output) break;
    output = next;
  }
  return output;
}

/**
 * 扫描一段 JSON 文本，得到未闭合容器的闭合序列。
 * 只用于「被输出上限截断」的容错修复，不做语义校验。
 * @returns {{ closers: string[], inString: boolean, escaped: boolean, lastBoundary: number }}
 */
function scanJsonFragment(text) {
  const stack = [];
  let inString = false;
  let escaped = false;
  let lastBoundary = -1;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') {
        inString = false;
        // 字符串收尾是「值边界」；如果后面紧跟 ':' 说明它是 key，不是安全边界
        let j = i + 1;
        while (j < text.length && /\s/.test(text[j])) j += 1;
        if (text[j] !== ':') lastBoundary = i + 1;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      stack.push('}');
      lastBoundary = i + 1; // 允许空对象收尾
      continue;
    }
    if (ch === '[') {
      stack.push(']');
      lastBoundary = i + 1; // 允许空数组收尾
      continue;
    }
    if (ch === '}' || ch === ']') {
      if (stack.length > 0 && stack[stack.length - 1] === ch) stack.pop();
      lastBoundary = i + 1;
      continue;
    }
    if (ch === ',' || ch === ':') continue;
    // 数字 / true / false / null：遇到分隔符时视为完整值
    if (i + 1 >= text.length || /[\s,\]}]/.test(text[i + 1])) {
      if (/[0-9eE+\-.]/.test(ch) || text.slice(0, i + 1).endsWith('true') || text.slice(0, i + 1).endsWith('false') || text.slice(0, i + 1).endsWith('null')) {
        lastBoundary = i + 1;
      }
    }
  }
  return { closers: stack.reverse(), inString, escaped, lastBoundary };
}

/** 把截断片段补齐成合法 JSON：补引号、去掉不完整 key/尾逗号、补闭合括号。 */
export function completeTruncatedJson(fragment) {
  let text = String(fragment ?? '').trimEnd();
  if (!text) return '';
  const { closers, inString, escaped } = scanJsonFragment(text);
  if (inString) {
    // 结尾是未转义反斜杠时先丢掉，避免把收尾引号转义掉
    if (escaped) text = text.slice(0, -1);
    text += '"';
  }
  // 尾部残留的 `,` 或 `"key":`（值为空）直接去掉，否则补括号后不是合法 JSON
  for (let round = 0; round < 4; round += 1) {
    const next = text
      .replace(/,\s*$/, '')
      .replace(/,\s*"(?:[^"\\]|\\.)*"\s*:\s*$/, '')
      .replace(/{\s*"(?:[^"\\]|\\.)*"\s*:\s*$/, '{')
      .replace(/:\s*$/, '');
    if (next === text) break;
    text = next;
  }
  text += closers.join('');
  return text;
}

/**
 * 尝试修复被 maxOutputTokens 截断的 JSON。
 * 先整体补齐；不行再从最后一个结构边界向前回退（最多 ~60 次），直到能 JSON.parse。
 * @returns {object|null}
 */
export function salvageTruncatedJson(text) {
  let fragment = String(text ?? '').trim();
  if (!fragment.startsWith('{')) {
    const start = fragment.indexOf('{');
    if (start === -1) return null;
    fragment = fragment.slice(start);
  }
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const completed = completeTruncatedJson(fragment);
    if (completed) {
      try {
        return JSON.parse(completed);
      } catch {
        /* 继续回退 */
      }
    }
    const { lastBoundary } = scanJsonFragment(fragment);
    if (lastBoundary <= 1) return null;
    // 回退到最后一个完整值边界，后续尝试仍失败时再继续向前
    fragment = fragment.slice(0, lastBoundary).replace(/,\s*$/, '');
    if (!fragment.startsWith('{')) return null;
  }
  return null;
}

/**
 * 解析模型返回的提炼 JSON。
 * 容错：BOM、```json 围栏、前后说明文字、注释、尾逗号、被截断的 JSON。
 * 无法解析时抛 Error（由上层标记 run 失败、不推水位）。
 * @param {string|object} input
 * @returns {object} 原始 JSON 对象（字段校验在 apply.normalizeExtraction）
 */
export function parseExtractionOutput(input) {
  if (input !== null && typeof input === 'object' && !Array.isArray(input)) return input;
  let text = String(input ?? '').trim();
  if (!text) throw new Error('提炼结果为空');
  text = text.replace(/^\uFEFF/, '').trim();

  // 1) 代码围栏
  const fence = text.match(/```[ \t]*(?:json|JSON)?[ \t]*\r?\n?([\s\S]*?)```/);
  if (fence && fence[1]) text = fence[1].trim();

  // 2) 前后说明文字：先尝试「第一个 { 到最后一个 }」（正常情况/带尾部说明），
  //    失败再尝试「第一个 { 到文本末尾」（被输出上限截断的情况，不能用 lastIndexOf('}')，
  //    否则会误把被截断对象内部最后一个 '}' 当作结尾，丢掉后面的字段）。
  const start = text.indexOf('{');
  if (start === -1) throw new Error('提炼结果不是 JSON 对象');
  const fromStart = text.slice(start);
  const lastBrace = fromStart.lastIndexOf('}');
  const candidates = lastBrace > 0 ? [fromStart.slice(0, lastBrace + 1), fromStart] : [fromStart];

  let firstError = null;
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch (err) {
      firstError = firstError ?? err;
      const repaired = repairJson(candidate);
      if (repaired !== candidate) {
        try {
          return JSON.parse(repaired);
        } catch {
          /* 继续 */
        }
      }
    }
  }

  {
    const salvaged = salvageTruncatedJson(fromStart);
    if (salvaged !== null && salvaged !== undefined && typeof salvaged === 'object' && !Array.isArray(salvaged)) {
      // 标记为「截断修复」，上层可据此告警；apply 会忽略未知字段
      try {
        Object.defineProperty(salvaged, '__salvaged', { value: true, enumerable: false });
      } catch {
        /* 忽略 */
      }
      return salvaged;
    }
    throw new Error(`提炼 JSON 解析失败：${firstError instanceof Error ? firstError.message : firstError}`);
  }
}
