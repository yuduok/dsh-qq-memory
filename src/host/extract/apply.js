/**
 * 把一次 LLM 提炼结果事务性写入仓储。
 *
 * 写入范围（单事务，任何一步失败整体回滚且不推水位）：
 *   episode → members → entities → memories → relations → 群画像 → messages.extracted → group_state
 *
 * 设计要点：
 * - LLM 输出不可信：先逐字段过滤，坏字段丢弃而不是整体失败；
 * - supersedes / replace 走仓储的 supersede 语义，旧结论保留可追溯；
 * - 关系边两端先解析成实体（member → entity(type='member', ref_id=member.id)）。
 */
import { dayKey, memoryFingerprint } from '../util/util.js';
import { bumpDailyRuns } from './policy.js';

const MEMORY_LAYERS = new Set(['episode', 'member', 'group', 'relation']);
const MEMORY_KINDS = new Set(['identity', 'preference', 'event', 'fact', 'convention', 'joke', 'relation']);
const ENTITY_TYPES = new Set(['member', 'group', 'topic', 'interest', 'game', 'person', 'place', 'thing', 'bot']);
const REL_TYPES = new Set(['likes', 'dislikes', 'knows', 'member_of', 'discussed', 'plays', 'related_to']);
const SUBJECT_TYPES = new Set(['member', 'group', 'entity']);
const REPLACEABLE_KINDS = new Set(['identity', 'preference']);

function pickText(value, max = 2000) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value).trim();
  if (!text) return null;
  return text.slice(0, max);
}

function pickStringList(value, { maxItems = 40, maxLen = 200 } = {}) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const item of value) {
    const text = pickText(item, maxLen);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length >= maxItems) break;
  }
  return out;
}

function pickNumber(value, min, max, fallback = null) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeEpisode(raw) {
  if (!isPlainObject(raw)) return null;
  const summary = pickText(raw.summary, 4000);
  if (!summary) return null;
  return {
    summary,
    topics: pickStringList(raw.topics, { maxItems: 20, maxLen: 60 }),
    mood: pickText(raw.mood, 60),
  };
}

function normalizeGroupProfile(raw) {
  if (!isPlainObject(raw)) return null;
  const profile = {};
  const summary = pickText(raw.summary, 4000);
  const style = pickText(raw.style, 1000);
  const preferences = pickStringList(raw.preferences, { maxItems: 20, maxLen: 120 });
  const conventions = pickStringList(raw.conventions, { maxItems: 20, maxLen: 120 });
  if (summary) profile.summary = summary;
  if (style) profile.style = style;
  if (preferences.length > 0) profile.preferences = preferences;
  if (conventions.length > 0) profile.conventions = conventions;
  return Object.keys(profile).length > 0 ? profile : null;
}

function normalizeMember(raw) {
  if (!isPlainObject(raw)) return null;
  const openid = pickText(raw.openid ?? raw.open_id ?? raw.id, 100);
  if (!openid) return null;
  const member = {
    openid,
    displayName: pickText(raw.display_name ?? raw.displayName ?? raw.name, 100),
    identity: pickText(raw.identity, 300),
    profileSummary: pickText(raw.profile_summary ?? raw.profileSummary, 1000),
    traits: pickStringList(raw.traits, { maxItems: 20, maxLen: 60 }),
    preferences: pickStringList(raw.preferences, { maxItems: 20, maxLen: 120 }),
    confidence: pickNumber(raw.confidence, 0, 1, null),
  };
  return member;
}

/** 解析记忆主体：{type:'member'|'group'|'entity', id}。 */
function normalizeSubject(value) {
  if (isPlainObject(value)) {
    const type = pickText(value.type, 20)?.toLowerCase();
    const id = pickText(value.id ?? value.openid ?? value.name, 200);
    if (SUBJECT_TYPES.has(type) && id) return { type, id };
    return null;
  }
  if (typeof value === 'string') {
    const id = pickText(value, 200);
    return id ? { type: 'entity', id } : null;
  }
  return null;
}

function normalizeMemory(raw) {
  if (!isPlainObject(raw)) return null;
  const content = pickText(raw.content ?? raw.text, 2000);
  if (!content) return null;
  const subject = normalizeSubject(raw.subject)
    ?? normalizeSubject({ type: raw.subject_type ?? raw.subjectType, id: raw.subject_id ?? raw.subjectId });
  const layer = MEMORY_LAYERS.has(raw.layer) ? raw.layer : (subject?.type === 'member' ? 'member' : 'group');
  const kind = MEMORY_KINDS.has(raw.kind) ? raw.kind : 'fact';
  return {
    content,
    subject,
    layer,
    kind,
    importance: pickNumber(raw.importance, 1, 5, 3),
    confidence: pickNumber(raw.confidence, 0, 1, 0.6),
    evidence: pickStringList(raw.evidence_message_ids ?? raw.evidence, { maxItems: 50, maxLen: 80 }),
    supersedes: pickStringList(raw.supersedes ?? raw.supersede, { maxItems: 20, maxLen: 64 }),
    replace: raw.replace === true,
  };
}

function normalizeEntity(raw) {
  if (!isPlainObject(raw)) return null;
  const name = pickText(raw.name ?? raw.id, 200);
  if (!name) return null;
  const type = pickText(raw.type, 20)?.toLowerCase();
  return {
    type: ENTITY_TYPES.has(type) ? type : 'thing',
    name,
    attributes: isPlainObject(raw.attributes) ? raw.attributes : null,
    salience: pickNumber(raw.salience, 0, 1, 0.5),
  };
}

function normalizeEntityRef(raw) {
  if (typeof raw === 'string') {
    const id = pickText(raw, 200);
    return id ? { type: 'entity', id } : null;
  }
  if (!isPlainObject(raw)) return null;
  const id = pickText(raw.id ?? raw.openid ?? raw.name, 200);
  if (!id) return null;
  const type = pickText(raw.type ?? raw.entity_type, 20)?.toLowerCase() || 'entity';
  return { type, id };
}

function normalizeRelation(raw) {
  if (!isPlainObject(raw)) return null;
  const src = normalizeEntityRef(raw.src);
  const dst = normalizeEntityRef(raw.dst ?? raw.dst_id ?? raw.target);
  if (!src || !dst) return null;
  const type = pickText(raw.type ?? raw.rel_type ?? raw.relType, 40)?.toLowerCase();
  if (!REL_TYPES.has(type)) return null;
  return {
    src,
    dst,
    type,
    strength: pickNumber(raw.strength ?? raw.weight, 0, 1, 0.5),
    evidence: pickStringList(raw.evidence_message_ids ?? raw.evidence, { maxItems: 20, maxLen: 80 }),
  };
}

/**
 * 逐字段校验/归一化 LLM 输出；坏字段丢弃，绝不因单个坏字段整体失败。
 * @returns {{
 *   episode: object|null,
 *   group: object|null,
 *   members: object[],
 *   memories: object[],
 *   entities: object[],
 *   relations: object[],
 *   supersedes: string[],
 * }}
 */
export function normalizeExtraction(raw) {
  if (!isPlainObject(raw)) throw new Error('提炼结果不是 JSON 对象');
  const members = Array.isArray(raw.members) ? raw.members.map(normalizeMember).filter(Boolean) : [];
  const memories = Array.isArray(raw.memories) ? raw.memories.map(normalizeMemory).filter(Boolean) : [];
  const entities = Array.isArray(raw.entities) ? raw.entities.map(normalizeEntity).filter(Boolean) : [];
  const relations = Array.isArray(raw.relations) ? raw.relations.map(normalizeRelation).filter(Boolean) : [];
  return {
    episode: normalizeEpisode(raw.episode),
    group: normalizeGroupProfile(raw.group),
    members,
    memories,
    entities,
    relations,
    supersedes: pickStringList(raw.supersedes, { maxItems: 50, maxLen: 64 }),
  };
}

function uniqueParticipants(messages) {
  const seen = new Map();
  for (const message of messages) {
    const openid = String(message.senderId ?? 'unknown');
    if (!seen.has(openid)) seen.set(openid, { openid, name: message.senderName ?? null });
  }
  return [...seen.values()];
}

/**
 * 事务性落库。
 *
 * @param {{
 *   repo: any,
 *   group: any,
 *   messages?: any[],
 *   extraction: object,
 *   runId?: number|null,
 *   now?: number,
 *   state?: any,
 * }} input
 * @returns {{
 *   episodeId: string|null,
 *   memoryIds: string[],
 *   memberIds: string[],
 *   entityIds: string[],
 *   relationIds: string[],
 *   superseded: number,
 *   lastMessageId: number|null,
 * }}
 */
export function applyExtraction(input) {
  const { repo, group, extraction, runId = null, now = Date.now(), state = null } = input ?? {};
  if (!repo || !group?.id) throw new Error('applyExtraction 需要 repo 与 group');
  const normalized = normalizeExtraction(extraction);
  const messages = (Array.isArray(input?.messages) ? input.messages : [])
    .filter((message) => message && Number.isFinite(Number(message.id)))
    .map((message) => ({ ...message, id: Number(message.id) }))
    .sort((a, b) => a.id - b.id);
  const lastMessageId = messages.length > 0 ? messages[messages.length - 1].id : null;
  const startedAt = messages.length > 0 ? Number(messages[0].ts) || now : now;
  const endedAt = messages.length > 0 ? Number(messages[messages.length - 1].ts) || now : now;

  const summary = {
    episodeId: null,
    memoryIds: [],
    memberIds: [],
    entityIds: [],
    relationIds: [],
    superseded: 0,
    lastMessageId,
  };

  repo.handle.transaction(() => {
    // ── L1：episode ──────────────────────────────────────────
    if (normalized.episode) {
      const participants = normalized.members.length > 0
        ? normalized.members.map((member) => ({ openid: member.openid, name: member.displayName ?? member.openid }))
        : uniqueParticipants(messages);
      const episode = repo.insertEpisode({
        groupId: group.id,
        runId,
        startedAt,
        endedAt,
        messageCount: messages.length,
        summary: normalized.episode.summary,
        topics: normalized.episode.topics,
        participants,
        mood: normalized.episode.mood,
      });
      summary.episodeId = episode?.id ?? null;
    }

    // ── L2：成员画像 ────────────────────────────────────────
    const memberCache = new Map();
    /**
     * 成员解析：提炼模型只能看到「昵称(尾号)」，所以 identifier 可能是完整 openid、
     * 尾号、昵称或「昵称(尾号)」。必须依次兜底匹配，否则每次提炼都会为同一个人
     * 新建一条 member（历史 bug：成员列表出现重复行、画像挂到错误的人身上）。
     */
    function resolveMember(identifier, displayName = null) {
      const key = String(identifier ?? '').trim();
      if (!key) return null;
      const cacheKey = `${key}\u0000${displayName ?? ''}`;
      if (memberCache.has(cacheKey)) return memberCache.get(cacheKey);
      let member = repo.getMember(group.id, key);
      if (!member && displayName) member = repo.findMemberByName(group.id, displayName);
      if (!member) member = repo.findMemberByName(group.id, key);
      if (!member) {
        // 「昵称(尾号)」或纯尾号 → 用尾号匹配已有成员
        const tail = key.match(/\(([A-Za-z0-9]{4,20})\)$/)?.[1] ?? (/^[A-Za-z0-9]{4,20}$/.test(key) ? key : null);
        if (tail) member = repo.findMemberByOpenidTail(group.id, tail);
        if (!member && tail) member = repo.findMemberByName(group.id, key.replace(/\(.*$/, '').trim());
      }
      if (!member) {
        repo.upsertMemberSeen({
          groupId: group.id,
          openid: key,
          displayName: displayName ?? key,
          ts: now,
        });
        member = repo.getMember(group.id, key);
      }
      if (member) memberCache.set(cacheKey, member);
      return member;
    }

    for (const member of normalized.members) {
      const existing = resolveMember(member.openid, member.displayName);
      const openid = existing?.openid ?? member.openid;
      const merged = repo.mergeMemberProfile(group.id, openid, {
        displayName: member.displayName ?? undefined,
        identity: member.identity ?? undefined,
        profileSummary: member.profileSummary ?? undefined,
        traits: member.traits,
        preferences: member.preferences,
        confidence: member.confidence ?? undefined,
      });
      if (merged?.id) summary.memberIds.push(merged.id);
    }

    // ── L3：实体与关系 ──────────────────────────────────────
    const entityCache = new Map();
    function rememberEntity(entity) {
      if (entity) entityCache.set(`${entity.type}:${entity.name}`, entity);
      return entity;
    }
    function ensureEntity(type, name, opts = {}) {
      const cacheKey = `${type}:${name}`;
      if (entityCache.has(cacheKey)) return entityCache.get(cacheKey);
      const existing = repo.findEntityByName(group.id, name, type);
      const entity = existing ?? repo.upsertEntity({
        groupId: group.id,
        type,
        name,
        refId: opts.refId ?? null,
        attributes: opts.attributes ?? null,
        salience: opts.salience ?? 0.5,
        ts: now,
      });
      return rememberEntity(entity);
    }
    function resolveEntityRef(ref) {
      if (!ref) return null;
      const type = String(ref.type ?? '').toLowerCase();
      if (type === 'member') {
        const member = resolveMember(ref.id);
        if (!member) return null;
        return ensureEntity('member', member.displayName ?? ref.id, {
          refId: member.id,
          salience: 0.75,
        });
      }
      if (type === 'group') {
        return ensureEntity('group', group.title || group.id, { refId: group.id, salience: 0.8 });
      }
      const declared = normalized.entities.find((entity) => entity.name === ref.id);
      const entityType = declared?.type ?? (ENTITY_TYPES.has(type) ? type : 'thing');
      return ensureEntity(entityType, declared?.name ?? ref.id, {
        attributes: declared?.attributes ?? null,
        salience: declared?.salience ?? 0.6,
      });
    }

    for (const entity of normalized.entities) {
      const stored = ensureEntity(entity.type, entity.name, { attributes: entity.attributes, salience: entity.salience });
      if (stored?.id && !summary.entityIds.includes(stored.id)) summary.entityIds.push(stored.id);
    }

    // ── L2/L3：记忆条目 ─────────────────────────────────────
    function resolveMemorySubject(subject) {
      if (!subject) return { subjectType: 'group', subjectId: group.id };
      if (subject.type === 'group') return { subjectType: 'group', subjectId: group.id };
      if (subject.type === 'member') {
        const member = resolveMember(subject.id);
        return member
          ? { subjectType: 'member', subjectId: member.openid }
          : { subjectType: 'member', subjectId: subject.id };
      }
      const entity = resolveEntityRef({ type: 'entity', id: subject.id });
      return entity
        ? { subjectType: 'entity', subjectId: entity.id }
        : { subjectType: 'entity', subjectId: subject.id };
    }

    const pendingSupersedes = [];
    for (const memory of normalized.memories) {
      const { subjectType, subjectId } = resolveMemorySubject(memory.subject);
      // replace：同 subject 同 kind 的旧结论先整体取代（同 fingerprint 的交给 insertMemory 更新）
      if (memory.replace && REPLACEABLE_KINDS.has(memory.kind) && subjectId) {
        const fingerprint = memoryFingerprint(memory.content);
        const sameFact = repo.memoriesForSubject(group.id, subjectType, subjectId, 100)
          .some((item) => item.kind === memory.kind && item.fingerprint === fingerprint);
        if (!sameFact) {
          summary.superseded += repo.supersedeForSubject(group.id, subjectType, subjectId, [memory.kind]);
        }
      }
      const result = repo.insertMemory({
        groupId: group.id,
        layer: memory.layer,
        kind: memory.kind,
        subjectType,
        subjectId,
        content: memory.content,
        importance: memory.importance,
        confidence: memory.confidence,
        evidence: memory.evidence,
      });
      if (result?.id) summary.memoryIds.push(result.id);
      for (const id of memory.supersedes) {
        if (!pendingSupersedes.includes(id)) pendingSupersedes.push(id);
      }
    }
    for (const id of normalized.supersedes) {
      if (!pendingSupersedes.includes(id)) pendingSupersedes.push(id);
    }
    const safeSupersedes = pendingSupersedes.filter((id) => !summary.memoryIds.includes(id));
    if (safeSupersedes.length > 0) summary.superseded += repo.supersedeMemories(safeSupersedes);

    for (const relation of normalized.relations) {
      const src = resolveEntityRef(relation.src);
      const dst = resolveEntityRef(relation.dst);
      if (!src || !dst || src.id === dst.id) continue;
      const stored = repo.upsertRelation({
        groupId: group.id,
        srcId: src.id,
        dstId: dst.id,
        relType: relation.type,
        strength: relation.strength,
        evidence: relation.evidence,
        ts: now,
      });
      if (stored?.id && !summary.relationIds.includes(stored.id)) summary.relationIds.push(stored.id);
    }

    // ── 群画像 ──────────────────────────────────────────────
    if (normalized.group) repo.updateGroupProfile(group.id, normalized.group);

    // ── 水位 + 调度状态（与记忆写入同一事务）────────────────
    if (lastMessageId !== null) repo.markMessagesExtracted(group.id, lastMessageId);
    const daily = bumpDailyRuns(state, now);
    repo.patchState(group.id, {
      lastExtractedMsgId: lastMessageId ?? state?.lastExtractedMsgId ?? 0,
      lastExtractAt: now,
      nextExtractAt: null,
      failCount: 0,
      runsToday: daily.runsToday,
      runsDay: daily.runsDay,
    });
  });

  return summary;
}

/** 便于测试/排障：当前日期键（与 policy 的每日计数一致）。 */
export function currentDayKey(now = Date.now()) {
  return dayKey(now);
}
