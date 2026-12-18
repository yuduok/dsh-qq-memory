import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/host/db/db.js';
import { createRepo } from '../src/host/db/repo.js';
import { resolveConfig } from '../src/host/config.js';
import { createInjector, renderGroupMemory, SECTION_NAME, SECTION_ORDER } from '../src/host/inject.js';

const silent = { info() {}, warn() {}, error() {}, debug() {} };

function fixture(injection = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'qqmem-inject-'));
  const db = openDatabase({ dbPath: join(dir, 'memory.db'), logger: silent });
  const repo = createRepo(db, { logger: silent });
  const config = resolveConfig({ dataDir: dir, injection });
  const group = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'g-inject', ts: 1_000 });
  repo.bindSession({ sessionId: 'sess-1', groupId: group.id, sessionKey: 'qqbot:app1:group:g-inject' });
  repo.updateGroupProfile(group.id, { summary: '一个爱聊游戏的群', style: '轻松', preferences: ['二次元'], conventions: ['开黑'] });
  repo.upsertMemberSeen({ groupId: group.id, openid: 'u1', displayName: '小明', ts: 1_000 });
  repo.mergeMemberProfile(group.id, 'u1', {
    identity: '学生',
    profileSummary: '喜欢原神的群友',
    preferences: ['原神'],
    confidence: 0.8,
  });
  repo.upsertMemberSeen({ groupId: group.id, openid: 'u2', displayName: '小红', ts: 1_000 });
  repo.mergeMemberProfile(group.id, 'u2', { identity: '画师', confidence: 0.7 });
  repo.insertMemory({
    groupId: group.id,
    layer: 'group',
    kind: 'convention',
    subjectType: 'group',
    subjectId: group.id,
    content: '群友都玩原神，晚上八点开黑',
    importance: 5,
  });
  repo.insertMemory({
    groupId: group.id,
    layer: 'member',
    kind: 'preference',
    subjectType: 'member',
    subjectId: 'u1',
    content: '小明喜欢玩原神',
    importance: 4,
  });
  repo.insertEpisode({
    groupId: group.id,
    startedAt: 900,
    endedAt: 1_000,
    messageCount: 5,
    summary: '上次聊了原神新版本',
    topics: ['原神'],
    participants: [{ openid: 'u1', name: '小明' }],
  });
  return {
    dir,
    db,
    repo,
    config,
    group,
    cleanup: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function assembly() {
  return {
    sections: [{ name: 'base', order: 1, text: '基础提示' }],
    contexts: [],
    tools: [],
    variables: {},
  };
}

function contextFor(sessionId) {
  return { agent: { session: { id: sessionId } } };
}

// ───────────────────────────── 纯渲染 ─────────────────────────────

test('renderGroupMemory：群概况/成员/记忆/episode 与使用规则', () => {
  const text = renderGroupMemory({
    group: {
      summary: '一个爱聊游戏的群',
      style: '轻松',
      preferences: ['二次元'],
      conventions: ['开黑'],
    },
    members: [
      { displayName: '小明', profileSummary: '喜欢原神的群友' },
      { displayName: '小红', identity: '画师' },
    ],
    memories: [
      { content: '群友都玩原神', importance: 5, kind: 'fact' },
      { content: '晚上八点开黑', importance: 4, kind: 'convention' },
    ],
    episodes: [{ summary: '上次聊了原神新版本' }],
    maxChars: 1_400,
    maxMembers: 8,
    maxMemories: 6,
  });
  assert.match(text, /## 群记忆/);
  assert.match(text, /群概况：一个爱聊游戏的群/);
  assert.match(text, /群风格\/偏好：/);
  assert.match(text, /最近发生：上次聊了原神新版本/);
  assert.match(text, /活跃成员：小明（喜欢原神的群友）；小红（画师）/);
  assert.match(text, /相关记忆：/);
  assert.match(text, /重要度5/);
  assert.match(text, /使用规则：/);
});

test('renderGroupMemory：超预算截断到 maxChars、空数据返回空串', () => {
  const long = renderGroupMemory({
    group: { summary: '很长的概况'.repeat(200) },
    members: [{ displayName: '小明', profileSummary: '很多画像'.repeat(100) }],
    memories: [{ content: '很多记忆'.repeat(200), importance: 5 }],
    episodes: [{ summary: '很多事件'.repeat(100) }],
    maxChars: 300,
  });
  assert.ok(long.length <= 300, `length=${long.length}`);
  assert.match(long, /…$/);

  assert.equal(renderGroupMemory({ group: null }), '');
  assert.equal(renderGroupMemory({ group: { id: 'g-empty' }, members: [], memories: [], episodes: [] }), '');
});

// ───────────────────────────── handler 契约 ─────────────────────────────

test('inject handler：命中 QQ 会话 → await next 后追加 order=470 的 section', async () => {
  const { repo, config, group, cleanup } = fixture();
  try {
    const injector = createInjector({ repo, config, logger: silent, now: () => 10_000 });
    const base = assembly();
    let nextCalls = 0;
    const result = await injector.handler(base, contextFor('sess-1'), async () => {
      nextCalls += 1;
      return base;
    });
    assert.equal(nextCalls, 1);
    assert.equal(result.sections.length, 2);
    assert.equal(result.sections[0], base.sections[0]);
    const section = result.sections[1];
    assert.equal(section.name, SECTION_NAME);
    assert.equal(section.order, SECTION_ORDER);
    assert.equal(section.order, 470);
    assert.match(section.text, /小明/);
    assert.match(section.text, /上次聊了原神/);
    assert.equal(group.id, repo.groupForSession('sess-1').id);
  } finally {
    cleanup();
  }
});

test('inject handler：未映射会话 / 无 agent / 上游异常 → 原样返回', async () => {
  const { repo, config, cleanup } = fixture();
  try {
    const injector = createInjector({ repo, config, logger: silent, now: () => 10_000 });
    const base = assembly();

    const noMapping = await injector.handler(base, contextFor('unknown-session'), async () => base);
    assert.equal(noMapping, base);
    assert.equal(noMapping.sections.length, 1);

    const noAgent = await injector.handler(base, {}, async () => base);
    assert.equal(noAgent.sections.length, 1);

    await assert.rejects(
      () => injector.handler(base, contextFor('sess-1'), async () => {
        throw new Error('upstream failed');
      }),
      /upstream failed/,
    );
  } finally {
    cleanup();
  }
});

test('inject handler：禁用与异常都降级为空，不抛出', async () => {
  const { repo, config, cleanup } = fixture({ enabled: false });
  try {
    const warns = [];
    const logger = { info() {}, warn: (message) => warns.push(message), error() {}, debug() {} };
    assert.equal(config.injection.enabled, false);
    const injector = createInjector({ repo, config, logger, now: () => 10_000 });
    const base = assembly();
    const disabled = await injector.handler(base, contextFor('sess-1'), async () => base);
    assert.equal(disabled, base);

    // 换成开启配置，但 repo 读失败 → 降级 + warn
    const enabledConfig = resolveConfig({ dataDir: config.dataDir, injection: { enabled: true } });
    const brokenRepo = { ...repo, groupForSession() { throw new Error('db 挂了'); } };
    const injector2 = createInjector({ repo: brokenRepo, config: enabledConfig, logger, now: () => 10_000 });
    const degraded = await injector2.handler(base, contextFor('sess-1'), async () => base);
    assert.equal(degraded, base);
    assert.equal(warns.length, 1);
    assert.match(warns[0], /记忆注入失败/);
  } finally {
    cleanup();
  }
});

// ───────────────────────────── 缓存 / 预算 ─────────────────────────────

test('inject：60s 缓存、失效与过期', async () => {
  const { repo, config, group, cleanup } = fixture({ cacheTtlMs: 60_000 });
  try {
    const injected = [];
    const originals = {
      topMembers: repo.topMembers.bind(repo),
      listMemories: repo.listMemories.bind(repo),
      listMemes: repo.listMemes.bind(repo),
      recentEpisodeSummaries: repo.recentEpisodeSummaries.bind(repo),
    };
    repo.topMembers = (...args) => { injected.push('members'); return originals.topMembers(...args); };
    repo.listMemories = (...args) => { injected.push('memories'); return originals.listMemories(...args); };
    repo.listMemes = (...args) => { injected.push('memes'); return originals.listMemes(...args); };
    repo.recentEpisodeSummaries = (...args) => { injected.push('episodes'); return originals.recentEpisodeSummaries(...args); };

    let clock = 10_000;
    const injector = createInjector({ repo, config, logger: silent, now: () => clock });
    const base = assembly();
    const run = () => injector.handler(base, contextFor('sess-1'), async () => base);

    const first = await run();
    assert.ok(first.sections.length === 2);
    const readsAfterFirst = injected.length;
    assert.equal(readsAfterFirst, 4);

    // 缓存命中：不再查库
    const second = await run();
    assert.equal(second.sections.length, 2);
    assert.equal(injected.length, readsAfterFirst);

    // 手动失效后重新查库
    injector.invalidate(group.id);
    await run();
    assert.equal(injected.length, readsAfterFirst + 4);

    // TTL 过期后重新查库
    clock += 60_001;
    await run();
    assert.equal(injected.length, readsAfterFirst + 8);
    assert.equal(injector.cacheSize, 1);

    injector.invalidate();
    assert.equal(injector.cacheSize, 0);
  } finally {
    cleanup();
  }
});

test('inject：section 文本受 maxChars 预算约束', async () => {
  const { repo, config, group, cleanup } = fixture({ maxChars: 240, maxMembers: 8, maxMemories: 6 });
  try {
    for (let i = 0; i < 10; i += 1) {
      repo.insertMemory({
        groupId: group.id,
        layer: 'group',
        kind: 'fact',
        subjectType: 'group',
        subjectId: group.id,
        content: `第 ${i} 条很长的记忆内容，用来撑爆注入预算`.repeat(3),
        importance: 5,
      });
    }
    const injector = createInjector({ repo, config, logger: silent, now: () => 10_000 });
    const result = await injector.handler(assembly(), contextFor('sess-1'), async () => assembly());
    assert.equal(result.sections.length, 2);
    assert.ok(result.sections[1].text.length <= 240, `length=${result.sections[1].text.length}`);
    assert.match(result.sections[1].text, /^## 群记忆/);
  } finally {
    cleanup();
  }
});


test('inject handler：按 order 插入到 470 之后、500 之前（宿主不再重排 waterfall）', async () => {
  const { repo, config, cleanup } = fixture();
  try {
    const injector = createInjector({ repo, config, logger: silent, now: () => 10_000 });
    const base = {
      sections: [
        { name: 'qqbot:extra', order: 460, text: 'qqbot 补充词' },
        { name: 'plan:policy', order: 500, text: '策略' },
      ],
    };
    const result = await injector.handler(base, contextFor('sess-1'), async () => base);
    assert.deepEqual(result.sections.map((item) => item.name), ['qqbot:extra', SECTION_NAME, 'plan:policy']);
    // 不修改调用方传入的数组
    assert.equal(base.sections.length, 2);
  } finally {
    cleanup();
  }
});
