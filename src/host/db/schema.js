/**
 * 数据库 DDL（schema v3）与迁移。
 *
 * 设计目标：单文件 SQLite（WAL），四层记忆：
 *   L0 messages → L1 episodes → L2 members/groups → L3 entities/relations
 * 另有 memories 作为跨层可检索事实、session_map 作为 dsh 会话 → 群映射，
 * stickers 作为群里收集到的表情包（媒体文件在 <mediaDir>/stickers/ 下）。
 *
 * v1 → v2 仅新增 stickers 表（CREATE TABLE IF NOT EXISTS），无破坏性迁移。
 * v2 → v3 给 stickers 增加 deleted_at（手动删除留墓碑，避免历史回填把已删图收回来）。
 */

export const SCHEMA_VERSION = 3;

/** 初始化/迁移数据库。幂等：可在每次启动时调用。 */
export function migrate(db) {
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS groups (
      id            TEXT PRIMARY KEY,
      app_id        TEXT NOT NULL,
      scope         TEXT NOT NULL CHECK (scope IN ('group', 'c2c')),
      peer_id       TEXT NOT NULL,
      title         TEXT,
      summary       TEXT,
      style         TEXT,
      preferences   TEXT,
      conventions   TEXT,
      first_seen_at INTEGER NOT NULL,
      last_seen_at  INTEGER NOT NULL,
      message_count INTEGER NOT NULL DEFAULT 0,
      UNIQUE (app_id, scope, peer_id)
    );

    CREATE TABLE IF NOT EXISTS messages (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id      TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
      message_id    TEXT NOT NULL,
      sender_id     TEXT NOT NULL,
      sender_name   TEXT,
      ts            INTEGER NOT NULL,
      content       TEXT NOT NULL,
      was_mentioned INTEGER NOT NULL DEFAULT 0,
      media         TEXT,
      quote         TEXT,
      extracted     INTEGER NOT NULL DEFAULT 0,
      created_at    INTEGER NOT NULL,
      UNIQUE (group_id, message_id)
    );
    CREATE INDEX IF NOT EXISTS idx_messages_group_ts ON messages(group_id, ts);
    CREATE INDEX IF NOT EXISTS idx_messages_pending ON messages(group_id, extracted, id);
    CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages(group_id, sender_id);

    CREATE TABLE IF NOT EXISTS members (
      id              TEXT PRIMARY KEY,
      group_id        TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
      openid          TEXT NOT NULL,
      display_name    TEXT,
      aliases         TEXT,
      profile_summary TEXT,
      identity        TEXT,
      traits          TEXT,
      preferences     TEXT,
      confidence      REAL NOT NULL DEFAULT 0.5,
      message_count   INTEGER NOT NULL DEFAULT 0,
      first_seen_at   INTEGER NOT NULL,
      last_seen_at    INTEGER NOT NULL,
      UNIQUE (group_id, openid)
    );

    CREATE TABLE IF NOT EXISTS extraction_runs (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id        TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
      trigger         TEXT NOT NULL,
      from_message_id INTEGER,
      to_message_id   INTEGER,
      message_count   INTEGER NOT NULL DEFAULT 0,
      status          TEXT NOT NULL DEFAULT 'running',
      error           TEXT,
      model           TEXT,
      input_tokens    INTEGER,
      output_tokens   INTEGER,
      started_at      INTEGER NOT NULL,
      finished_at     INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_runs_group ON extraction_runs(group_id, started_at DESC);

    CREATE TABLE IF NOT EXISTS episodes (
      id            TEXT PRIMARY KEY,
      group_id      TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
      run_id        INTEGER REFERENCES extraction_runs(id) ON DELETE SET NULL,
      started_at    INTEGER NOT NULL,
      ended_at      INTEGER NOT NULL,
      message_count INTEGER NOT NULL,
      summary       TEXT NOT NULL,
      topics        TEXT,
      participants  TEXT,
      mood          TEXT,
      created_at    INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_episodes_group_time ON episodes(group_id, ended_at DESC);

    CREATE TABLE IF NOT EXISTS memories (
      id           TEXT PRIMARY KEY,
      group_id     TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
      layer        TEXT NOT NULL,
      kind         TEXT NOT NULL,
      subject_type TEXT,
      subject_id   TEXT,
      content      TEXT NOT NULL,
      importance   INTEGER NOT NULL DEFAULT 3,
      confidence   REAL NOT NULL DEFAULT 0.6,
      status       TEXT NOT NULL DEFAULT 'active',
      fingerprint  TEXT NOT NULL,
      evidence     TEXT,
      created_at   INTEGER NOT NULL,
      updated_at   INTEGER NOT NULL,
      UNIQUE (group_id, fingerprint)
    );
    CREATE INDEX IF NOT EXISTS idx_memories_group ON memories(group_id, status, importance DESC);
    CREATE INDEX IF NOT EXISTS idx_memories_subject ON memories(group_id, subject_type, subject_id);

    CREATE TABLE IF NOT EXISTS entities (
      id            TEXT PRIMARY KEY,
      group_id      TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
      type          TEXT NOT NULL,
      name          TEXT NOT NULL,
      ref_id        TEXT,
      attributes    TEXT,
      salience      REAL NOT NULL DEFAULT 0.5,
      first_seen_at INTEGER NOT NULL,
      last_seen_at  INTEGER NOT NULL,
      UNIQUE (group_id, type, name)
    );

    CREATE TABLE IF NOT EXISTS relations (
      id             TEXT PRIMARY KEY,
      group_id       TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
      src_id         TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
      dst_id         TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
      rel_type       TEXT NOT NULL,
      weight         REAL NOT NULL DEFAULT 0.5,
      evidence_count INTEGER NOT NULL DEFAULT 1,
      evidence       TEXT,
      first_seen_at  INTEGER NOT NULL,
      last_seen_at   INTEGER NOT NULL,
      UNIQUE (group_id, src_id, dst_id, rel_type)
    );
    CREATE INDEX IF NOT EXISTS idx_relations_src ON relations(group_id, src_id);
    CREATE INDEX IF NOT EXISTS idx_relations_dst ON relations(group_id, dst_id);

    CREATE TABLE IF NOT EXISTS session_map (
      session_id  TEXT PRIMARY KEY,
      group_id    TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
      session_key TEXT,
      updated_at  INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS group_state (
      group_id              TEXT PRIMARY KEY REFERENCES groups(id) ON DELETE CASCADE,
      last_extracted_msg_id INTEGER NOT NULL DEFAULT 0,
      pending_since         INTEGER,
      last_extract_at       INTEGER,
      next_extract_at       INTEGER,
      fail_count            INTEGER NOT NULL DEFAULT 0,
      compacted_tokens      INTEGER NOT NULL DEFAULT 0,
      last_compact_at       INTEGER,
      runs_today            INTEGER NOT NULL DEFAULT 0,
      runs_day              TEXT
    );

    -- v2：群表情包（文件内容按 sha1 去重；path 相对 mediaDir）
    CREATE TABLE IF NOT EXISTS stickers (
      id                TEXT PRIMARY KEY,
      group_id          TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
      sha1              TEXT NOT NULL,
      path              TEXT NOT NULL,
      content_type      TEXT,
      bytes             INTEGER,
      width             INTEGER,
      height            INTEGER,
      source_message_id INTEGER,
      sender_id         TEXT,
      context           TEXT,
      tags              TEXT,
      usage_count       INTEGER NOT NULL DEFAULT 0,
      last_used_at      INTEGER,
      created_at        INTEGER NOT NULL,
      deleted_at        INTEGER,
      UNIQUE (group_id, sha1)
    );
    CREATE INDEX IF NOT EXISTS idx_stickers_group ON stickers(group_id, usage_count, last_used_at);
  `);

  // v2 → v3：已有 stickers 表补 deleted_at（SQLite 没有 ADD COLUMN IF NOT EXISTS）。
  // 不论 meta 版本号如何都先看列，保证手工降级过版本号的旧库也能幂等升级。
  const stickerColumns = db.prepare('PRAGMA table_info(stickers)').all();
  if (!stickerColumns.some((column) => column.name === 'deleted_at')) {
    db.exec('ALTER TABLE stickers ADD COLUMN deleted_at INTEGER');
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_stickers_group_active
      ON stickers(group_id, deleted_at, usage_count, last_used_at);
  `);

  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get('schema_version');
  const current = row ? Number(row.value) : 0;
  if (current < SCHEMA_VERSION) {
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('schema_version', String(SCHEMA_VERSION));
  }
  return { from: current, to: SCHEMA_VERSION };
}
