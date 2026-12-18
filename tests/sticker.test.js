/**
 * 表情包子系统单测（契约 docs/feature-contracts.md §2.1–§2.4、§2.7）。
 *
 * 覆盖：schema v1→v2 幂等迁移、insertSticker 去重、pickSticker 的 query/least-used、
 * markStickerUsed、回填（假 messages + 临时文件）、qqbotStickers 服务的 poolFallback/空返回、
 * 图片尺寸解析与「截图/照片」排除规则、路径防穿越。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/host/db/db.js';
import { createRepo } from '../src/host/db/repo.js';
import { migrate, SCHEMA_VERSION } from '../src/host/db/schema.js';
import { createCaptureService } from '../src/host/capture.js';
import { createMemoryTools } from '../src/host/tools.js';
import {
  STICKER_SUBDIR,
  backfillStickers,
  collectSticker,
  contentTypeForExtension,
  createStickerService,
  imageExtension,
  imageExtensionFromBuffer,
  isStickerCandidate,
  readImageSize,
  safeStickerAbsolutePath,
  stickerContextFromContent,
  stickerTagsFromContext,
} from '../src/host/sticker.js';

const silent = { info() {}, warn() {}, error() {}, debug() {} };

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'qqmem-sticker-'));
  const mediaDir = join(dir, 'media');
  const db = openDatabase({ dbPath: join(dir, 'memory.db'), logger: silent });
  const repo = createRepo(db, { logger: silent });
  return {
    dir,
    mediaDir,
    db,
    repo,
    cleanup: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** 最小 PNG（只有签名 + IHDR 宽高，足够 readImageSize 用）。 */
function makePng(width, height, padding = 0) {
  const buffer = Buffer.alloc(24 + padding);
  buffer.writeUInt32BE(0x89504e47, 0);
  buffer.write('PNG', 4, 'ascii');
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  return buffer;
}

/** 最小 GIF89a（逻辑屏幕宽高）。 */
function makeGif(width, height) {
  const buffer = Buffer.alloc(24);
  buffer.write('GIF89a', 0, 'ascii');
  buffer.writeUInt16LE(width, 6);
  buffer.writeUInt16LE(height, 8);
  return buffer;
}

// ────────────────────────── schema v1 → v3 ──────────────────────────

test('schema v3：v1 旧库幂等迁移出 stickers 表（含 deleted_at），重复 migrate 不报错', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqmem-schema-'));
  const dbPath = join(dir, 'memory.db');
  try {
    assert.equal(SCHEMA_VERSION, 3, 'SCHEMA_VERSION 必须升到 3');
    const first = openDatabase({ dbPath, logger: silent });
    // 模拟 v1 旧库：只有 v1 的表，meta 记成 1
    first.raw.exec('DROP TABLE stickers');
    first.raw.prepare("UPDATE meta SET value = '1' WHERE key = 'schema_version'").run();
    first.close();

    const upgraded = openDatabase({ dbPath, logger: silent });
    const version = upgraded.raw.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
    assert.equal(version.value, '3', '迁移后 schema_version 应为 3');
    const table = upgraded.raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'stickers'").get();
    assert.ok(table, 'v1→v2 应创建 stickers 表');
    const index = upgraded.raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_stickers_group'").get();
    assert.ok(index, '应创建 idx_stickers_group 索引');
    const columns = upgraded.raw.prepare('PRAGMA table_info(stickers)').all().map((column) => column.name);
    assert.ok(columns.includes('deleted_at'), '新建 stickers 表应带 deleted_at 墓碑列');
    const activeIndex = upgraded.raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_stickers_group_active'").get();
    assert.ok(activeIndex, '应创建活跃表情包索引');

    // 迁移后立即可用：群 + 表情包写入
    const repo = createRepo(upgraded, { logger: silent });
    const group = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'peer-after-migrate', ts: 1000 });
    const inserted = repo.insertSticker({ groupId: group.id, sha1: 'a'.repeat(40), path: 'stickers/a.png', ts: 1000 });
    assert.equal(inserted.inserted, true);
    assert.equal(repo.countStickers(group.id), 1);

    // 再次 migrate 幂等
    const again = migrate(upgraded.raw);
    assert.deepEqual(again, { from: 3, to: 3 });
    assert.equal(repo.countStickers(group.id), 1, '重复迁移不得清空数据');
    upgraded.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('schema v3：v2 旧 stickers 表自动补 deleted_at，旧数据保留', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqmem-schema-v2-'));
  const dbPath = join(dir, 'memory.db');
  try {
    const first = openDatabase({ dbPath, logger: silent });
    const group = createRepo(first, { logger: silent })
      .upsertGroup({ appId: 'app1', scope: 'group', peerId: 'peer-v2-old', ts: 1000 });
    first.raw.exec('DROP TABLE stickers');
    // 模拟 v2 旧表：没有 deleted_at，列和索引与 v2 一致。
    first.raw.exec(`
      CREATE TABLE stickers (
        id TEXT PRIMARY KEY, group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
        sha1 TEXT NOT NULL, path TEXT NOT NULL, content_type TEXT, bytes INTEGER,
        width INTEGER, height INTEGER, source_message_id INTEGER, sender_id TEXT,
        context TEXT, tags TEXT, usage_count INTEGER NOT NULL DEFAULT 0,
        last_used_at INTEGER, created_at INTEGER NOT NULL, UNIQUE (group_id, sha1)
      );
      CREATE INDEX idx_stickers_group ON stickers(group_id, usage_count, last_used_at);
    `);
    first.raw.prepare(`INSERT INTO stickers (id, group_id, sha1, path, tags, created_at)
      VALUES ('st_old', ?, ?, 'stickers/old.png', '[]', 1000)`).run(group.id, 'a'.repeat(40));
    first.raw.prepare("UPDATE meta SET value = '2' WHERE key = 'schema_version'").run();
    first.close();

    const upgraded = openDatabase({ dbPath, logger: silent });
    try {
      const columns = upgraded.raw.prepare('PRAGMA table_info(stickers)').all().map((column) => column.name);
      assert.ok(columns.includes('deleted_at'), 'v2→v3 应补 deleted_at');
      const version = upgraded.raw.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
      assert.equal(version.value, '3');
      const repo = createRepo(upgraded, { logger: silent });
      assert.equal(repo.countStickers(group.id), 1, '旧表情包不应在补列迁移时丢失');
      assert.ok(repo.getSticker(group.id, 'st_old'));
    } finally {
      upgraded.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ────────────────────────── repo ──────────────────────────

test('insertSticker：同群同 sha1 去重，保留最早的非空 context', () => {
  const { repo, cleanup } = fixture();
  try {
    const group = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'g-repo', ts: 1000 });
    const other = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'g-other', ts: 1000 });
    const sha = 'b'.repeat(40);

    const first = repo.insertSticker({
      groupId: group.id, sha1: sha, path: `${STICKER_SUBDIR}/${sha}.gif`, contentType: 'image/gif',
      bytes: 2048, width: 240, height: 240, senderId: 'u1', context: '哈哈这个图好', tags: [], ts: 1100,
    });
    assert.equal(first.inserted, true);
    assert.ok(first.id);

    const duplicate = repo.insertSticker({
      groupId: group.id, sha1: sha, path: `${STICKER_SUBDIR}/${sha}.gif`, contentType: 'image/gif',
      bytes: 2048, senderId: 'u2', context: '后来的上下文不应覆盖', ts: 1200,
    });
    assert.equal(duplicate.inserted, false);
    assert.equal(duplicate.id, first.id, '去重后应返回已有 id');
    assert.equal(repo.countStickers(group.id), 1);

    const rows = repo.listStickers(group.id);
    assert.equal(rows.length, 1);
    const row = rows[0];
    // camelCase 形状（契约 §2.3）
    for (const key of ['id', 'groupId', 'sha1', 'path', 'contentType', 'bytes', 'width', 'height',
      'sourceMessageId', 'senderId', 'context', 'tags', 'usageCount', 'lastUsedAt', 'createdAt']) {
      assert.ok(key in row, `表情包行缺少字段 ${key}`);
    }
    assert.equal(row.context, '哈哈这个图好', '应保留最早的非空 context');
    assert.deepEqual(row.tags, []);
    assert.equal(row.usageCount, 0);
    assert.equal(row.width, 240);

    // context 为空时可由后续写入补上
    const sha2 = 'c'.repeat(40);
    const noContext = repo.insertSticker({ groupId: group.id, sha1: sha2, path: `${STICKER_SUBDIR}/${sha2}.png`, ts: 1300 });
    assert.equal(noContext.inserted, true);
    const later = repo.insertSticker({ groupId: group.id, sha1: sha2, path: `${STICKER_SUBDIR}/${sha2}.png`, context: '补上的上下文', ts: 1400 });
    assert.equal(later.inserted, false);
    assert.equal(repo.getSticker(group.id, later.id).context, '补上的上下文');

    // 跨群同 sha1 各自独立
    const otherGroup = repo.insertSticker({ groupId: other.id, sha1: sha, path: `${STICKER_SUBDIR}/${sha}.gif`, ts: 1500 });
    assert.equal(otherGroup.inserted, true);
    assert.equal(repo.countStickers(other.id), 1);
  } finally {
    cleanup();
  }
});

test('pickSticker：query 匹配 tags/context 优先；空 query 选最少使用；支持 excludeIds', () => {
  const { repo, cleanup } = fixture();
  try {
    const group = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'g-pick', ts: 1000 });
    const insert = (sha, context, tags, ts) => repo.insertSticker({
      groupId: group.id, sha1: sha.repeat(40).slice(0, 40), path: `${STICKER_SUBDIR}/${sha}.gif`,
      contentType: 'image/gif', context, tags, ts,
    });
    const laugh = insert('1', '哈哈哈哈', ['笑', '沙雕'], 1100);
    const cry = insert('2', '无语了', ['无语'], 1200);
    const plain = insert('3', '随便一张', [], 1300);
    // 上下文里有「笑」但标签是「哭」：query=笑 时不能让上下文命中压过标签命中
    const contextOnly = insert('4', '笑死', ['哭'], 1400);

    assert.equal(repo.pickSticker({ groupId: group.id, query: '笑' }).id, laugh.id, '标签命中优先于上下文命中');
    assert.equal(repo.pickSticker({ groupId: group.id, query: '哭' }).id, contextOnly.id);
    assert.equal(repo.pickSticker({ groupId: group.id, query: '无语' }).id, cry.id);
    assert.equal(repo.pickSticker({ groupId: group.id, query: '不存在的标签' }), null, 'query 无命中应返回 null');

    // 空 query：usage_count 最少优先（laugh=3、cry=2、plain=0 → 必选 plain）
    repo.markStickerUsed(laugh.id, 2000);
    repo.markStickerUsed(laugh.id, 2001);
    repo.markStickerUsed(laugh.id, 2002);
    repo.markStickerUsed(cry.id, 2100);
    repo.markStickerUsed(cry.id, 2101);
    // contextOnly 抬高使用次数，避免它和 plain 抢「最少使用」
    for (let i = 0; i < 5; i += 1) repo.markStickerUsed(contextOnly.id, 2200 + i);
    const picked = repo.pickSticker({ groupId: group.id, query: '' });
    assert.equal(picked.id, plain.id, '空 query 应优先选 usage_count 最少的');

    // excludeIds 排除后选次少的（laugh=3、cry=2 → cry）
    assert.equal(repo.pickSticker({ groupId: group.id, query: '', excludeIds: [plain.id] })?.id, cry.id);
    // 排除到没有候选 → null
    assert.equal(repo.pickSticker({ groupId: group.id, query: '', excludeIds: [laugh.id, cry.id, plain.id, contextOnly.id] }), null);

    // limit 裁剪与字段
    const limited = repo.pickSticker({ groupId: group.id, query: '', limit: 0 });
    assert.ok(limited, 'limit=0 应被裁剪到 1 而不是返回空');
  } finally {
    cleanup();
  }
});

test('markStickerUsed / lastStickerUsed / listStickers 分页', () => {
  const { repo, cleanup } = fixture();
  try {
    const group = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'g-used', ts: 1000 });
    const a = repo.insertSticker({ groupId: group.id, sha1: 'd'.repeat(40), path: `${STICKER_SUBDIR}/d.gif`, ts: 1100 });
    const b = repo.insertSticker({ groupId: group.id, sha1: 'e'.repeat(40), path: `${STICKER_SUBDIR}/e.gif`, ts: 1200 });
    assert.equal(repo.lastStickerUsed(group.id), null);

    repo.markStickerUsed(a.id, 2000);
    repo.markStickerUsed(a.id, 2200);
    repo.markStickerUsed(b.id, 2100);
    const rowA = repo.getSticker(group.id, a.id);
    assert.equal(rowA.usageCount, 2);
    assert.equal(rowA.lastUsedAt, 2200);
    assert.equal(repo.lastStickerUsed(group.id).id, a.id, '最近使用的应是 a');

    const page = repo.listStickers(group.id, { limit: 1, offset: 0 });
    assert.equal(page.length, 1);
    assert.equal(page[0].id, b.id, 'listStickers 按 created_at DESC');
    const second = repo.listStickers(group.id, { limit: 1, offset: 1 });
    assert.equal(second[0].id, a.id);
    assert.equal(repo.getSticker(group.id, 'st_nope'), null);
  } finally {
    cleanup();
  }
});

test('deleteSticker：软删除后列表/挑选/计数隐藏，回填不复活；可条件补标签', () => {
  const { repo, cleanup } = fixture();
  try {
    const group = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'g-deleted', ts: 1000 });
    const other = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'g-deleted-other', ts: 1000 });
    const sha = '6'.repeat(40);
    const path = `${STICKER_SUBDIR}/${sha}.png`;
    repo.insertMessage({ groupId: group.id, messageId: 'm-src', senderId: 'u1', senderName: '小明', ts: 1100, content: '图' });
    const source = repo.rawQuery('SELECT id FROM messages WHERE group_id = ? AND message_id = ?', group.id, 'm-src')[0];
    const sticker = repo.insertSticker({
      groupId: group.id, sha1: sha, path, tags: [], sourceMessageId: source.id, ts: 1200,
    });
    const shared = repo.insertSticker({ groupId: other.id, sha1: sha, path, ts: 1300 });

    assert.equal(repo.deleteSticker(group.id, sticker.id, 2000)?.id, sticker.id);
    assert.equal(repo.getSticker(group.id, sticker.id), null, 'getSticker 不应返回已删图');
    assert.equal(repo.listStickers(group.id).length, 0);
    assert.equal(repo.countStickers(group.id), 0);
    assert.equal(repo.pickSticker({ groupId: group.id, query: '笑' }), null);
    assert.equal(repo.fillStickerTags(group.id, sticker.id, ['笑']), null, '已删图不能再补标签');
    assert.equal(repo.deleteSticker(group.id, sticker.id), null, '重复删除返回 null');

    // 同群重复投递同样的图：唯一键挡住在墓碑行上，不复活也不新增。
    const again = repo.insertSticker({ groupId: group.id, sha1: sha, path, ts: 2100 });
    assert.equal(again.inserted, false);
    assert.equal(again.id, sticker.id);
    assert.equal(repo.countStickers(group.id), 0);
    assert.equal(repo.getSticker(group.id, sticker.id), null);

    // 回填候选靠 source_message_id 排除墓碑：源消息不应再次成为候选。
    const candidates = repo.listStickerCandidatesForBackfill({ limit: 50 });
    assert.ok(!candidates.some((item) => item.id === source.id), '已删除表情包的源消息不应再次被回填');

    // 另一个群引用同 sha1 的活跃行不受影响。
    assert.equal(repo.countStickers(other.id), 1);
    assert.equal(repo.countActiveStickersByPath(path), 1);
    assert.equal(repo.fillStickerTags(other.id, shared.id, ['笑', '猫'])?.tags.join(','), '笑,猫');
    assert.equal(repo.countActiveStickersByPath(path), 1);
    repo.deleteSticker(other.id, shared.id);
    assert.equal(repo.countActiveStickersByPath(path), 0, '活跃引用清零后 HTTP 才删除共享文件');
  } finally {
    cleanup();
  }
});

// ────────────────────────── 采集规则 / 图片解析 ──────────────────────────

test('readImageSize / isStickerCandidate：尺寸解析与截图照片排除', () => {
  assert.deepEqual(readImageSize(makePng(120, 80)), { width: 120, height: 80 });
  assert.deepEqual(readImageSize(makeGif(96, 64)), { width: 96, height: 64 });
  assert.equal(readImageSize(Buffer.from('not an image at all')), null);

  assert.equal(isStickerCandidate({ kind: 'image', bytes: 100 * 1024, width: 240, height: 240 }), true);
  assert.equal(isStickerCandidate({ kind: 'image', contentType: 'image/gif', bytes: 2048 }), true);
  assert.equal(isStickerCandidate({ kind: 'file', bytes: 2048 }), false, '非图片不收');
  assert.equal(isStickerCandidate({ kind: 'image', bytes: 2 * 1024 * 1024 }), false, '>1MB 视为照片/截图');
  assert.equal(isStickerCandidate({ kind: 'image', bytes: 100 * 1024, width: 1920, height: 1080 }), false, '最长边 >1600 不收');
  assert.equal(isStickerCandidate({ kind: 'image', bytes: 100 * 1024, maxMB: 0.05 }), false, '受 stickers.maxMB 约束');

  assert.equal(imageExtension('a.GIF', 'image/gif'), '.gif', 'gif 保留 gif');
  assert.equal(imageExtension(null, 'image/png'), '.png');
  assert.equal(imageExtension('sticker.webp', null), '.webp');
  assert.equal(contentTypeForExtension('.gif'), 'image/gif');
  assert.equal(contentTypeForExtension('.unknown'), 'application/octet-stream');

  assert.equal(stickerContextFromContent('[图片]'), '');
  assert.equal(stickerContextFromContent('这图笑死 [图片]'), '这图笑死');
  assert.equal(stickerContextFromContent('看图 [图片×2]'), '看图');
  assert.equal(stickerContextFromContent('  '), '');
});

test('safeStickerAbsolutePath：只允许 mediaDir/stickers 下的文件', () => {
  const mediaDir = join(tmpdir(), 'qqmem-path-check');
  const inside = safeStickerAbsolutePath(mediaDir, `${STICKER_SUBDIR}/abc.png`);
  assert.equal(inside, join(mediaDir, STICKER_SUBDIR, 'abc.png'));
  assert.equal(safeStickerAbsolutePath(mediaDir, '../evil.txt'), null);
  assert.equal(safeStickerAbsolutePath(mediaDir, `${STICKER_SUBDIR}/../../evil.txt`), null);
  assert.equal(safeStickerAbsolutePath(mediaDir, `/etc/passwd`), null);
  assert.equal(safeStickerAbsolutePath('', `${STICKER_SUBDIR}/a.png`), null);
});

test('collectSticker：复制到 mediaDir/stickers/<sha1>.<ext> 并入库，失败静默', () => {
  const { dir, mediaDir, repo, cleanup } = fixture();
  try {
    const group = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'g-collect', ts: 1000 });
    const buffer = makePng(128, 128);
    const sourceDir = join(dir, 'downloads');
    mkdirSync(sourceDir, { recursive: true });
    const source = join(sourceDir, 'x.png');
    writeFileSync(source, buffer);
    const sha = createHash('sha1').update(buffer).digest('hex');

    const result = collectSticker({
      repo, logger: silent, mediaDir, groupId: group.id, sourceAbsolute: source, sha1: sha,
      attachment: { kind: 'image', contentType: 'image/png', filename: 'x.png' },
      bytes: buffer.length, width: 128, height: 128, context: stickerContextFromContent('好图 [图片]'),
      senderId: 'u1', sourceMessageId: 42, ts: 1234,
    });
    assert.ok(result?.inserted);
    assert.equal(result.path, `${STICKER_SUBDIR}/${sha}.png`);
    const copied = readFileSync(join(mediaDir, STICKER_SUBDIR, `${sha}.png`));
    assert.deepEqual(copied, buffer, '文件内容应被复制到 stickers 目录');
    const row = repo.getSticker(group.id, result.id);
    assert.equal(row.sha1, sha);
    assert.equal(row.context, '好图');
    assert.equal(row.sourceMessageId, 42);

    // 大图（>1MB）不收录
    const big = makePng(64, 64, 2 * 1024 * 1024);
    const bigSource = join(sourceDir, 'big.png');
    writeFileSync(bigSource, big);
    assert.equal(collectSticker({
      repo, logger: silent, mediaDir, groupId: group.id, sourceAbsolute: bigSource,
      sha1: createHash('sha1').update(big).digest('hex'),
      attachment: { kind: 'image', contentType: 'image/png' }, bytes: big.length,
    }), null);
    // 非图片不收录
    assert.equal(collectSticker({
      repo, logger: silent, mediaDir, groupId: group.id, sourceAbsolute: source, sha1: sha,
      attachment: { kind: 'file', contentType: 'application/zip' }, bytes: buffer.length,
    }), null);
  } finally {
    cleanup();
  }
});

test('backfillStickers：从历史消息补录已下载图片，二次回填不重复', () => {
  const { dir, mediaDir, repo, cleanup } = fixture();
  try {
    const group = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'g-backfill', ts: 1000 });
    // 历史消息 1：有下载好的图片文件
    const buffer = makeGif(100, 100);
    const sha = createHash('sha1').update(buffer).digest('hex');
    mkdirSync(join(mediaDir, 'gshort'), { recursive: true });
    writeFileSync(join(mediaDir, 'gshort', `${sha}.gif`), buffer);
    const first = repo.insertMessage({
      groupId: group.id, messageId: 'm-img-1', senderId: 'u1', senderName: '小明', ts: 1100,
      content: '笑死 [图片]',
      media: [{ kind: 'image', contentType: 'image/gif', filename: 'a.gif', path: `gshort/${sha}.gif`, bytes: buffer.length }],
    });
    // 历史消息 2：文件已被清理（只剩元数据）→ 跳过
    repo.insertMessage({
      groupId: group.id, messageId: 'm-img-2', senderId: 'u2', ts: 1200, content: '[图片]',
      media: [{ kind: 'image', contentType: 'image/png', path: 'gshort/missing.png', bytes: 1024 }],
    });
    // 历史消息 3：视频附件 → 不是图片，不该被扫成表情
    repo.insertMessage({
      groupId: group.id, messageId: 'm-video', senderId: 'u2', ts: 1300, content: '[视频]',
      media: [{ kind: 'video', contentType: 'video/mp4', path: 'gshort/v.mp4', bytes: 2048 }],
    });

    const candidates = repo.listStickerCandidatesForBackfill({ limit: 200 });
    assert.ok(candidates.some((candidate) => candidate.id === first.id), '带图片的消息应进入回填候选');
    assert.ok(candidates.every((candidate) => Array.isArray(candidate.media)));

    const summary = backfillStickers({ repo, logger: silent, mediaDir, config: { stickers: { maxMB: 2 } } });
    assert.equal(summary.scanned, 2, '只扫描带已下载图片的消息');
    assert.equal(summary.collected, 1);
    const rows = repo.listStickers(group.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].sha1, sha);
    assert.equal(rows[0].sourceMessageId, first.id, '应写入 messages.id');
    assert.equal(rows[0].context, '笑死', 'context 应去掉 [图片] 占位');
    assert.deepEqual(readFileSync(join(mediaDir, STICKER_SUBDIR, `${sha}.gif`)), buffer);

    // 二次回填：该消息已被引用，不再扫描，也不重复插入
    const again = backfillStickers({ repo, logger: silent, mediaDir, config: { stickers: { maxMB: 2 } } });
    assert.equal(again.collected, 0);
    assert.equal(repo.countStickers(group.id), 1);
  } finally {
    cleanup();
  }
});

// ────────────────────────── 服务 qqbotStickers ──────────────────────────

test('createStickerService：本群 pick/count、排除最近一张、markUsed 回写', () => {
  const { mediaDir, repo, cleanup } = fixture();
  try {
    const group = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'peer-service', ts: 1000 });
    const a = repo.insertSticker({ groupId: group.id, sha1: 'f'.repeat(40), path: `${STICKER_SUBDIR}/f.gif`, contentType: 'image/gif', tags: ['笑'], context: '哈哈', ts: 1100 });
    const b = repo.insertSticker({ groupId: group.id, sha1: '9'.repeat(40), path: `${STICKER_SUBDIR}/9.png`, contentType: 'image/png', tags: ['无语'], context: '无语了', ts: 1200 });
    const service = createStickerService({ repo, config: { stickers: { poolFallback: true } }, logger: silent, mediaDir });

    const count = service.count({ appId: 'app1', scope: 'group', peerId: 'peer-service' });
    assert.equal(count, 2);
    assert.equal(service.count({ appId: 'app1', scope: 'group', peerId: 'peer-missing' }), 2, 'poolFallback 下未知群返回可借用的池子总数');

    const hit = service.pick({ appId: 'app1', scope: 'group', peerId: 'peer-service' });
    assert.ok(hit, '有图时应命中');
    assert.equal(hit.path, join(mediaDir, repo.getSticker(group.id, hit.id).path), 'path 必须是绝对路径');
    assert.ok(Array.isArray(hit.tags));
    assert.ok(hit.tags.length === 1);

    // 命中后 markUsed：使用次数 +1
    service.markUsed(hit.id);
    assert.equal(repo.getSticker(group.id, hit.id).usageCount, 1);

    // 排除最近一张：本群只有两张，另一张仍应可选
    const next = service.pick({ appId: 'app1', scope: 'group', peerId: 'peer-service' });
    assert.ok(next);
    assert.notEqual(next.id, hit.id, 'pick 应排除最近使用的一张');

    // query 无命中 → 不发不贴合的图（不再退化为随便一张）
    const byQuery = service.pick({ appId: 'app1', scope: 'group', peerId: 'peer-service', query: '不存在的标签' });
    assert.equal(byQuery, null, 'query 无命中时应返回 null，避免发不贴合的图');

    // c2c（不认识）→ 没有本群图，但 poolFallback 会借群池
    const viaPool = service.pick({ appId: 'app1', scope: 'c2c', peerId: 'private-user', query: '笑' });
    assert.ok(viaPool, 'poolFallback 应能从其它群借图');
    assert.ok([a.id, b.id].includes(viaPool.id));
  } finally {
    cleanup();
  }
});

test('createStickerService：poolFallback=false 时不跨群；空库返回 null', () => {
  const { mediaDir, repo, cleanup } = fixture();
  try {
    repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'peer-empty', ts: 1000 });
    const full = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'peer-full', ts: 1000 });
    repo.insertSticker({ groupId: full.id, sha1: '7'.repeat(40), path: `${STICKER_SUBDIR}/7.gif`, ts: 1100 });

    const strict = createStickerService({ repo, config: { stickers: { poolFallback: false } }, logger: silent, mediaDir });
    assert.equal(strict.pick({ appId: 'app1', scope: 'group', peerId: 'peer-empty' }), null);
    assert.equal(strict.count({ appId: 'app1', scope: 'group', peerId: 'peer-empty' }), 0);
    assert.ok(strict.pick({ appId: 'app1', scope: 'group', peerId: 'peer-full' }));

    const fallback = createStickerService({ repo, config: { stickers: { poolFallback: true } }, logger: silent, mediaDir });
    assert.ok(fallback.pick({ appId: 'app1', scope: 'group', peerId: 'peer-empty' }), 'poolFallback 应借其它群的图');
    assert.equal(fallback.count({ appId: 'app1', scope: 'group', peerId: 'peer-empty' }), 1, 'poolFallback 下 count 反映可借用的池子');

    // 不存在的群：没有任何可用的图
    assert.equal(fallback.pick({ appId: 'app9', scope: 'c2c', peerId: 'nobody' })?.groupId, undefined);
  } finally {
    cleanup();
  }
});

// ────────────────────────── capture 采集接线 ──────────────────────────

test('capture：群图片下载成功后自动收录表情包（c2c/超大图不收）', async () => {
  const { mediaDir, repo, cleanup } = fixture();
  const originalFetch = globalThis.fetch;
  try {
    const small = makePng(200, 200);
    const big = makePng(64, 64, 1.5 * 1024 * 1024);
    globalThis.fetch = async (url) => {
      const body = String(url).includes('big') ? big : small;
      return new Response(body, { status: 200, headers: { 'content-type': 'image/png' } });
    };
    const capture = createCaptureService({
      repo,
      logger: silent,
      mediaDir,
      config: { capture: { storeMedia: true, maxMediaMB: 20 }, stickers: { enabled: true, maxMB: 2 } },
    });
    const base = {
      appId: 'app1', senderId: 'u1', senderName: '小明', timestamp: Date.now(), receivedAt: Date.now(), wasMentioned: false,
    };
    capture.ingest({
      ...base, scope: 'group', peerId: 'peer-capture', messageId: 'cap-1', content: '这图笑死',
      attachments: [{ kind: 'image', contentType: 'image/png', filename: 'a.png', url: 'https://example.com/a.png', size: small.length }],
    });
    capture.ingest({
      ...base, scope: 'c2c', peerId: 'private-1', messageId: 'cap-2', content: '私聊图',
      attachments: [{ kind: 'image', contentType: 'image/png', filename: 'a.png', url: 'https://example.com/c2c.png', size: small.length }],
    });
    capture.ingest({
      ...base, scope: 'group', peerId: 'peer-capture', messageId: 'cap-3', content: '大截图',
      attachments: [{ kind: 'image', contentType: 'image/png', filename: 'big.png', url: 'https://example.com/big.png', size: big.length }],
    });
    await capture.drain();
    const group = repo.getGroupByPeer('app1', 'group', 'peer-capture');
    assert.ok(group);
    // 媒体下载是异步的：轮询等待（最多 3s）
    for (let i = 0; i < 150 && repo.countStickers(group.id) === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const rows = repo.listStickers(group.id);
    assert.equal(rows.length, 1, '只有小尺寸群图片被收为表情包');
    const sticker = rows[0];
    assert.equal(sticker.context, '这图笑死', 'context 取消息文本（去掉 [图片] 占位）');
    assert.equal(sticker.senderId, 'u1');
    assert.equal(sticker.width, 200);
    assert.equal(sticker.height, 200);
    assert.ok(sticker.sourceMessageId, 'source_message_id 应写入 messages.id');
    assert.ok(readFileSync(join(mediaDir, sticker.path)).length > 0);

    const c2cGroup = repo.getGroupByPeer('app1', 'c2c', 'private-1');
    assert.equal(repo.countStickers(c2cGroup.id), 0, 'c2c 图片不收为表情包');
    capture.dispose();
  } finally {
    globalThis.fetch = originalFetch;
    cleanup();
  }
});

// ────────────────────────── 模型工具 ──────────────────────────

test('qq_memory_sticker 工具：回报张数与 query 命中摘要，随配置开关', async () => {
  const { repo, cleanup } = fixture();
  try {
    const group = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'peer-tool', ts: 1000 });
    repo.insertSticker({
      groupId: group.id, sha1: '1'.repeat(40), path: `${STICKER_SUBDIR}/1.gif`, contentType: 'image/gif',
      context: '哈哈哈哈', tags: ['笑'], ts: 1100,
    });
    repo.insertSticker({
      groupId: group.id, sha1: '2'.repeat(40), path: `${STICKER_SUBDIR}/2.gif`, contentType: 'image/gif',
      context: '无语了', tags: [], ts: 1200,
    });
    repo.bindSession({ sessionId: 'sess-tool', groupId: group.id });

    const tools = createMemoryTools({ repo, config: { stickers: { enabled: true } }, logger: silent });
    const tool = tools.find((definition) => definition.name === 'qq_memory_sticker');
    assert.ok(tool, '应注册 qq_memory_sticker');
    const exec = { agent: { session: { id: 'sess-tool' } } };
    const plain = await tool.execute({}, exec);
    assert.match(plain.text, /可用表情包 2 张/);
    assert.match(plain.text, /常用标签：笑/, '不带 query 应列出常用标签，供模型选贴合语境的 query');
    assert.doesNotMatch(plain.text, /匹配/, '不带 query 不输出命中摘要');

    const hit = await tool.execute({ query: '笑' }, exec);
    assert.match(hit.text, /匹配「笑」/);
    assert.match(hit.text, /哈哈哈哈/);
    const miss = await tool.execute({ query: '完全不存在的词' }, exec);
    assert.match(miss.text, /没有「完全不存在的词」/);
    await assert.rejects(
      () => tool.execute({}, { agent: { session: { id: 'not-mapped' } } }),
      /不是已接入记忆/,
    );

    // stickers.enabled=false 时不注册该工具（其它记忆工具不受影响）
    const disabled = createMemoryTools({ repo, config: { stickers: { enabled: false } }, logger: silent });
    assert.ok(!disabled.some((definition) => definition.name === 'qq_memory_sticker'));
    assert.equal(disabled.length, 3);

    // 空库提示
    const emptyGroup = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'peer-tool-empty', ts: 1000 });
    repo.bindSession({ sessionId: 'sess-empty', groupId: emptyGroup.id });
    const empty = await tool.execute({}, { agent: { session: { id: 'sess-empty' } } });
    assert.match(empty.text, /可用表情包 0 张/);
    assert.match(empty.text, /还没收集到表情包/);
  } finally {
    cleanup();
  }
});

// ───────────────────── 表情包标签 / 真实格式（2026-11-14）─────────────────────

test('imageExtensionFromBuffer：按文件头识别 png/jpeg/gif/webp/bmp，垃圾返回 null', () => {
  assert.equal(imageExtensionFromBuffer(makePng(10, 10)), '.png');
  assert.equal(imageExtensionFromBuffer(makeGif(10, 10)), '.gif');
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(imageExtensionFromBuffer(jpeg), '.jpg');
  const webp = Buffer.alloc(16);
  webp.write('RIFF', 0, 'ascii');
  webp.write('WEBP', 8, 'ascii');
  assert.equal(imageExtensionFromBuffer(webp), '.webp');
  const bmp = Buffer.alloc(16);
  bmp.write('BM', 0, 'ascii');
  assert.equal(imageExtensionFromBuffer(bmp), '.bmp');
  assert.equal(imageExtensionFromBuffer(Buffer.from('not an image at all')), null);
  assert.equal(imageExtensionFromBuffer(null), null);
});

test('stickerTagsFromContext：短上下文当标签，长文本/纯标记/无意义返回空', () => {
  assert.deepEqual(stickerTagsFromContext('笑死'), ['笑死']);
  assert.deepEqual(stickerTagsFromContext('好图 [图片]'), ['好图']);
  assert.deepEqual(stickerTagsFromContext(''), []);
  assert.deepEqual(stickerTagsFromContext('<faceType=6,faceId="0",ext="eyJ0ZXh0IjoiIn0=">'), []);
  assert.deepEqual(stickerTagsFromContext('a'.repeat(30)), []);
  assert.deepEqual(stickerTagsFromContext('...'), []);
});

test('collectSticker：文件名说 .jpg 但字节是 gif 时按真实格式落盘，并写 context 标签', () => {
  const { dir, mediaDir, repo, cleanup } = fixture();
  try {
    const group = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'g-gif', ts: 1000 });
    const buffer = makeGif(240, 240);
    const sha = createHash('sha1').update(buffer).digest('hex');
    const sourceDir = join(dir, 'downloads');
    mkdirSync(sourceDir, { recursive: true });
    const source = join(sourceDir, 'fake.jpg');
    writeFileSync(source, buffer);

    const result = collectSticker({
      repo, logger: silent, mediaDir, groupId: group.id, sourceAbsolute: source, sha1: sha,
      attachment: { kind: 'image', contentType: 'image/jpeg', filename: 'fake.jpg' },
      bytes: buffer.length, width: 240, height: 240, context: '笑死', ts: 1234,
    });
    assert.ok(result?.inserted);
    assert.equal(result.path, `${STICKER_SUBDIR}/${sha}.gif`, '应按真实字节存成 .gif');
    const row = repo.getSticker(group.id, result.id);
    assert.equal(row.contentType, 'image/gif');
    assert.deepEqual(row.tags, ['笑死'], '短 context 应自动成为标签');
  } finally {
    cleanup();
  }
});
