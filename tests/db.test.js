import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/host/db/db.js';
import { createRepo } from '../src/host/db/repo.js';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'qqmem-'));
  const db = openDatabase({ dbPath: join(dir, 'memory.db'), logger: { info() {}, warn() {}, error() {}, debug() {} } });
  const repo = createRepo(db, { logger: { info() {}, warn() {}, error() {}, debug() {} } });
  return { dir, db, repo, cleanup: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('建库、群/消息/成员基本写入与去重', () => {
  const { repo, cleanup } = fixture();
  try {
    const group = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'group-openid-1', ts: 1000 });
    assert.ok(group.id.startsWith('g_'));
    const again = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'group-openid-1', ts: 2000 });
    assert.equal(again.id, group.id);
    assert.equal(again.lastSeenAt, 2000);

    const m1 = repo.insertMessage({ groupId: group.id, messageId: 'msg-1', senderId: 'u1', senderName: '小明', ts: 1100, content: '今天打什么游戏' });
    assert.equal(m1.inserted, true);
    const m1dup = repo.insertMessage({ groupId: group.id, messageId: 'msg-1', senderId: 'u1', ts: 1100, content: '今天打什么游戏' });
    assert.equal(m1dup.inserted, false);
    repo.insertMessage({ groupId: group.id, messageId: 'msg-2', senderId: 'u2', senderName: '小红', ts: 1200, content: '我想玩原神' });

    assert.equal(repo.getGroup(group.id).messageCount, 2);
    const pending = repo.pendingMessages(group.id, 10);
    assert.equal(pending.length, 2);
    assert.equal(pending[0].content, '今天打什么游戏');
    assert.equal(repo.pendingStats(group.id).count, 2);

    const member = repo.upsertMemberSeen({ groupId: group.id, openid: 'u1', displayName: '小明', ts: 1100 });
    assert.equal(member.messageCount, 1);
    const updated = repo.upsertMemberSeen({ groupId: group.id, openid: 'u1', displayName: '明哥', ts: 1300 });
    assert.equal(updated.displayName, '明哥');
    assert.ok(updated.aliases.includes('小明'));

    const marked = repo.markMessagesExtracted(group.id, pending[0].id);
    assert.equal(marked, 1);
    assert.equal(repo.pendingStats(group.id).count, 1);
  } finally {
    cleanup();
  }
});

test('记忆去重、supersede、FTS 检索', () => {
  const { repo, cleanup } = fixture();
  try {
    const group = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'g2' });
    const a = repo.insertMemory({ groupId: group.id, layer: 'member', kind: 'preference', subjectType: 'member', subjectId: 'u1', content: '小明喜欢玩原神', importance: 4 });
    assert.equal(a.action, 'inserted');
    const b = repo.insertMemory({ groupId: group.id, layer: 'member', kind: 'preference', subjectType: 'member', subjectId: 'u1', content: '小明  喜欢玩原神！', importance: 5 });
    assert.equal(b.action, 'updated');
    assert.equal(repo.listMemories(group.id).length, 1);
    const found = repo.searchMemories(group.id, '原神');
    assert.equal(found.length, 1);
    const superseded = repo.supersedeForSubject(group.id, 'member', 'u1', ['preference']);
    assert.equal(superseded, 1);
    assert.equal(repo.listMemories(group.id).length, 0);
  } finally {
    cleanup();
  }
});

test('episode / entity / relation / graph', () => {
  const { repo, cleanup } = fixture();
  try {
    const group = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'g3' });
    const runId = repo.startRun({ groupId: group.id, trigger: 'count', fromMessageId: 1, toMessageId: 10, messageCount: 10, model: 'test' });
    repo.finishRun(runId, { status: 'ok', inputTokens: 100, outputTokens: 50 });
    const episode = repo.insertEpisode({ groupId: group.id, runId, startedAt: 1000, endedAt: 2000, messageCount: 10, summary: '讨论了原神新版本', topics: ['原神'], participants: [{ openid: 'u1', name: '小明' }] });
    assert.ok(episode.id.startsWith('e_'));

    const memberEntity = repo.upsertEntity({ groupId: group.id, type: 'member', name: '小明', refId: 'm1', salience: 0.7 });
    const topicEntity = repo.upsertEntity({ groupId: group.id, type: 'game', name: '原神', salience: 0.6 });
    repo.upsertRelation({ groupId: group.id, srcId: memberEntity.id, dstId: topicEntity.id, relType: 'likes', strength: 0.9 });
    repo.upsertRelation({ groupId: group.id, srcId: memberEntity.id, dstId: topicEntity.id, relType: 'likes', strength: 0.7 });
    const rel = repo.rawQuery('SELECT * FROM relations WHERE group_id = ?', group.id)[0];
    assert.equal(rel.evidence_count, 2);
    assert.ok(rel.weight >= 0.7);

    const graph = repo.graph(group.id);
    assert.equal(graph.nodes.length, 2);
    assert.equal(graph.edges.length, 1);
    const neighbors = repo.entityNeighbors(group.id, memberEntity.id, 1);
    assert.equal(neighbors.nodes.length, 2);
  } finally {
    cleanup();
  }
});

test('session 映射与 group_state', () => {
  const { repo, cleanup } = fixture();
  try {
    const group = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'g4' });
    repo.bindSession({ sessionId: 'sess-1', groupId: group.id, sessionKey: 'qqbot:app1:group:g4' });
    assert.equal(repo.groupForSession('sess-1').id, group.id);
    assert.equal(repo.getState(group.id).lastExtractedMsgId, 0);
    repo.patchState(group.id, { lastExtractedMsgId: 42, pendingSince: null });
    assert.equal(repo.getState(group.id).lastExtractedMsgId, 42);
    repo.unbindSession('sess-1');
    assert.equal(repo.groupForSession('sess-1'), null);
  } finally {
    cleanup();
  }
});

test('迁移幂等：重复打开同一库不报错且保留数据', () => {
  const { dir, repo, db, cleanup } = fixture();
  try {
    const group = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'g5' });
    db.close();
    const db2 = openDatabase({ dbPath: join(dir, 'memory.db'), logger: { info() {}, warn() {}, error() {}, debug() {} } });
    const repo2 = createRepo(db2);
    assert.equal(repo2.getGroupByPeer('app1', 'group', 'g5').id, group.id);
    db2.close();
  } finally {
    cleanup();
  }
});
