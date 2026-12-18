import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  INTENT_DEFAULTS,
  detectEvaluationIntent,
  scanMessagesForIntent,
} from '../src/host/extract/intent.js';

test('intent：默认配置形状（启用 / 2 分钟冷却 / 无自定义关键词）', () => {
  assert.deepEqual(INTENT_DEFAULTS, { enabled: true, cooldownMs: 120_000, keywords: [] });
});

test('intent：显式评价/看法/总结请求命中', () => {
  const cases = [
    '锐评一下',
    '锐评一下为什么贵阳会这样',
    '评价下 blg 阵容',
    '如何评价这波操作',
    '你怎么看这个版本',
    '说说你对大家的看法',
    '总结一下最近群里聊的',
    '复盘一下今天的节奏',
    '给点意见呗',
  ];
  for (const text of cases) {
    assert.equal(detectEvaluationIntent(text).intent, true, `应命中：${text}`);
  }
});

test('intent：群聊近况/群本身评价命中', () => {
  const cases = [
    '群里最近在聊什么',
    '大家最近聊啥呢',
    '咱们群氛围怎么样',
    '这个群怎么样',
    '最近群里都在讨论啥',
    '群友这一百多条消息都串了什么',
  ];
  for (const text of cases) {
    assert.equal(detectEvaluationIntent(text).intent, true, `应命中：${text}`);
  }
});

test('intent：对上述话题（游戏/动漫/科技/投资）问看法命中（隐式）', () => {
  const cases = [
    '这版本怎么样',
    '原神这波值不值得抽',
    '这手机推荐吗',
    'A股还能入吗',
    '新显卡行不行',
    '你觉得这游戏怎么样',
    '你觉得这个音响好看吗',
    '说说看这波你怎么想的',
  ];
  for (const text of cases) {
    assert.equal(detectEvaluationIntent(text).intent, true, `应命中：${text}`);
  }
});

test('intent：普通闲聊/陈述不命中（控制误触发）', () => {
  const cases = [
    '今晚八点原神开黑',
    '我去，你总结的很好',
    '这版本削得有点狠',
    '哈哈哈笑死',
    '在吗',
    '吃了吗',
    '那明天见',
    '上课怎么看',
    '这怎么看都不像啊',
  ];
  for (const text of cases) {
    assert.equal(detectEvaluationIntent(text).intent, false, `不应命中：${text}`);
  }
});

test('intent：空文本、纯斜杠命令、非字符串不命中', () => {
  assert.equal(detectEvaluationIntent('').intent, false);
  assert.equal(detectEvaluationIntent('   ').intent, false);
  assert.equal(detectEvaluationIntent('/new').intent, false);
  assert.equal(detectEvaluationIntent(null).intent, false);
  assert.equal(detectEvaluationIntent(undefined).intent, false);
  assert.equal(detectEvaluationIntent(123).intent, false);
});

test('intent：自定义关键词子串命中（不区分大小写），可绕过内置规则', () => {
  const result = detectEvaluationIntent('帮我盘一下这个角色', { keywords: ['盘一下'] });
  assert.equal(result.intent, true);
  assert.equal(result.reason, 'keyword:盘一下');
  assert.equal(detectEvaluationIntent('帮我盘一下这个角色').intent, false);
  // 自定义关键词大小写不敏感
  assert.equal(detectEvaluationIntent('RATE 一下', { keywords: ['rate'] }).intent, true);
});

test('intent：scanMessagesForIntent 只命中一条也返回命中的样例', () => {
  const result = scanMessagesForIntent([
    { content: '今天吃啥' },
    { content: '评价下 blg 阵容' },
    { content: '在吗' },
  ]);
  assert.equal(result.intent, true);
  assert.equal(result.reason, 'eval');
  assert.match(result.sample, /评价下/);
  assert.equal(scanMessagesForIntent([]).intent, false);
  assert.equal(scanMessagesForIntent(null).intent, false);
});
