/**
 * 模型可调用工具：让机器人在聊天中按需深挖长期记忆。
 *
 * 工具定义采用 dsh-tools 接受的纯 JSON Schema 对象（与官方 qqbot 的
 * qqbot_describe_image 同形态），避免引入额外 peer 依赖。
 * 执行时通过 exec.agent.session.id → session_map 找到当前群；非 QQ 会话
 * 直接返回明确错误，避免污染普通 dsh 会话。
 */
import { oneLine, truncate } from './util/util.js';

const PREFIX = 'qq_memory_';

/** 把记忆列表渲染成紧凑文本。 */
export function formatMemories(memories, max = 8) {
  if (!Array.isArray(memories) || memories.length === 0) return '（没有相关记忆）';
  return memories
    .slice(0, max)
    .map((memory) => {
      const kind = memory.kind === 'meme' ? '热梗' : memory.kind;
      return `- [${kind}·重要度${memory.importance}] ${oneLine(memory.content, 160)}`;
    })
    .join('\n');
}

export function formatMember(member, memories) {
  if (!member) return '（未找到该成员画像）';
  const lines = [
    `昵称：${member.displayName ?? member.openid}`,
    member.identity ? `身份：${member.identity}` : null,
    member.traits?.length ? `特征：${member.traits.join('、')}` : null,
    member.preferences?.length ? `偏好：${member.preferences.join('、')}` : null,
    member.profileSummary ? `画像：${member.profileSummary}` : null,
    `发言数：${member.messageCount}；最近活跃：${new Date(member.lastSeenAt).toLocaleString('zh-CN')}`,
  ].filter(Boolean);
  if (memories?.length) lines.push('相关记忆：', formatMemories(memories, 6));
  return lines.join('\n');
}

export function formatNeighbors(result, entityNames) {
  if (!result || result.nodes.length === 0) return '（没有相关图谱节点）';
  const byId = new Map(result.nodes.map((node) => [node.id, node]));
  const lines = [];
  const root = result.root ? byId.get(result.root) : null;
  if (root) lines.push(`节点：${root.name}（${root.type}）`);
  const edges = [...result.edges].sort((a, b) => b.weight - a.weight).slice(0, 20);
  for (const edge of edges) {
    const src = byId.get(edge.srcId);
    const dst = byId.get(edge.dstId);
    if (!src || !dst) continue;
    lines.push(`- ${src.name} —[${edge.relType} ${edge.weight.toFixed(2)}]→ ${dst.name}`);
  }
  if (lines.length === 0) lines.push('（没有相关关系边）');
  return lines.join('\n');
}

/**
 * @param {{repo: any, config: any, logger: any}} deps
 * @returns {object[]} 工具定义数组（供 ctx.tools.register）
 */
export function createMemoryTools(deps) {
  const { repo, config, logger } = deps;

  function resolveGroup(exec) {
    const sessionId = exec?.agent?.session?.id;
    if (!sessionId) return null;
    return repo.groupForSession(sessionId);
  }

  function requireGroup(exec) {
    const group = resolveGroup(exec);
    if (!group) {
      throw new Error('当前会话不是已接入记忆的 QQ 群/私聊会话，无法查询群记忆。');
    }
    return group;
  }

  const tools = [
    {
      name: `${PREFIX}search`,
      description: '在长期记忆库中检索与当前 QQ 群相关的记忆、事件摘要、热梗和聊天记录片段。'
        + '当用户提到过去发生的事、某人的偏好/身份、群里的梗或约定时使用。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索关键词，中文短语即可' },
          limit: { type: 'integer', description: '最多返回条数，默认 8，最大 20' },
        },
        required: ['query'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
        render: (_args, value) => [{ type: 'text', text: value.text }],
      },
      async execute(args, exec) {
        const group = requireGroup(exec);
        const query = String(args.query ?? '').trim();
        if (!query) throw new Error('query 不能为空');
        const limit = Math.min(20, Math.max(1, Number(args.limit) || 8));
        const memories = repo.searchMemories(group.id, query, limit);
        const episodes = repo.listEpisodes(group.id, 20)
          .filter((episode) => (episode.summary ?? '').includes(query) || (episode.topics ?? []).some((topic) => String(topic).includes(query)))
          .slice(0, 2);
        const messages = repo.searchMessages(group.id, query, Math.min(5, limit));
        const parts = [];
        parts.push(`群：${group.title ?? group.peerId.slice(0, 10)}`);
        parts.push('【相关记忆】', formatMemories(memories, limit));
        if (episodes.length > 0) {
          parts.push('【相关事件】');
          for (const episode of episodes) {
            parts.push(`- ${new Date(episode.endedAt).toLocaleString('zh-CN')}：${oneLine(episode.summary, 200)}`);
          }
        }
        if (messages.length > 0) {
          parts.push('【原话片段】');
          for (const message of messages) {
            parts.push(`- ${new Date(message.ts).toLocaleString('zh-CN')} ${message.senderName ?? message.senderId.slice(0, 8)}：${oneLine(message.content, 120)}`);
          }
        }
        const text = truncate(parts.join('\n'), 2400);
        logger.debug?.(`[qq-memory] tool search: group=${group.id} q=${query} hits=${memories.length}`);
        return { text };
      },
    },
    {
      name: `${PREFIX}profile`,
      description: '查询当前 QQ 群的整体画像（氛围/风格/偏好），或某位群友的长期画像与偏好。'
        + '用户问「我是谁」「大家喜欢什么」「某某是什么人」时使用。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '群友昵称或 openid；留空则返回群整体画像' },
        },
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
        render: (_args, value) => [{ type: 'text', text: value.text }],
      },
      async execute(args, exec) {
        const group = requireGroup(exec);
        const name = String(args?.name ?? '').trim();
        if (!name) {
          const members = repo.listMembers(group.id, 8);
          const parts = [
            `群：${group.title ?? group.peerId.slice(0, 10)}`,
            group.summary ? `概况：${group.summary}` : null,
            group.style ? `风格：${group.style}` : null,
            group.preferences?.length ? `群偏好：${group.preferences.join('、')}` : null,
            group.conventions?.length ? `群内约定：${group.conventions.join('、')}` : null,
            `高频成员：${members.map((member) => `${member.displayName ?? member.openid.slice(0, 6)}(${member.messageCount})`).join('、') || '（暂无）'}`,
          ].filter(Boolean);
          return { text: truncate(parts.join('\n'), 1600) };
        }
        const member = repo.findMemberByName(group.id, name) ?? repo.getMember(group.id, name);
        const memories = member ? repo.memoriesForSubject(group.id, 'member', member.openid, 8) : [];
        return { text: truncate(formatMember(member, memories), 1800) };
      },
    },
    {
      name: `${PREFIX}graph`,
      description: '查询当前 QQ 群知识图谱中某个实体（人/兴趣/话题/游戏等）的关联关系。'
        + '用户问「谁和谁关系好」「大家和什么有关」时使用。',
      parameters: {
        type: 'object',
        properties: {
          entity: { type: 'string', description: '实体名称（群友昵称、游戏、话题等）' },
          depth: { type: 'integer', description: '邻居深度 1-2，默认 1' },
        },
        required: ['entity'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
        render: (_args, value) => [{ type: 'text', text: value.text }],
      },
      async execute(args, exec) {
        const group = requireGroup(exec);
        const name = String(args.entity ?? '').trim();
        if (!name) throw new Error('entity 不能为空');
        const entity = repo.findEntityByName(group.id, name)
          ?? repo.findEntityByName(group.id, name, 'member');
        if (!entity) return { text: `图谱中没有找到「${name}」。` };
        const depth = Math.min(2, Math.max(1, Number(args.depth) || 1));
        const result = repo.entityNeighbors(group.id, entity.id, depth);
        return { text: truncate(formatNeighbors(result, name), 2000) };
      },
    },
  ];
  // 表情包查询工具：随 stickers.enabled 开关（工具只读，失败不影响其它工具）
  if (config?.stickers?.enabled !== false) {
    tools.push({
      name: `${PREFIX}sticker`,
      description: '查询当前 QQ 群收集到的表情包池：返回可用张数与常用标签；传 query 时返回匹配的标签/收图上下文。'
        + '只做查询、不发图；想真的发一张表情包请用 qqbot_send_sticker。'
        + '不确定有什么标签可用时，先不传 query 调本工具看常用标签。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '可选语义关键词（如「笑」「无语」），用于匹配表情包标签或收图时的聊天上下文' },
        },
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
        render: (_args, value) => [{ type: 'text', text: value.text }],
      },
      async execute(args, exec) {
        const group = requireGroup(exec);
        const query = String(args?.query ?? '').trim();
        const total = repo.countStickers(group.id);
        const parts = [`可用表情包 ${total} 张`];
        if (total === 0) {
          parts.push('（本群还没收集到表情包：群里多发几张图，或等启动回填完成）');
          return { text: parts.join('\n') };
        }
        if (query.length === 0) {
          const counts = new Map();
          for (const sticker of repo.listStickers(group.id, { limit: 200 })) {
            for (const tag of sticker.tags ?? []) {
              const key = String(tag ?? '').trim();
              if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
            }
          }
          const topTags = [...counts.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 12)
            .map(([tag]) => tag);
          if (topTags.length > 0) parts.push(`常用标签：${topTags.join('、')}`);
        }
        if (query.length > 0) {
          const needle = query.toLowerCase();
          const matched = repo.listStickers(group.id, { limit: 200 })
            .filter((sticker) => (sticker.tags ?? []).some((tag) => String(tag).toLowerCase().includes(needle))
              || String(sticker.context ?? '').toLowerCase().includes(needle))
            .slice(0, 3);
          if (matched.length === 0) {
            parts.push(`没有「${query}」相关的标签/上下文；仍可随便发一张。`);
          } else {
            parts.push(`匹配「${query}」的表情包：`);
            for (const sticker of matched) {
              const tags = (sticker.tags ?? []).length > 0 ? sticker.tags.join('、') : '（无标签）';
              const context = sticker.context ? `收图上下文：${oneLine(sticker.context, 80)}` : '无上下文';
              parts.push(`- 标签：${tags}；${context}`);
            }
          }
        }
        return { text: truncate(parts.join('\n'), 1200) };
      },
    });
  }
  return tools;
}
