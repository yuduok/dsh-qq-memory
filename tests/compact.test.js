import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/host/db/db.js';
import { createRepo } from '../src/host/db/repo.js';
import { resolveConfig } from '../src/host/config.js';
import { createCompactor } from '../src/host/compact.js';

const silent = { info() {}, warn() {}, error() {}, debug() {} };

function fixture(compaction = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'qqmem-compact-'));
  const db = openDatabase({ dbPath: join(dir, 'memory.db'), logger: silent });
  const repo = createRepo(db, { logger: silent });
  const config = resolveConfig({ dataDir: dir, compaction });
  const group = repo.upsertGroup({ appId: 'app1', scope: 'group', peerId: 'g-compact', ts: 1_000 });
  repo.bindSession({ sessionId: 'sess-1', groupId: group.id, sessionKey: 'qqbot:app1:group:g-compact' });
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

function makeHarness(options = {}) {
  const listeners = [];
  const measured = [];
  const state = {
    tokens: options.tokens ?? 10_000,
    meter: options.meter ?? true,
  };
  const agent = options.agent ?? {
    status: 'idle',
    session: { id: 'sess-1' },
    options: { provider: 'mock-provider', model: 'mock-model' },
    runMaintenance: async () => undefined,
  };
  const engine = {
    calls: [],
    fail: options.engineFail ?? null,
    async compactNow(context, signal) {
      this.calls.push({ context, signal });
      if (this.fail) throw this.fail;
      return { shadowedSeqs: [1, 2, 3], shadowedTokenCount: 1_234, compactionId: 'c1' };
    },
  };
  const services = {
    tokenMeter: state.meter
      ? {
        measure(session) {
          measured.push(session);
          return { totalTokens: state.tokens, baseline: { kind: 'estimated', tokens: state.tokens } };
        },
      }
      : undefined,
    compaction: options.noService ? undefined : engine,
  };
  const ctx = {
    get(name) {
      return services[name];
    },
    on(event, handler) {
      listeners.push({ event, handler });
      return () => {
        const index = listeners.findIndex((item) => item.handler === handler);
        if (index >= 0) listeners.splice(index, 1);
      };
    },
  };
  return { ctx, engine, state, measured, listeners, agent };
}

function sessionEvent(type, data = {}) {
  return { type, seq: 1, time: Date.now(), data };
}

test('compact：assistant/message 不累加、不触发压缩', async () => {
  const { repo, config, group, cleanup } = fixture();
  const harness = makeHarness();
  let clock = 10_000;
  const compactor = createCompactor({
    ctx: harness.ctx,
    repo,
    config,
    logger: silent,
    now: () => clock,
    getAgent: () => harness.agent,
  });
  try {
    const outcome = await compactor.handleEvent(
      { id: 'sess-1' },
      sessionEvent('assistant/message', { message: { usage: { inputTokens: 50_000 } }, usage: { inputTokens: 50_000 } }),
    );
    assert.deepEqual(outcome, { ok: false, reason: 'ignored' });
    assert.equal(harness.engine.calls.length, 0);
    assert.equal(repo.getState(group.id).compactedTokens, 0);
    assert.equal(harness.measured.length, 0);
  } finally {
    compactor.dispose();
    cleanup();
  }
});

test('compact：token 低于阈值不压缩', async () => {
  const { repo, config, cleanup } = fixture({ compactTokens: 60_000 });
  const harness = makeHarness({ tokens: 59_999 });
  let clock = 10_000;
  const compactor = createCompactor({
    ctx: harness.ctx,
    repo,
    config,
    logger: silent,
    now: () => clock,
    getAgent: () => harness.agent,
  });
  try {
    const outcome = await compactor.handleEvent({ id: 'sess-1' }, sessionEvent('turn/end', { turn: 1 }));
    assert.equal(outcome.ok, false);
    assert.equal(outcome.reason, 'below-threshold');
    assert.equal(harness.engine.calls.length, 0);
  } finally {
    compactor.dispose();
    cleanup();
  }
});

test('compact：达阈值 + idle → 调 compactNow 并记录 lastCompactAt', async () => {
  const { repo, config, group, cleanup } = fixture({ compactTokens: 60_000, minIntervalMinutes: 30 });
  const harness = makeHarness({ tokens: 80_000 });
  let clock = 10_000;
  const compactor = createCompactor({
    ctx: harness.ctx,
    repo,
    config,
    logger: silent,
    now: () => clock,
    getAgent: () => harness.agent,
  });
  try {
    const outcome = await compactor.handleEvent({ id: 'sess-1' }, sessionEvent('turn/end', { turn: 1 }));
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    assert.equal(outcome.reason, 'compacted');
    assert.equal(outcome.shadowed, 3);
    assert.equal(outcome.tokens, 1_234);

    assert.equal(harness.engine.calls.length, 1);
    const call = harness.engine.calls[0];
    assert.equal(call.context.session, harness.agent.session);
    assert.deepEqual(call.context.options, { provider: 'mock-provider', model: 'mock-model' });
    assert.equal(typeof call.context.runMaintenance, 'function');
    assert.ok(call.signal instanceof AbortSignal);

    const state = repo.getState(group.id);
    assert.equal(state.lastCompactAt, 10_000);
    assert.equal(state.compactedTokens, 0);
  } finally {
    compactor.dispose();
    cleanup();
  }
});

test('compact：agent 非 idle、无 agent、无 tokenMeter、非 QQ 会话都静默跳过', async () => {
  const { repo, config, cleanup } = fixture();
  const cases = [
    { label: 'busy', harness: makeHarness({ tokens: 80_000, agent: { status: 'running', session: { id: 'sess-1' }, options: {}, runMaintenance: async () => {} } }), reason: 'busy' },
    { label: 'no-agent', harness: makeHarness({ tokens: 80_000 }), reason: 'no-agent', getAgent: () => null },
    { label: 'no-meter', harness: makeHarness({ tokens: 80_000, meter: false }), reason: 'no-meter' },
  ];
  try {
    for (const item of cases) {
      let clock = 10_000;
      const compactor = createCompactor({
        ctx: item.harness.ctx,
        repo,
        config,
        logger: silent,
        now: () => clock,
        getAgent: item.getAgent ?? (() => item.harness.agent),
      });
      const outcome = await compactor.handleEvent({ id: 'sess-1' }, sessionEvent('turn/end', { turn: 1 }));
      assert.equal(outcome.reason, item.reason, item.label);
      assert.equal(item.harness.engine.calls.length, 0, item.label);
      compactor.dispose();
    }

    // 非 QQ 会话：session_map 里没有
    const harness = makeHarness({ tokens: 80_000 });
    const compactor = createCompactor({ ctx: harness.ctx, repo, config, logger: silent, now: () => 10_000, getAgent: () => harness.agent });
    const outcome = await compactor.handleEvent({ id: 'plain-dsh-session' }, sessionEvent('turn/end', {}));
    assert.equal(outcome.reason, 'not-qq');
    assert.equal(harness.engine.calls.length, 0);
    compactor.dispose();
  } finally {
    cleanup();
  }
});

test('compact：最小间隔内不重复压缩', async () => {
  const { repo, config, cleanup } = fixture({ compactTokens: 60_000, minIntervalMinutes: 30 });
  const harness = makeHarness({ tokens: 80_000 });
  let clock = 10_000;
  const compactor = createCompactor({
    ctx: harness.ctx,
    repo,
    config,
    logger: silent,
    now: () => clock,
    getAgent: () => harness.agent,
  });
  try {
    assert.equal((await compactor.handleEvent({ id: 'sess-1' }, sessionEvent('turn/end', {}))).ok, true);
    assert.equal(harness.engine.calls.length, 1);

    clock += 29 * 60_000; // 未满 30 分钟
    const again = await compactor.handleEvent({ id: 'sess-1' }, sessionEvent('turn/end', {}));
    assert.equal(again.reason, 'interval');
    assert.equal(harness.engine.calls.length, 1);

    clock += 61_000; // 满 30 分钟后
    const afterInterval = await compactor.handleEvent({ id: 'sess-1' }, sessionEvent('turn/end', {}));
    assert.equal(afterInterval.ok, true);
    assert.equal(harness.engine.calls.length, 2);
  } finally {
    compactor.dispose();
    cleanup();
  }
});

test('compact：失败冷却后再试；summary 视为无需压缩', async () => {
  const { repo, config, cleanup } = fixture({ compactTokens: 60_000, minIntervalMinutes: 30 });
  const harness = makeHarness({ tokens: 80_000 });
  harness.engine.fail = Object.assign(new Error('历史发生变化'), { code: 'changed' });
  let clock = 10_000;
  const warns = [];
  const logger = { info() {}, warn: (message) => warns.push(message), error() {}, debug() {} };
  const compactor = createCompactor({
    ctx: harness.ctx,
    repo,
    config,
    logger,
    now: () => clock,
    getAgent: () => harness.agent,
    failureCooldownMs: 5 * 60_000,
  });
  try {
    const failed = await compactor.handleEvent({ id: 'sess-1' }, sessionEvent('turn/end', {}));
    assert.equal(failed.ok, false);
    assert.equal(failed.reason, 'failed');
    assert.equal(failed.code, 'changed');
    assert.equal(harness.engine.calls.length, 1);
    assert.equal(compactor.cooldownCount, 1);

    clock += 60_000;
    const cooled = await compactor.handleEvent({ id: 'sess-1' }, sessionEvent('turn/end', {}));
    assert.equal(cooled.reason, 'cooldown');
    assert.equal(harness.engine.calls.length, 1);

    // 冷却结束后重试成功
    clock += 5 * 60_000;
    harness.engine.fail = null;
    const recovered = await compactor.handleEvent({ id: 'sess-1' }, sessionEvent('turn/end', {}));
    assert.equal(recovered.ok, true);
    assert.equal(harness.engine.calls.length, 2);
    assert.equal(compactor.cooldownCount, 0);

    // summary：历史不足以压缩 → 正常结果，记录时间且不冷却
    clock += 31 * 60_000;
    harness.engine.fail = Object.assign(new Error('摘要没有更小'), { code: 'summary' });
    const summary = await compactor.handleEvent({ id: 'sess-1' }, sessionEvent('turn/end', {}));
    assert.equal(summary.ok, true);
    assert.equal(summary.reason, 'nothing-to-compact');
    assert.equal(compactor.cooldownCount, 0);
    assert.ok(warns.length >= 0);
  } finally {
    compactor.dispose();
    cleanup();
  }
});

test('compact：无压缩服务时降级 + 冷却，不抛出', async () => {
  const { repo, config, cleanup } = fixture();
  const harness = makeHarness({ tokens: 80_000, noService: true });
  let clock = 10_000;
  const compactor = createCompactor({ ctx: harness.ctx, repo, config, logger: silent, now: () => clock, getAgent: () => harness.agent });
  try {
    const outcome = await compactor.handleEvent({ id: 'sess-1' }, sessionEvent('turn/end', {}));
    assert.equal(outcome.ok, false);
    assert.equal(outcome.reason, 'unavailable');
    assert.equal(compactor.cooldownCount, 1);

    clock += 1_000;
    const again = await compactor.handleEvent({ id: 'sess-1' }, sessionEvent('turn/end', {}));
    assert.equal(again.reason, 'cooldown');
  } finally {
    compactor.dispose();
    cleanup();
  }
});

test('compact：注册 session/event 监听器，dispose 注销', async () => {
  const { repo, config, cleanup } = fixture();
  const harness = makeHarness({ tokens: 80_000 });
  let clock = 10_000;
  const compactor = createCompactor({ ctx: harness.ctx, repo, config, logger: silent, now: () => clock, getAgent: () => harness.agent });
  try {
    const listener = harness.listeners.find((item) => item.event === 'session/event');
    assert.ok(listener);
    listener.handler({ id: 'sess-1' }, sessionEvent('turn/end', {}));
    // 事件回调是 fire-and-forget，等一个微任务/宏任务周期
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(harness.engine.calls.length, 1);

    compactor.dispose();
    assert.equal(harness.listeners.length, 0);
    const afterDispose = await compactor.handleEvent({ id: 'sess-1' }, sessionEvent('turn/end', {}));
    assert.equal(afterDispose.reason, 'disposed');
  } finally {
    cleanup();
  }
});
