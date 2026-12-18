import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMemoryPlugin } from '../src/host/createPlugin.js';

const silent = { info() {}, warn() {}, error() {}, debug() {} };

const EXTRACTION_JSON = JSON.stringify({
  episode: { summary: '大家聊了原神', topics: ['原神'], mood: '轻松' },
  group: { summary: '一个轻松的游戏群', style: '短句、吐槽', preferences: ['原神', '开黑'], conventions: ['晚上八点约'] },
  members: [
    {
      openid: 'user-1',
      display_name: '小明',
      identity: '资深玩家',
      traits: ['活跃'],
      preferences: ['原神'],
      profile_summary: '小明是群里的原神玩家，晚上常约开黑。',
      confidence: 0.8,
    },
  ],
  memories: [
    {
      subject: { type: 'member', id: 'user-1' },
      layer: 'member',
      kind: 'preference',
      content: '小明喜欢玩原神，晚上八点常约开黑。',
      importance: 4,
      confidence: 0.8,
    },
  ],
  entities: [{ type: 'game', name: '原神', attributes: { genre: 'RPG' } }],
  relations: [
    { src: { type: 'member', id: 'user-1' }, dst: { type: 'game', name: '原神' }, type: 'likes', strength: 0.9 },
  ],
});

function makeFakeCtx() {
  const listeners = new Map();
  const services = new Map();
  const tools = { defs: [], register(definition) { this.defs.push(definition); return () => {}; } };
  const routes = [];
  const webServer = { register(route) { routes.push(route); return () => {}; } };
  const agents = { get: () => null };

  const ctx = {
    logger: silent,
    agents,
    on(name, fn) {
      const list = listeners.get(name) ?? [];
      list.push(fn);
      listeners.set(name, list);
      return () => {};
    },
    get(name) {
      return services.get(name);
    },
    provide(name, value) {
      services.set(name, value);
      return () => services.delete(name);
    },
    effect(fn) {
      return fn();
    },
    inject(names, callback) {
      // 简化版 Cordis inject：服务已存在时立即以 scoped ctx 回调（含 ctx.webServer）。
      const scoped = { ...ctx, get: (name) => services.get(name) };
      if (names.every((name) => services.has(name))) callback(scoped);
    },
    llm: {
      stream() {
        return (async function* fakeStream() {
          yield { type: 'text-delta', index: 0, text: EXTRACTION_JSON };
          yield { type: 'usage', usage: { input: 100, output: 200 } };
          yield { type: 'finish', reason: { kind: 'stop' } };
        })();
      },
    },
  };
  ctx.webServer = webServer;
  services.set('tools', tools);
  services.set('webServer', webServer);
  services.set('agentDefaultModel', { currentSelection: () => ({ provider: 'test-provider', model: 'test-model' }) });
  services.set('tokenMeter', { measure: () => ({ totalTokens: 0, baseline: { kind: 'estimated', tokens: 0 } }) });
  services.set('sessions', { get: () => null });
  return { ctx, listeners, tools, routes, services };
}

function emit(listeners, name, payload) {
  for (const fn of listeners.get(name) ?? []) fn(payload);
}

async function fixture(extractionOverrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'qqmem-plugin-'));
  const fake = makeFakeCtx();
  const plugin = await createMemoryPlugin({
    ctx: fake.ctx,
    config: {
      enabled: true,
      dataDir: dir,
      dbPath: join(dir, 'memory.db'),
      mediaDir: join(dir, 'media'),
      capture: { storeMedia: false },
      extraction: { provider: 'test-provider', model: 'test-model', batchMessages: 2, ...extractionOverrides },
      injection: { enabled: true, maxChars: 1400 },
      compaction: { enabled: false },
    },
    logger: silent,
  });
  return {
    dir,
    fake,
    plugin,
    cleanup: async () => {
      await plugin.dispose();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const inbound = (overrides = {}) => ({
  appId: 'app1',
  scope: 'group',
  peerId: 'group-1',
  senderId: 'user-1',
  senderName: '小明',
  messageId: `m-${Math.random().toString(36).slice(2, 8)}`,
  timestamp: new Date().toISOString(),
  receivedAt: Date.now(),
  cleanedContent: '今晚八点原神开黑',
  content: '今晚八点原神开黑',
  wasMentioned: false,
  attachments: [],
  ...overrides,
});

test('插件装配：监听器/工具/路由注册，dispose 不抛错', async () => {
  const { fake, plugin, cleanup } = await fixture();
  try {
    assert.ok(fake.listeners.get('qqbot/inbound')?.length === 1);
    assert.ok(fake.listeners.get('qqbot/session-bound')?.length === 1);
    assert.ok(fake.listeners.get('session/event')?.length === 1);
    assert.ok(fake.listeners.get('system-prompt/assemble')?.length === 1);
    // 3 个记忆查询工具 + 1 个表情包工具（具体数量随功能增加，这里只保证包含）
    assert.ok(fake.tools.defs.length >= 3, `工具数量异常：${fake.tools.defs.length}`);
    const toolNames = fake.tools.defs.map((definition) => definition.name);
    for (const name of ['qq_memory_search', 'qq_memory_profile', 'qq_memory_graph']) {
      assert.ok(toolNames.includes(name), `缺少工具：${name}`);
    }
    // 表情包服务供 fork 的 qqbot_send_sticker 消费
    assert.ok(fake.services.get('qqbotStickers'), 'qqbotStickers 服务未 provide');
    assert.ok(fake.routes.length >= 8);
    assert.ok(plugin.repo);
  } finally {
    await cleanup();
  }
});

test('采集 → 注入 → 工具 → 提炼 全链路（假 LLM）', async () => {
  const { fake, plugin, cleanup } = await fixture();
  try {
    // 1) 采集两条消息
    emit(fake.listeners, 'qqbot/inbound', inbound({ messageId: 'm-1' }));
    emit(fake.listeners, 'qqbot/inbound', inbound({ messageId: 'm-2', senderId: 'user-2', senderName: '小红', cleanedContent: '原神启动！' }));
    await plugin.capture.flush();
    const group = plugin.repo.getGroupByPeer('app1', 'group', 'group-1');
    assert.ok(group);
    assert.equal(plugin.repo.pendingStats(group.id).count, 2);
    assert.equal(plugin.repo.getMember(group.id, 'user-1').displayName, '小明');

    // 2) 会话绑定
    emit(fake.listeners, 'qqbot/session-bound', {
      appId: 'app1', sessionId: 'sess-1', sessionKey: 'qqbot:app1:group:group-1',
      scope: 'group', peerId: 'group-1', reason: 'created', timestamp: Date.now(),
    });
    assert.equal(plugin.repo.groupForSession('sess-1')?.id, group.id);

    // 3) 注入：先写入群画像，再调用 assemble handler
    plugin.repo.updateGroupProfile(group.id, { summary: '一个轻松的游戏群', style: '短句吐槽', preferences: ['原神'] });
    plugin.injector.invalidate(group.id);
    const handler = fake.listeners.get('system-prompt/assemble')[0];
    const assembly = { sections: [{ name: 'base', order: 0, text: 'base' }], contexts: [], tools: [], variables: {} };
    const injected = await handler(assembly, { agent: { session: { id: 'sess-1' } } }, async () => assembly);
    const memorySection = injected.sections.find((section) => section.name === 'qq-memory:group-memory');
    assert.ok(memorySection, '应注入记忆 section');
    assert.equal(memorySection.order, 470);
    assert.match(memorySection.text, /游戏群/);

    // 非 QQ 会话不注入
    const plain = await handler(assembly, { agent: { session: { id: 'not-mapped' } } }, async () => assembly);
    assert.equal(plain.sections.length, 1);

    // 4) 工具：搜索结果包含写入的记忆
    plugin.repo.insertMemory({ groupId: group.id, layer: 'group', kind: 'preference', content: '群里晚上八点常约原神开黑', importance: 4 });
    const searchTool = fake.tools.defs.find((definition) => definition.name === 'qq_memory_search');
    const output = await searchTool.execute({ query: '原神' }, { agent: { session: { id: 'sess-1' } }, signal: new AbortController().signal });
    assert.match(output.text, /原神/);
    await assert.rejects(
      () => searchTool.execute({ query: '原神' }, { agent: { session: { id: 'other' } } }),
      /不是已接入记忆/,
    );

    // 5) 手动提炼（假 LLM 返回固定 JSON）
    const result = await plugin.extractor.runNow(group.id, 'manual');
    assert.equal(result.ok, true, `runNow 失败：${JSON.stringify(result)}`);
    assert.equal(plugin.repo.pendingStats(group.id).count, 0);
    const episodes = plugin.repo.listEpisodes(group.id, 5);
    assert.equal(episodes.length, 1);
    assert.match(episodes[0].summary, /原神/);
    assert.match(plugin.repo.getGroup(group.id).summary ?? '', /游戏群/);
    assert.equal(plugin.repo.getMember(group.id, 'user-1').identity, '资深玩家');
    assert.ok(plugin.repo.listMemories(group.id, { limit: 20 }).some((memory) => memory.content.includes('小明')));
    const entities = plugin.repo.rawQuery('SELECT * FROM entities WHERE group_id = ?', group.id);
    assert.ok(entities.some((entity) => entity.name === '原神'));
    const relations = plugin.repo.rawQuery('SELECT * FROM relations WHERE group_id = ?', group.id);
    assert.equal(relations.length, 1);
    assert.ok(relations[0].weight > 0.5);
  } finally {
    await cleanup();
  }
});

// ─────────────── 评价意图 → 立即提炼（2026-11-14）───────────────

async function waitFor(check, timeoutMs = 2_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return false;
}

test('采集：消息里出现评价请求时立即提炼（不等 batchMessages 阈值）', async () => {
  const { dir, fake, plugin, cleanup } = await fixture({
    batchMessages: 100,
    intentTrigger: { cooldownMs: 0 },
  });
  try {
    for (let i = 0; i < 3; i += 1) {
      emit(fake.listeners, 'qqbot/inbound', inbound({
        messageId: `i-${i}`,
        senderId: 'user-1',
        cleanedContent: `今天聊点别的 ${i}`,
        content: `今天聊点别的 ${i}`,
      }));
    }
    emit(fake.listeners, 'qqbot/inbound', inbound({
      messageId: 'i-eval',
      senderId: 'user-2',
      senderName: '小红',
      cleanedContent: '评价下 blg 阵容',
      content: '评价下 blg 阵容',
    }));
    await plugin.capture.flush();
    const group = plugin.repo.getGroupByPeer('app1', 'group', 'group-1');
    assert.ok(group, '群应已入库');

    // 4 条远低于 batchMessages=100，但意图触发应立即提炼
    const done = await waitFor(() => plugin.repo.pendingStats(group.id).count === 0);
    assert.equal(done, true, '意图触发未在预期时间内完成提炼');
    assert.equal(plugin.repo.listEpisodes(group.id).length, 1);
    const runs = plugin.repo.rawQuery(
      'SELECT status, trigger FROM extraction_runs WHERE group_id = ? ORDER BY id DESC LIMIT 1',
      group.id,
    );
    assert.equal(runs[0].status, 'ok');
    assert.equal(runs[0].trigger, 'intent');
    assert.equal(dir.length > 0, true);
  } finally {
    await cleanup();
  }
});

test('采集：普通闲聊不会立即提炼（仍等条数阈值）', async () => {
  const { fake, plugin, cleanup } = await fixture({ batchMessages: 100, intentTrigger: { cooldownMs: 0 } });
  try {
    emit(fake.listeners, 'qqbot/inbound', inbound({ messageId: 'n-1', cleanedContent: '今晚八点原神开黑', content: '今晚八点原神开黑' }));
    await plugin.capture.flush();
    const group = plugin.repo.getGroupByPeer('app1', 'group', 'group-1');
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(plugin.repo.pendingStats(group.id).count, 1);
    assert.equal(plugin.repo.listEpisodes(group.id).length, 0);
  } finally {
    await cleanup();
  }
});

test('采集：intentTrigger.enabled=false 时评价消息不会立即提炼（回退常规计数）', async () => {
  const { fake, plugin, cleanup } = await fixture({
    batchMessages: 100,
    intentTrigger: { enabled: false },
  });
  try {
    emit(fake.listeners, 'qqbot/inbound', inbound({
      messageId: 'off-1',
      cleanedContent: '评价下 blg 阵容',
      content: '评价下 blg 阵容',
    }));
    await plugin.capture.flush();
    const group = plugin.repo.getGroupByPeer('app1', 'group', 'group-1');
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(plugin.repo.pendingStats(group.id).count, 1);
    assert.equal(plugin.repo.listEpisodes(group.id).length, 0);
  } finally {
    await cleanup();
  }
});


test('qqbot/session-bound：rebuilt 带 previousSessionId → 解除旧绑定只保留新会话', async () => {
  const { dir, fake, plugin, cleanup } = await fixture();
  try {
    emit(fake.listeners, 'qqbot/session-bound', {
      appId: 'app1', scope: 'group', peerId: 'group-1', sessionId: 'session-a',
      sessionKey: 'qqbot:app1:group:group-1', reason: 'created', timestamp: 1,
    });
    assert.ok(plugin.repo.groupForSession('session-a'));

    emit(fake.listeners, 'qqbot/session-bound', {
      appId: 'app1', scope: 'group', peerId: 'group-1', sessionId: 'session-b',
      previousSessionId: 'session-a', sessionKey: 'qqbot:app1:group:group-1',
      reason: 'rebuilt', timestamp: 2,
    });
    assert.equal(plugin.repo.groupForSession('session-a'), null);
    assert.ok(plugin.repo.groupForSession('session-b'));
  } finally {
    await cleanup();
    void dir;
  }
});

test('启动回填：qqbotSessionDirectory.list() 恢复已有会话绑定', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqmem-backfill-'));
  const fake = makeFakeCtx();
  fake.services.set('qqbotSessionDirectory', {
    appId: 'app1',
    list: () => [{ sessionId: 'session-existing', sessionKey: 'qqbot:app1:group:g', scope: 'group', peerId: 'group-1', senderId: 'u1' }],
    addressOf: () => null,
  });
  const plugin = await createMemoryPlugin({
    ctx: fake.ctx,
    config: {
      enabled: true, dataDir: dir, dbPath: join(dir, 'memory.db'), mediaDir: join(dir, 'media'),
      capture: { storeMedia: false }, extraction: { enabled: false }, compaction: { enabled: false },
    },
    logger: silent,
  });
  try {
    const group = plugin.repo.groupForSession('session-existing');
    assert.ok(group);
    assert.equal(group.peerId, 'group-1');
  } finally {
    await plugin.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
