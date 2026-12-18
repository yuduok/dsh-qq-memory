/** SQLite 连接管理：打开数据库、迁移、事务、关闭。 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { migrate } from './schema.js';

/**
 * 打开记忆数据库。
 * @param {{dbPath: string, logger?: {info?:Function,warn?:Function,error?:Function,debug?:Function}}} opts
 */
export function openDatabase(opts) {
  const { dbPath, logger = console } = opts ?? {};
  if (typeof dbPath !== 'string' || dbPath.length === 0) {
    throw new Error('qq-memory: dbPath 不能为空');
  }
  mkdirSync(dirname(dbPath), { recursive: true });
  const raw = new DatabaseSync(dbPath);
  const migration = migrate(raw);
  if (migration.from !== migration.to) {
    logger.info?.(`[qq-memory] 数据库 schema 迁移：${migration.from} → ${migration.to}（${dbPath}）`);
  }

  let txDepth = 0;
  const handle = {
    raw,
    dbPath,
    /**
     * 事务包装：支持嵌套调用（内层直接执行，外层失败整体回滚）。
     * 同步函数，符合 DatabaseSync 的使用方式。
     */
    transaction(fn) {
      const outermost = txDepth === 0;
      if (outermost) raw.exec('BEGIN IMMEDIATE');
      txDepth += 1;
      try {
        const result = fn();
        txDepth -= 1;
        if (outermost) raw.exec('COMMIT');
        return result;
      } catch (err) {
        txDepth -= 1;
        if (outermost) {
          try {
            raw.exec('ROLLBACK');
          } catch (rollbackErr) {
            logger.error?.(`[qq-memory] 回滚失败：${rollbackErr instanceof Error ? rollbackErr.message : rollbackErr}`);
          }
        }
        throw err;
      }
    },
    /** 数据库体积与页数（用于 UI 状态展示）。 */
    stats() {
      const page = raw.prepare('PRAGMA page_count').get();
      const size = raw.prepare('PRAGMA page_size').get();
      const pages = Number(page?.page_count ?? 0);
      const pageSize = Number(size?.page_size ?? 0);
      return { bytes: pages * pageSize, pages, pageSize };
    },
    close() {
      try {
        raw.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      } catch {
        /* 忽略 checkpoint 失败 */
      }
      try {
        raw.close();
      } catch {
        /* 已关闭 */
      }
    },
  };
  return handle;
}
