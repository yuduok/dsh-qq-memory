/**
 * host HTTP 路由单测：假 webServer 收集 route，直接调用 handler。
 *
 * 用真实 SQLite（临时目录）+ createRepo 验证数据形状与跨群隔离；
 * 断言所有响应 JSON、cache-control: no-store、参数校验与 405/403/404/413/500 分支。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/host/db/db.js';
import { createRepo } from '../src/host/db/repo.js';
import { createHttpRoutes } from '../src/host/http.js';
import { PATHS } from '../src/shared/protocol.js';

const silent = { info() {}, warn() {}, error() {}, debug() {} };

/** 假 req：Readable 上挂 method/url/headers；body 为待发送的字节。 */
function makeReq(url, { method = 'GET', headers = {}, body = null } = {}) {
  const payload = body === null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
  const req = Readable.from(payload === null ? [] : [Buffer.from(payload)]);
  req.method = method;
  req.url = url;
  req.headers = { host: '127.0.0.1:8899', ...headers };
  return req;
}

/** 假 res：记录 writeHead/end。 */
function makeRes() {
  const state = { status: null, headers: null, body: null, ended: false, extraHeaders: {} };
  const res = {
    headersSent: false,
    writableEnded: false,
    writeHead(status, headers) {
      state.status = status;
      state.headers = headers ?? {};
      res.headersSent = true;
    },
    setHeader(key, value) {
      state.extraHeaders[key] = value;
    },
    end(chunk) {
      if (chunk !== undefined) state.body = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      state.ended = true;
      res.writableEnded = true;
    },
  };
  return { res, state };
}

function createFixture({ extractor = null, mediaDir = null, stickerTagger = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'qqmem-http-'));
  // mediaDir：'auto' = 临时目录下的 media/（表情包图床测试用）
  const effectiveMediaDir = mediaDir === 'auto' ? join(dir, 'media') : mediaDir;
  const db = openDatabase({ dbPath: join(dir, 'memory.db'), logger: silent });
  const repo = createRepo(db, { logger: silent });
  /** @type {Map<string, {kind: string, handler: Function}>} */
  const routes = new Map();
  const webServer = {
    register({ kind, path, handler }) {
      if (routes.has(path)) throw new Error(`duplicate route: ${path}`);
      routes.set(path, { kind, handler });
      return () => routes.delete(path);
    },
  };
  const dispose = createHttpRoutes({
    ctx: { webServer },
    repo,
    logger: silent,
    extractor,
    stickerTagger,
    config: { ui: { graphMaxNodes: 120 }, debug: false, ...(effectiveMediaDir ? { mediaDir: effectiveMediaDir } : {}) },
  });
  const fixture = {
    dir,
    mediaDir: effectiveMediaDir,
    db,
    repo,
    routes,
    dispose,
    async call(path, opts = {}) {
      const url = opts.url ?? (path.includes('?') ? path : path);
      const pathname = new URL(url, 'http://localhost').pathname;
      const entry = routes.get(pathname);
      assert.ok(entry, `路由未注册：${pathname}`);
      assert.equal(entry.kind, 'exact');
      const req = makeReq(url, opts);
      const { res, state } = makeRes();
      await entry.handler(req, res);
      let json = null;
      // 图片接口回的是二进制，不强制 JSON
      if (state.body !== null && state.body.length > 0) {
        try {
          json = JSON.parse(state.body);
        } catch {
          json = null;
        }
      }
      return { state, json, headers: state.headers ?? {} };
    },
    cleanup() {
      dispose();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  return fixture;
}

/** 播种两个群：A 有消息/成员/记忆/episode/图谱，B 只有一条干扰记忆。 */
function seed(repo) {
  const group = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'peer-openid-a', ts: 1000 });
  const other = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'peer-openid-b', ts: 1500 });
  repo.insertMessage({ groupId: group.id, messageId: 'm1', senderId: 'u1', senderName: '小明', ts: 1100, content: '今天玩原神吗' });
  repo.insertMessage({ groupId: group.id, messageId: 'm2', senderId: 'u2', senderName: '小红', ts: 1200, content: '好呀' });
  repo.upsertMemberSeen({ groupId: group.id, openid: 'u1', displayName: '小明', ts: 1100 });
  repo.upsertMemberSeen({ groupId: group.id, openid: 'u1', displayName: '小明', ts: 1200 });
  repo.upsertMemberSeen({ groupId: group.id, openid: 'u2', displayName: '小红', ts: 1200 });
  repo.insertMemory({
    groupId: group.id, layer: 'member', kind: 'preference', subjectType: 'member', subjectId: 'u1',
    content: '小明喜欢玩原神', importance: 4, confidence: 0.8,
  });
  repo.insertMemory({
    groupId: other.id, layer: 'member', kind: 'preference', subjectType: 'member', subjectId: 'u3',
    content: '小红也喜欢原神', importance: 3, confidence: 0.6,
  });
  repo.insertEpisode({
    groupId: group.id, startedAt: 1000, endedAt: 2000, messageCount: 2,
    summary: '大家在聊原神', topics: ['原神'], participants: [{ openid: 'u1', name: '小明' }], mood: '轻松',
  });
  const memberEntity = repo.upsertEntity({ groupId: group.id, type: 'member', name: '小明', refId: 'u1', salience: 0.9, ts: 1100 });
  const topicEntity = repo.upsertEntity({ groupId: group.id, type: 'topic', name: '原神', salience: 0.7, ts: 1200 });
  repo.upsertRelation({
    groupId: group.id, srcId: memberEntity.id, dstId: topicEntity.id, relType: 'plays', strength: 0.8, ts: 1200,
  });
  return { group, other, memberEntity, topicEntity };
}

const assertNoStore = (headers) => assert.equal(headers['cache-control'], 'no-store');

// ────────────────────────── 路由与只读接口 ──────────────────────────

test('全部协议路径都注册，且 status/groups 返回形状与 no-store', async () => {
  const fx = createFixture();
  try {
    assert.deepEqual([...fx.routes.keys()].sort(), Object.values(PATHS).sort());
    const { group } = seed(fx.repo);
    // 一次失败 run 用于状态徽标的错误字段
    const runId = fx.repo.startRun({ groupId: group.id, trigger: 'manual', fromMessageId: 1, toMessageId: 2, messageCount: 2 });
    fx.repo.finishRun(runId, { status: 'failed', error: 'llm timeout' });

    const status = await fx.call(PATHS.status);
    assert.equal(status.state.status, 200);
    assertNoStore(status.headers);
    assert.equal(status.json.ok, true);
    assert.equal(typeof status.json.generatedAt, 'number');
    assert.equal(status.json.extractor.enabled, false);
    assert.equal(status.json.stats.groups, 2);
    assert.equal(status.json.stats.messages, 2);
    assert.equal(status.json.totals.groups, 2);
    const summary = status.json.groups.find((g) => g.id === group.id);
    assert.equal(summary.pending, 2);
    assert.equal(summary.messageCount, 2);
    assert.equal(summary.lastRun.status, 'failed');
    assert.equal(summary.lastRun.error, 'llm timeout');
    assert.equal(typeof summary.lastSeenAt, 'number');
    assertNoStore((await fx.call(PATHS.status, { method: 'HEAD' })).headers);

    const groups = await fx.call(PATHS.groups);
    assert.equal(groups.state.status, 200);
    assertNoStore(groups.headers);
    assert.equal(groups.json.groups.length, 2);
    assert.ok(groups.json.groups.every((g) => typeof g.id === 'string' && Array.isArray([g.pending])));
  } finally {
    fx.cleanup();
  }
});

test('POST /sticker-delete：手动软删除、跨群共享文件只在最后引用删除时移除', async () => {
  const fx = createFixture({ mediaDir: 'auto' });
  try {
    const group = fx.repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'peer-del', ts: 1000 });
    const other = fx.repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'peer-del-2', ts: 1000 });
    const sha = 'a'.repeat(40);
    const relative = `stickers/${sha}.png`;
    const absolute = join(fx.mediaDir, relative);
    mkdirSync(join(fx.mediaDir, 'stickers'), { recursive: true });
    writeFileSync(absolute, Buffer.from('png-bytes-for-delete'));
    const mine = fx.repo.insertSticker({ groupId: group.id, sha1: sha, path: relative, ts: 1100 });
    const shared = fx.repo.insertSticker({ groupId: other.id, sha1: sha, path: relative, ts: 1200 });
    assert.ok(existsSync(absolute));

    const deleted = await fx.call(PATHS.stickerDelete, {
      method: 'POST', body: { groupId: group.id, id: mine.id },
    });
    assert.equal(deleted.state.status, 200);
    assert.equal(deleted.json.ok, true);
    assert.equal(deleted.json.id, mine.id);
    assertNoStore(deleted.headers);
    assert.equal(fx.repo.getSticker(group.id, mine.id), null, '删除后不再从本群返回');
    assert.equal(fx.repo.countStickers(group.id), 0);
    assert.equal(fx.repo.countStickers(other.id), 1, '其它群同内容引用不受影响');
    assert.ok(existsSync(absolute), '还有活跃引用时不能删共享副本');
    const hidden = await fx.call(`${PATHS.stickerFile}?groupId=${encodeURIComponent(group.id)}&id=${encodeURIComponent(mine.id)}`);
    assert.equal(hidden.state.status, 404);
    assert.equal((await fx.call(PATHS.stickerDelete, { method: 'POST', body: { groupId: group.id, id: mine.id } })).state.status, 404);

    const deletedShared = await fx.call(PATHS.stickerDelete, {
      method: 'POST', body: { groupId: other.id, id: shared.id },
    });
    assert.equal(deletedShared.state.status, 200);
    assert.equal(existsSync(absolute), false, '最后一个活跃引用删除后移除磁盘副本');

    // 参数/方法/同源校验
    assert.equal((await fx.call(PATHS.stickerDelete, { method: 'POST', body: { groupId: group.id } })).state.status, 400);
    assert.equal((await fx.call(PATHS.stickerDelete, { method: 'POST', body: { id: mine.id } })).state.status, 400);
    assert.equal((await fx.call(PATHS.stickerDelete, { method: 'POST', body: { groupId: 'g_nope', id: mine.id } })).state.status, 404);
    assert.equal((await fx.call(PATHS.stickerDelete, { method: 'POST', body: { groupId: group.id, id: 'st_nope' } })).state.status, 404);
    const wrongMethod = await fx.call(PATHS.stickerDelete, { method: 'GET' });
    assert.equal(wrongMethod.state.status, 405);
    assert.equal(wrongMethod.state.extraHeaders.allow, 'POST');
    assert.equal((await fx.call(PATHS.stickerDelete, {
      method: 'POST', body: { groupId: group.id, id: mine.id }, headers: { origin: 'http://evil.example' },
    })).state.status, 403);
  } finally {
    fx.cleanup();
  }
});

test('POST /sticker-tag：只让未打标图进按需打标，成功回写标签并正确映射失败', async () => {
  const calls = [];
  let nextResult = null;
  const tagger = {
    async tag(groupId, id) {
      calls.push({ groupId, id });
      return nextResult ?? { ok: true, id, tags: ['笑', '猫'], model: 'vision/test' };
    },
  };
  const fx = createFixture({ stickerTagger: tagger });
  try {
    const group = fx.repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'peer-tag', ts: 1000 });
    const sticker = fx.repo.insertSticker({
      groupId: group.id, sha1: 'b'.repeat(40), path: 'stickers/b.png', tags: [], ts: 1100,
    });
    const body = { groupId: group.id, id: sticker.id };
    const tagged = await fx.call(PATHS.stickerTag, { method: 'POST', body });
    assert.equal(tagged.state.status, 200);
    assert.equal(tagged.json.ok, true);
    assert.deepEqual(tagged.json.tags, ['笑', '猫']);
    assert.equal(tagged.json.model, 'vision/test');
    assertNoStore(tagged.headers);
    assert.deepEqual(calls, [{ groupId: group.id, id: sticker.id }]);

    // 已有标签 → 409，不再拉模型
    const already = fx.repo.insertSticker({
      groupId: group.id, sha1: 'c'.repeat(40), path: 'stickers/c.png', tags: ['无语'], ts: 1200,
    });
    const conflict = await fx.call(PATHS.stickerTag, { method: 'POST', body: { groupId: group.id, id: already.id } });
    assert.equal(conflict.state.status, 409);
    assert.deepEqual(conflict.json.tags, ['无语']);
    assert.equal(calls.length, 1, '已有标签时不应调用视觉模型');

    nextResult = { ok: false, reason: 'model-no-vision', error: '当前模型不支持图片输入' };
    const noVision = await fx.call(PATHS.stickerTag, { method: 'POST', body });
    assert.equal(noVision.state.status, 503);
    assert.equal(noVision.json.error, '当前模型不支持图片输入');

    nextResult = { ok: false, reason: 'model-failed' };
    const failed = await fx.call(PATHS.stickerTag, { method: 'POST', body });
    assert.equal(failed.state.status, 502);
    assert.match(failed.json.error, /模型调用失败/);

    // 缺参数/未知表情包/跨群/方法/同源
    assert.equal((await fx.call(PATHS.stickerTag, { method: 'POST', body: { groupId: group.id } })).state.status, 400);
    assert.equal((await fx.call(PATHS.stickerTag, { method: 'POST', body: { groupId: 'g_nope', id: sticker.id } })).state.status, 404);
    assert.equal((await fx.call(PATHS.stickerTag, { method: 'POST', body: { groupId: group.id, id: 'st_nope' } })).state.status, 404);
    const wrongMethod = await fx.call(PATHS.stickerTag, { method: 'GET' });
    assert.equal(wrongMethod.state.status, 405);
    assert.equal(wrongMethod.state.extraHeaders.allow, 'POST');
    assert.equal((await fx.call(PATHS.stickerTag, {
      method: 'POST', body, headers: { origin: 'http://evil.example' },
    })).state.status, 403);

    const withoutTagger = createFixture();
    try {
      const g = withoutTagger.repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'peer-tag-none', ts: 1000 });
      const row = withoutTagger.repo.insertSticker({
        groupId: g.id, sha1: 'd'.repeat(40), path: 'stickers/d.png', tags: [], ts: 1100,
      });
      const unavailable = await withoutTagger.call(PATHS.stickerTag, {
        method: 'POST', body: { groupId: g.id, id: row.id },
      });
      assert.equal(unavailable.state.status, 503);
    } finally {
      withoutTagger.cleanup();
    }
  } finally {
    fx.cleanup();
  }
});

test('graph/members 正常返回；limit 裁剪 1..200；缺参与跨群 404', async () => {
  const fx = createFixture();
  try {
    const { group, other } = seed(fx.repo);

    const graph = await fx.call(`${PATHS.graph}?groupId=${encodeURIComponent(group.id)}`);
    assert.equal(graph.state.status, 200);
    assertNoStore(graph.headers);
    assert.equal(graph.json.ok, true);
    assert.equal(graph.json.groupId, group.id);
    assert.equal(graph.json.nodes.length, 2);
    assert.equal(graph.json.edges.length, 1);
    assert.equal(graph.json.nodeCount, 2);
    assert.equal(graph.json.edgeCount, 1);
    const memberNode = graph.json.nodes.find((n) => n.name === '小明');
    assert.ok(memberNode.id);
    assert.equal(memberNode.type, 'member');
    assert.ok(memberNode.degree >= 1);
    assert.equal(graph.json.edges[0].relType, 'plays');
    assert.equal(graph.json.edges[0].weight > 0.5, true);

    const limited = await fx.call(`${PATHS.graph}?groupId=${encodeURIComponent(group.id)}&limit=0`);
    assert.equal(limited.json.nodes.length, 1, 'limit=0 应被裁剪到 1');
    const big = await fx.call(`${PATHS.graph}?groupId=${encodeURIComponent(group.id)}&limit=9999`);
    assert.equal(big.state.status, 200);
    assert.ok(big.json.nodes.length <= 200);
    const badLimit = await fx.call(`${PATHS.graph}?groupId=${encodeURIComponent(group.id)}&limit=abc`);
    assert.equal(badLimit.state.status, 400);
    assertNoStore(badLimit.headers);

    const members = await fx.call(`${PATHS.members}?groupId=${encodeURIComponent(group.id)}`);
    assert.equal(members.state.status, 200);
    assertNoStore(members.headers);
    assert.equal(members.json.members.length, 2);
    assert.equal(members.json.count, 2);
    const xiaoming = members.json.members.find((m) => m.openid === 'u1');
    assert.equal(xiaoming.displayName, '小明');
    assert.ok(xiaoming.messageCount >= 1);

    // 缺参 400 / 跨群不存在 404
    for (const path of [PATHS.graph, PATHS.members, PATHS.memories, PATHS.timeline, PATHS.entity]) {
      const missing = await fx.call(path);
      assert.equal(missing.state.status, 400, `${path} 缺 groupId 应 400`);
      assert.equal(missing.json.ok, false);
      assertNoStore(missing.headers);
    }
    const unknown = encodeURIComponent('g_does_not_exist');
    for (const path of [PATHS.graph, PATHS.members, PATHS.memories, PATHS.timeline]) {
      const notFound = await fx.call(`${path}?groupId=${unknown}`);
      assert.equal(notFound.state.status, 404, `${path} 未知群应 404`);
      assertNoStore(notFound.headers);
    }
    // groupId 过长 → 400
    const tooLong = await fx.call(`${PATHS.graph}?groupId=${'x'.repeat(129)}`);
    assert.equal(tooLong.state.status, 400);
    // seed 的另一个群依然可读（跨群隔离：各自只看自己的数据）
    const otherMembers = await fx.call(`${PATHS.members}?groupId=${encodeURIComponent(other.id)}`);
    assert.equal(otherMembers.state.status, 200);
    assert.equal(otherMembers.json.members.length, 0);
  } finally {
    fx.cleanup();
  }
});

test('memories 列表/检索与 timeline；query 限长、跨群隔离', async () => {
  const fx = createFixture();
  try {
    const { group, other } = seed(fx.repo);

    const list = await fx.call(`${PATHS.memories}?groupId=${encodeURIComponent(group.id)}`);
    assert.equal(list.state.status, 200);
    assertNoStore(list.headers);
    assert.equal(list.json.items.length, 1);
    assert.equal(list.json.items[0].content, '小明喜欢玩原神');
    assert.equal(list.json.items[0].importance, 4);
    assert.equal(list.json.query, null);

    const search = await fx.call(`${PATHS.memories}?groupId=${encodeURIComponent(group.id)}&query=${encodeURIComponent('原神')}&limit=5`);
    assert.equal(search.state.status, 200);
    assert.equal(search.json.query, '原神');
    assert.equal(search.json.items.length, 1);

    // 另一个群用同样的检索词只看到自己的记忆
    const otherSearch = await fx.call(`${PATHS.memories}?groupId=${encodeURIComponent(other.id)}&query=${encodeURIComponent('原神')}`);
    assert.equal(otherSearch.json.items.length, 1);
    assert.equal(otherSearch.json.items[0].content, '小红也喜欢原神');

    const longQuery = await fx.call(`${PATHS.memories}?groupId=${encodeURIComponent(group.id)}&query=${encodeURIComponent('词'.repeat(201))}`);
    assert.equal(longQuery.state.status, 400);
    assertNoStore(longQuery.headers);

    const badImportance = await fx.call(`${PATHS.memories}?groupId=${encodeURIComponent(group.id)}&minImportance=abc`);
    assert.equal(badImportance.state.status, 400);

    const timeline = await fx.call(`${PATHS.timeline}?groupId=${encodeURIComponent(group.id)}`);
    assert.equal(timeline.state.status, 200);
    assertNoStore(timeline.headers);
    assert.equal(timeline.json.episodes.length, 1);
    assert.equal(timeline.json.episodes[0].summary, '大家在聊原神');
    assert.deepEqual(timeline.json.episodes[0].topics, ['原神']);
    assert.equal(timeline.json.episodes[0].messageCount, 2);
  } finally {
    fx.cleanup();
  }
});

test('entity 邻居接口：depth 校验与越界实体', async () => {
  const fx = createFixture();
  try {
    const { group, memberEntity } = seed(fx.repo);
    const base = `${PATHS.entity}?groupId=${encodeURIComponent(group.id)}&entityId=${encodeURIComponent(memberEntity.id)}`;
    const neighbors = await fx.call(base);
    assert.equal(neighbors.state.status, 200);
    assertNoStore(neighbors.headers);
    assert.equal(neighbors.json.root, memberEntity.id);
    assert.equal(neighbors.json.nodes.length, 2);
    assert.equal(neighbors.json.edges.length, 1);
    assert.ok(neighbors.json.nodes.some((n) => n.name === '原神'));

    const depth2 = await fx.call(`${base}&depth=2`);
    assert.equal(depth2.state.status, 200);
    const badDepth = await fx.call(`${base}&depth=abc`);
    assert.equal(badDepth.state.status, 400);
    const missing = await fx.call(`${PATHS.entity}?groupId=${encodeURIComponent(group.id)}`);
    assert.equal(missing.state.status, 400);
    const missingGroup = await fx.call(`${PATHS.entity}?entityId=${encodeURIComponent(memberEntity.id)}`);
    assert.equal(missingGroup.state.status, 400);
    const unknownEntity = await fx.call(`${PATHS.entity}?groupId=${encodeURIComponent(group.id)}&entityId=ent_nope`);
    assert.equal(unknownEntity.state.status, 404);
    assertNoStore(unknownEntity.headers);
  } finally {
    fx.cleanup();
  }
});

// ────────────────────────── 动作接口 ──────────────────────────

test('POST extract 调用 extractor.runNow，并覆盖参数/方法/JSON 错误与 reason 映射', async () => {
  const calls = [];
  let nextResult = { ok: true, reason: 'ok', runId: 7, status: 'ok' };
  let shouldThrow = false;
  const extractor = {
    runNow(groupId, trigger) {
      calls.push([groupId, trigger]);
      if (shouldThrow) throw new Error('llm exploded');
      return Promise.resolve(nextResult);
    },
  };
  const fx = createFixture({ extractor });
  try {
    const { group } = seed(fx.repo);
    const ok = await fx.call(PATHS.extract, { method: 'POST', body: { groupId: group.id } });
    assert.equal(ok.state.status, 200);
    assertNoStore(ok.headers);
    assert.equal(ok.json.ok, true);
    assert.equal(ok.json.trigger, 'manual');
    assert.equal(ok.json.result.runId, 7);
    assert.deepEqual(calls, [[group.id, 'manual']]);

    // extractor 的 reason → HTTP 语义
    for (const [reason, status] of [
      ['busy', 409],
      ['empty', 409],
      ['disabled', 503],
      ['model-unavailable', 503],
      ['disposed', 503],
      ['error', 502],
      ['weird-unknown', 409],
    ]) {
      nextResult = { ok: false, reason, runId: 8, error: reason === 'error' ? 'boom' : undefined };
      const failed = await fx.call(PATHS.extract, { method: 'POST', body: { groupId: group.id } });
      assert.equal(failed.state.status, status, `reason=${reason} 应映射到 ${status}`);
      assert.equal(failed.json.ok, false);
      assert.equal(failed.json.reason, reason);
      assertNoStore(failed.headers);
    }

    // runNow 抛错 → 500 JSON（不泄漏内部信息）
    shouldThrow = true;
    const thrown = await fx.call(PATHS.extract, { method: 'POST', body: { groupId: group.id } });
    assert.equal(thrown.state.status, 500);
    assert.equal(thrown.json.error, 'internal error');
    assertNoStore(thrown.headers);
    shouldThrow = false;
    nextResult = { ok: true, reason: 'ok', runId: 7 };

    const missing = await fx.call(PATHS.extract, { method: 'POST', body: {} });
    assert.equal(missing.state.status, 400);
    const unknown = await fx.call(PATHS.extract, { method: 'POST', body: { groupId: 'g_nope' } });
    assert.equal(unknown.state.status, 404);
    const invalidJson = await fx.call(PATHS.extract, { method: 'POST', body: '{"groupId": ' });
    assert.equal(invalidJson.state.status, 400);
    assertNoStore(invalidJson.headers);
    const arrayBody = await fx.call(PATHS.extract, { method: 'POST', body: '[]' });
    assert.equal(arrayBody.state.status, 400);
    const emptyBody = await fx.call(PATHS.extract, { method: 'POST' });
    assert.equal(emptyBody.state.status, 400);
    const tooLarge = await fx.call(PATHS.extract, { method: 'POST', body: 'x'.repeat(70 * 1024) });
    assert.equal(tooLarge.state.status, 413);
    assertNoStore(tooLarge.headers);

    const wrongMethod = await fx.call(PATHS.extract);
    assert.equal(wrongMethod.state.status, 405);
    assert.equal(wrongMethod.state.extraHeaders.allow, 'POST');
    assertNoStore(wrongMethod.headers);
  } finally {
    fx.cleanup();
  }
});

test('POST title 写库；空/超长 title 与缺 extractor 的分支', async () => {
  const fx = createFixture();
  try {
    const { group, other } = seed(fx.repo);
    const ok = await fx.call(PATHS.title, { method: 'POST', body: { groupId: group.id, title: '  新群名  ' } });
    assert.equal(ok.state.status, 200);
    assertNoStore(ok.headers);
    assert.equal(ok.json.group.title, '新群名');
    assert.equal(fx.repo.getGroup(group.id).title, '新群名');
    assert.equal(fx.repo.getGroup(other.id).title, null, '跨群不应被改名');

    for (const body of [
      { groupId: group.id, title: '' },
      { groupId: group.id, title: '  ' },
      { groupId: group.id },
      { groupId: group.id, title: '字'.repeat(201) },
      { groupId: group.id, title: 123 },
    ]) {
      const bad = await fx.call(PATHS.title, { method: 'POST', body });
      assert.equal(bad.state.status, 400, `非法 title 应 400：${JSON.stringify(body)}`);
      assertNoStore(bad.headers);
    }
    const wrongMethod = await fx.call(PATHS.title, { method: 'GET' });
    assert.equal(wrongMethod.state.status, 405);
    assert.equal(wrongMethod.state.extraHeaders.allow, 'POST');

    // 无 extractor 时手动提炼 → 503
    const noExtractor = createFixture({ extractor: null });
    try {
      const g = seed(noExtractor.repo).group;
      const disabled = await noExtractor.call(PATHS.extract, { method: 'POST', body: { groupId: g.id } });
      assert.equal(disabled.state.status, 503);
      assertNoStore(disabled.headers);
    } finally {
      noExtractor.cleanup();
    }
  } finally {
    fx.cleanup();
  }
});

// ────────────────────────── 安全 / 降级 ──────────────────────────

test('同源校验、非 GET 方法 405、仓储异常 500 且保持 JSON+no-store', async () => {
  const fx = createFixture();
  try {
    seed(fx.repo);
    // 跨源拒绝
    const cross = await fx.call(PATHS.status, { headers: { origin: 'http://evil.example' } });
    assert.equal(cross.state.status, 403);
    assertNoStore(cross.headers);
    const crossPost = await fx.call(PATHS.extract, {
      method: 'POST', headers: { origin: 'http://evil.example' }, body: { groupId: 'x' },
    });
    assert.equal(crossPost.state.status, 403);
    // 同源放行
    const same = await fx.call(PATHS.status, { headers: { origin: 'http://127.0.0.1:8899' } });
    assert.equal(same.state.status, 200);
    // GET 路由收到 POST → 405
    const wrongMethod = await fx.call(PATHS.status, { method: 'POST', body: {} });
    assert.equal(wrongMethod.state.status, 405);
    assert.equal(wrongMethod.state.extraHeaders.allow, 'GET, HEAD');
    assertNoStore(wrongMethod.headers);

    // 仓储异常 → 500 JSON（不泄漏堆栈）
    const broken = createFixture();
    try {
      broken.repo.listGroups = () => {
        throw new Error('sqlite exploded');
      };
      const failed = await broken.call(PATHS.status);
      assert.equal(failed.state.status, 500);
      assertNoStore(failed.headers);
      assert.equal(failed.json.ok, false);
      assert.equal(failed.json.error, 'internal error');
      assert.equal(failed.json.detail, undefined);
    } finally {
      broken.cleanup();
    }
  } finally {
    fx.cleanup();
  }
});

// ────────────────────────── 表情包接口 ──────────────────────────

/** 往临时 mediaDir 写一张假图片文件（内容不需要是真图，路由只做字节透传）。 */
function writeStickerFile(mediaDir, relativePath, content) {
  const absolute = join(mediaDir, relativePath);
  mkdirSync(join(absolute, '..'), { recursive: true });
  writeFileSync(absolute, content);
  return absolute;
}

test('GET /stickers：列表形状、total、limit 裁剪与群校验', async () => {
  const fx = createFixture({ mediaDir: 'auto' });
  try {
    const group = fx.repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'peer-sticker', ts: 1000 });
    const other = fx.repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'peer-sticker-2', ts: 1000 });
    fx.repo.setGroupTitle(group.id, '梗图群');
    const sha = 'a'.repeat(40);
    const inserted = fx.repo.insertSticker({
      groupId: group.id, sha1: sha, path: `stickers/${sha}.png`, contentType: 'image/png',
      bytes: 4096, width: 240, height: 200, context: '这图笑死', tags: ['笑'], ts: 1100,
    });
    assert.equal(inserted.inserted, true);

    const list = await fx.call(`${PATHS.stickers}?groupId=${encodeURIComponent(group.id)}`);
    assert.equal(list.state.status, 200);
    assertNoStore(list.headers);
    assert.equal(list.json.ok, true);
    assert.equal(list.json.group.id, group.id);
    assert.equal(list.json.group.title, '梗图群');
    assert.equal(list.json.total, 1);
    assert.equal(list.json.items.length, 1);
    const item = list.json.items[0];
    assert.deepEqual(Object.keys(item).sort(), ['contentType', 'context', 'height', 'id', 'tags', 'usageCount', 'width']);
    assert.equal(item.id, inserted.id);
    assert.deepEqual(item.tags, ['笑']);
    assert.equal(item.context, '这图笑死');
    assert.equal(item.usageCount, 0);
    assert.equal(item.contentType, 'image/png');
    assert.equal(item.width, 240);
    assert.equal(item.height, 200);

    // limit 裁剪：0 → 1；9999 → 上限；非法 → 400
    const clampedZero = await fx.call(`${PATHS.stickers}?groupId=${encodeURIComponent(group.id)}&limit=0`);
    assert.equal(clampedZero.state.status, 200);
    assert.equal(clampedZero.json.items.length, 1);
    const clampedBig = await fx.call(`${PATHS.stickers}?groupId=${encodeURIComponent(group.id)}&limit=9999`);
    assert.equal(clampedBig.state.status, 200);
    const badLimit = await fx.call(`${PATHS.stickers}?groupId=${encodeURIComponent(group.id)}&limit=abc`);
    assert.equal(badLimit.state.status, 400);
    assertNoStore(badLimit.headers);

    // 跨群隔离：另一个群没有表情包
    const empty = await fx.call(`${PATHS.stickers}?groupId=${encodeURIComponent(other.id)}`);
    assert.equal(empty.state.status, 200);
    assert.equal(empty.json.total, 0);
    assert.deepEqual(empty.json.items, []);

    // 缺参 / 未知群 / 方法 / 跨源
    assert.equal((await fx.call(PATHS.stickers)).state.status, 400);
    assert.equal((await fx.call(`${PATHS.stickers}?groupId=g_nope`)).state.status, 404);
    const wrongMethod = await fx.call(PATHS.stickers, { method: 'POST', body: {} });
    assert.equal(wrongMethod.state.status, 405);
    assert.equal(wrongMethod.state.extraHeaders.allow, 'GET, HEAD');
    const cross = await fx.call(PATHS.stickers, { headers: { origin: 'http://evil.example' } });
    assert.equal(cross.state.status, 403);
    assertNoStore(cross.headers);
  } finally {
    fx.cleanup();
  }
});

test('GET /sticker-file：正常透传/ETag 304，越权与缺失分别 403/404', async () => {
  const fx = createFixture({ mediaDir: 'auto' });
  try {
    const group = fx.repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'peer-file', ts: 1000 });
    const other = fx.repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'peer-file-2', ts: 1000 });
    const sha = 'b'.repeat(40);
    const bytes = Buffer.from('fake-image-bytes');
    writeStickerFile(fx.mediaDir, `stickers/${sha}.png`, bytes);
    const sticker = fx.repo.insertSticker({
      groupId: group.id, sha1: sha, path: `stickers/${sha}.png`, contentType: 'image/png', bytes: bytes.length, ts: 1100,
    });
    const base = `${PATHS.stickerFile}?groupId=${encodeURIComponent(group.id)}&id=${encodeURIComponent(sticker.id)}`;

    const file = await fx.call(base);
    assert.equal(file.state.status, 200);
    assert.equal(file.headers['content-type'], 'image/png');
    assert.equal(file.headers['cache-control'], 'private, max-age=86400');
    assert.equal(typeof file.headers.etag, 'string');
    assert.equal(file.state.body, bytes.toString('utf8'));
    assert.notEqual(file.headers['cache-control'], 'no-store', '图片接口用私有缓存而不是 no-store');

    // ETag 命中 → 304（无 body）
    const cached = await fx.call(base, { headers: { 'if-none-match': file.headers.etag } });
    assert.equal(cached.state.status, 304);
    assert.equal(cached.state.body, null);
    assert.equal(cached.headers['cache-control'], 'private, max-age=86400');

    // HEAD 不返回 body
    const head = await fx.call(base, { method: 'HEAD' });
    assert.equal(head.state.status, 200);
    assert.equal(head.state.body, null);

    // 跨群访问别人的表情包 → 404（groupId 与 id 必须匹配）
    const crossGroup = await fx.call(`${PATHS.stickerFile}?groupId=${encodeURIComponent(other.id)}&id=${encodeURIComponent(sticker.id)}`);
    assert.equal(crossGroup.state.status, 404);
    assertNoStore(crossGroup.headers);

    // 目录穿越：path 不在 mediaDir/stickers 下 → 403（且文件确实存在也不给读）
    writeFileSync(join(fx.mediaDir, 'evil.txt'), 'secret');
    const escape1 = fx.repo.insertSticker({
      groupId: group.id, sha1: 'c'.repeat(40), path: '../evil.txt', contentType: 'image/png', ts: 1200,
    });
    const escape2 = fx.repo.insertSticker({
      groupId: group.id, sha1: 'd'.repeat(40), path: 'stickers/../../evil.txt', contentType: 'image/png', ts: 1300,
    });
    for (const row of [escape1, escape2]) {
      const denied = await fx.call(`${PATHS.stickerFile}?groupId=${encodeURIComponent(group.id)}&id=${encodeURIComponent(row.id)}`);
      assert.equal(denied.state.status, 403, `越权路径应 403：${row.id}`);
      assert.equal(denied.json.ok, false);
      assertNoStore(denied.headers);
    }

    // 记录存在但文件缺失 → 404
    const missingRow = fx.repo.insertSticker({
      groupId: group.id, sha1: 'e'.repeat(40), path: 'stickers/missing.png', contentType: 'image/png', ts: 1400,
    });
    const missingFile = await fx.call(`${PATHS.stickerFile}?groupId=${encodeURIComponent(group.id)}&id=${encodeURIComponent(missingRow.id)}`);
    assert.equal(missingFile.state.status, 404);
    assertNoStore(missingFile.headers);

    // 未知 id / 缺参 / 方法 / 跨源
    const unknown = await fx.call(`${PATHS.stickerFile}?groupId=${encodeURIComponent(group.id)}&id=st_nope`);
    assert.equal(unknown.state.status, 404);
    assert.equal((await fx.call(`${PATHS.stickerFile}?groupId=${encodeURIComponent(group.id)}`)).state.status, 400);
    assert.equal((await fx.call(`${PATHS.stickerFile}?id=${encodeURIComponent(sticker.id)}`)).state.status, 400);
    const wrongMethod = await fx.call(PATHS.stickerFile, { method: 'POST', body: {} });
    assert.equal(wrongMethod.state.status, 405);
    assert.equal(wrongMethod.state.extraHeaders.allow, 'GET, HEAD');
    const cross = await fx.call(PATHS.stickerFile, { headers: { origin: 'http://evil.example' } });
    assert.equal(cross.state.status, 403);

    // 未配置 mediaDir 的宿主：不泄漏文件系统，按 404 处理
    const noMedia = createFixture();
    try {
      const g = noMedia.repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'peer-no-media', ts: 1000 });
      const row = noMedia.repo.insertSticker({ groupId: g.id, sha1: 'f'.repeat(40), path: 'stickers/x.png', ts: 1100 });
      const unavailable = await noMedia.call(`${PATHS.stickerFile}?groupId=${encodeURIComponent(g.id)}&id=${encodeURIComponent(row.id)}`);
      assert.equal(unavailable.state.status, 404);
      assertNoStore(unavailable.headers);
    } finally {
      noMedia.cleanup();
    }
  } finally {
    fx.cleanup();
  }
});
