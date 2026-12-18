import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/host/db/db.js';
import { createRepo } from '../src/host/db/repo.js';
import { resolveConfig } from '../src/host/config.js';
import { dayKey, oneLine, truncate, wellFormed } from '../src/host/util/util.js';
import {
  backoffMs,
  bumpDailyRuns,
  decideExtraction,
  estimateBatchTokens,
} from '../src/host/extract/policy.js';
import {
  buildExtractionInput,
  completeTruncatedJson,
  formatMessageLine,
  parseExtractionOutput,
  repairJson,
  salvageTruncatedJson,
  selectMessageWindow,
} from '../src/host/extract/prompt.js';
import { applyExtraction, normalizeExtraction } from '../src/host/extract/apply.js';
import { createExtractor } from '../src/host/extract/index.js';

const silent = { info() {}, warn() {}, error() {}, debug() {} };

function fixture(extraction = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'qqmem-extract-'));
  const db = openDatabase({ dbPath: join(dir, 'memory.db'), logger: silent });
  const repo = createRepo(db, { logger: silent });
  const config = resolveConfig({ dataDir: dir, extraction });
  return {
    dir,
    db,
    repo,
    config,
    cleanup: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeCtx(stream, extra = {}) {
  return {
    llm: { stream },
    get: () => undefined,
    on: () => () => {},
    ...extra,
  };
}

function textStream(text, { usage = null, finish = { kind: 'stop' } } = {}) {
  return (async function* generate() {
    yield { type: 'text-delta', index: 0, text };
    if (usage) yield { type: 'usage', usage };
    yield { type: 'finish', reason: finish };
  })();
}

const sampleExtraction = {
  episode: { summary: '大家聊了原神新版本', topics: ['原神'], mood: '轻松' },
  group: { summary: '一个爱聊游戏的群', style: '轻松', preferences: ['二次元'], conventions: ['开黑'] },
  members: [{
    openid: 'u1',
    display_name: '小明',
    identity: '学生',
    traits: ['健谈'],
    preferences: ['原神'],
    profile_summary: '喜欢原神的群友',
    confidence: 0.8,
  }],
  memories: [
    {
      subject: { type: 'member', id: 'u1' },
      layer: 'member',
      kind: 'preference',
      content: '小明喜欢玩原神',
      importance: 5,
      confidence: 0.9,
      evidence_message_ids: ['q1'],
    },
    {
      subject: { type: 'member', id: 'u1' },
      layer: 'member',
      kind: 'identity',
      content: '小明是大学生',
      importance: 4,
      confidence: 0.8,
      replace: true,
    },
  ],
  entities: [{ type: 'game', name: '原神', attributes: { publisher: 'miHoYo' } }],
  relations: [{ src: { type: 'member', id: 'u1' }, dst: { type: 'entity', id: '原神' }, type: 'likes', strength: 0.9 }],
};

// ───────────────────────────── policy ─────────────────────────────

test('policy：disabled / empty / backoff / daily-limit / not-enough 分支', () => {
  const now = 1_700_000_000_000;
  const pending = { count: 10, tokens: 100, oldestTs: now - 1_000 };
  const base = { state: {}, pending, now };

  assert.equal(decideExtraction({ ...base, config: resolveConfig({ extraction: { enabled: false } }) }).reason, 'disabled');
  assert.equal(decideExtraction({ ...base, config: resolveConfig({}), pending: { count: 0 } }).reason, 'empty');
  assert.equal(
    decideExtraction({ ...base, config: resolveConfig({}), state: { nextExtractAt: now + 1_000 } }).reason,
    'backoff',
  );
  assert.equal(
    decideExtraction({
      ...base,
      config: resolveConfig({}),
      state: { runsDay: dayKey(now), runsToday: 24 },
    }).reason,
    'daily-limit',
  );
  assert.equal(
    decideExtraction({ ...base, config: resolveConfig({ extraction: { batchMessages: 100, batchTokens: 6000 } }) }).reason,
    'not-enough',
  );
});

test('policy：count / token 两种触发（无闲置兜底）', () => {
  const now = 1_700_000_000_000;
  const countConfig = resolveConfig({ extraction: { batchMessages: 10, batchTokens: 999_999 } });
  assert.deepEqual(
    decideExtraction({ config: countConfig, state: {}, pending: { count: 10, tokens: 1, oldestTs: now }, now }),
    { ok: true, trigger: 'count' },
  );

  const tokenConfig = resolveConfig({ extraction: { batchMessages: 200, batchTokens: 500 } });
  assert.deepEqual(
    decideExtraction({ config: tokenConfig, state: {}, pending: { count: 3, tokens: 500, oldestTs: now }, now }),
    { ok: true, trigger: 'token' },
  );

  // 旧版「安静 10 分钟兜底」已删除：消息很少且 token 不够时，即使放很久也不自动触发
  const rareConfig = resolveConfig({ extraction: { batchMessages: 200, batchTokens: 999_999 } });
  assert.deepEqual(
    decideExtraction({
      config: rareConfig,
      state: {},
      pending: { count: 1, tokens: 10, oldestTs: now - 7 * 24 * 3600_000 },
      now,
    }),
    { ok: false, reason: 'not-enough' },
  );
});

test('policy：退避、每日计数、token 估算、空闲重检', () => {
  assert.equal(backoffMs(0), 0);
  assert.equal(backoffMs(1), 60_000);
  assert.equal(backoffMs(2), 120_000);
  assert.equal(backoffMs(3), 240_000);
  assert.equal(backoffMs(20), 30 * 60_000);

  const now = 1_700_000_000_000;
  assert.deepEqual(bumpDailyRuns({ runsToday: 2, runsDay: dayKey(now) }, now), { runsToday: 3, runsDay: dayKey(now) });
  assert.deepEqual(bumpDailyRuns({ runsToday: 9, runsDay: '2000-01-01' }, now), { runsToday: 1, runsDay: dayKey(now) });

  const tokens = estimateBatchTokens([
    { content: '你好' },
    { content: 'hello world' },
  ]);
  assert.ok(tokens > 8 + 8, `tokens=${tokens}`);

  // 已移除闲置触发：policy 不再导出时间兜底函数
  assert.equal(decideExtraction({ config: resolveConfig({}), state: {}, pending: { count: 1, tokens: 1, oldestTs: 1 }, now: 2_000_000_000_000 }).reason, 'not-enough');
});

// ───────────────────────────── prompt / JSON ─────────────────────────────

test('JSON 解析：裸 JSON、围栏、前后噪声、尾逗号、注释、非法输入', () => {
  assert.deepEqual(parseExtractionOutput('{"episode":{"summary":"x"}}'), { episode: { summary: 'x' } });

  const fenced = '说明文字\n```json\n{"episode":{"summary":"摘要"},"memories":[]}\n```\n以上就是结果';
  assert.deepEqual(parseExtractionOutput(fenced), { episode: { summary: '摘要' }, memories: [] });

  const noisy = '好的，结果如下：{"a":1} 希望有帮助';
  assert.deepEqual(parseExtractionOutput(noisy), { a: 1 });

  const trailing = '{"a":1,"b":[1,2,],}';
  assert.deepEqual(parseExtractionOutput(trailing), { a: 1, b: [1, 2] });

  const commented = '{\n // 注释\n "a": 1, /* 块注释 */ "b": 2\n}';
  assert.deepEqual(parseExtractionOutput(commented), { a: 1, b: 2 });

  const passthrough = { a: 1 };
  assert.equal(parseExtractionOutput(passthrough), passthrough);

  assert.throws(() => parseExtractionOutput(''), /提炼结果为空/);
  assert.throws(() => parseExtractionOutput('完全不是 JSON'), /不是 JSON 对象/);
  assert.throws(() => parseExtractionOutput('{"a": }'), /提炼 JSON 解析失败/);
  assert.equal(repairJson('{"a":1,}'), '{"a":1}');
});

test('提示词：消息格式化、窗口预算、上下文与 schema', () => {
  const messages = [
    { id: 1, ts: 1_700_000_000_000, senderId: 'openid-abcdef123456', senderName: '小明', content: '第一行' },
    { id: 2, ts: 1_700_000_060_000, senderId: 'openid-zzz', senderName: '小红', content: '第二行' },
  ];
  const line = formatMessageLine(messages[0]);
  assert.match(line, /小明/);
  assert.match(line, /123456/);
  assert.doesNotMatch(line, /openid-abcdef123456/);

  assert.equal(selectMessageWindow(messages, { maxMessages: 1 }).length, 1);
  assert.equal(selectMessageWindow(messages, { maxMessages: 10, maxInputChars: 1 }).length, 1);
  assert.equal(selectMessageWindow(messages, { maxMessages: 10, maxInputChars: 10_000 }).length, 2);

  const built = buildExtractionInput({
    group: { id: 'g1', title: '测试群', summary: '群概况', style: '轻松' },
    members: [{ openid: 'u1', displayName: '小明', identity: '学生' }],
    episodes: [{ endedAt: 1_700_000_000_000, summary: '上次聊了原神', topics: ['原神'] }],
    memories: [{ kind: 'fact', importance: 4, content: '群友都玩原神' }],
    messages,
    config: resolveConfig({ extraction: { maxMessagesPerRun: 10, maxInputChars: 10_000 } }),
  });
  assert.equal(built.window.length, 2);
  assert.match(built.system, /memories/);
  assert.match(built.user, /小明/);
  assert.match(built.user, /上次聊了原神/);
  assert.match(built.user, /群友都玩原神/);
});

// ───────────────────────────── 校验 / 事务写入 ─────────────────────────────

test('normalizeExtraction：坏字段逐条丢弃，不整体失败', () => {
  const normalized = normalizeExtraction({
    episode: { topics: [] }, // 缺 summary → 丢弃
    members: [{ openid: 'u1', display_name: '小明' }, { display_name: '没有 openid' }, null],
    memories: [{ content: '' }, { content: '保留这条' }, { subject: { type: 'bogus', id: 'x' }, content: '主体非法但内容可留' }],
    entities: [{ name: '' }, { name: '原神', type: 'game' }, { name: '神秘物', type: '外星类型' }],
    relations: [{ src: {}, dst: { type: 'game', id: '原神' }, type: 'likes' }, { src: { type: 'member', id: 'u1' }, dst: { type: 'game', id: '原神' }, type: 'likes' }],
    supersedes: ['mem_old', '', null],
  });
  assert.equal(normalized.episode, null);
  assert.equal(normalized.members.length, 1);
  assert.equal(normalized.memories.length, 2);
  assert.equal(normalized.memories[1].subject, null);
  assert.equal(normalized.entities.length, 2);
  assert.equal(normalized.entities[1].type, 'thing');
  assert.equal(normalized.relations.length, 1);
  assert.deepEqual(normalized.supersedes, ['mem_old']);
});

test('applyExtraction：episode/成员/记忆/实体/关系/群画像/水位 单事务全量写入', () => {
  const { repo, cleanup } = fixture();
  try {
    const group = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'g-apply', ts: 1_000 });
    const m1 = repo.insertMessage({ groupId: group.id, messageId: 'q1', senderId: 'u1', senderName: '小明', ts: 1_100, content: '我喜欢原神' });
    const m2 = repo.insertMessage({ groupId: group.id, messageId: 'q2', senderId: 'u2', senderName: '小红', ts: 1_200, content: '原神新版本好玩吗' });
    const m3 = repo.insertMessage({ groupId: group.id, messageId: 'q3', senderId: 'u1', senderName: '小明', ts: 1_300, content: '超好玩' });
    const oldIdentity = repo.insertMemory({
      groupId: group.id,
      layer: 'member',
      kind: 'identity',
      subjectType: 'member',
      subjectId: 'u1',
      content: '小明是高中生',
      importance: 3,
    });
    const runId = repo.startRun({ groupId: group.id, trigger: 'count', fromMessageId: m1.id, toMessageId: m3.id, messageCount: 3, model: 'mock' });
    const messages = repo.messagesByIds(group.id, [m1.id, m2.id, m3.id]);

    const applied = applyExtraction({
      repo,
      group,
      messages,
      extraction: sampleExtraction,
      runId,
      now: 2_000,
      state: repo.getState(group.id),
    });

    // episode
    assert.ok(applied.episodeId?.startsWith('e_'));
    const episodes = repo.listEpisodes(group.id);
    assert.equal(episodes.length, 1);
    assert.equal(episodes[0].runId, runId);
    assert.equal(episodes[0].messageCount, 3);
    assert.deepEqual(episodes[0].topics, ['原神']);

    // 成员画像
    const member = repo.getMember(group.id, 'u1');
    assert.equal(member.displayName, '小明');
    assert.equal(member.identity, '学生');
    assert.ok(member.traits.includes('健谈'));
    assert.ok(member.preferences.includes('原神'));

    // 记忆 + replace supersede（identity 旧条被取代）
    const memories = repo.listMemories(group.id, { limit: 50 });
    assert.ok(memories.some((item) => item.content === '小明喜欢玩原神'));
    assert.ok(memories.some((item) => item.content === '小明是大学生'));
    assert.equal(memories.some((item) => item.content === '小明是高中生'), false);
    const oldRow = repo.rawQuery('SELECT status FROM memories WHERE id = ?', oldIdentity.id)[0];
    assert.equal(oldRow.status, 'superseded');
    assert.ok(applied.superseded >= 1);

    // 实体 / 关系（member → entity(type='member', ref_id=member.id)）
    const game = repo.findEntityByName(group.id, '原神', 'game');
    assert.ok(game);
    const memberEntity = repo.findEntityByName(group.id, '小明', 'member');
    assert.ok(memberEntity);
    assert.equal(memberEntity.refId, member.id);
    const relation = repo.rawQuery('SELECT * FROM relations WHERE group_id = ?', group.id)[0];
    assert.ok(relation);
    assert.equal(relation.rel_type, 'likes');
    assert.equal(relation.src_id, memberEntity.id);
    assert.equal(relation.dst_id, game.id);
    assert.equal(applied.relationIds.length, 1);

    // 群画像
    const updatedGroup = repo.getGroup(group.id);
    assert.equal(updatedGroup.summary, '一个爱聊游戏的群');
    assert.ok(updatedGroup.preferences.includes('二次元'));

    // 水位：pending 清空 + group_state 推进
    assert.equal(repo.pendingStats(group.id).count, 0);
    const state = repo.getState(group.id);
    assert.equal(state.lastExtractedMsgId, m3.id);
    assert.equal(state.failCount, 0);
    assert.equal(state.nextExtractAt, null);
    assert.equal(state.runsToday, 1);
    assert.equal(state.runsDay, dayKey(2_000));
  } finally {
    cleanup();
  }
});

test('applyExtraction：显式 supersedes 生效且不取代本次新写入', () => {
  const { repo, cleanup } = fixture();
  try {
    const group = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'g-sup', ts: 1_000 });
    const m1 = repo.insertMessage({ groupId: group.id, messageId: 's1', senderId: 'u1', ts: 1_100, content: '今天改玩崩铁了' });
    const oldPreference = repo.insertMemory({
      groupId: group.id,
      layer: 'member',
      kind: 'preference',
      subjectType: 'member',
      subjectId: 'u1',
      content: '小明喜欢玩原神',
      importance: 4,
    });
    const applied = applyExtraction({
      repo,
      group,
      messages: [repo.getMessage(group.id, m1.id)],
      extraction: {
        memories: [{
          subject: { type: 'member', id: 'u1' },
          layer: 'member',
          kind: 'preference',
          content: '小明喜欢玩崩铁',
          importance: 4,
          supersedes: [oldPreference.id],
        }],
      },
      now: 2_000,
    });
    assert.equal(applied.superseded, 1);
    const oldRow = repo.rawQuery('SELECT status FROM memories WHERE id = ?', oldPreference.id)[0];
    assert.equal(oldRow.status, 'superseded');
    const active = repo.listMemories(group.id);
    assert.equal(active.length, 1);
    assert.equal(active[0].content, '小明喜欢玩崩铁');
  } finally {
    cleanup();
  }
});

test('applyExtraction：中途抛错整体回滚且不推水位', () => {
  const { repo, cleanup } = fixture();
  try {
    const group = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'g-rollback', ts: 1_000 });
    const m1 = repo.insertMessage({ groupId: group.id, messageId: 'r1', senderId: 'u1', ts: 1_100, content: '消息一' });
    const messages = [repo.getMessage(group.id, m1.id)];

    const failingRepo = {
      ...repo,
      insertMemory() {
        throw new Error('模拟写记忆失败');
      },
    };
    assert.throws(
      () => applyExtraction({ repo: failingRepo, group, messages, extraction: sampleExtraction, now: 2_000 }),
      /模拟写记忆失败/,
    );

    // 事务回滚：episode/实体/水位都没落库
    assert.equal(repo.listEpisodes(group.id).length, 0);
    assert.equal(repo.rawQuery('SELECT COUNT(*) AS n FROM entities WHERE group_id = ?', group.id)[0].n, 0);
    assert.equal(repo.pendingStats(group.id).count, 1);
    assert.equal(repo.getState(group.id).lastExtractedMsgId, 0);
  } finally {
    cleanup();
  }
});

// ───────────────────────────── extractor 编排 ─────────────────────────────

test('extractor：runNow 调 mock llm 并完成端到端写入（resolveModel 回调）', async () => {
  const { repo, config, cleanup } = fixture();
  const calls = [];
  const ctx = makeCtx(function stream(options) {
    calls.push(options);
    return textStream(JSON.stringify(sampleExtraction), {
      usage: { inputTokens: 120, outputTokens: 80 },
    });
  });
  const extractor = createExtractor({
    ctx,
    repo,
    config,
    logger: silent,
    resolveModel: () => ({ provider: 'mock-provider', model: 'mock-model' }),
    now: () => 5_000,
  });
  try {
    const group = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'g-runnow', ts: 1_000 });
    repo.insertMessage({ groupId: group.id, messageId: 'e1', senderId: 'u1', senderName: '小明', ts: 1_100, content: '我喜欢原神' });
    repo.insertMessage({ groupId: group.id, messageId: 'e2', senderId: 'u2', senderName: '小红', ts: 1_200, content: '原神好玩吗' });

    const result = await extractor.runNow(group.id, 'manual');
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.trigger, 'manual');
    assert.equal(result.messageCount, 2);
    assert.ok(result.runId > 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].provider, 'mock-provider');
    assert.equal(calls[0].model, 'mock-model');
    assert.equal(calls[0].messages[0].role, 'user');
    assert.equal(typeof calls[0].system, 'string');
    assert.equal(calls[0].temperature, 0.2);
    // 默认关闭思考：避免 deepseek-flash 的 high effort 把输出预算吃光（2026-10-30 线上故障根因）
    assert.equal(calls[0].reasoningEffort, 'off');
    assert.equal(calls[0].maxTokens, 6000);

    assert.equal(repo.pendingStats(group.id).count, 0);
    assert.equal(repo.listEpisodes(group.id).length, 1);
    const runRow = repo.rawQuery('SELECT * FROM extraction_runs WHERE id = ?', result.runId)[0];
    assert.equal(runRow.status, 'ok');
    assert.equal(runRow.input_tokens, 120);
    assert.equal(runRow.output_tokens, 80);

    // 无待提炼消息时 manual 返回 empty
    const empty = await extractor.runNow(group.id, 'manual');
    assert.deepEqual(empty, { ok: false, reason: 'empty' });
  } finally {
    extractor.dispose();
    cleanup();
  }
});

test('extractor：JSON 非法时 temperature=0 重试一次成功', async () => {
  const { repo, config, cleanup } = fixture();
  const temperatures = [];
  const ctx = makeCtx(function stream(options) {
    temperatures.push(options.temperature);
    const good = temperatures.length > 1;
    return textStream(good ? JSON.stringify(sampleExtraction) : '模型忘了输出 JSON');
  });
  const extractor = createExtractor({
    ctx,
    repo,
    config,
    logger: silent,
    resolveModel: () => ({ provider: 'p', model: 'm' }),
    now: () => 5_000,
  });
  try {
    const group = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'g-retry', ts: 1_000 });
    repo.insertMessage({ groupId: group.id, messageId: 't1', senderId: 'u1', ts: 1_100, content: '消息' });
    const result = await extractor.runNow(group.id, 'manual');
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(temperatures, [0.2, 0]);
    assert.equal(repo.pendingStats(group.id).count, 0);
  } finally {
    extractor.dispose();
    cleanup();
  }
});

test('extractor：两次 JSON 都非法 → 失败退避、不推水位、run 标 failed', async () => {
  const { repo, config, cleanup } = fixture();
  const ctx = makeCtx(() => textStream('始终不是 JSON'));
  const extractor = createExtractor({
    ctx,
    repo,
    config,
    logger: silent,
    resolveModel: () => ({ provider: 'p', model: 'm' }),
    now: () => 5_000,
  });
  try {
    const group = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'g-fail', ts: 1_000 });
    repo.insertMessage({ groupId: group.id, messageId: 'f1', senderId: 'u1', ts: 1_100, content: '消息' });

    const result = await extractor.runNow(group.id, 'manual');
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'error');
    assert.match(result.error, /JSON/);

    assert.equal(repo.pendingStats(group.id).count, 1);
    const state = repo.getState(group.id);
    assert.equal(state.lastExtractedMsgId, 0);
    assert.equal(state.failCount, 1);
    assert.ok(state.nextExtractAt > 5_000);
    assert.equal(repo.listEpisodes(group.id).length, 0);
    const runs = repo.rawQuery('SELECT status, error FROM extraction_runs ORDER BY id DESC');
    assert.equal(runs[0].status, 'failed');
    assert.match(runs[0].error, /JSON/);
  } finally {
    extractor.dispose();
    cleanup();
  }
});

test('extractor：模型不可用时只 warn 一次并暂停', async () => {
  const { repo, config, cleanup } = fixture();
  const warns = [];
  const logger = { info() {}, warn: (message) => warns.push(message), error() {}, debug() {} };
  let llmCalls = 0;
  const ctx = makeCtx(() => {
    llmCalls += 1;
    return textStream('{}');
  });
  const extractor = createExtractor({ ctx, repo, config, logger, now: () => 5_000 });
  try {
    const group = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'g-nomodel', ts: 1_000 });
    repo.insertMessage({ groupId: group.id, messageId: 'n1', senderId: 'u1', ts: 1_100, content: '消息' });

    assert.deepEqual(await extractor.runNow(group.id, 'manual'), { ok: false, reason: 'model-unavailable' });
    assert.deepEqual(await extractor.runNow(group.id, 'manual'), { ok: false, reason: 'model-unavailable' });
    assert.equal(llmCalls, 0);
    assert.equal(warns.length, 1);
    assert.equal(extractor.modelDisabled, true);
    assert.equal(repo.pendingStats(group.id).count, 1);
  } finally {
    extractor.dispose();
    cleanup();
  }
});

test('extractor：noteMessage 只置 dirty/安排定时器，dispose 清理', () => {
  const { repo, config, cleanup } = fixture();
  const timers = [];
  const cleared = [];
  const ctx = makeCtx(() => textStream('{}'));
  const extractor = createExtractor({
    ctx,
    repo,
    config,
    logger: silent,
    resolveModel: () => ({ provider: 'p', model: 'm' }),
    now: () => 5_000,
    setTimer: (fn, delay) => {
      const timer = { fn, delay, unref() {} };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => cleared.push(timer),
  });
  try {
    const group = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'g-timer', ts: 1_000 });
    extractor.noteMessage(group.id);
    extractor.noteMessage(group.id);
    assert.equal(timers.length, 1);
    assert.equal(timers[0].delay, 1_500);

    extractor.dispose();
    assert.equal(cleared.length, 1);
    const before = timers.length;
    extractor.noteMessage(group.id);
    assert.equal(timers.length, before);
  } finally {
    cleanup();
  }
});

// ───────────────────────────── 定时调度 ─────────────────────────────

async function waitFor(check, timeoutMs = 2_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return false;
}

function timerHarness() {
  const timers = [];
  const cleared = [];
  return {
    timers,
    cleared,
    setTimer: (fn, delay) => {
      const timer = { fn, delay, unref() {} };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => cleared.push(timer),
  };
}

test('extractor：noteMessage 定时器到点后自动提炼（条数触发 + 水位推进）', async () => {
  const { repo, config, cleanup } = fixture({ batchMessages: 10 });
  const ctx = makeCtx(() => textStream(JSON.stringify(sampleExtraction)));
  const timer = timerHarness();
  const extractor = createExtractor({
    ctx,
    repo,
    config,
    logger: silent,
    resolveModel: () => ({ provider: 'p', model: 'm' }),
    now: () => 50_000,
    setTimer: timer.setTimer,
    clearTimer: timer.clearTimer,
  });
  try {
    const group = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'g-auto', ts: 1_000 });
    for (let i = 0; i < 10; i += 1) {
      repo.insertMessage({ groupId: group.id, messageId: `a${i}`, senderId: 'u1', senderName: '小明', ts: 1_000 + i, content: `第 ${i} 条消息` });
    }
    extractor.noteMessage(group.id);
    assert.equal(timer.timers.length, 1);
    assert.equal(timer.timers[0].delay, 1_500);

    timer.timers[0].fn();
    const done = await waitFor(() => repo.pendingStats(group.id).count === 0);
    assert.equal(done, true);
    assert.equal(repo.listEpisodes(group.id).length, 1);
    assert.equal(repo.getState(group.id).lastExtractedMsgId, 10);
  } finally {
    extractor.dispose();
    cleanup();
  }
});

test('extractor：自动提炼失败后按退避时间安排重试，不推水位', async () => {
  const { repo, config, cleanup } = fixture({ batchMessages: 10 });
  const ctx = makeCtx(() => textStream('永远不是 JSON'));
  const timer = timerHarness();
  let clock = 50_000;
  const extractor = createExtractor({
    ctx,
    repo,
    config,
    logger: silent,
    resolveModel: () => ({ provider: 'p', model: 'm' }),
    now: () => clock,
    setTimer: timer.setTimer,
    clearTimer: timer.clearTimer,
  });
  try {
    const group = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'g-auto-fail', ts: 1_000 });
    for (let i = 0; i < 10; i += 1) {
      repo.insertMessage({ groupId: group.id, messageId: `b${i}`, senderId: 'u1', ts: 1_000 + i, content: `消息 ${i}` });
    }
    extractor.noteMessage(group.id);
    timer.timers[0].fn();

    const scheduled = await waitFor(() => timer.timers.length >= 2);
    assert.equal(scheduled, true);
    const retry = timer.timers[1];
    assert.equal(retry.delay, 60_000); // failCount=1 → 1 分钟退避

    assert.equal(repo.pendingStats(group.id).count, 10);
    assert.equal(repo.getState(group.id).lastExtractedMsgId, 0);
    assert.equal(repo.getState(group.id).failCount, 1);
    assert.equal(repo.getState(group.id).nextExtractAt, 50_000 + 60_000);
  } finally {
    extractor.dispose();
    cleanup();
  }
});


// ───────────────────────── 提炼失败根因回归（2026-10-30）─────────────────────────

test('config：提炼默认值 = 100 条触发 / 120 窗口 / 6000 输出 / reasoningEffort off', () => {
  const config = resolveConfig({});
  assert.equal(config.extraction.batchMessages, 100);
  assert.equal(config.extraction.maxMessagesPerRun, 120);
  assert.equal(config.extraction.maxOutputTokens, 6000);
  assert.equal(config.extraction.reasoningEffort, 'off');
  // 非法 effort 归一化为 off；合法值透传
  assert.equal(resolveConfig({ extraction: { reasoningEffort: 'bogus' } }).extraction.reasoningEffort, 'off');
  assert.equal(resolveConfig({ extraction: { reasoningEffort: 'low' } }).extraction.reasoningEffort, 'low');
});

test('parse：被 maxOutputTokens 截断的 JSON 可修复（未闭合字符串/数组/对象）', () => {
  const truncated = '{"episode":{"summary":"大家聊了原神新版本","topics":["原神","抽卡"],"mood":"轻松"},'
    + '"group":{"style":"轻松"},'
    + '"members":[{"openid":"u1","display_name":"小明","traits":["健谈"],"preferences":["原神"],"confidence":0.8}],'
    + '"memories":[{"subject":{"type":"member","id":"u1"},"kind":"preference","content":"小明喜欢玩原神","importance":5,"confidence":0.9},'
    + '{"subject":{"type":"member","id":"u1"},"kind":"preference","content":"小明最近在抽';

  const parsed = parseExtractionOutput(truncated);
  assert.equal(parsed.__salvaged, true);
  assert.equal(parsed.episode.summary, '大家聊了原神新版本');
  assert.equal(parsed.members[0].display_name, '小明');
  assert.ok(Array.isArray(parsed.memories));
  assert.equal(parsed.memories[0].content, '小明喜欢玩原神');
  // 截断位置在字符串里：补引号后可保住半句，至少不丢整个结构
  assert.equal(typeof parsed.memories[parsed.memories.length - 1].content, 'string');
});

test('parse：截断在不完整 key / 值中间时回退到最后一个完整字段', () => {
  // 1) 结束于 `"mood":`（值缺失）
  const a = parseExtractionOutput('{"episode":{"summary":"x","topics":["原神"],"mood":');
  assert.equal(a.__salvaged, true);
  assert.equal(a.episode.summary, 'x');
  assert.equal(a.episode.mood, undefined);

  // 2) 结束于数组元素中间
  const b = parseExtractionOutput('{"episode":{"summary":"x"},"members":[{"openid":"u1","traits":["健谈","');
  assert.equal(b.__salvaged, true);
  assert.equal(b.members[0].openid, 'u1');
  assert.ok(Array.isArray(b.members[0].traits));

  // 3) completeTruncatedJson 对完整 JSON 不做破坏
  const full = '{"a":1,"b":[2,3]}';
  assert.equal(JSON.parse(completeTruncatedJson(full)).a, 1);
  assert.equal(salvageTruncatedJson('完全不是 JSON'), null);
});

test('extractor：截断 JSON 直接修复成功，不触发重试（线上 172 条故障场景）', async () => {
  const { repo, config, cleanup } = fixture();
  let calls = 0;
  const truncated = JSON.stringify(sampleExtraction).slice(0, JSON.stringify(sampleExtraction).length - 20);
  const ctx = makeCtx(function stream() {
    calls += 1;
    return textStream(truncated);
  });
  const extractor = createExtractor({
    ctx, repo, config, logger: silent,
    resolveModel: () => ({ provider: 'p', model: 'm' }),
    now: () => 5_000,
  });
  try {
    const group = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'g-salvage', ts: 1_000 });
    repo.insertMessage({ groupId: group.id, messageId: 's1', senderId: 'u1', senderName: '小明', ts: 1_100, content: '我喜欢原神' });
    const result = await extractor.runNow(group.id, 'manual');
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(calls, 1);
    assert.equal(repo.pendingStats(group.id).count, 0);
    assert.equal(repo.getState(group.id).failCount, 0);
  } finally {
    extractor.dispose();
    cleanup();
  }
});

test('extractor：思考吃满输出预算（finish=length 且无文本）时报错信息可诊断', async () => {
  const { repo, config, cleanup } = fixture();
  const ctx = makeCtx(function stream() {
    return (async function* generate() {
      yield { type: 'usage', usage: { inputTokens: 6850, outputTokens: 6000 } };
      yield { type: 'finish', reason: { kind: 'length' } };
    })();
  });
  const extractor = createExtractor({
    ctx, repo, config, logger: silent,
    resolveModel: () => ({ provider: 'p', model: 'm' }),
    now: () => 5_000,
  });
  try {
    const group = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'g-empty', ts: 1_000 });
    repo.insertMessage({ groupId: group.id, messageId: 'z1', senderId: 'u1', ts: 1_100, content: '消息' });
    const result = await extractor.runNow(group.id, 'manual');
    assert.equal(result.ok, false);
    assert.match(result.error, /maxOutputTokens/);
    const row = repo.rawQuery('SELECT status, error FROM extraction_runs WHERE group_id = ? ORDER BY id DESC LIMIT 1', group.id)[0];
    assert.equal(row.status, 'failed');
    assert.match(row.error, /没有返回文本/);
    assert.equal(repo.getState(group.id).failCount, 1);
  } finally {
    extractor.dispose();
    cleanup();
  }
});


test('applyExtraction：成员尾号/昵称(尾号) 不再新建重复成员（历史 bug 回归）', () => {
  const { repo, cleanup } = fixture();
  try {
    const group = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'g-member-dedupe', ts: 1_000 });
    const fullOpenid = 'AABBCCDDEEFF00112233445566';
    const m1 = repo.insertMessage({ groupId: group.id, messageId: 'd1', senderId: fullOpenid, senderName: '小明', ts: 1_100, content: '我喜欢原神' });
    // 采集侧先建立了完整 openid 的成员
    repo.upsertMemberSeen({ groupId: group.id, openid: fullOpenid, displayName: '小明', ts: 1_100 });
    assert.equal(repo.getMember(group.id, fullOpenid).displayName, '小明');

    const extraction = {
      episode: { summary: '小明聊原神', topics: ['原神'] },
      group: {},
      members: [{
        openid: '112233445566', // 模型只能看到尾号
        display_name: '小明',
        identity: '学生',
        profile_summary: '喜欢原神的学生',
        confidence: 0.8,
      }],
      memories: [{
        subject: { type: 'member', id: '112233445566' },
        layer: 'member',
        kind: 'preference',
        content: '小明喜欢玩原神',
        importance: 4,
      }],
      entities: [{ type: 'game', name: '原神' }],
      relations: [{
        src: { type: 'member', id: '112233445566' },
        dst: { type: 'entity', id: '原神' },
        type: 'likes',
        strength: 0.8,
      }],
    };
    const runId = repo.startRun({ groupId: group.id, trigger: 'manual', fromMessageId: m1.id, toMessageId: m1.id, messageCount: 1, model: 'mock' });
    const applied = applyExtraction({
      repo, group, messages: repo.messagesByIds(group.id, [m1.id]), extraction, runId, now: 2_000, state: repo.getState(group.id),
    });

    // 仍只有一条成员，且画像合并到完整 openid 这条
    const members = repo.listMembers(group.id, 50);
    assert.equal(members.length, 1, JSON.stringify(members.map((item) => item.openid)));
    assert.equal(members[0].openid, fullOpenid);
    assert.equal(members[0].identity, '学生');
    assert.equal(members[0].profileSummary, '喜欢原神的学生');
    assert.ok(applied.memoryIds.length >= 1);

    // 记忆主体 / 关系实体都指向规范成员
    const memory = repo.listMemories(group.id, { limit: 10 }).find((item) => item.content === '小明喜欢玩原神');
    assert.ok(memory);
    assert.equal(memory.subjectId, fullOpenid);
    const entity = repo.findEntityByName(group.id, '小明', 'member');
    assert.ok(entity, '关系里的成员实体应被创建');
    assert.equal(entity.refId, members[0].id);
  } finally {
    cleanup();
  }
});

test('repo：findMemberByOpenidTail 只接受足够长的尾号，避免误匹配', () => {
  const { repo, cleanup } = fixture();
  try {
    const group = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'g-tail', ts: 1_000 });
    repo.upsertMemberSeen({ groupId: group.id, openid: 'ABCDEF0123456789', displayName: '小明', ts: 1_000 });
    assert.equal(repo.findMemberByOpenidTail(group.id, '456789')?.displayName, '小明');
    assert.equal(repo.findMemberByOpenidTail(group.id, '56789')?.displayName, '小明');
    assert.equal(repo.findMemberByOpenidTail(group.id, '89'), null); // 太短
    assert.equal(repo.findMemberByOpenidTail(group.id, '999999'), null);
  } finally {
    cleanup();
  }
});

// ═════════════════════ 评价意图触发（2026-11-14）═════════════════════

test('policy：intent 跳过条数/token 阈值，但仍尊重 empty / backoff / daily-limit', () => {
  const config = resolveConfig({ extraction: { batchMessages: 100, batchTokens: 6000 } });
  const state = { runsToday: 0, runsDay: dayKey(50_000), nextExtractAt: 0 };
  const base = {
    config,
    state,
    now: 50_000,
    pending: { count: 1, tokens: 10, oldestTs: 1_000 },
  };

  assert.deepEqual(decideExtraction(base), { ok: false, reason: 'not-enough' });
  assert.deepEqual(
    decideExtraction({ ...base, pending: { ...base.pending, intent: true } }),
    { ok: true, trigger: 'intent' },
  );
  // 没有待提炼消息时意图也不触发
  assert.deepEqual(
    decideExtraction({ ...base, pending: { count: 0, tokens: 0, intent: true } }),
    { ok: false, reason: 'empty' },
  );
  // 失败退避期内不触发
  assert.deepEqual(
    decideExtraction({ ...base, state: { ...state, nextExtractAt: 60_000 }, pending: { ...base.pending, intent: true } }),
    { ok: false, reason: 'backoff' },
  );
  // 每日上限生效
  assert.deepEqual(
    decideExtraction({ ...base, state: { ...state, runsToday: 24 }, pending: { ...base.pending, intent: true } }),
    { ok: false, reason: 'daily-limit' },
  );
});

test('extractor：noteIntent 立即触发提炼（不等 100 条阈值），run 记录 trigger=intent', async () => {
  const { repo, config, cleanup } = fixture({ batchMessages: 100 });
  const ctx = makeCtx(() => textStream(JSON.stringify(sampleExtraction)));
  const timer = timerHarness();
  const extractor = createExtractor({
    ctx,
    repo,
    config,
    logger: silent,
    resolveModel: () => ({ provider: 'p', model: 'm' }),
    now: () => 50_000,
    setTimer: timer.setTimer,
    clearTimer: timer.clearTimer,
  });
  try {
    const group = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'g-intent', ts: 1_000 });
    for (let i = 0; i < 3; i += 1) {
      repo.insertMessage({ groupId: group.id, messageId: `i${i}`, senderId: 'u1', senderName: '小明', ts: 1_000 + i, content: `普通消息 ${i}` });
    }
    repo.insertMessage({ groupId: group.id, messageId: 'i-eval', senderId: 'u2', senderName: '小红', ts: 1_100, content: '评价下 blg 阵容' });

    assert.equal(extractor.noteIntent(group.id), true);
    assert.equal(timer.timers.length, 1);
    assert.equal(timer.timers[0].delay, 0);

    timer.timers[0].fn();
    const done = await waitFor(() => repo.pendingStats(group.id).count === 0);
    assert.equal(done, true);
    assert.equal(repo.listEpisodes(group.id).length, 1);
    const runs = repo.rawQuery('SELECT status, trigger FROM extraction_runs WHERE group_id = ? ORDER BY id DESC LIMIT 1', group.id);
    assert.equal(runs[0].status, 'ok');
    assert.equal(runs[0].trigger, 'intent');
  } finally {
    extractor.dispose();
    cleanup();
  }
});

test('extractor：noteIntent 冷却内不重复立即触发；禁用时不触发', async () => {
  const { repo, config, cleanup } = fixture({ batchMessages: 100, intentTrigger: { cooldownMs: 60_000 } });
  const ctx = makeCtx(() => textStream(JSON.stringify(sampleExtraction)));
  const timer = timerHarness();
  let clock = 50_000;
  const extractor = createExtractor({
    ctx,
    repo,
    config,
    logger: silent,
    resolveModel: () => ({ provider: 'p', model: 'm' }),
    now: () => clock,
    setTimer: timer.setTimer,
    clearTimer: timer.clearTimer,
  });
  try {
    const group = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'g-intent-cd', ts: 1_000 });
    repo.insertMessage({ groupId: group.id, messageId: 'c1', senderId: 'u1', ts: 1_000, content: '评价下这版本' });
    assert.equal(extractor.noteIntent(group.id), true);
    // 冷却内第二次：不新增立即定时器（返回 false）
    assert.equal(extractor.noteIntent(group.id), false);
    assert.equal(timer.timers.length, 1);
    // 冷却后可再次触发
    clock += 61_000;
    assert.equal(extractor.noteIntent(group.id), true);

    // 禁用时 noteIntent 恒为 false
    const disabled = fixture({ batchMessages: 100, intentTrigger: { enabled: false } });
    try {
      const extractor2 = createExtractor({
        ctx: disabled.ctx ?? makeCtx(() => textStream(JSON.stringify(sampleExtraction))),
        repo: disabled.repo,
        config: disabled.config,
        logger: silent,
        resolveModel: () => ({ provider: 'p', model: 'm' }),
        setTimer: timer.setTimer,
        clearTimer: timer.clearTimer,
      });
      const group2 = disabled.repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'g-intent-off', ts: 1_000 });
      assert.equal(extractor2.noteIntent(group2.id), false);
      extractor2.dispose();
    } finally {
      disabled.cleanup();
    }
  } finally {
    extractor.dispose();
    cleanup();
  }
});

// ═════════════════ 截断拆坏 emoji 的回归（2026-11-14 提炼失败根因）═════════════════

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

test('wellFormed：孤立代理项被替换，合法代理对保留', () => {
  assert.equal(wellFormed('a\ud83db'), 'a\ufffdb');
  assert.equal(wellFormed('😭'), '😭');
  assert.equal(LONE_SURROGATE.test(wellFormed('😭')), false);
});

test('oneLine/truncate：截断位置劈开 emoji 时不产生孤立代理项', () => {
  // 高代理项正好落在 slice(0, max-1) 的最后一个码元上
  const poison = `${'x'.repeat(498)}😭尾巴`;
  for (const clipped of [oneLine(poison, 500), truncate(poison, 500), oneLine(poison, 20), truncate(poison, 20)]) {
    assert.equal(LONE_SURROGATE.test(clipped), false, `出现孤立代理项：${JSON.stringify(clipped)}`);
  }
});

test('buildExtractionInput：坏消息素材不会让请求 JSON 出现非法 \\u 转义', () => {
  const { config, cleanup } = fixture();
  try {
    const poison = `${'x'.repeat(498)}😭尾巴`;
    const messages = [{
      id: 1,
      messageId: 'm-poison',
      senderId: 'u1',
      senderName: '小明',
      ts: 1_700_000_000_000,
      content: poison,
    }];
    const input = buildExtractionInput({
      group: { id: 'g1', title: '测试群' },
      members: [],
      episodes: [],
      memories: [],
      messages,
      config,
    });
    assert.equal(LONE_SURROGATE.test(input.user), false);
    // 模拟 Messages 网关收到的请求 JSON：不应出现未配对的 \ud8xx 转义
    const body = JSON.stringify({ messages: [{ role: 'user', content: [{ type: 'text', text: input.user }] }] });
    const loneEscape = /\\u[dD][89abAB][0-9a-fA-F]{2}(?!\\u[dD][c-fC-F][0-9a-fA-F]{2})/;
    assert.equal(loneEscape.test(body), false, '请求 JSON 仍含孤立代理项转义');
  } finally {
    cleanup();
  }
});

test('extractor：手动提炼进行中收到 noteIntent，结束后会补调度（安静群不丢意图）', async () => {
  const { repo, config, cleanup } = fixture({ batchMessages: 100, intentTrigger: { cooldownMs: 0 } });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const ctx = makeCtx(() => (async function* gatedStream() {
    await gate;
    yield { type: 'text-delta', index: 0, text: JSON.stringify(sampleExtraction) };
    yield { type: 'finish', reason: { kind: 'stop' } };
  })());
  const timer = timerHarness();
  const extractor = createExtractor({
    ctx,
    repo,
    config,
    logger: silent,
    resolveModel: () => ({ provider: 'p', model: 'm' }),
    now: () => 50_000,
    setTimer: timer.setTimer,
    clearTimer: timer.clearTimer,
  });
  try {
    const group = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'g-manual-intent', ts: 1_000 });
    repo.insertMessage({ groupId: group.id, messageId: 'm1', senderId: 'u1', ts: 1_000, content: '普通消息' });
    repo.insertMessage({ groupId: group.id, messageId: 'm2', senderId: 'u1', ts: 1_001, content: '普通消息 2' });

    const running = extractor.runNow(group.id);
    // 等 execute 设置 entry.running = true
    await new Promise((resolve) => setTimeout(resolve, 20));
    repo.insertMessage({ groupId: group.id, messageId: 'm3', senderId: 'u2', ts: 1_002, content: '评价下这版本' });
    assert.equal(extractor.noteIntent(group.id), true);
    release();
    const result = await running;
    assert.equal(result.ok, true, `manual run 失败：${JSON.stringify(result)}`);

    // 关键：manual run 结束后必须补一个调度（否则安静群要等下一条消息）
    const scheduled = timer.timers.filter((item) => item.delay === 0);
    assert.ok(scheduled.length >= 1, 'manual run 期间攒下的 intent 没有补调度');
    // 触发补调度：剩余 1 条消息应被意图触发提炼掉
    scheduled[scheduled.length - 1].fn();
    const done = await waitFor(() => repo.pendingStats(group.id).count === 0);
    assert.equal(done, true);
    const runs = repo.rawQuery('SELECT trigger FROM extraction_runs WHERE group_id = ? ORDER BY id DESC LIMIT 1', group.id);
    assert.equal(runs[0].trigger, 'intent');
  } finally {
    extractor.dispose();
    cleanup();
  }
});
