/**
 * 热梗记忆单测：写入/按梗名去重更新/读取，以及注入渲染。
 *
 * 对应 `scripts/import-memes.mjs` 的底层能力（每周收集任务写库）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/host/db/db.js';
import { createRepo } from '../src/host/db/repo.js';
import {
  composeMemeContent,
  listMemes,
  memeKey,
  memeNameFromContent,
  normalizeMeme,
  upsertMemes,
} from '../src/host/memes.js';
import { renderGroupMemory } from '../src/host/inject.js';

const silent = { info() {}, warn() {}, error() {}, debug() {} };

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'qqmem-memes-'));
  const handle = openDatabase({ dbPath: join(dir, 'memory.db'), logger: silent });
  const repo = createRepo(handle, { logger: silent });
  const group = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'g-meme', ts: 1_000 });
  const other = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'g-other', ts: 1_000 });
  return {
    dir,
    handle,
    repo,
    group,
    other,
    cleanup: () => {
      handle.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('normalizeMeme / composeMemeContent：必填校验、截断与「梗名」前缀', () => {
  const meme = normalizeMeme({
    name: '  班味  ',
    meaning: '上班之后身上散不掉的疲惫感',
    usage: '吐槽打工人状态',
    example: '你这班味都快溢出屏幕了',
    tags: ['打工人', ' 自嘲 '],
    source: 'https://example.com/a',
    importance: 9,
  });
  assert.equal(meme.name, '班味');
  assert.equal(meme.importance, 5);
  const content = composeMemeContent(meme);
  assert.match(content, /^「班味」上班之后/);
  assert.match(content, /用法：吐槽打工人状态/);
  assert.match(content, /标签：打工人、自嘲/);
  assert.equal(memeNameFromContent(content), '班味');
  assert.throws(() => normalizeMeme({ name: '无含义' }), /缺少含义/);
  assert.equal(memeKey(' 班 味 '), memeKey('班味'));
});

test('upsertMemes：写入所有群、同梗名更新不重复、坏条目不影响其它条目', () => {
  const { handle, repo, group, other, cleanup } = fixture();
  try {
    const memes = [
      {
        name: '班味',
        meaning: '上班之后身上散不掉的疲惫感',
        usage: '吐槽打工人状态',
        example: '你这班味都快溢出屏幕了',
        tags: ['打工人'],
        source: 'https://example.com/a',
      },
      {
        name: '已读乱回',
        meaning: '看到消息但故意答非所问',
        usage: '调侃不想接话时',
      },
      { name: '缺含义' },
    ];
    const first = upsertMemes({ handle, groups: [group, other], memes, now: 10_000 });
    assert.equal(first.groups, 2);
    assert.equal(first.inserted, 4); // 2 条 × 2 群
    assert.equal(first.failed.length, 1);
    assert.match(first.failed[0].name, /缺含义/);
    assert.equal(listMemes(handle, group.id).length, 2);
    assert.equal(listMemes(handle, other.id).length, 2);

    // 同名梗再次导入：内容变化 → 更新，不新增
    const second = upsertMemes({
      handle,
      groups: [group],
      memes: [{ name: '班味', meaning: '上班上出来的那股疲惫气质', usage: '吐槽' }],
      now: 20_000,
    });
    assert.equal(second.inserted, 0);
    assert.equal(second.updated, 1);
    assert.equal(listMemes(handle, group.id).length, 2);
    const updated = listMemes(handle, group.id).find((row) => row.content.includes('班味'));
    assert.match(updated.content, /疲惫气质/);

    // 内容完全相同 → unchanged
    const third = upsertMemes({
      handle,
      groups: [group],
      memes: [{ name: '班味', meaning: '上班上出来的那股疲惫气质', usage: '吐槽' }],
      now: 30_000,
    });
    assert.equal(third.unchanged, 1);
  } finally {
    cleanup();
  }
});

test('listMemories 排除 meme 层；listMemes 单独返回热梗', () => {
  const { handle, repo, group, cleanup } = fixture();
  try {
    repo.insertMemory({
      groupId: group.id,
      layer: 'group',
      kind: 'fact',
      content: '群友都玩原神',
      importance: 5,
    });
    upsertMemes({
      handle,
      groups: [group],
      memes: [{ name: '班味', meaning: '上班疲惫感' }],
    });
    const ordinary = repo.listMemories(group.id, { limit: 10, excludeLayers: ['meme'] });
    assert.equal(ordinary.length, 1);
    assert.equal(ordinary[0].content, '群友都玩原神');
    const all = repo.listMemories(group.id, { limit: 10 });
    assert.equal(all.length, 2);
    assert.equal(repo.listMemes(group.id, 6).length, 1);
  } finally {
    cleanup();
  }
});

test('renderGroupMemory：热梗单独一段，且不挤占普通记忆', () => {
  const text = renderGroupMemory({
    group: { summary: '一个爱聊游戏的群' },
    memories: [{ content: '群友都玩原神', importance: 5 }],
    memes: [
      { content: '「班味」上班疲惫感', importance: 4 },
      { content: '「已读乱回」故意答非所问', importance: 4 },
    ],
    episodes: [],
    maxChars: 1400,
    maxMemes: 6,
  });
  assert.match(text, /热梗速查/);
  assert.match(text, /「班味」/);
  assert.match(text, /相关记忆：[\s\S]*群友都玩原神/);
  assert.ok(text.indexOf('热梗速查') < text.indexOf('相关记忆'));
});
