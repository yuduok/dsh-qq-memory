import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/host/db/db.js';
import { createRepo } from '../src/host/db/repo.js';
import { createCaptureService, composeMessageContent, classifyAttachment } from '../src/host/capture.js';

const silent = { info() {}, warn() {}, error() {}, debug() {} };

function fixture(captureConfig = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'qqmem-cap-'));
  const db = openDatabase({ dbPath: join(dir, 'memory.db'), logger: silent });
  const repo = createRepo(db, { logger: silent });
  const events = [];
  const capture = createCaptureService({
    repo,
    logger: silent,
    mediaDir: join(dir, 'media'),
    config: { capture: { storeMedia: false, ...captureConfig } },
    onMessages: (groupId, messages, group) => events.push({ groupId, messages, group }),
  });
  return { dir, db, repo, capture, events, cleanup: () => { capture.dispose(); db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

const basePayload = {
  appId: 'app1',
  scope: 'group',
  peerId: 'group-openid',
  senderId: 'user-1',
  senderName: '小明',
  messageId: 'm-1',
  timestamp: 1000,
  content: '今天玩原神吗',
  wasMentioned: false,
  attachments: [],
};

test('composeMessageContent：文本+附件标签与数量合并', () => {
  assert.equal(composeMessageContent({ content: '看图', attachments: [] }), '看图');
  assert.equal(
    composeMessageContent({ content: '', attachments: [{ contentType: 'image/png' }, { contentType: 'image/jpeg' }] }),
    '[图片×2]',
  );
  assert.equal(
    composeMessageContent({ content: '语音说', attachments: [{ kind: 'voice', asrText: '晚上八点开黑' }] }),
    '语音说 [语音: 晚上八点开黑]',
  );
  assert.equal(classifyAttachment('audio/silk'), 'voice');
  assert.equal(classifyAttachment('image'), 'image');
  assert.equal(classifyAttachment('application/zip'), 'file');
});

test('采集：非 @ 文本消息入库、成员计数、去重', async () => {
  const { repo, capture, events, cleanup } = fixture();
  try {
    capture.ingest(basePayload);
    capture.ingest({ ...basePayload }); // 重复 messageId
    await capture.drain();
    const group = repo.getGroupByPeer('app1', 'group', 'group-openid');
    assert.ok(group);
    assert.equal(group.messageCount, 1);
    const pending = repo.pendingMessages(group.id, 10);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].content, '今天玩原神吗');
    assert.equal(pending[0].wasMentioned, false);
    assert.equal(repo.getMember(group.id, 'user-1').displayName, '小明');
    assert.equal(events.length, 1);
    assert.equal(events[0].messages.length, 1);
  } finally {
    cleanup();
  }
});

test('采集：私聊消息与群消息分属不同 group 行', async () => {
  const { repo, capture, cleanup } = fixture();
  try {
    capture.ingest(basePayload);
    capture.ingest({ ...basePayload, scope: 'c2c', peerId: 'user-private', messageId: 'p-1', content: '私聊内容' });
    await capture.drain();
    const groupRow = repo.getGroupByPeer('app1', 'group', 'group-openid');
    const c2cRow = repo.getGroupByPeer('app1', 'c2c', 'user-private');
    assert.notEqual(groupRow.id, c2cRow.id);
    assert.equal(repo.pendingMessages(groupRow.id, 10).length, 1);
    assert.equal(repo.pendingMessages(c2cRow.id, 10).length, 1);
  } finally {
    cleanup();
  }
});

test('采集：groupAllow 白名单过滤', async () => {
  const { repo, capture, cleanup } = fixture({ groupAllow: ['only-this-group'] });
  try {
    capture.ingest(basePayload);
    capture.ingest({ ...basePayload, peerId: 'only-this-group', messageId: 'm-2' });
    await capture.drain();
    assert.equal(repo.getGroupByPeer('app1', 'group', 'group-openid'), null);
    const allowed = repo.getGroupByPeer('app1', 'group', 'only-this-group');
    assert.ok(allowed);
    assert.equal(allowed.messageCount, 1);
  } finally {
    cleanup();
  }
});

test('采集：图片附件元数据落库（不下载媒体）', async () => {
  const { repo, capture, cleanup } = fixture();
  try {
    capture.ingest({
      ...basePayload,
      messageId: 'm-img',
      content: '',
      attachments: [{ contentType: 'image/png', url: 'https://example.com/a.png', filename: 'a.png', size: 1024 }],
    });
    await capture.drain();
    const group = repo.getGroupByPeer('app1', 'group', 'group-openid');
    const message = repo.pendingMessages(group.id, 10)[0];
    assert.equal(message.content, '[图片]');
    assert.equal(message.media.length, 1);
    assert.equal(message.media[0].kind, 'image');
    assert.equal(message.media[0].url, 'https://example.com/a.png');
    assert.equal(message.media[0].path, null);
  } finally {
    cleanup();
  }
});

test('采集：非法 payload 不崩溃', async () => {
  const { capture, cleanup } = fixture();
  try {
    capture.ingest(null);
    capture.ingest({});
    capture.ingest({ scope: 'group', peerId: 'x', appId: 'a', messageId: 'm', senderId: 'u', content: 'hi' });
    capture.ingest({ scope: 'invalid', peerId: 'x', appId: 'a' });
    await capture.drain();
  } finally {
    cleanup();
  }
});

test('isSkippedCommand：0.5.6 新命令与自定义命令集', async () => {
  const { isSkippedCommand } = await import('../src/host/capture.js');
  // 默认集：新增 /unarchive、/restore 与 bot- 前缀
  assert.equal(isSkippedCommand('/unarchive', true), true);
  assert.equal(isSkippedCommand('/restore 123', true), true);
  assert.equal(isSkippedCommand('/bot-help', true), true);
  assert.equal(isSkippedCommand('/model deepseek-chat', true), true);
  // 普通聊天里的 / 开头消息不跳过
  assert.equal(isSkippedCommand('/home/user 路径', true), false);
  // false=不跳过；数组=自定义
  assert.equal(isSkippedCommand('/new', false), false);
  assert.equal(isSkippedCommand('/new', ['new']), true);
  assert.equal(isSkippedCommand('/unarchive', ['new']), false);
});
