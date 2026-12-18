/**
 * 记忆可视化 HTTP 路由（host 半）。
 *
 * 设计：docs/memory-design.md §8。所有路由挂在 `/qq-memory/api/*`，供 client 半
 * 同源 fetch 读取；只读查询 + 两个动作（手动提炼 / 群改名）。
 *
 * 安全与健壮性约定（模式照抄官方 @tencent-connect/dsh-qqbot dist/setup/bind-routes.js）：
 * - 最小 CSRF：带 Origin 的请求必须与 Host 同源；无 Origin（同源 fetch / Desktop IPC 桥）放行；
 * - 所有响应 JSON + `cache-control: no-store`；
 * - POST body 上限 64KB，非法 JSON / 非对象 → 400，超限 → 413；
 * - 每个 handler 外层 try/catch，异常统一 500 JSON（细节只进日志，debug 模式才回显）；
 * - 参数校验：groupId 必填且限长，query 限长，limit 裁剪到 1..200。
 *
 * 依赖注入（便于单测）：createHttpRoutes({ ctx, repo, logger, extractor, config })。
 * 返回注销函数（随插件 fiber 生命周期释放全部路由）。
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { extname } from 'node:path';
import { PATHS } from '../shared/protocol.js';
import { contentTypeForExtension, safeStickerAbsolutePath } from './sticker.js';

/** POST 请求体上限（64KB）：本接口只有少量短参数。 */
const MAX_BODY_BYTES = 64 * 1024;
/** groupId / entityId 等 id 的长度上限。 */
const MAX_ID_CHARS = 128;
/** 搜索词长度上限（字符）。 */
const MAX_QUERY_CHARS = 200;
/** 群名长度上限（与 repo.setGroupTitle 的 200 对齐）。 */
const MAX_TITLE_CHARS = 200;
/** 列表 limit 的硬边界（所有 read 接口统一裁剪）。 */
const MIN_LIMIT = 1;
const MAX_LIMIT = 200;
/** status 汇总的群数量上限，避免 UI 被超大库拖慢。 */
const MAX_STATUS_GROUPS = 200;
/** 表情包图片缓存时长（私有缓存，前端缩略图复用）。 */
const STICKER_CACHE_SECONDS = 24 * 3600;

/** 带 HTTP 状态码的内部错误：handler 内可直接 throw，统一转 JSON。 */
class HttpError extends Error {
  /**
   * @param {number} status HTTP 状态码
   * @param {string} message 面向客户端的错误文案（不含敏感细节）
   */
  constructor(status, message) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

/** 同源校验（照抄官方插件：带 Origin 必须与 Host 同源，无 Origin 放行）。 */
function trusted(req) {
  const origin = req.headers?.origin;
  if (origin === undefined) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

/** 统一 JSON 响应：所有响应都带 no-store。 */
function sendJson(res, status, body) {
  if (res.headersSent === true || res.writableEnded === true) return;
  const payload = JSON.stringify(body);
  try {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
  } catch {
    /* 响应已被其他分支接管：忽略 */
    return;
  }
  try {
    res.end(payload);
  } catch {
    /* 客户端提前断开：忽略 */
  }
}

/** 错误响应（保持 { ok:false, error } 形状）。 */
function sendError(res, status, error, extra = null) {
  sendJson(res, status, extra === null ? { ok: false, error } : { ok: false, error, ...extra });
}

/**
 * 二进制响应（表情包图片）：带 ETag / 私有缓存；支持 304 与 HEAD。
 * @param {object} res
 * @param {number} status
 * @param {{etag: string, contentType: string, body?: Buffer|null, head?: boolean}} opts
 */
function sendBinary(res, status, { etag, contentType, body = null, head = false }) {
  if (res.headersSent === true || res.writableEnded === true) return;
  const headers = { 'cache-control': `private, max-age=${STICKER_CACHE_SECONDS}`, etag };
  if (status !== 304) headers['content-type'] = contentType;
  try {
    res.writeHead(status, headers);
  } catch {
    return;
  }
  try {
    res.end(head || status === 304 || body === null ? undefined : body);
  } catch {
    /* 客户端提前断开：忽略 */
  }
}

/** 丢弃请求体（405/403 提前返回时避免连接挂起）。 */
function drain(req) {
  try {
    req.resume?.();
  } catch {
    /* 忽略 */
  }
}

/** 读取并解析 JSON 请求体，带大小上限与对象校验。 */
async function readJsonBody(req) {
  if (req.body !== undefined && req.body !== null) {
    // 部分测试/宿主桥接会预先给出解析后的 body
    if (typeof req.body !== 'object' || Array.isArray(req.body)) {
      throw new HttpError(400, '请求体必须是 JSON 对象');
    }
    return req.body;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'request body too large');
    chunks.push(buffer);
  }
  if (size === 0) throw new HttpError(400, 'empty request body');
  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (err) {
    throw new HttpError(400, `invalid JSON body: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, '请求体必须是 JSON 对象');
  }
  return parsed;
}

function clampInt(value, min, max) {
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/** 解析 GET 查询串（缺失 / 非法 URL 时返回空参数）。 */
function parseUrl(req) {
  try {
    return new URL(req.url ?? '/', 'http://localhost');
  } catch {
    return new URL('/', 'http://localhost');
  }
}

/** 必填 id 参数（query 或 body 共用）。 */
function requireId(value, name) {
  if (typeof value !== 'string') throw new HttpError(400, `${name} 必填`);
  const text = value.trim();
  if (text.length === 0) throw new HttpError(400, `${name} 必填`);
  if (text.length > MAX_ID_CHARS) throw new HttpError(400, `${name} 过长`);
  return text;
}

/** limit 参数：缺省用 fallback；非数字 400；越界裁剪到 1..200。 */
function parseLimit(url, fallback) {
  const raw = url.searchParams.get('limit');
  if (raw === null || raw === '') return clampInt(fallback, MIN_LIMIT, MAX_LIMIT);
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new HttpError(400, 'limit 必须是数字');
  return clampInt(value, MIN_LIMIT, MAX_LIMIT);
}

/** 搜索词：可选；给了就必须是限长的字符串。 */
function parseQuery(url) {
  const raw = url.searchParams.get('query');
  if (raw === null) return '';
  const text = raw.trim();
  if (text.length > MAX_QUERY_CHARS) throw new HttpError(400, `query 超过 ${MAX_QUERY_CHARS} 字符`);
  return text;
}

function isGetLike(req) {
  return req.method === 'GET' || req.method === 'HEAD';
}

function methodNotAllowed(req, res, allow) {
  drain(req);
  try {
    res.setHeader?.('allow', allow);
  } catch {
    /* 测试 mock 可能没有 setHeader */
  }
  sendError(res, 405, 'method not allowed');
}

/**
 * 创建并注册记忆可视化路由。
 *
 * @param {object} deps
 * @param {object} deps.ctx 插件上下文（使用 ctx.webServer）
 * @param {object} deps.repo createRepo 返回的仓储
 * @param {object} [deps.logger] 日志器
 * @param {object|null} [deps.extractor] createExtractor 返回的提炼器（提供 runNow）
 * @param {object|null} [deps.stickerTagger] 按需表情包打标器（提供 tag(groupId, stickerId)）
 * @param {object} [deps.config] resolveConfig 结果（用于 graph 节点上限 / debug）
 * @returns {() => void} 注销函数
 */
export function createHttpRoutes({ ctx, repo, logger = console, extractor = null, stickerTagger = null, config = {} } = {}) {
  const webServer = ctx?.webServer;
  const disposers = [];
  if (webServer === undefined || typeof webServer.register !== 'function' || repo === undefined) {
    logger?.warn?.('[qq-memory] webServer 或 repo 不可用，跳过可视化路由注册');
    return () => {};
  }

  /** 注册一条 exact 路由，返回的 disposer 收集起来统一释放。 */
  const register = (path, handler) => {
    try {
      const dispose = webServer.register({ kind: 'exact', path, handler });
      if (typeof dispose === 'function') disposers.push(dispose);
    } catch (err) {
      // 路由冲突是组合期错误：记录后继续，不阻断其他路由
      logger?.warn?.(`[qq-memory] 路由注册失败 ${path}：${err instanceof Error ? err.message : err}`);
    }
  };

  /** handler 包装：同步/异步异常统一 500 JSON，避免异常逃逸到 webServer。 */
  const wrap = (name, handler) => (req, res) => Promise.resolve()
    .then(() => handler(req, res))
    .catch((err) => {
        const status = err instanceof HttpError ? err.status : 500;
        const message = err instanceof HttpError ? err.message : 'internal error';
        if (!(err instanceof HttpError)) {
          logger?.error?.(`[qq-memory] ${name} 处理失败：${err instanceof Error ? err.stack ?? err.message : err}`);
        }
        if (res.headersSent === true) {
          try {
            res.end();
          } catch {
            /* 忽略 */
          }
          return;
        }
        const extra = status === 500 && config?.debug === true
          ? { detail: err instanceof Error ? err.message : String(err) }
          : null;
        sendError(res, status, message, extra);
      });

  const requireGroup = (groupId) => {
    const group = repo.getGroup(groupId);
    if (group === null || group === undefined) throw new HttpError(404, 'group not found');
    return group;
  };

  /** 群摘要 + 提炼状态（待提炼条数 / 最近提炼时间 / 最近错误）。 */
  const groupSummary = (group) => {
    const summary = {
      id: group.id,
      title: group.title ?? null,
      scope: group.scope,
      messageCount: group.messageCount,
      lastSeenAt: group.lastSeenAt,
      pending: 0,
      pendingOldestTs: null,
      lastExtractAt: null,
      nextExtractAt: null,
      failCount: 0,
      lastRun: null,
    };
    try {
      const state = repo.getState(group.id);
      const pending = repo.pendingStats(group.id);
      summary.pending = Number(pending?.count ?? 0);
      summary.pendingOldestTs = pending?.oldestTs ?? null;
      if (state !== null && state !== undefined) {
        summary.lastExtractAt = state.lastExtractAt ?? null;
        summary.nextExtractAt = state.nextExtractAt ?? null;
        summary.failCount = Number(state.failCount ?? 0);
      }
      summary.lastRun = lastRunFor(group.id);
    } catch (err) {
      logger?.warn?.(`[qq-memory] 群状态汇总失败（${group.id}）：${err instanceof Error ? err.message : err}`);
    }
    return summary;
  };

  /** 最近一次提炼运行的终态（用于 UI 错误徽标）。 */
  const lastRunFor = (groupId) => {
    try {
      const rows = repo.rawQuery?.(
        'SELECT status, error, finished_at FROM extraction_runs WHERE group_id = ? ORDER BY id DESC LIMIT 1',
        groupId,
      );
      const row = Array.isArray(rows) ? rows[0] : undefined;
      if (row === undefined) return null;
      return {
        status: row.status ?? null,
        error: row.error ?? null,
        finishedAt: row.finished_at ?? null,
      };
    } catch {
      return null;
    }
  };

  const statsSafe = () => {
    try {
      return repo.stats();
    } catch (err) {
      logger?.warn?.(`[qq-memory] 统计失败：${err instanceof Error ? err.message : err}`);
      return null;
    }
  };

  const extractorReady = () => extractor !== null && typeof extractor?.runNow === 'function';
  const stickerTaggerReady = () => stickerTagger !== null && typeof stickerTagger?.tag === 'function';

  /** extractor.runNow 的 reason → HTTP 语义（沿用 §8 的只读查询 + 两个动作）。 */
  const EXTRACT_REASON = {
    'invalid-group': [400, 'groupId 非法'],
    'unknown-group': [404, 'group not found'],
    busy: [409, '已有提炼任务在进行中'],
    empty: [409, '没有需要提炼的新消息'],
    disabled: [503, '提炼未启用'],
    'model-unavailable': [503, '提炼模型不可用'],
    disposed: [503, '提炼服务已卸载'],
    error: [502, '提炼失败（详见运行记录）'],
  };

  // ────────────────────────── GET /status ──────────────────────────

  register(PATHS.status, wrap('status', async (req, res) => {
    if (!trusted(req)) {
      drain(req);
      sendError(res, 403, 'forbidden');
      return;
    }
    if (!isGetLike(req)) {
      methodNotAllowed(req, res, 'GET, HEAD');
      return;
    }
    const groups = repo.listGroups().slice(0, MAX_STATUS_GROUPS).map(groupSummary);
    const pending = groups.reduce((sum, group) => sum + (Number(group.pending) || 0), 0);
    sendJson(res, 200, {
      ok: true,
      generatedAt: Date.now(),
      extractor: { enabled: extractorReady() && config?.extraction?.enabled !== false },
      totals: { groups: groups.length, pending },
      stats: statsSafe(),
      groups,
    });
  }));

  // ────────────────────────── GET /groups ──────────────────────────

  register(PATHS.groups, wrap('groups', async (req, res) => {
    if (!trusted(req)) {
      drain(req);
      sendError(res, 403, 'forbidden');
      return;
    }
    if (!isGetLike(req)) {
      methodNotAllowed(req, res, 'GET, HEAD');
      return;
    }
    const groups = repo.listGroups().slice(0, MAX_STATUS_GROUPS).map(groupSummary);
    sendJson(res, 200, { ok: true, groups });
  }));

  // ────────────────────────── GET /graph ──────────────────────────

  register(PATHS.graph, wrap('graph', async (req, res) => {
    if (!trusted(req)) {
      drain(req);
      sendError(res, 403, 'forbidden');
      return;
    }
    if (!isGetLike(req)) {
      methodNotAllowed(req, res, 'GET, HEAD');
      return;
    }
    const url = parseUrl(req);
    const groupId = requireId(url.searchParams.get('groupId'), 'groupId');
    requireGroup(groupId);
    const defaultNodes = Number(config?.ui?.graphMaxNodes) > 0 ? Number(config.ui.graphMaxNodes) : 120;
    const maxNodes = parseLimit(url, defaultNodes);
    const snapshot = repo.graph(groupId, { maxNodes });
    const nodes = Array.isArray(snapshot?.nodes) ? snapshot.nodes : [];
    const edges = Array.isArray(snapshot?.edges) ? snapshot.edges : [];
    sendJson(res, 200, {
      ok: true,
      groupId,
      nodes,
      edges,
      nodeCount: nodes.length,
      edgeCount: edges.length,
    });
  }));

  // ────────────────────────── GET /members ──────────────────────────

  register(PATHS.members, wrap('members', async (req, res) => {
    if (!trusted(req)) {
      drain(req);
      sendError(res, 403, 'forbidden');
      return;
    }
    if (!isGetLike(req)) {
      methodNotAllowed(req, res, 'GET, HEAD');
      return;
    }
    const url = parseUrl(req);
    const groupId = requireId(url.searchParams.get('groupId'), 'groupId');
    requireGroup(groupId);
    const limit = parseLimit(url, 100);
    const members = repo.listMembers(groupId, limit);
    sendJson(res, 200, { ok: true, groupId, members, count: members.length });
  }));

  // ────────────────────────── GET /memories ──────────────────────────

  register(PATHS.memories, wrap('memories', async (req, res) => {
    if (!trusted(req)) {
      drain(req);
      sendError(res, 403, 'forbidden');
      return;
    }
    if (!isGetLike(req)) {
      methodNotAllowed(req, res, 'GET, HEAD');
      return;
    }
    const url = parseUrl(req);
    const groupId = requireId(url.searchParams.get('groupId'), 'groupId');
    requireGroup(groupId);
    const query = parseQuery(url);
    const limit = parseLimit(url, query.length > 0 ? 20 : 50);
    let minImportance = 1;
    const rawImportance = url.searchParams.get('minImportance');
    if (rawImportance !== null && rawImportance !== '') {
      const value = Number(rawImportance);
      if (!Number.isFinite(value)) throw new HttpError(400, 'minImportance 必须是数字');
      minImportance = clampInt(value, 1, 5);
    }
    const items = query.length > 0
      ? repo.searchMemories(groupId, query, limit)
      : repo.listMemories(groupId, { limit, minImportance });
    sendJson(res, 200, {
      ok: true,
      groupId,
      query: query.length > 0 ? query : null,
      items,
      count: items.length,
    });
  }));

  // ────────────────────────── GET /timeline ──────────────────────────

  register(PATHS.timeline, wrap('timeline', async (req, res) => {
    if (!trusted(req)) {
      drain(req);
      sendError(res, 403, 'forbidden');
      return;
    }
    if (!isGetLike(req)) {
      methodNotAllowed(req, res, 'GET, HEAD');
      return;
    }
    const url = parseUrl(req);
    const groupId = requireId(url.searchParams.get('groupId'), 'groupId');
    requireGroup(groupId);
    const limit = parseLimit(url, 30);
    const episodes = repo.listEpisodes(groupId, limit);
    sendJson(res, 200, { ok: true, groupId, episodes, count: episodes.length });
  }));

  // ────────────────────────── GET /entity ──────────────────────────

  register(PATHS.entity, wrap('entity', async (req, res) => {
    if (!trusted(req)) {
      drain(req);
      sendError(res, 403, 'forbidden');
      return;
    }
    if (!isGetLike(req)) {
      methodNotAllowed(req, res, 'GET, HEAD');
      return;
    }
    const url = parseUrl(req);
    const groupId = requireId(url.searchParams.get('groupId'), 'groupId');
    const entityId = requireId(url.searchParams.get('entityId'), 'entityId');
    requireGroup(groupId);
    const entity = repo.getEntity(groupId, entityId);
    if (entity === null || entity === undefined) throw new HttpError(404, 'entity not found');
    let depth = 1;
    const rawDepth = url.searchParams.get('depth');
    if (rawDepth !== null && rawDepth !== '') {
      const value = Number(rawDepth);
      if (!Number.isFinite(value)) throw new HttpError(400, 'depth 必须是数字');
      depth = clampInt(value, 1, 2);
    }
    const neighbors = repo.entityNeighbors(groupId, entityId, depth);
    sendJson(res, 200, {
      ok: true,
      groupId,
      root: neighbors?.root ?? entityId,
      nodes: Array.isArray(neighbors?.nodes) ? neighbors.nodes : [],
      edges: Array.isArray(neighbors?.edges) ? neighbors.edges : [],
    });
  }));

  // ────────────────────────── 表情包列表 ──────────────────────────

  register(PATHS.stickers, wrap('stickers', async (req, res) => {
    if (!trusted(req)) {
      drain(req);
      sendError(res, 403, 'forbidden');
      return;
    }
    if (!isGetLike(req)) {
      methodNotAllowed(req, res, 'GET, HEAD');
      return;
    }
    const url = parseUrl(req);
    const groupId = requireId(url.searchParams.get('groupId'), 'groupId');
    const group = requireGroup(groupId);
    const limit = parseLimit(url, 60);
    let items = [];
    let total = 0;
    try {
      items = repo.listStickers(groupId, { limit });
      total = repo.countStickers(groupId);
    } catch (err) {
      logger?.warn?.(`[qq-memory] 表情包列表读取失败：${err instanceof Error ? err.message : err}`);
      throw new HttpError(500, 'sticker list unavailable');
    }
    sendJson(res, 200, {
      ok: true,
      group: { id: group.id, title: group.title ?? null },
      total,
      items: items.map((sticker) => ({
        id: sticker.id,
        tags: Array.isArray(sticker.tags) ? sticker.tags : [],
        context: sticker.context ?? null,
        usageCount: Number(sticker.usageCount ?? 0),
        width: sticker.width ?? null,
        height: sticker.height ?? null,
        contentType: sticker.contentType ?? null,
      })),
    });
  }));

  // ────────────────────────── 表情包图片（严格限定 mediaDir/stickers） ──────────────────────────

  register(PATHS.stickerFile, wrap('sticker-file', async (req, res) => {
    if (!trusted(req)) {
      drain(req);
      sendError(res, 403, 'forbidden');
      return;
    }
    if (!isGetLike(req)) {
      methodNotAllowed(req, res, 'GET, HEAD');
      return;
    }
    const url = parseUrl(req);
    const groupId = requireId(url.searchParams.get('groupId'), 'groupId');
    const stickerId = requireId(url.searchParams.get('id'), 'id');
    requireGroup(groupId);
    const sticker = repo.getSticker(groupId, stickerId);
    if (sticker === null || sticker === undefined) throw new HttpError(404, 'sticker not found');
    const mediaDir = config?.mediaDir;
    if (typeof mediaDir !== 'string' || mediaDir.length === 0) throw new HttpError(404, 'sticker file unavailable');
    // 只允许读 mediaDir/stickers 下的文件：resolve 后必须仍在根目录内（防 ../ 穿越）
    const absolute = safeStickerAbsolutePath(mediaDir, sticker.path);
    if (absolute === null) {
      logger?.warn?.(`[qq-memory] 表情包路径越权被拒绝：group=${groupId} id=${stickerId}`);
      throw new HttpError(403, 'forbidden');
    }
    if (!existsSync(absolute)) throw new HttpError(404, 'sticker file not found');
    const etag = `"${createHash('sha1').update(`${sticker.sha1}:${sticker.path}`).digest('hex')}"`;
    const ifNoneMatch = req.headers?.['if-none-match'];
    if (typeof ifNoneMatch === 'string' && ifNoneMatch.split(',').map((item) => item.trim()).includes(etag)) {
      sendBinary(res, 304, { etag, contentType: sticker.contentType ?? 'application/octet-stream', head: true });
      return;
    }
    let body = null;
    try {
      body = readFileSync(absolute);
    } catch (err) {
      logger?.warn?.(`[qq-memory] 表情包读取失败：${err instanceof Error ? err.message : err}`);
      throw new HttpError(404, 'sticker file not found');
    }
    const extension = extname(absolute).toLowerCase();
    sendBinary(res, 200, {
      etag,
      contentType: sticker.contentType ?? contentTypeForExtension(extension),
      body,
      head: req.method === 'HEAD',
    });
  }));

  // ────────────────────────── 手动删除表情包 ──────────────────────────

  register(PATHS.stickerDelete, wrap('sticker-delete', async (req, res) => {
    if (!trusted(req)) {
      drain(req);
      sendError(res, 403, 'forbidden');
      return;
    }
    if (req.method !== 'POST') {
      methodNotAllowed(req, res, 'POST');
      return;
    }
    const body = await readJsonBody(req);
    const groupId = requireId(body.groupId, 'groupId');
    const stickerId = requireId(body.id, 'id');
    requireGroup(groupId);
    const sticker = repo.getSticker(groupId, stickerId);
    if (sticker === null || sticker === undefined) throw new HttpError(404, 'sticker not found');
    const deleted = repo.deleteSticker(groupId, stickerId);
    if (deleted === null) throw new HttpError(404, 'sticker not found');
    // 同一内容寻址文件可能被多个群共用：只有再没有任何活跃引用时才删副本。
    try {
      if (repo.countActiveStickersByPath(deleted.path) === 0) {
        const absolute = safeStickerAbsolutePath(config?.mediaDir, deleted.path);
        if (absolute !== null) rmSync(absolute, { force: true });
      }
    } catch (err) {
      // DB 墓碑已生效，回收磁盘失败只影响空间，不影响“已删除”语义。
      logger?.warn?.(`[qq-memory] 删除表情包副本失败（保留墓碑）：${err instanceof Error ? err.message : err}`);
    }
    sendJson(res, 200, { ok: true, id: stickerId });
  }));

  // ────────────────────────── 按需让视觉模型打标签 ──────────────────────────

  const STICKER_TAG_REASONS = {
    disabled: [503, '表情包 AI 打标签已关闭'],
    'vision-unavailable': [503, '视觉模型服务未就绪（需要 llm 与 attachments）'],
    'model-unavailable': [503, '未找到可用的视觉模型'],
    'model-no-vision': [503, '当前模型不支持图片输入，请换视觉模型'],
    'not-found': [404, 'sticker not found'],
    'image-missing': [404, '表情包图片文件不存在'],
    forbidden: [403, 'forbidden'],
    'unsupported-image': [422, '这张图的格式无法交给视觉模型（支持 png/jpg/gif/webp）'],
    'image-invalid': [422, '图片无法被视觉服务读取'],
    'already-tagged': [409, '这张表情包已有标签，无需重复打标'],
    'invalid-output': [502, '模型没有返回可用的标签，请重试'],
    'model-failed': [502, '模型调用失败，请稍后重试'],
  };

  register(PATHS.stickerTag, wrap('sticker-tag', async (req, res) => {
    if (!trusted(req)) {
      drain(req);
      sendError(res, 403, 'forbidden');
      return;
    }
    if (req.method !== 'POST') {
      methodNotAllowed(req, res, 'POST');
      return;
    }
    const body = await readJsonBody(req);
    const groupId = requireId(body.groupId, 'groupId');
    const stickerId = requireId(body.id, 'id');
    requireGroup(groupId);
    if (!stickerTaggerReady()) {
      sendError(res, 503, '表情包 AI 打标签未启用');
      return;
    }
    const sticker = repo.getSticker(groupId, stickerId);
    if (sticker === null || sticker === undefined) throw new HttpError(404, 'sticker not found');
    if (Array.isArray(sticker.tags) && sticker.tags.length > 0) {
      sendError(res, 409, '这张表情包已有标签，无需重复打标', { tags: sticker.tags });
      return;
    }
    let result;
    try {
      result = await stickerTagger.tag(groupId, stickerId);
    } catch (err) {
      logger?.error?.(`[qq-memory] 表情包打标签异常：${err instanceof Error ? err.stack ?? err.message : err}`);
      result = { ok: false, reason: 'model-failed' };
    }
    if (result?.ok !== true) {
      const mapped = STICKER_TAG_REASONS[result?.reason] ?? [502, '表情包 AI 打标签失败'];
      sendError(res, mapped[0], result?.error ?? mapped[1], result?.tags ? { tags: result.tags } : null);
      return;
    }
    sendJson(res, 200, {
      ok: true,
      id: result.id ?? stickerId,
      tags: Array.isArray(result.tags) ? result.tags : [],
      model: result.model ?? null,
    });
  }));

  // ────────────────────────── POST /extract ──────────────────────────

  register(PATHS.extract, wrap('extract', async (req, res) => {
    if (!trusted(req)) {
      drain(req);
      sendError(res, 403, 'forbidden');
      return;
    }
    if (req.method !== 'POST') {
      methodNotAllowed(req, res, 'POST');
      return;
    }
    const body = await readJsonBody(req);
    const groupId = requireId(body.groupId, 'groupId');
    requireGroup(groupId);
    if (!extractorReady()) {
      sendError(res, 503, '提炼服务未启用');
      return;
    }
    const result = await extractor.runNow(groupId, 'manual');
    if (result !== null && result !== undefined && typeof result === 'object' && result.ok === false) {
      const reason = typeof result.reason === 'string' ? result.reason : 'unknown';
      const mapped = EXTRACT_REASON[reason] ?? [409, `提炼未执行：${reason}`];
      logger?.warn?.(`[qq-memory] 手动提炼未执行（${groupId}）：${reason}${result.error ? ` - ${result.error}` : ''}`);
      sendError(res, mapped[0], mapped[1], { reason, result });
      return;
    }
    sendJson(res, 200, { ok: true, groupId, trigger: 'manual', result: result ?? null });
  }));

  // ────────────────────────── POST /title ──────────────────────────

  register(PATHS.title, wrap('title', async (req, res) => {
    if (!trusted(req)) {
      drain(req);
      sendError(res, 403, 'forbidden');
      return;
    }
    if (req.method !== 'POST') {
      methodNotAllowed(req, res, 'POST');
      return;
    }
    const body = await readJsonBody(req);
    const groupId = requireId(body.groupId, 'groupId');
    if (typeof body.title !== 'string') throw new HttpError(400, 'title 必填');
    const title = body.title.trim();
    if (title.length === 0) throw new HttpError(400, 'title 不能为空');
    if (body.title.length > MAX_TITLE_CHARS) throw new HttpError(400, `title 超过 ${MAX_TITLE_CHARS} 字符`);
    requireGroup(groupId);
    const group = repo.setGroupTitle(groupId, title.slice(0, MAX_TITLE_CHARS));
    sendJson(res, 200, { ok: true, groupId, group });
  }));

  const disposeAll = () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose();
      } catch (err) {
        logger?.warn?.(`[qq-memory] 路由注销失败：${err instanceof Error ? err.message : err}`);
      }
    }
    disposers.length = 0;
  };

  logger?.info?.(`[qq-memory] 可视化路由已就绪（${disposers.length} 条，前缀 ${PATHS.status.replace(/\/status$/, '')}）`);
  return disposeAll;
}
