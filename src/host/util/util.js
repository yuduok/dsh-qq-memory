/** 通用小工具：id、指纹、JSON 安全序列化、文本规范化。 */
import { createHash, randomUUID } from 'node:crypto';

/** 短 id（人类可读、够唯一）。 */
export function newId(prefix = '') {
  return `${prefix}${randomUUID().replaceAll('-', '').slice(0, 16)}`;
}

/** SHA-1 指纹（去重/文件名/媒体缓存）。 */
export function sha1(text) {
  return createHash('sha1').update(text).digest('hex');
}

/** 记忆内容指纹：去空白/标点差异，保证同一事实不重复入库。 */
export function memoryFingerprint(content) {
  const normalized = String(content ?? '')
    .normalize('NFKC')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[，。！？、,.!?;；:："'“”‘’（）()【】\[\]…—\-~]/g, '')
    .toLowerCase();
  return sha1(normalized);
}

/** JSON 序列化（对象 → 字符串；null/undefined → null）。 */
export function toJson(value) {
  if (value === undefined || value === null) return null;
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}

/** 反序列化 JSON（失败返回 fallback）。 */
export function fromJson(value, fallback = null) {
  if (typeof value !== 'string' || value.length === 0) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

/** 孤立代理项（未成对的 UTF-16 代理项）匹配：emoji/罕见汉字被截断成半个时的产物。 */
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * 规整为「well-formed」UTF-16 字符串：把孤立代理项替换为 U+FFFD。
 *
 * 为什么必须做：JS 的 slice 按 UTF-16 码元截断，会把 emoji（代理对）劈成半个。
 * well-formed JSON.stringify 会把孤立代理项输出成 `\ud83d` 这种非法转义，
 * DeepSeek Messages 网关的 JSON 解析器直接报
 * `unexpected end of hex escape` → 整次请求 400（2026-11-14 提炼连续失败 192 次的根因）。
 * 任何准备送入模型的文本，截断后都要过一遍这里。
 */
export function wellFormed(text) {
  const value = String(text ?? '');
  if (typeof value.toWellFormed === 'function') return value.toWellFormed();
  return value.replace(LONE_SURROGATE_RE, '\uFFFD');
}

/** 单行化：压缩空白，避免注入文本里出现多行噪声。 */
export function oneLine(text, max = 400) {
  const flat = wellFormed(String(text ?? '').replace(/\s+/g, ' ').trim());
  if (flat.length <= max) return flat;
  return `${wellFormed(flat.slice(0, Math.max(0, max - 1)))}…`;
}

/** 从文本中截断到 max 字符，尽量在标点处断句。 */
export function truncate(text, max) {
  const value = wellFormed(text);
  if (value.length <= max) return value;
  const slice = value.slice(0, max);
  const cut = Math.max(slice.lastIndexOf('。'), slice.lastIndexOf('！'), slice.lastIndexOf('？'), slice.lastIndexOf('. '));
  if (cut > max * 0.5) return `${wellFormed(slice.slice(0, cut + 1))}…`;
  return `${wellFormed(slice)}…`;
}

/** 估算 token（中文≈1 字 1 token，英文≈4 字符 1 token，取保守估算）。 */
export function estimateTokens(text) {
  const value = String(text ?? '');
  let cjk = 0;
  for (const ch of value) {
    if (/[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/.test(ch)) cjk += 1;
  }
  const rest = Math.max(0, value.length - cjk);
  return cjk + Math.ceil(rest / 4);
}

/** 本地日期键（用于每日限额），格式 YYYY-MM-DD。 */
export function dayKey(ts = Date.now()) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
