/**
 * 热梗（meme）存取：把每周从网上收集的热梗写进群记忆，供回复时自然使用。
 *
 * 为什么复用 `memories` 表而不新建表：
 * - 「沉淀进群记忆」本来就是记忆库的职责，`qq_memory_search` / 注入 / 可视化都能直接复用；
 * - 用 `layer='meme'` + `kind='meme'` 与群友画像、事件摘要区分开；
 * - 不需要 schema 迁移，老库开箱即用。
 *
 * 约定：一条记忆只放一个梗，content 以「梗名」开头，便于按名字去重/更新：
 *   「班味」上班之后身上散不掉的疲惫感。用法：吐槽打工人状态 例：你这班味都快溢出屏幕了
 *
 * 本模块零运行时依赖，只依赖 node:sqlite 句柄与 util；CLI 与插件共用。
 */
import { memoryFingerprint, newId, toJson, wellFormed } from './util/util.js';

export const MEME_LAYER = 'meme';
export const MEME_KIND = 'meme';
export const MEME_MAX_CONTENT = 800;
export const MEME_DEFAULT_IMPORTANCE = 4;
export const MEME_DEFAULT_CONFIDENCE = 0.9;

function text(value, max) {
  return wellFormed(String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max));
}

/** 梗名归一化键：忽略空白/标点/大小写差异，避免「班味 」和「班味」重复。 */
export function memeKey(name) {
  return String(name ?? '')
    .normalize('NFKC')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[，。！？、,.!?;；:："'“”‘’（）()【】\[\]…—\-~·]/g, '')
    .toLowerCase();
}

/**
 * 校验并归一化一条热梗。name/meaning 必填；其余字段可缺省。
 * @param {object} input
 */
export function normalizeMeme(input) {
  const record = input ?? {};
  const name = text(record.name, 40);
  if (!name) throw new Error('梗名（name）不能为空');
  const meaning = text(record.meaning ?? record.desc ?? record.description, 300);
  if (!meaning) throw new Error(`梗「${name}」缺少含义（meaning）`);
  const usage = text(record.usage, 220);
  const example = text(record.example, 220);
  const tags = Array.isArray(record.tags)
    ? [...new Set(record.tags.map((tag) => text(tag, 16)).filter(Boolean))].slice(0, 6)
    : [];
  const source = text(record.source ?? record.url, 500);
  const heat = text(record.heat, 20);
  const importanceRaw = Math.trunc(Number(record.importance));
  const importance = Number.isFinite(importanceRaw)
    ? Math.min(5, Math.max(1, importanceRaw))
    : MEME_DEFAULT_IMPORTANCE;
  return { name, meaning, usage, example, tags, source, heat, importance };
}

/** 归一化后的梗 → 一条记忆正文（以「梗名」开头）。 */
export function composeMemeContent(meme) {
  const parts = [`「${meme.name}」${meme.meaning}`];
  if (meme.usage) parts.push(`用法：${meme.usage}`);
  if (meme.example) parts.push(`例：${meme.example}`);
  if (meme.tags.length > 0) parts.push(`标签：${meme.tags.join('、')}`);
  if (meme.heat) parts.push(`热度：${meme.heat}`);
  return wellFormed(wellFormed(parts.join(' ')).slice(0, MEME_MAX_CONTENT));
}

/** 从记忆正文反解梗名（兼容用户/模型手写的不带「」的旧数据）。 */
export function memeNameFromContent(content) {
  const value = String(content ?? '').trim();
  const bracketed = value.match(/^「([^」]{1,40})」/);
  if (bracketed) return bracketed[1];
  return value.length > 0 ? value.slice(0, 40) : null;
}

function memeEvidence(meme, now) {
  const evidence = ['collector:weekly'];
  if (meme.source) evidence.push(meme.source);
  evidence.push(`collectedAt:${new Date(now).toISOString()}`);
  return evidence;
}

function listExisting(handle, groupId) {
  return handle.raw.prepare(
    `SELECT id, content, fingerprint FROM memories
     WHERE group_id = ? AND layer = ? AND status = 'active'`,
  ).all(groupId, MEME_LAYER);
}

/**
 * 把一批热梗写入指定群（按梗名去重，存在则更新）。
 * 传入的 memes 允许包含非法条目：逐条记录失败，不影响其它条目。
 *
 * @param {{
 *   handle: { raw: any, transaction?: (fn: () => any) => any },
 *   groups: Array<{id: string}>,
 *   memes: object[],
 *   now?: number,
 *   logger?: {warn?: Function},
 * }} deps
 * @returns {{inserted: number, updated: number, unchanged: number, failed: Array<{name: string, error: string}>, groups: number}}
 */
export function upsertMemes({ handle, groups, memes, now = Date.now(), logger } = {}) {
  const summary = { inserted: 0, updated: 0, unchanged: 0, failed: [], groups: 0 };
  if (!handle?.raw) throw new Error('upsertMemes 需要数据库 handle');
  const groupList = Array.isArray(groups) ? groups.filter((group) => group?.id) : [];
  if (groupList.length === 0) throw new Error('没有可写入的群（groups 为空）');
  const rawMemes = Array.isArray(memes) ? memes : [];

  const run = () => {
    // 先统一校验，避免「同一条坏数据 × N 个群」重复刷失败记录。
    // 同一批里重名按最后一次为准，避免对同一行重复 UPDATE。
    const preparedByKey = new Map();
    for (const rawMeme of rawMemes) {
      try {
        const meme = normalizeMeme(rawMeme);
        const content = composeMemeContent(meme);
        const key = memeKey(meme.name);
        preparedByKey.set(key, {
          meme,
          content,
          fingerprint: memoryFingerprint(content),
          key,
        });
      } catch (err) {
        const name = String(rawMeme?.name ?? '(未命名)');
        summary.failed.push({ name, error: err instanceof Error ? err.message : String(err) });
      }
    }
    const prepared = [...preparedByKey.values()];

    for (const group of groupList) {
      summary.groups += 1;
      const existing = listExisting(handle, group.id);
      const byName = new Map();
      const fingerprints = new Set();
      for (const row of existing) {
        const name = memeNameFromContent(row.content);
        if (name) byName.set(memeKey(name), row);
        if (row.fingerprint) fingerprints.add(row.fingerprint);
      }

      for (const entry of prepared) {
        const { meme, content, fingerprint, key } = entry;
        const existingRow = byName.get(key);

        try {
          if (existingRow) {
            if (existingRow.content === content) {
              summary.unchanged += 1;
              continue;
            }
            if (fingerprint !== existingRow.fingerprint && fingerprints.has(fingerprint)) {
              summary.unchanged += 1;
              continue;
            }
            handle.raw.prepare(
              `UPDATE memories SET content = ?, fingerprint = ?, importance = ?, confidence = ?,
               evidence = ?, updated_at = ? WHERE id = ?`,
            ).run(
              content,
              fingerprint,
              meme.importance,
              MEME_DEFAULT_CONFIDENCE,
              toJson(memeEvidence(meme, now)),
              now,
              existingRow.id,
            );
            fingerprints.delete(existingRow.fingerprint);
            fingerprints.add(fingerprint);
            existingRow.content = content;
            existingRow.fingerprint = fingerprint;
            summary.updated += 1;
            continue;
          }

          if (fingerprints.has(fingerprint)) {
            summary.unchanged += 1;
            continue;
          }
          handle.raw.prepare(
            `INSERT INTO memories (id, group_id, layer, kind, subject_type, subject_id, content, importance,
             confidence, status, fingerprint, evidence, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'group', ?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
          ).run(
            newId('mem_'),
            group.id,
            MEME_LAYER,
            MEME_KIND,
            group.id,
            content,
            meme.importance,
            MEME_DEFAULT_CONFIDENCE,
            fingerprint,
            toJson(memeEvidence(meme, now)),
            now,
            now,
          );
          fingerprints.add(fingerprint);
          byName.set(key, { id: '', content, fingerprint });
          summary.inserted += 1;
        } catch (err) {
          summary.failed.push({ name: meme.name, error: err instanceof Error ? err.message : String(err) });
          logger?.warn?.(`[qq-memory] 热梗写入失败「${meme.name}」：${err instanceof Error ? err.message : err}`);
        }
      }
    }
    return summary;
  };

  return typeof handle.transaction === 'function' ? handle.transaction(run) : run();
}

/** 读取一个群的热梗（CLI/测试用）。 */
export function listMemes(handle, groupId, limit = 200) {
  return handle.raw.prepare(
    `SELECT id, content, importance, confidence, evidence, created_at, updated_at
     FROM memories WHERE group_id = ? AND layer = ? AND status = 'active'
     ORDER BY importance DESC, updated_at DESC LIMIT ?`,
  ).all(groupId, MEME_LAYER, Math.max(1, Math.trunc(Number(limit) || 200)));
}
