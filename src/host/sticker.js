/**
 * 表情包（sticker）子系统：采集规则、文件落盘、历史回填与对外 Cordis 服务。
 *
 * 契约：docs/feature-contracts.md §2。
 * - 媒体文件统一放在 `<mediaDir>/stickers/<sha1><ext>`（按文件内容 sha1 去重，gif 保留 gif）；
 * - 只有「像表情包」的图才收录：群聊图片、下载成功、≤ min(stickers.maxMB, 1MB)，
 *   且能解析出宽高时最长边 ≤ 1600（排除截图/照片）；
 * - 所有异常只 warn，绝不阻塞消息入库/机器人回复；
 * - 服务 `qqbotStickers` 由 createPlugin 通过 ctx.provide 暴露，fork 侧用于发图。
 *
 * 本模块零运行时依赖（只用 node:fs/node:path/node:crypto + 仓内 util）。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { extname, join, resolve, sep } from 'node:path';

/** 媒体目录下的表情包子目录名（相对于 mediaDir）。 */
export const STICKER_SUBDIR = 'stickers';

/** 超过 1MB 的图直接视为截图/照片，不收录（契约 §2.2）。 */
const HARD_MAX_BYTES = 1024 * 1024;
/** 最长边超过 1600px 视为截图/照片，不收录（契约 §2.2）。 */
const HARD_MAX_DIMENSION = 1600;
/** context 字段长度上限（契约 §2.1）。 */
const MAX_CONTEXT_CHARS = 200;

/** 常见图片 content-type → 扩展名。 */
const IMAGE_EXT_BY_TYPE = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/pjpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'image/x-ms-bmp': '.bmp',
};

/** content-type → 图片 MIME（sticker-file 回包用）。 */
const MIME_BY_EXT = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.svg': 'image/svg+xml',
};

/** 是否图片附件（kind 或 content-type 任一判定为 image）。 */
export function isImageAttachment(attachment) {
  if (attachment === null || attachment === undefined) return false;
  const kind = String(attachment.kind ?? '').toLowerCase();
  if (kind === 'image') return true;
  return String(attachment.contentType ?? '').toLowerCase().startsWith('image/');
}

/**
 * 图片扩展名：优先原文件名里的图片扩展名（gif/webp 等保留），否则按 content-type 推断。
 * @param {string|null|undefined} filename
 * @param {string|null|undefined} contentType
 */
export function imageExtension(filename, contentType) {
  const raw = extname(String(filename ?? '')).toLowerCase();
  if (/^\.(gif|png|jpe?g|webp|bmp)$/.test(raw)) return raw === '.jpeg' ? '.jpg' : raw;
  const type = String(contentType ?? '').trim().toLowerCase();
  if (IMAGE_EXT_BY_TYPE[type]) return IMAGE_EXT_BY_TYPE[type];
  if (type.startsWith('image/')) {
    const suffix = type.slice('image/'.length).replace(/[^a-z0-9]/g, '').slice(0, 8);
    return suffix.length > 0 ? `.${suffix}` : '.img';
  }
  return '.img';
}

/**
 * 按文件头识别真实图片格式（零依赖）。QQ 文件名/ content-type 经常与真实字节不一致
 * （实测 105 张里有 40 张扩展名对不上，如 .jpg 实际是 gif），落盘扩展名必须以字节为准。
 * @returns {'.png'|'.jpg'|'.gif'|'.webp'|'.bmp'|null}
 */
export function imageExtensionFromBuffer(buffer) {
  try {
    if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
    if (buffer.readUInt32BE(0) === 0x89504e47) return '.png';
    if (buffer[0] === 0xff && buffer[1] === 0xd8) return '.jpg';
    if (buffer.toString('ascii', 0, 3) === 'GIF') return '.gif';
    if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return '.webp';
    if (buffer.toString('ascii', 0, 2) === 'BM') return '.bmp';
    return null;
  } catch {
    return null;
  }
}

/**
 * 从收图时的上下文文本里提取可检索标签：上下文本身就是一句短话时直接当标签
 * （例如「笑死」→ tags:['笑死']），供机器人按标签找图；长文本/纯标记返回空。
 * @returns {string[]}
 */
export function stickerTagsFromContext(context) {
  const text = stickerContextFromContent(context)
    .replace(/<faceType=\d+,faceId="[^"]*",ext="[^"]*">/g, ' ')
    .replace(/\[<face,id=\d+\/?>]/g, ' ')
    .replace(/<@!?[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text || text.length > 20) return [];
  if (!/[\p{Script=Han}A-Za-z0-9]/u.test(text)) return [];
  return [text];
}

/** 扩展名 → MIME（sticker-file 回包用）。 */
export function contentTypeForExtension(ext) {
  return MIME_BY_EXT[String(ext ?? '').toLowerCase()] ?? 'application/octet-stream';
}

/**
 * 从图片二进制头解析宽高（零依赖）；解析不了返回 null。
 * 支持 PNG / GIF / JPEG / WEBP(VP8/VP8X) / BMP。
 * @returns {{width: number, height: number}|null}
 */
export function readImageSize(buffer) {
  try {
    if (!Buffer.isBuffer(buffer) || buffer.length < 24) return null;
    // PNG：8 字节签名 + IHDR
    if (buffer.readUInt32BE(0) === 0x89504e47) {
      return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
    }
    // GIF：GIF87a/GIF89a，逻辑屏幕宽高（LE）
    if (buffer.toString('ascii', 0, 3) === 'GIF') {
      return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
    }
    // WEBP：RIFF....WEBP
    if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
      const chunk = buffer.toString('ascii', 12, 16);
      if (chunk === 'VP8X' && buffer.length >= 30) {
        return { width: buffer.readUIntLE(24, 3) + 1, height: buffer.readUIntLE(27, 3) + 1 };
      }
      if (chunk === 'VP8 ' && buffer.length >= 30) {
        return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
      }
      return null;
    }
    // BMP
    if (buffer.toString('ascii', 0, 2) === 'BM') {
      const width = Math.abs(buffer.readInt32LE(18));
      const height = Math.abs(buffer.readInt32LE(22));
      return width > 0 && height > 0 ? { width, height } : null;
    }
    // JPEG：扫描 SOF 段
    if (buffer[0] === 0xff && buffer[1] === 0xd8) {
      let offset = 2;
      while (offset + 9 < buffer.length) {
        if (buffer[offset] !== 0xff) {
          offset += 1;
          continue;
        }
        const marker = buffer[offset + 1];
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          offset += 2;
          continue;
        }
        const length = buffer.readUInt16BE(offset + 2);
        if (length < 2) return null;
        const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
        if (isSof) {
          return { width: buffer.readUInt16BE(offset + 7), height: buffer.readUInt16BE(offset + 5) };
        }
        offset += 2 + length;
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * 是否值得收为表情包（契约 §2.2 的排除规则）。
 * @param {{kind?: string, contentType?: string, bytes?: number, width?: number|null, height?: number|null, maxMB?: number}} input
 */
export function isStickerCandidate({ kind, contentType, bytes, width = null, height = null, maxMB = 2 } = {}) {
  const isImage = String(kind ?? '').toLowerCase() === 'image'
    || String(contentType ?? '').toLowerCase().startsWith('image/');
  if (!isImage) return false;
  const size = Number(bytes);
  if (!Number.isFinite(size) || size <= 0) return false;
  const configuredMaxMB = Number(maxMB);
  const configuredMax = (Number.isFinite(configuredMaxMB) && configuredMaxMB > 0 ? configuredMaxMB : 2) * 1024 * 1024;
  if (size > configuredMax) return false;
  if (size > HARD_MAX_BYTES) return false;
  const w = Number(width);
  const h = Number(height);
  if (Number.isFinite(w) && Number.isFinite(h) && Math.max(w, h) > HARD_MAX_DIMENSION) return false;
  return true;
}

/**
 * 从消息正文提取 context：去掉 [图片]/[视频] 等占位后的一行文本（≤200 字）。
 * @param {string|null|undefined} content
 */
export function stickerContextFromContent(content) {
  const text = String(content ?? '')
    .replace(/\[图片(?:×\d+)?\]/g, ' ')
    .replace(/\[(?:视频|语音[^\]]*|文件[^\]]*)\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.slice(0, MAX_CONTEXT_CHARS);
}

/**
 * 收录一张表情包：把已下载的图片复制到 `<mediaDir>/stickers/<sha1><ext>` 并入库。
 * 同群同 sha1 已存在时只补 context，不重复插入。失败只 warn 并返回 null。
 *
 * @param {object} deps
 * @param {any} deps.repo
 * @param {any} [deps.logger]
 * @param {string} deps.mediaDir
 * @param {string} deps.groupId
 * @param {string} deps.sourceAbsolute 已下载源文件的绝对路径
 * @param {string} deps.sha1 文件内容 sha1（小写 hex）
 * @param {object} deps.attachment 附件元数据（kind/contentType/filename）
 * @param {number} deps.bytes 文件字节数
 * @param {number|null} [deps.width]
 * @param {number|null} [deps.height]
 * @param {string} [deps.context]
 * @param {string|null} [deps.senderId]
 * @param {number|null} [deps.sourceMessageId]
 * @param {number} [deps.ts]
 * @param {number} [deps.maxMB]
 * @returns {{id: string|null, inserted: boolean, path?: string}|null}
 */
export function collectSticker(deps) {
  const {
    repo,
    logger,
    mediaDir,
    groupId,
    sourceAbsolute,
    sha1: hash,
    attachment,
    bytes,
    width = null,
    height = null,
    context = '',
    senderId = null,
    sourceMessageId = null,
    ts = Date.now(),
    maxMB = 2,
  } = deps ?? {};
  try {
    if (!repo || typeof mediaDir !== 'string' || mediaDir.length === 0) return null;
    if (!groupId || typeof sourceAbsolute !== 'string' || sourceAbsolute.length === 0) return null;
    if (!isImageAttachment(attachment)) return null;
    if (!isStickerCandidate({ kind: 'image', bytes, width, height, maxMB })) return null;
    const cleanSha1 = String(hash ?? '').trim().toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(cleanSha1)) return null;
    // 扩展名以真实文件头为准（QQ 的 filename/contentType 不可靠，gif 常被标成 .jpg）
    let magicExt = null;
    try {
      magicExt = imageExtensionFromBuffer(readFileSync(sourceAbsolute).subarray(0, 16));
    } catch {
      /* 读不到就退回文件名/类型推断 */
    }
    const ext = magicExt ?? imageExtension(attachment?.filename, attachment?.contentType);
    const fileName = `${cleanSha1}${ext}`;
    const relative = `${STICKER_SUBDIR}/${fileName}`;
    const targetDir = join(mediaDir, STICKER_SUBDIR);
    mkdirSync(targetDir, { recursive: true });
    const target = join(targetDir, fileName);
    if (!existsSync(target) && existsSync(sourceAbsolute)) copyFileSync(sourceAbsolute, target);
    const result = repo.insertSticker({
      groupId,
      sha1: cleanSha1,
      path: relative,
      contentType: contentTypeForExtension(ext),
      bytes: Number(bytes),
      width: Number.isFinite(Number(width)) ? Number(width) : null,
      height: Number.isFinite(Number(height)) ? Number(height) : null,
      sourceMessageId,
      senderId,
      context,
      tags: stickerTagsFromContext(context),
      ts,
    });
    return { ...result, path: relative };
  } catch (err) {
    logger?.warn?.(`[qq-memory] 表情包收录失败：${err instanceof Error ? err.message : err}`);
    return null;
  }
}

/**
 * 启动时从历史消息回填表情包（最多 limit 条带图片的消息）。
 * 只处理已下载且文件还在的图片，全部异常本地吞掉；同步执行、调用方负责异步调度。
 *
 * @param {object} deps
 * @param {any} deps.repo
 * @param {any} [deps.logger]
 * @param {string} deps.mediaDir
 * @param {any} [deps.config]
 * @param {number} [deps.limit]
 * @returns {{scanned: number, collected: number, skipped: number, failed: number}}
 */
export function backfillStickers({ repo, logger, mediaDir, config = {}, limit = 200 } = {}) {
  const summary = { scanned: 0, collected: 0, skipped: 0, failed: 0 };
  try {
    if (!repo || typeof mediaDir !== 'string' || mediaDir.length === 0) return summary;
    const maxMB = Number(config?.stickers?.maxMB ?? 2);
    let candidates = [];
    try {
      candidates = repo.listStickerCandidatesForBackfill({ limit });
    } catch (err) {
      logger?.warn?.(`[qq-memory] 表情包回填查询失败：${err instanceof Error ? err.message : err}`);
      return summary;
    }
    if (!Array.isArray(candidates) || candidates.length === 0) return summary;
    const targetDir = join(mediaDir, STICKER_SUBDIR);
    mkdirSync(targetDir, { recursive: true });
    for (const candidate of candidates) {
      summary.scanned += 1;
      try {
        const context = stickerContextFromContent(candidate.content);
        for (const attachment of Array.isArray(candidate.media) ? candidate.media : []) {
          if (!isImageAttachment(attachment)) continue;
          if (typeof attachment.path !== 'string' || attachment.path.length === 0) continue;
          const sourceAbsolute = join(mediaDir, attachment.path);
          if (!existsSync(sourceAbsolute)) continue;
          const buffer = readFileSync(sourceAbsolute);
          const size = readImageSize(buffer);
          if (!isStickerCandidate({ kind: 'image', bytes: buffer.length, width: size?.width, height: size?.height, maxMB })) {
            summary.skipped += 1;
            continue;
          }
          const hash = createHash('sha1').update(buffer).digest('hex');
          const ext = imageExtensionFromBuffer(buffer) ?? imageExtension(attachment.filename, attachment.contentType);
          const fileName = `${hash}${ext}`;
          const target = join(targetDir, fileName);
          if (!existsSync(target)) copyFileSync(sourceAbsolute, target);
          const result = repo.insertSticker({
            groupId: candidate.groupId,
            sha1: hash,
            path: `${STICKER_SUBDIR}/${fileName}`,
            contentType: contentTypeForExtension(ext),
            bytes: buffer.length,
            width: size?.width ?? null,
            height: size?.height ?? null,
            sourceMessageId: candidate.id,
            senderId: candidate.senderId,
            context,
            tags: stickerTagsFromContext(context),
            ts: candidate.ts,
          });
          if (result?.inserted) summary.collected += 1;
          else summary.skipped += 1;
        }
      } catch (err) {
        summary.failed += 1;
        logger?.warn?.(`[qq-memory] 表情包回填单条失败（message=${candidate?.id}）：${err instanceof Error ? err.message : err}`);
      }
    }
    logger?.info?.(`[qq-memory] 表情包回填完成：扫描 ${summary.scanned} 条，新增 ${summary.collected} 张，跳过 ${summary.skipped}，失败 ${summary.failed}`);
  } catch (err) {
    logger?.warn?.(`[qq-memory] 表情包回填失败：${err instanceof Error ? err.message : err}`);
  }
  return summary;
}

/**
 * 解析媒体相对路径 → 绝对路径，且必须落在 `<mediaDir>/stickers/` 内（严格防目录穿越）。
 * @returns {string|null} 安全时返回绝对路径，否则 null
 */
export function safeStickerAbsolutePath(mediaDir, relativePath) {
  try {
    if (typeof mediaDir !== 'string' || mediaDir.length === 0) return null;
    if (typeof relativePath !== 'string' || relativePath.length === 0) return null;
    const root = resolve(mediaDir, STICKER_SUBDIR);
    const absolute = resolve(mediaDir, relativePath);
    if (!absolute.startsWith(`${root}${sep}`)) return null;
    return absolute;
  } catch {
    return null;
  }
}

/**
 * 创建对外 Cordis 服务 `qqbotStickers`（契约 §2.4）。
 * pick/count 同步返回纯数据；所有异常只 warn 并返回安全值。
 *
 * @param {object} deps
 * @param {any} deps.repo
 * @param {any} [deps.config]
 * @param {any} [deps.logger]
 * @param {string} deps.mediaDir
 */
export function createStickerService({ repo, config = {}, logger, mediaDir }) {
  const poolFallback = config?.stickers?.poolFallback !== false;

  const warn = (message) => logger?.warn?.(`[qq-memory] ${message}`);

  function resolveGroup(input) {
    try {
      if (!input || typeof input.peerId !== 'string' || input.peerId.length === 0) return null;
      const scope = input.scope === 'c2c' ? 'c2c' : 'group';
      return repo.getGroupByPeer(input.appId ?? 'unknown', scope, input.peerId);
    } catch (err) {
      warn(`表情包群解析失败：${err instanceof Error ? err.message : err}`);
      return null;
    }
  }

  /** repo 行 → 服务返回值（path 转绝对路径，供 fork 直接 sendImage）。 */
  function toHit(sticker) {
    if (!sticker) return null;
    return {
      id: sticker.id,
      path: join(mediaDir, sticker.path),
      tags: Array.isArray(sticker.tags) ? [...sticker.tags] : [],
      context: sticker.context ?? undefined,
      contentType: sticker.contentType ?? undefined,
    };
  }

  function pickInGroup(groupId, query, excludeIds) {
    try {
      // 传了标签就必须命中：不再退化为「随便一张」，否则会发出和当下语境无关的图。
      // 空 query 仍允许随便挑一张（兼容没有标签的旧调用方）。
      return repo.pickSticker({ groupId, query, excludeIds });
    } catch (err) {
      warn(`表情包挑选失败：${err instanceof Error ? err.message : err}`);
      return null;
    }
  }

  return {
    /**
     * 选一张：本群优先，poolFallback 时借用其它群的池子；排除最近发过的一张。
     * @param {{appId?: string, scope: 'group'|'c2c', peerId: string, query?: string}} input
     * @returns {{id: string, path: string, tags: string[], context?: string, contentType?: string}|null}
     */
    pick(input) {
      try {
        const group = resolveGroup(input);
        const query = String(input?.query ?? '').trim();
        const excludeIds = [];
        if (group) {
          const last = repo.lastStickerUsed(group.id);
          if (last) excludeIds.push(last.id);
          const hit = pickInGroup(group.id, query, excludeIds);
          if (hit) return toHit(hit);
          // 本群为空（或被排除到无图）→ 走池子兜底
        }
        if (!poolFallback) return null;
        let groups = [];
        try {
          groups = repo.listGroups();
        } catch (err) {
          warn(`表情包池查询失败：${err instanceof Error ? err.message : err}`);
          return null;
        }
        const pool = groups
          .filter((candidate) => !group || candidate.id !== group.id)
          .map((candidate) => ({ group: candidate, random: Math.random() }))
          .sort((a, b) => a.random - b.random);
        for (const entry of pool) {
          try {
            if (repo.countStickers(entry.group.id) === 0) continue;
          } catch {
            continue;
          }
          const hit = pickInGroup(entry.group.id, query, []);
          if (hit) return toHit(hit);
        }
        return null;
      } catch (err) {
        warn(`表情包服务 pick 失败：${err instanceof Error ? err.message : err}`);
        return null;
      }
    },
    /** fork 发送成功后回写使用热度（失败静默）。 */
    markUsed(id) {
      try {
        if (typeof id === 'string' && id.length > 0) repo.markStickerUsed(id, Date.now());
      } catch (err) {
        warn(`表情包使用回写失败：${err instanceof Error ? err.message : err}`);
      }
    },
    /** 可用张数：本群数量；本群为 0 且 poolFallback 时返回所有群合计。 */
    count(input) {
      try {
        const group = resolveGroup(input);
        const local = group ? repo.countStickers(group.id) : 0;
        if (local > 0 || !poolFallback) return local;
        let total = 0;
        for (const candidate of repo.listGroups()) total += repo.countStickers(candidate.id);
        return total;
      } catch (err) {
        warn(`表情包计数失败：${err instanceof Error ? err.message : err}`);
        return 0;
      }
    },
  };
}
