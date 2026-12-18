/**
 * 记忆仓储层：所有 SQL 收敛在这里，上层（采集/提炼/注入/HTTP）只调用仓储方法。
 *
 * 约定：
 * - 时间统一为 UTC epoch 毫秒（INTEGER）。
 * - JSON 字段以 TEXT 存储，读出时反序列化。
 * - 写操作尽量通过 handle.transaction 包裹，保证多表一致。
 */
import { newId, toJson, fromJson, memoryFingerprint } from '../util/util.js';

const GROUP_SELECT = 'SELECT * FROM groups WHERE id = ?';
const MEMBER_SELECT = 'SELECT * FROM members WHERE group_id = ? AND openid = ?';

function now() {
  return Date.now();
}

/** 行 → 群对象。 */
function mapGroup(row) {
  if (!row) return null;
  return {
    id: row.id,
    appId: row.app_id,
    scope: row.scope,
    peerId: row.peer_id,
    title: row.title,
    summary: row.summary,
    style: row.style,
    preferences: fromJson(row.preferences, []),
    conventions: fromJson(row.conventions, []),
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    messageCount: row.message_count,
  };
}

function mapMember(row) {
  if (!row) return null;
  return {
    id: row.id,
    groupId: row.group_id,
    openid: row.openid,
    displayName: row.display_name,
    aliases: fromJson(row.aliases, []),
    profileSummary: row.profile_summary,
    identity: row.identity,
    traits: fromJson(row.traits, []),
    preferences: fromJson(row.preferences, []),
    confidence: row.confidence,
    messageCount: row.message_count,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
  };
}

function mapMessage(row) {
  if (!row) return null;
  return {
    id: row.id,
    groupId: row.group_id,
    messageId: row.message_id,
    senderId: row.sender_id,
    senderName: row.sender_name,
    ts: row.ts,
    content: row.content,
    wasMentioned: row.was_mentioned === 1,
    media: fromJson(row.media, []),
    quote: fromJson(row.quote, null),
    extracted: row.extracted === 1,
    createdAt: row.created_at,
  };
}

/** 表情包行 → camelCase（absolutePath 由 service/HTTP 层补，repo 不拼路径）。 */
function mapSticker(row) {
  if (!row) return null;
  return {
    id: row.id,
    groupId: row.group_id,
    sha1: row.sha1,
    path: row.path,
    contentType: row.content_type ?? null,
    bytes: row.bytes ?? null,
    width: row.width ?? null,
    height: row.height ?? null,
    sourceMessageId: row.source_message_id ?? null,
    senderId: row.sender_id ?? null,
    context: row.context ?? null,
    tags: fromJson(row.tags, []),
    usageCount: Number(row.usage_count ?? 0),
    lastUsedAt: row.last_used_at ?? null,
    createdAt: row.created_at,
    deletedAt: row.deleted_at ?? null,
  };
}

function mapMemory(row) {
  if (!row) return null;
  return {
    id: row.id,
    groupId: row.group_id,
    layer: row.layer,
    kind: row.kind,
    subjectType: row.subject_type,
    subjectId: row.subject_id,
    content: row.content,
    importance: row.importance,
    confidence: row.confidence,
    status: row.status,
    fingerprint: row.fingerprint,
    evidence: fromJson(row.evidence, []),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapEpisode(row) {
  if (!row) return null;
  return {
    id: row.id,
    groupId: row.group_id,
    runId: row.run_id,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    messageCount: row.message_count,
    summary: row.summary,
    topics: fromJson(row.topics, []),
    participants: fromJson(row.participants, []),
    mood: row.mood,
    createdAt: row.created_at,
  };
}

function mapEntity(row) {
  if (!row) return null;
  return {
    id: row.id,
    groupId: row.group_id,
    type: row.type,
    name: row.name,
    refId: row.ref_id,
    attributes: fromJson(row.attributes, {}),
    salience: row.salience,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
  };
}

function mapRelation(row) {
  if (!row) return null;
  return {
    id: row.id,
    groupId: row.group_id,
    srcId: row.src_id,
    dstId: row.dst_id,
    relType: row.rel_type,
    weight: row.weight,
    evidenceCount: row.evidence_count,
    evidence: fromJson(row.evidence, []),
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
  };
}

function clamp01(n, fallback = 0.5) {
  const value = Number(n);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

function clampInt(n, min, max, fallback) {
  const value = Math.trunc(Number(n));
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

/** 数组去重合并（字符串）。 */
function unionStrings(existing, incoming, max = 40) {
  const set = new Set(existing ?? []);
  for (const item of incoming ?? []) {
    const text = String(item ?? '').trim();
    if (text) set.add(text);
  }
  return [...set].slice(0, max);
}

export function createRepo(handle, opts = {}) {
  const logger = opts.logger ?? console;
  const raw = handle.raw;
  const stmtCache = new Map();
  const stmt = (sql) => {
    let s = stmtCache.get(sql);
    if (s === undefined) {
      s = raw.prepare(sql);
      stmtCache.set(sql, s);
    }
    return s;
  };

  // ────────────────────────── groups ──────────────────────────

  function upsertGroup({ appId, scope, peerId, ts = now() }) {
    const existing = stmt('SELECT * FROM groups WHERE app_id = ? AND scope = ? AND peer_id = ?').get(appId, scope, peerId);
    if (existing) {
      stmt('UPDATE groups SET last_seen_at = MAX(last_seen_at, ?) WHERE id = ?').run(ts, existing.id);
      return mapGroup({ ...existing, last_seen_at: Math.max(existing.last_seen_at, ts) });
    }
    const id = newId('g_');
    stmt(`INSERT INTO groups (id, app_id, scope, peer_id, first_seen_at, last_seen_at, message_count)
          VALUES (?, ?, ?, ?, ?, ?, 0)`).run(id, appId, scope, peerId, ts, ts);
    stmt('INSERT INTO group_state (group_id) VALUES (?) ON CONFLICT(group_id) DO NOTHING').run(id);
    return mapGroup(stmt(GROUP_SELECT).get(id));
  }

  function getGroup(groupId) {
    return mapGroup(stmt(GROUP_SELECT).get(groupId));
  }

  function getGroupByPeer(appId, scope, peerId) {
    return mapGroup(stmt('SELECT * FROM groups WHERE app_id = ? AND scope = ? AND peer_id = ?').get(appId, scope, peerId));
  }

  function listGroups() {
    return raw.prepare('SELECT * FROM groups ORDER BY last_seen_at DESC').all().map(mapGroup);
  }

  function setGroupTitle(groupId, title) {
    stmt('UPDATE groups SET title = ? WHERE id = ?').run(String(title ?? '').slice(0, 200), groupId);
    return getGroup(groupId);
  }

  function updateGroupProfile(groupId, patch = {}) {
    const current = getGroup(groupId);
    if (!current) return null;
    const summary = pickText(patch.summary, current.summary);
    const style = pickText(patch.style, current.style);
    const preferences = patch.preferences === undefined ? current.preferences : unionStrings(current.preferences, patch.preferences, 20);
    const conventions = patch.conventions === undefined ? current.conventions : unionStrings(current.conventions, patch.conventions, 20);
    stmt(`UPDATE groups SET summary = ?, style = ?, preferences = ?, conventions = ?, last_seen_at = ? WHERE id = ?`)
      .run(summary, style, toJson(preferences), toJson(conventions), now(), groupId);
    return getGroup(groupId);
  }

  function pickText(incoming, existing) {
    const text = typeof incoming === 'string' ? incoming.trim() : '';
    return text.length > 0 ? text.slice(0, 4000) : existing;
  }

  // ────────────────────────── messages ──────────────────────────

  function insertMessage(input) {
    const {
      groupId,
      messageId,
      senderId,
      senderName = null,
      ts = now(),
      content = '',
      wasMentioned = false,
      media = null,
      quote = null,
    } = input;
    const result = stmt(`INSERT INTO messages
        (group_id, message_id, sender_id, sender_name, ts, content, was_mentioned, media, quote, extracted, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
        ON CONFLICT(group_id, message_id) DO NOTHING`)
      .run(groupId, messageId, senderId, senderName, ts, content, wasMentioned ? 1 : 0, toJson(media), toJson(quote), now());
    const inserted = Number(result.changes ?? 0) > 0;
    if (inserted) {
      raw.prepare('UPDATE groups SET message_count = message_count + 1, last_seen_at = MAX(last_seen_at, ?) WHERE id = ?').run(ts, groupId);
      raw.prepare('INSERT INTO group_state (group_id, pending_since) VALUES (?, ?) ON CONFLICT(group_id) DO UPDATE SET pending_since = COALESCE(group_state.pending_since, excluded.pending_since)').run(groupId, ts);
    }
    return { inserted, id: inserted ? Number(result.lastInsertRowid) : null };
  }

  function updateMessageMedia(groupId, rowId, media) {
    raw.prepare('UPDATE messages SET media = ? WHERE group_id = ? AND id = ?').run(toJson(media), groupId, rowId);
    return mapMessage(raw.prepare('SELECT * FROM messages WHERE id = ?').get(rowId));
  }

  function getMessage(groupId, rowId) {
    return mapMessage(raw.prepare('SELECT * FROM messages WHERE group_id = ? AND id = ?').get(groupId, rowId));
  }

  function pendingMessages(groupId, limit = 500) {
    return raw.prepare('SELECT * FROM messages WHERE group_id = ? AND extracted = 0 ORDER BY id ASC LIMIT ?')
      .all(groupId, limit)
      .map(mapMessage);
  }

  function pendingStats(groupId) {
    const row = raw.prepare(`SELECT COUNT(*) AS count, MIN(ts) AS oldest_ts, MIN(id) AS min_id, MAX(id) AS max_id
                             FROM messages WHERE group_id = ? AND extracted = 0`).get(groupId);
    return {
      count: Number(row?.count ?? 0),
      oldestTs: row?.oldest_ts ?? null,
      minId: row?.min_id ?? null,
      maxId: row?.max_id ?? null,
    };
  }

  function countPending(groupId) {
    return pendingStats(groupId).count;
  }

  function markMessagesExtracted(groupId, maxId) {
    const result = raw.prepare('UPDATE messages SET extracted = 1 WHERE group_id = ? AND extracted = 0 AND id <= ?').run(groupId, maxId);
    raw.prepare('UPDATE group_state SET pending_since = (SELECT MIN(ts) FROM messages WHERE group_id = ? AND extracted = 0) WHERE group_id = ?')
      .run(groupId, groupId);
    return Number(result.changes ?? 0);
  }

  function searchMessages(groupId, query, limit = 20) {
    const q = String(query ?? '').trim();
    if (!q) return [];
    const like = `%${escapeLike(q)}%`;
    try {
      return raw.prepare(`SELECT * FROM messages WHERE group_id = ? AND content LIKE ? ESCAPE '\\'
                          ORDER BY ts DESC LIMIT ?`).all(groupId, like, limit).map(mapMessage);
    } catch (err) {
      logger.warn?.(`[qq-memory] 消息检索失败：${err instanceof Error ? err.message : err}`);
      return [];
    }
  }

  function messagesByIds(groupId, ids) {
    const list = (ids ?? []).map(Number).filter(Number.isFinite);
    if (list.length === 0) return [];
    const placeholders = list.map(() => '?').join(',');
    return raw.prepare(`SELECT * FROM messages WHERE group_id = ? AND id IN (${placeholders}) ORDER BY id`).all(groupId, ...list).map(mapMessage);
  }

  function pruneOldMessages(groupId, cutoffTs) {
    const rows = raw.prepare('SELECT id, media FROM messages WHERE group_id = ? AND ts < ?').all(groupId, cutoffTs);
    if (rows.length === 0) return [];
    raw.prepare('DELETE FROM messages WHERE group_id = ? AND ts < ?').run(groupId, cutoffTs);
    return rows.flatMap((row) => fromJson(row.media, [])).map((m) => m?.path).filter(Boolean);
  }

  // ────────────────────────── stickers ──────────────────────────

  /**
   * 收录一张表情包；同群同 sha1 去重（保留已有 context，不覆盖非空值）。
   * @returns {{id: string|null, inserted: boolean}}
   */
  function insertSticker(input) {
    const {
      groupId,
      sha1: rawSha1,
      path: rawPath,
      contentType = null,
      bytes = null,
      width = null,
      height = null,
      sourceMessageId = null,
      senderId = null,
      context = null,
      tags = [],
      ts = now(),
    } = input ?? {};
    const hash = String(rawSha1 ?? '').trim();
    const relativePath = String(rawPath ?? '').trim();
    if (!groupId || hash.length === 0 || relativePath.length === 0) return { id: null, inserted: false };
    const cleanContext = context === null || context === undefined
      ? null
      : (String(context).replace(/\s+/g, ' ').trim().slice(0, 200) || null);
    const tagList = Array.isArray(tags) ? tags.map((tag) => String(tag ?? '').trim()).filter(Boolean).slice(0, 20) : [];
    const createdAt = Number.isFinite(Number(ts)) && Number(ts) > 0 ? Number(ts) : now();
    const id = newId('st_');
    const result = stmt(`INSERT INTO stickers
        (id, group_id, sha1, path, content_type, bytes, width, height, source_message_id, sender_id,
         context, tags, usage_count, last_used_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?)
        ON CONFLICT(group_id, sha1) DO NOTHING`).run(
      id, groupId, hash, relativePath, contentType, bytes === null ? null : Number(bytes),
      width === null ? null : Number(width), height === null ? null : Number(height),
      sourceMessageId === null ? null : Number(sourceMessageId), senderId, cleanContext, toJson(tagList), createdAt,
    );
    if (Number(result.changes ?? 0) > 0) return { id, inserted: true };
    const existing = stmt('SELECT id FROM stickers WHERE group_id = ? AND sha1 = ?').get(groupId, hash);
    if (!existing) return { id: null, inserted: false };
    if (cleanContext !== null) {
      stmt('UPDATE stickers SET context = COALESCE(context, ?) WHERE id = ?').run(cleanContext, existing.id);
    }
    return { id: existing.id, inserted: false };
  }

  function getSticker(groupId, id) {
    return mapSticker(raw.prepare('SELECT * FROM stickers WHERE group_id = ? AND id = ? AND deleted_at IS NULL')
      .get(groupId, String(id ?? '')));
  }

  function listStickers(groupId, { limit = 60, offset = 0 } = {}) {
    const cap = clampInt(limit, 1, 200, 60);
    const skip = Math.max(0, Math.trunc(Number(offset) || 0));
    return raw.prepare(`SELECT * FROM stickers WHERE group_id = ? AND deleted_at IS NULL
      ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
      .all(groupId, cap, skip)
      .map(mapSticker);
  }

  function countStickers(groupId) {
    return Number(raw.prepare('SELECT COUNT(*) AS n FROM stickers WHERE group_id = ? AND deleted_at IS NULL')
      .get(groupId)?.n ?? 0);
  }

  /** 最近被发送过的一张（service.pick 用来避免连发同一张）。 */
  function lastStickerUsed(groupId) {
    return mapSticker(raw.prepare(`SELECT * FROM stickers WHERE group_id = ? AND deleted_at IS NULL AND last_used_at IS NOT NULL
                                   ORDER BY last_used_at DESC LIMIT 1`).get(groupId));
  }

  /**
   * 选一张候选：query 非空时先按 tags/context 模糊匹配（最近少用的优先）；
   * query 为空时按 usage_count ASC + RANDOM()（避免总是同一张）。
   * @returns {object|null}
   */
  function pickSticker({ groupId, query = '', limit = 8, excludeIds = [] } = {}) {
    if (!groupId) return null;
    const cap = clampInt(limit, 1, 200, 8);
    const excludes = (Array.isArray(excludeIds) ? excludeIds : []).map((id) => String(id ?? '')).filter(Boolean);
    const notIn = excludes.length > 0 ? ` AND id NOT IN (${excludes.map(() => '?').join(',')})` : '';
    const cleanQuery = String(query ?? '').trim();
    if (cleanQuery.length > 0) {
      const like = `%${escapeLike(cleanQuery)}%`;
      // 标签命中优先于「收图上下文」命中：避免标签是「哭」、只因为上下文里有「笑」就被选中。
      const rows = raw.prepare(`SELECT * FROM stickers WHERE group_id = ? AND deleted_at IS NULL
        AND (tags LIKE ? ESCAPE '\\' OR context LIKE ? ESCAPE '\\')${notIn}
        ORDER BY (tags LIKE ? ESCAPE '\\') DESC, usage_count ASC, last_used_at ASC, created_at DESC LIMIT ?`)
        .all(groupId, like, like, ...excludes, like, cap);
      return rows.length > 0 ? mapSticker(rows[0]) : null;
    }
    const rows = raw.prepare(`SELECT * FROM stickers WHERE group_id = ? AND deleted_at IS NULL${notIn}
      ORDER BY usage_count ASC, RANDOM() LIMIT ?`)
      .all(groupId, ...excludes, cap);
    return rows.length > 0 ? mapSticker(rows[0]) : null;
  }

  /**
   * 手动删除一张表情包：只留墓碑（deleted_at），不物理删行。
   * 这样同群/source message 的历史回填会因唯一键/候选排除而不会把图重新收回来。
   * @returns {object|null} 被删除的行；已是删除态或不存在返回 null
   */
  function deleteSticker(groupId, id, ts = now()) {
    const row = getSticker(groupId, id);
    if (!row) return null;
    const at = Number.isFinite(Number(ts)) && Number(ts) > 0 ? Number(ts) : now();
    const result = raw.prepare('UPDATE stickers SET deleted_at = ? WHERE group_id = ? AND id = ? AND deleted_at IS NULL')
      .run(at, String(groupId ?? ''), String(id ?? ''));
    return Number(result.changes ?? 0) > 0 ? row : null;
  }

  /** 同一媒体路径还有多少张「活跃」表情包引用（跨群内容寻址共享文件，删文件前必须查）。 */
  function countActiveStickersByPath(path) {
    return Number(raw.prepare('SELECT COUNT(*) AS n FROM stickers WHERE path = ? AND deleted_at IS NULL')
      .get(String(path ?? ''))?.n ?? 0);
  }

  /**
   * 给未打标签的表情包写入模型标签（条件更新：已有标签或已删除则不覆盖）。
   * @returns {object|null} 更新后的行；条件不满足返回 null
   */
  function fillStickerTags(groupId, id, tags) {
    const list = Array.isArray(tags)
      ? tags.map((tag) => String(tag ?? '').trim()).filter(Boolean).slice(0, 20)
      : [];
    if (list.length === 0) return null;
    const result = raw.prepare(`UPDATE stickers SET tags = ?
      WHERE group_id = ? AND id = ? AND deleted_at IS NULL
        AND (tags IS NULL OR tags = '' OR tags = '[]' OR tags = 'null')`)
      .run(toJson(list), String(groupId ?? ''), String(id ?? ''));
    return Number(result.changes ?? 0) > 0 ? getSticker(groupId, id) : null;
  }

  function markStickerUsed(id, ts = now()) {
    const result = raw.prepare('UPDATE stickers SET usage_count = usage_count + 1, last_used_at = ? WHERE id = ?')
      .run(Number(ts) > 0 ? Number(ts) : now(), String(id ?? ''));
    return Number(result.changes ?? 0) > 0;
  }

  /** 回填候选：带已下载图片、且还没有被任何表情包引用过的历史消息（最多 limit 条）。 */
  function listStickerCandidatesForBackfill({ limit = 200 } = {}) {
    const cap = clampInt(limit, 1, 1000, 200);
    return raw.prepare(`SELECT id, group_id, media, content, sender_id, ts FROM messages
      WHERE media LIKE '%"kind":"image"%'
        AND media LIKE '%"path":"%'
        AND id NOT IN (SELECT source_message_id FROM stickers WHERE source_message_id IS NOT NULL)
      ORDER BY id DESC LIMIT ?`).all(cap).map((row) => ({
      id: Number(row.id),
      groupId: row.group_id,
      media: fromJson(row.media, []),
      content: row.content,
      senderId: row.sender_id,
      ts: row.ts,
    }));
  }

  // ────────────────────────── members ──────────────────────────

  function upsertMemberSeen({ groupId, openid, displayName = null, ts = now() }) {
    const existing = stmt(MEMBER_SELECT).get(groupId, openid);
    if (existing) {
      const aliases = unionStrings(fromJson(existing.aliases, []), displayName && displayName !== existing.display_name ? [displayName] : [], 10);
      raw.prepare(`UPDATE members SET display_name = COALESCE(NULLIF(?, ''), display_name), aliases = ?,
                   last_seen_at = MAX(last_seen_at, ?), message_count = message_count + 1 WHERE group_id = ? AND openid = ?`)
        .run(displayName ?? '', toJson(aliases), ts, groupId, openid);
      return mapMember(stmt(MEMBER_SELECT).get(groupId, openid));
    }
    const id = newId('m_');
    raw.prepare(`INSERT INTO members (id, group_id, openid, display_name, aliases, confidence, message_count, first_seen_at, last_seen_at)
                 VALUES (?, ?, ?, ?, ?, 0.4, 1, ?, ?)`).run(id, groupId, openid, displayName, toJson(displayName ? [displayName] : []), ts, ts);
    return mapMember(stmt(MEMBER_SELECT).get(groupId, openid));
  }

  function mergeMemberProfile(groupId, openid, patch = {}) {
    const existing = stmt(MEMBER_SELECT).get(groupId, openid);
    if (!existing) {
      upsertMemberSeen({ groupId, openid, displayName: patch.displayName ?? null, ts: now() });
      return mergeMemberProfile(groupId, openid, patch);
    }
    const displayName = pickText(patch.displayName, existing.display_name);
    const aliases = unionStrings(fromJson(existing.aliases, []), patch.aliases, 12);
    const identity = pickText(patch.identity, existing.identity);
    const profileSummary = pickText(patch.profileSummary, existing.profile_summary);
    const traits = patch.traits === undefined ? fromJson(existing.traits, []) : unionStrings(fromJson(existing.traits, []), patch.traits, 20);
    const preferences = patch.preferences === undefined ? fromJson(existing.preferences, []) : unionStrings(fromJson(existing.preferences, []), patch.preferences, 20);
    const confidence = Math.max(Number(existing.confidence) || 0, clamp01(patch.confidence, 0.5));
    raw.prepare(`UPDATE members SET display_name = ?, aliases = ?, identity = ?, profile_summary = ?, traits = ?,
                 preferences = ?, confidence = ?, last_seen_at = ? WHERE group_id = ? AND openid = ?`)
      .run(displayName, toJson(aliases), identity, profileSummary, toJson(traits), toJson(preferences), confidence, now(), groupId, openid);
    return mapMember(stmt(MEMBER_SELECT).get(groupId, openid));
  }

  function getMember(groupId, openid) {
    return mapMember(stmt(MEMBER_SELECT).get(groupId, openid));
  }

  function findMemberByName(groupId, name) {
    const needle = String(name ?? '').trim();
    if (!needle) return null;
    const rows = raw.prepare('SELECT * FROM members WHERE group_id = ?').all(groupId);
    const lowered = needle.toLowerCase();
    for (const row of rows) {
      const member = mapMember(row);
      if (member.displayName && member.displayName.toLowerCase() === lowered) return member;
      if (member.aliases.some((alias) => String(alias).toLowerCase() === lowered)) return member;
      if (member.openid === needle) return member;
    }
    return null;
  }

  /**
   * 按 openid 尾号查成员（提炼模型只看到「昵称(尾号)」，不可能给出完整 openid）。
   * 只接受 4 位以上、且完整 openid 比尾号更长的匹配，避免误中。
   */
  function findMemberByOpenidTail(groupId, tail) {
    const needle = String(tail ?? '').trim();
    if (needle.length < 4) return null;
    const rows = raw.prepare('SELECT * FROM members WHERE group_id = ? AND length(openid) > ?').all(groupId, needle.length);
    const lowered = needle.toLowerCase();
    for (const row of rows) {
      const member = mapMember(row);
      if (String(member.openid).toLowerCase().endsWith(lowered)) return member;
    }
    return null;
  }

  function listMembers(groupId, limit = 100) {
    return raw.prepare(`SELECT * FROM members WHERE group_id = ?
                        ORDER BY message_count DESC, last_seen_at DESC LIMIT ?`).all(groupId, limit).map(mapMember);
  }

  function topMembers(groupId, limit = 10) {
    return listMembers(groupId, limit);
  }

  // ────────────────────────── episodes ──────────────────────────

  function insertEpisode(input) {
    const id = newId('e_');
    raw.prepare(`INSERT INTO episodes (id, group_id, run_id, started_at, ended_at, message_count, summary, topics, participants, mood, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, input.groupId, input.runId ?? null, input.startedAt, input.endedAt, input.messageCount ?? 0,
      String(input.summary ?? '').slice(0, 4000), toJson(input.topics ?? []), toJson(input.participants ?? []),
      input.mood ?? null, now(),
    );
    return mapEpisode(raw.prepare('SELECT * FROM episodes WHERE id = ?').get(id));
  }

  function listEpisodes(groupId, limit = 30) {
    return raw.prepare('SELECT * FROM episodes WHERE group_id = ? ORDER BY ended_at DESC LIMIT ?').all(groupId, limit).map(mapEpisode);
  }

  function recentEpisodeSummaries(groupId, limit = 3) {
    return listEpisodes(groupId, limit).map((episode) => ({
      endedAt: episode.endedAt,
      summary: episode.summary,
      topics: episode.topics,
    }));
  }

  // ────────────────────────── memories ──────────────────────────

  function insertMemory(input) {
    const { groupId, layer = 'member', kind = 'fact', subjectType = null, subjectId = null, content } = input;
    const text = String(content ?? '').trim();
    if (!text) return { action: 'skipped', id: null };
    const fingerprint = memoryFingerprint(text);
    const existing = raw.prepare('SELECT * FROM memories WHERE group_id = ? AND fingerprint = ?').get(groupId, fingerprint);
    if (existing) {
      const evidence = unionStrings(fromJson(existing.evidence, []), input.evidence, 20);
      raw.prepare(`UPDATE memories SET importance = MAX(importance, ?), confidence = MAX(confidence, ?),
                   evidence = ?, updated_at = ? WHERE id = ?`).run(
        clampInt(input.importance, 1, 5, 3), clamp01(input.confidence, 0.6), toJson(evidence), now(), existing.id,
      );
      return { action: 'updated', id: existing.id };
    }
    const id = newId('mem_');
    raw.prepare(`INSERT INTO memories (id, group_id, layer, kind, subject_type, subject_id, content, importance, confidence,
                 status, fingerprint, evidence, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`).run(
      id, groupId, layer, kind, subjectType, subjectId, text.slice(0, 2000), clampInt(input.importance, 1, 5, 3),
      clamp01(input.confidence, 0.6), fingerprint, toJson(unionStrings([], input.evidence, 20)), now(), now(),
    );
    return { action: 'inserted', id };
  }

  function supersedeMemories(ids, reason = null) {
    const list = (ids ?? []).filter(Boolean);
    for (const id of list) {
      raw.prepare("UPDATE memories SET status = 'superseded', updated_at = ? WHERE id = ?").run(now(), id);
    }
    return list.length;
  }

  function supersedeForSubject(groupId, subjectType, subjectId, kinds = null) {
    if (!subjectType || !subjectId) return 0;
    const rows = raw.prepare(`SELECT id, kind FROM memories WHERE group_id = ? AND subject_type = ? AND subject_id = ? AND status = 'active'`)
      .all(groupId, subjectType, subjectId);
    const targets = rows.filter((row) => (kinds === null ? true : kinds.includes(row.kind))).map((row) => row.id);
    return supersedeMemories(targets);
  }

  function listMemories(groupId, { limit = 30, minImportance = 1, excludeLayers = [] } = {}) {
    const layers = [...new Set((Array.isArray(excludeLayers) ? excludeLayers : [])
      .map((layer) => String(layer ?? '').trim())
      .filter(Boolean))];
    const layerClause = layers.length > 0 ? ` AND layer NOT IN (${layers.map(() => '?').join(', ')})` : '';
    return raw.prepare(`SELECT * FROM memories WHERE group_id = ? AND status = 'active' AND importance >= ?${layerClause}
                        ORDER BY importance DESC, updated_at DESC LIMIT ?`)
      .all(groupId, minImportance, ...layers, limit).map(mapMemory);
  }

  /** 热梗（layer='meme'）：单独注入，避免和普通记忆抢 top-N 配额。 */
  function listMemes(groupId, limit = 8) {
    return raw.prepare(`SELECT * FROM memories WHERE group_id = ? AND layer = 'meme' AND status = 'active'
                        ORDER BY importance DESC, updated_at DESC LIMIT ?`).all(groupId, limit).map(mapMemory);
  }

  function memoriesForSubject(groupId, subjectType, subjectId, limit = 20) {
    return raw.prepare(`SELECT * FROM memories WHERE group_id = ? AND subject_type = ? AND subject_id = ? AND status = 'active'
                        ORDER BY importance DESC, updated_at DESC LIMIT ?`).all(groupId, subjectType, subjectId, limit).map(mapMemory);
  }

  function searchMemories(groupId, query, limit = 10) {
    const q = String(query ?? '').trim();
    if (!q) return [];
    const like = `%${escapeLike(q)}%`;
    try {
      return raw.prepare(`SELECT * FROM memories WHERE group_id = ? AND status = 'active' AND content LIKE ? ESCAPE '\\'
                          ORDER BY importance DESC, updated_at DESC LIMIT ?`).all(groupId, like, limit).map(mapMemory);
    } catch (err) {
      logger.warn?.(`[qq-memory] 记忆检索失败：${err instanceof Error ? err.message : err}`);
      return [];
    }
  }

  // ────────────────────────── entities / relations ──────────────────────────

  function upsertEntity({ groupId, type, name, refId = null, attributes = null, salience = 0.5, ts = now() }) {
    const cleanName = String(name ?? '').trim().slice(0, 200);
    if (!cleanName) return null;
    const existing = raw.prepare('SELECT * FROM entities WHERE group_id = ? AND type = ? AND name = ?').get(groupId, type, cleanName);
    if (existing) {
      const mergedAttributes = { ...fromJson(existing.attributes, {}), ...(attributes ?? {}) };
      const nextSalience = Math.min(1, Math.max(Number(existing.salience) || 0.5, clamp01(salience, 0.5)) + 0.02);
      raw.prepare(`UPDATE entities SET ref_id = COALESCE(?, ref_id), attributes = ?, salience = ?,
                   last_seen_at = MAX(last_seen_at, ?) WHERE id = ?`).run(refId, toJson(mergedAttributes), nextSalience, ts, existing.id);
      return mapEntity(raw.prepare('SELECT * FROM entities WHERE id = ?').get(existing.id));
    }
    const id = newId('ent_');
    raw.prepare(`INSERT INTO entities (id, group_id, type, name, ref_id, attributes, salience, first_seen_at, last_seen_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, groupId, type, cleanName, refId, toJson(attributes ?? {}), clamp01(salience, 0.5), ts, ts);
    return mapEntity(raw.prepare('SELECT * FROM entities WHERE id = ?').get(id));
  }

  function getEntity(groupId, entityId) {
    return mapEntity(raw.prepare('SELECT * FROM entities WHERE group_id = ? AND id = ?').get(groupId, entityId));
  }

  function findEntityByName(groupId, name, type = null) {
    const cleanName = String(name ?? '').trim();
    if (!cleanName) return null;
    return mapEntity(type
      ? raw.prepare('SELECT * FROM entities WHERE group_id = ? AND type = ? AND name = ?').get(groupId, type, cleanName)
      : raw.prepare('SELECT * FROM entities WHERE group_id = ? AND name = ? ORDER BY salience DESC LIMIT 1').get(groupId, cleanName));
  }

  function upsertRelation({ groupId, srcId, dstId, relType, strength = 0.5, evidence = null, ts = now() }) {
    if (!srcId || !dstId || srcId === dstId) return null;
    const existing = raw.prepare('SELECT * FROM relations WHERE group_id = ? AND src_id = ? AND dst_id = ? AND rel_type = ?')
      .get(groupId, srcId, dstId, relType);
    if (existing) {
      const count = Number(existing.evidence_count) + 1;
      const weight = Math.min(1, Math.max(Number(existing.weight) || 0.5, (Number(existing.weight) * (count - 1) + clamp01(strength, 0.5)) / count));
      raw.prepare(`UPDATE relations SET evidence_count = ?, weight = ?, evidence = ?, last_seen_at = MAX(last_seen_at, ?) WHERE id = ?`)
        .run(count, weight, toJson(unionStrings(fromJson(existing.evidence, []), evidence, 20)), ts, existing.id);
      return mapRelation(raw.prepare('SELECT * FROM relations WHERE id = ?').get(existing.id));
    }
    const id = newId('rel_');
    raw.prepare(`INSERT INTO relations (id, group_id, src_id, dst_id, rel_type, weight, evidence_count, evidence, first_seen_at, last_seen_at)
                 VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`).run(id, groupId, srcId, dstId, relType, clamp01(strength, 0.5), toJson(unionStrings([], evidence, 20)), ts, ts);
    return mapRelation(raw.prepare('SELECT * FROM relations WHERE id = ?').get(id));
  }

  /**
   * 图谱快照：取 salience 最高的节点 + 它们之间的边；不足时补度数最高的节点。
   * @returns {{nodes: object[], edges: object[]}}
   */
  function graph(groupId, { maxNodes = 120 } = {}) {
    const ranked = raw.prepare(`SELECT e.*, COALESCE(c.cnt, 0) AS degree FROM entities e
      LEFT JOIN (SELECT src_id AS id, COUNT(*) AS cnt FROM relations WHERE group_id = ? GROUP BY src_id
                 UNION ALL SELECT dst_id, COUNT(*) FROM relations WHERE group_id = ? GROUP BY dst_id) c ON c.id = e.id
      WHERE e.group_id = ? ORDER BY e.salience DESC, degree DESC LIMIT ?`).all(groupId, groupId, groupId, maxNodes);
    const nodes = ranked.map((row) => ({ ...mapEntity(row), degree: Number(row.degree ?? 0) }));
    const ids = new Set(nodes.map((node) => node.id));
    const edges = raw.prepare('SELECT * FROM relations WHERE group_id = ? ORDER BY weight DESC').all(groupId)
      .filter((row) => ids.has(row.src_id) && ids.has(row.dst_id))
      .map(mapRelation);
    return { nodes, edges };
  }

  function entityNeighbors(groupId, entityId, depth = 1) {
    const nodes = new Map();
    const edges = new Map();
    let frontier = [entityId];
    const root = getEntity(groupId, entityId);
    if (root) nodes.set(root.id, { ...root, degree: 0 });
    for (let level = 0; level < Math.max(1, depth); level += 1) {
      const next = [];
      for (const current of frontier) {
        const rels = raw.prepare('SELECT * FROM relations WHERE group_id = ? AND (src_id = ? OR dst_id = ?)')
          .all(groupId, current, current).map(mapRelation);
        for (const rel of rels) {
          edges.set(rel.id, rel);
          const otherId = rel.srcId === current ? rel.dstId : rel.srcId;
          if (!nodes.has(otherId)) {
            const entity = getEntity(groupId, otherId);
            if (entity) {
              nodes.set(otherId, { ...entity, degree: 0 });
              next.push(otherId);
            }
          }
        }
      }
      frontier = next;
      if (frontier.length === 0) break;
    }
    const degree = new Map();
    for (const rel of edges.values()) {
      degree.set(rel.srcId, (degree.get(rel.srcId) ?? 0) + 1);
      degree.set(rel.dstId, (degree.get(rel.dstId) ?? 0) + 1);
    }
    for (const node of nodes.values()) node.degree = degree.get(node.id) ?? 0;
    return { nodes: [...nodes.values()], edges: [...edges.values()], root: root ? root.id : null };
  }

  // ────────────────────────── session map ──────────────────────────

  function bindSession({ sessionId, groupId, sessionKey = null }) {
    raw.prepare(`INSERT INTO session_map (session_id, group_id, session_key, updated_at) VALUES (?, ?, ?, ?)
                 ON CONFLICT(session_id) DO UPDATE SET group_id = excluded.group_id, session_key = excluded.session_key, updated_at = excluded.updated_at`)
      .run(sessionId, groupId, sessionKey, now());
  }

  function unbindSession(sessionId) {
    raw.prepare('DELETE FROM session_map WHERE session_id = ?').run(sessionId);
  }

  function groupForSession(sessionId) {
    const row = raw.prepare('SELECT group_id FROM session_map WHERE session_id = ?').get(sessionId);
    return row ? getGroup(row.group_id) : null;
  }

  function sessionMappings() {
    return raw.prepare('SELECT * FROM session_map').all();
  }

  // ────────────────────────── extraction runs / group state ──────────────────────────

  function startRun({ groupId, trigger, fromMessageId, toMessageId, messageCount, model }) {
    const result = raw.prepare(`INSERT INTO extraction_runs (group_id, trigger, from_message_id, to_message_id, message_count, status, model, started_at)
                                VALUES (?, ?, ?, ?, ?, 'running', ?, ?)`).run(groupId, trigger, fromMessageId, toMessageId, messageCount, model ?? null, now());
    return Number(result.lastInsertRowid);
  }

  function finishRun(runId, { status, error = null, inputTokens = null, outputTokens = null }) {
    raw.prepare(`UPDATE extraction_runs SET status = ?, error = ?, input_tokens = ?, output_tokens = ?, finished_at = ? WHERE id = ?`)
      .run(status, error ? String(error).slice(0, 2000) : null, inputTokens, outputTokens, now(), runId);
  }

  function getState(groupId) {
    const row = raw.prepare('SELECT * FROM group_state WHERE group_id = ?').get(groupId);
    if (!row) {
      raw.prepare('INSERT INTO group_state (group_id) VALUES (?) ON CONFLICT(group_id) DO NOTHING').run(groupId);
      return getState(groupId);
    }
    return {
      groupId: row.group_id,
      lastExtractedMsgId: row.last_extracted_msg_id,
      pendingSince: row.pending_since,
      lastExtractAt: row.last_extract_at,
      nextExtractAt: row.next_extract_at,
      failCount: row.fail_count,
      compactedTokens: row.compacted_tokens,
      lastCompactAt: row.last_compact_at,
      runsToday: row.runs_today,
      runsDay: row.runs_day,
    };
  }

  function patchState(groupId, patch = {}) {
    const current = getState(groupId);
    const next = {
      last_extracted_msg_id: patch.lastExtractedMsgId ?? current.lastExtractedMsgId,
      pending_since: patch.pendingSince !== undefined ? patch.pendingSince : current.pendingSince,
      last_extract_at: patch.lastExtractAt !== undefined ? patch.lastExtractAt : current.lastExtractAt,
      next_extract_at: patch.nextExtractAt !== undefined ? patch.nextExtractAt : current.nextExtractAt,
      fail_count: patch.failCount ?? current.failCount,
      compacted_tokens: patch.compactedTokens ?? current.compactedTokens,
      last_compact_at: patch.lastCompactAt !== undefined ? patch.lastCompactAt : current.lastCompactAt,
      runs_today: patch.runsToday ?? current.runsToday,
      runs_day: patch.runsDay !== undefined ? patch.runsDay : current.runsDay,
    };
    raw.prepare(`UPDATE group_state SET last_extracted_msg_id = ?, pending_since = ?, last_extract_at = ?, next_extract_at = ?,
                 fail_count = ?, compacted_tokens = ?, last_compact_at = ?, runs_today = ?, runs_day = ? WHERE group_id = ?`)
      .run(next.last_extracted_msg_id, next.pending_since, next.last_extract_at, next.next_extract_at, next.fail_count,
        next.compacted_tokens, next.last_compact_at, next.runs_today, next.runs_day, groupId);
    return getState(groupId);
  }

  function bumpCompactedTokens(groupId, delta) {
    raw.prepare('UPDATE group_state SET compacted_tokens = compacted_tokens + ? WHERE group_id = ?').run(Math.max(0, Math.trunc(delta)), groupId);
    return getState(groupId).compactedTokens;
  }

  // ────────────────────────── stats / maintenance ──────────────────────────

  function stats() {
    const count = (table) => Number(raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n ?? 0);
    return {
      groups: count('groups'),
      messages: count('messages'),
      members: count('members'),
      episodes: count('episodes'),
      memories: count('memories'),
      entities: count('entities'),
      relations: count('relations'),
      runs: count('extraction_runs'),
      stickers: count('stickers'),
      db: handle.stats(),
    };
  }

  /** 清理旧消息（保留 episodes/memories）。返回需要删除的媒体相对路径。 */
  function pruneAllMessages(cutoffTs) {
    const rows = raw.prepare('SELECT id, media FROM messages WHERE ts < ?').all(cutoffTs);
    if (rows.length > 0) raw.prepare('DELETE FROM messages WHERE ts < ?').run(cutoffTs);
    return rows.flatMap((row) => fromJson(row.media, [])).map((m) => m?.path).filter(Boolean);
  }

  function runGroupCounts() {
    return raw.prepare(`SELECT group_id, status, COUNT(*) AS n FROM extraction_runs WHERE started_at > ? GROUP BY group_id, status`)
      .all(now() - 24 * 3600 * 1000);
  }

  return {
    handle,
    upsertGroup, getGroup, getGroupByPeer, listGroups, setGroupTitle, updateGroupProfile,
    insertMessage, updateMessageMedia, getMessage, pendingMessages, pendingStats, countPending, markMessagesExtracted, searchMessages, messagesByIds, pruneOldMessages,
    insertSticker, getSticker, listStickers, countStickers, pickSticker, markStickerUsed, lastStickerUsed, listStickerCandidatesForBackfill,
    deleteSticker, countActiveStickersByPath, fillStickerTags,
    upsertMemberSeen, mergeMemberProfile, getMember, findMemberByName, findMemberByOpenidTail, listMembers, topMembers,
    insertEpisode, listEpisodes, recentEpisodeSummaries,
    insertMemory, supersedeMemories, supersedeForSubject, listMemories, listMemes, memoriesForSubject, searchMemories,
    upsertEntity, getEntity, findEntityByName, upsertRelation, graph, entityNeighbors,
    bindSession, unbindSession, groupForSession, sessionMappings,
    startRun, finishRun, getState, patchState, bumpCompactedTokens,
    stats, pruneAllMessages, runGroupCounts,
    /** 便于测试/维护：直接执行只读 SQL。 */
    rawQuery: (sql, ...params) => raw.prepare(sql).all(...params),
  };
}

/** LIKE 查询转义（配合 ESCAPE '\\'）。 */
function escapeLike(text) {
  return String(text).replace(/[\\%_]/g, (match) => `\\${match}`);
}
