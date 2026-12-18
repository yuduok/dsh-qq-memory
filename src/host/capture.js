/**
 * 采集服务：消费 fork 插件的 `qqbot/inbound` 事件。
 *
 * 职责：
 * 1. 把每条入站消息写入 L0（groups/messages/members），去重、批量、事务；
 * 2. 异步下载图片/文件到本地 data/media（QQ 媒体 URL 会过期），只保存相对路径；
 * 3. 通知上层（提炼调度器、注入缓存）。
 *
 * 设计约束：采集绝不能抛出到 QQ 消息处理链路；所有异常本地吞掉并记日志。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { sha1 } from './util/util.js';
import { collectSticker, imageExtensionFromBuffer, readImageSize, stickerContextFromContent } from './sticker.js';

const FLUSH_DELAY_MS = 300;
const FLUSH_BATCH = 20;
const DEFAULT_MAX_MEDIA_MB = 20;
const MEDIA_TIMEOUT_MS = 60_000;

/**
 * 默认跳过的斜杠命令（0.5.6 新增 /unarchive、/restore；commandMode 默认 open 后
 * 这些命令会以普通群消息出现）。`bot-` 前缀匹配 /bot-help、/bot-me 等。
 */
export const DEFAULT_SKIP_COMMANDS = [
  'bot-', 'new', 'reset', 'clear', 'compact', 'model', 'preset', 'stop',
  'unarchive', 'restore', 'help', 'ping', 'version', 'me',
];

/**
 * 是否跳过机器人命令消息。
 * @param {string} text 清洗后的消息正文
 * @param {boolean | string[] | undefined} setting false=不跳过；数组=自定义命令名
 */
export function isSkippedCommand(text, setting) {
  if (setting === false) return false;
  const match = /^\/([^\s]+)/.exec(String(text ?? '').trim());
  if (!match) return false;
  const name = match[1].toLowerCase();
  const commands = Array.isArray(setting) ? setting.map((item) => String(item).toLowerCase()) : DEFAULT_SKIP_COMMANDS;
  return commands.some((command) => (command.endsWith('-') ? name.startsWith(command) : name === command));
}

/** 从 content_type 归类（与 qqbot 的 classifyContentType 对齐，但保守处理）。 */
export function classifyAttachment(contentType) {
  const type = String(contentType ?? '').toLowerCase();
  if (type === 'image' || type.startsWith('image/')) return 'image';
  if (type === 'video' || type.startsWith('video/')) return 'video';
  if (type === 'voice' || type.startsWith('audio/')) return 'voice';
  return 'file';
}

/** 附件 → 文本占位标签。 */
export function attachmentTag(attachment) {
  const kind = attachment.kind ?? classifyAttachment(attachment.contentType);
  if (kind === 'image') return '[图片]';
  if (kind === 'video') return '[视频]';
  if (kind === 'voice') return attachment.asrText ? `[语音: ${String(attachment.asrText).slice(0, 200)}]` : '[语音]';
  const name = attachment.filename ? `: ${String(attachment.filename).slice(0, 80)}` : '';
  return `[文件${name}]`;
}

/** 组装消息正文：文本 + 附件标签。 */
export function composeMessageContent(payload) {
  // fork 事件里 cleanedContent 是插件近似 contentSanitizer 的清洗结果（去 @ 标记/表情），优先使用
  const source = typeof payload?.cleanedContent === 'string' && payload.cleanedContent.length > 0
    ? payload.cleanedContent
    : payload?.content;
  const text = typeof source === 'string' ? source.trim() : '';
  const attachments = Array.isArray(payload?.attachments) ? payload.attachments : [];
  const tags = attachments.map(attachmentTag).filter(Boolean);
  // 去重相邻重复标签（同一类型多张图只留一个占位 + 数量）
  const compactTags = [];
  for (const tag of tags) {
    const last = compactTags[compactTags.length - 1];
    if (last && last.startsWith(tag.replace(/\]$/, ''))) {
      const count = Number(last.match(/×(\d+)\]$/)?.[1] ?? 1) + 1;
      compactTags[compactTags.length - 1] = `${tag.replace(/\]$/, '')}×${count}]`;
    } else {
      compactTags.push(tag);
    }
  }
  return [text, compactTags.join(' ')].filter(Boolean).join(' ').trim();
}

/** 归一化附件元数据（保留 url 供下载与排障）。 */
export function normalizeAttachments(payload) {
  const list = Array.isArray(payload?.attachments) ? payload.attachments : [];
  return list.map((att) => ({
    kind: att.kind ?? classifyAttachment(att.contentType),
    filename: att.filename ?? null,
    contentType: att.contentType ?? null,
    url: att.url ?? null,
    size: Number.isFinite(Number(att.size)) ? Number(att.size) : null,
    asrText: att.asrText ?? null,
    path: null,
  }));
}

/** 生成媒体相对路径：<groupShort>/<sha1(url)><ext>。 */
function mediaRelativePath(groupId, attachment) {
  const url = attachment.url ?? '';
  const hash = sha1(url || `${attachment.filename ?? 'file'}-${Date.now()}`);
  const ext = safeExt(attachment.filename, attachment.contentType, attachment.kind);
  const groupShort = String(groupId).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12);
  return join(groupShort, `${hash}${ext}`);
}

function safeExt(filename, contentType, kind) {
  const raw = extname(String(filename ?? '')).toLowerCase();
  if (/^\.[a-z0-9]{1,8}$/.test(raw)) return raw;
  const type = String(contentType ?? '').toLowerCase();
  if (type.includes('jpeg')) return '.jpg';
  if (type.includes('png')) return '.png';
  if (type.includes('gif')) return '.gif';
  if (type.includes('webp')) return '.webp';
  if (type.includes('mp4')) return '.mp4';
  if (type.includes('silk')) return '.silk';
  if (type.includes('amr')) return '.amr';
  if (kind === 'image') return '.img';
  return '.bin';
}

/**
 * @param {{
 *   repo: any,
 *   config: any,
 *   logger: any,
 *   mediaDir: string,
 *   onMessages?: (groupId: string, messages: any[], group: any) => void,
 * }} deps
 */
export function createCaptureService(deps) {
  const { repo, config, logger, mediaDir } = deps;
  const maxMediaBytes = Math.max(1, Number(config?.capture?.maxMediaMB ?? DEFAULT_MAX_MEDIA_MB)) * 1024 * 1024;
  const storeMedia = config?.capture?.storeMedia !== false;
  // 表情包采集：图片下载成功后按契约 §2.2 的规则收录（只 warn，不影响主链路）
  const stickersEnabled = config?.stickers?.enabled !== false;
  const stickerMaxMB = Number(config?.stickers?.maxMB ?? 2);
  const groupAllow = new Set(Array.isArray(config?.capture?.groupAllow) ? config.capture.groupAllow.filter(Boolean) : []);

  let queue = [];
  let timer = null;
  let flushing = false;
  let closed = false;
  let mediaInFlight = 0;
  const mediaQueue = [];

  function schedule() {
    if (closed) return;
    if (queue.length >= FLUSH_BATCH) {
      void flush();
      return;
    }
    if (timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      void flush();
    }, FLUSH_DELAY_MS);
    timer.unref?.();
  }

  function ingest(payload) {
    try {
      if (closed) return;
      if (!payload || typeof payload !== 'object') return;
      if (typeof payload.peerId !== 'string' || payload.peerId.length === 0) return;
      if (payload.scope !== 'group' && payload.scope !== 'c2c') return;
      if (groupAllow.size > 0 && !groupAllow.has(payload.peerId)) return;
      if (payload.senderIsBot === true) return;
      // 跳过机器人自身的斜杠命令，避免污染记忆（普通聊天里的 / 开头消息保留）
      if (isSkippedCommand(payload.cleanedContent ?? payload.content, config?.capture?.skipCommands)) return;
      queue.push(payload);
      schedule();
    } catch (err) {
      logger.warn?.(`[qq-memory] 采集入队失败：${err instanceof Error ? err.message : err}`);
    }
  }

  async function flush() {
    if (flushing || closed) return;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    const batch = queue;
    queue = [];
    if (batch.length === 0) return;
    flushing = true;
    try {
      const insertedByGroup = new Map();
      const groupsById = new Map();
      const mediaTasks = [];
      repo.handle.transaction(() => {
        for (const payload of batch) {
          try {
            // fork 事件 timestamp 为 ISO 字符串、receivedAt 为毫秒时间戳
            const ts = Number(payload.receivedAt) > 0
              ? Number(payload.receivedAt)
              : (Date.parse(payload.timestamp) || Date.now());
            const group = repo.getGroupByPeer(payload.appId ?? 'unknown', payload.scope, payload.peerId)
              ?? repo.upsertGroup({ appId: payload.appId ?? 'unknown', scope: payload.scope, peerId: payload.peerId, ts });
            groupsById.set(group.id, group);
            const content = composeMessageContent(payload) || '（空消息）';
            const attachments = normalizeAttachments(payload);
            const result = repo.insertMessage({
              groupId: group.id,
              messageId: String(payload.messageId ?? `${ts}-${Math.random().toString(36).slice(2)}`),
              senderId: String(payload.senderId ?? 'unknown'),
              senderName: payload.senderName ?? null,
              ts,
              content,
              wasMentioned: payload.wasMentioned === true,
              media: attachments,
              quote: payload.quote ?? null,
            });
            repo.upsertMemberSeen({
              groupId: group.id,
              openid: String(payload.senderId ?? 'unknown'),
              displayName: payload.senderName ?? null,
              ts,
            });
            if (result.inserted) {
              const list = insertedByGroup.get(group.id) ?? [];
              list.push({ rowId: result.id, attachments, payload, content });
              insertedByGroup.set(group.id, list);
            }
          } catch (err) {
            logger.warn?.(`[qq-memory] 单条消息入库失败：${err instanceof Error ? err.message : err}`);
          }
        }
      });
      // 事务外：调度媒体下载 + 通知上层（避免长时间占用写事务）
      for (const [groupId, list] of insertedByGroup.entries()) {
        const group = groupsById.get(groupId);
        for (const item of list) {
          if (storeMedia && item.attachments.some((att) => att.url)) {
            mediaTasks.push(downloadAndAttach(groupId, item.rowId, item.attachments, item.payload));
          }
        }
        deps.onMessages?.(groupId, list.map((item) => ({ rowId: item.rowId, content: item.content, payload: item.payload })), group);
      }
      if (mediaTasks.length > 0) {
        void Promise.allSettled(mediaTasks).then((results) => {
          const failed = results.filter((r) => r.status === 'rejected').length;
          if (failed > 0) logger.warn?.(`[qq-memory] ${failed}/${results.length} 个媒体下载失败`);
        });
      }
    } catch (err) {
      logger.error?.(`[qq-memory] 采集批量写入失败：${err instanceof Error ? err.stack ?? err.message : err}`);
    } finally {
      flushing = false;
      if (queue.length > 0) schedule();
    }
  }

  async function downloadAndAttach(groupId, rowId, attachments, payload) {
    const updated = [];
    for (const attachment of attachments) {
      if (!attachment.url) continue;
      try {
        let relative = mediaRelativePath(groupId, attachment);
        let absolute = join(mediaDir, relative);
        const result = await enqueueMediaDownload({ url: attachment.url, absolute, maxBytes: maxMediaBytes, kind: attachment.kind });
        // QQ 网关把图片统一标 image/png，实际常是 GIF/JPEG：按魔数修正扩展名（0.5.5 #86）。
        if (attachment.kind === 'image') {
          try {
            const magicExt = imageExtensionFromBuffer(readFileSync(absolute).subarray(0, 16));
            const currentExt = extname(relative).toLowerCase();
            if (magicExt && magicExt !== currentExt) {
              const corrected = relative.slice(0, relative.length - currentExt.length) + magicExt;
              const correctedAbsolute = join(mediaDir, corrected);
              renameSync(absolute, correctedAbsolute);
              relative = corrected;
              absolute = correctedAbsolute;
            }
          } catch (err) {
            logger.debug?.(`[qq-memory] 图片扩展名修正失败（保留原扩展名）：${err instanceof Error ? err.message : err}`);
          }
        }
        updated.push({ ...attachment, path: relative, bytes: result.bytes });
        if (stickersEnabled && payload?.scope === 'group') {
          // 表情包只从「群 + 图片 + 下载成功」的附件里收录；失败不影响媒体落库
          try {
            collectSticker({
              repo,
              logger,
              mediaDir,
              groupId,
              sourceAbsolute: absolute,
              sha1: result.sha1,
              attachment,
              bytes: result.bytes,
              width: result.width,
              height: result.height,
              context: stickerContextFromContent(composeMessageContent(payload)),
              senderId: payload?.senderId ?? null,
              sourceMessageId: rowId,
              ts: Number(payload?.receivedAt) > 0 ? Number(payload.receivedAt) : Date.now(),
              maxMB: stickerMaxMB,
            });
          } catch (stickerErr) {
            logger.warn?.(`[qq-memory] 表情包收录异常：${stickerErr instanceof Error ? stickerErr.message : stickerErr}`);
          }
        }
      } catch (err) {
        logger.warn?.(`[qq-memory] 媒体下载失败 ${attachment.kind}: ${err instanceof Error ? err.message : err}`);
        updated.push({ ...attachment, downloadError: true });
      }
    }
    if (updated.length === 0) return;
    try {
      repo.updateMessageMedia(groupId, rowId, updated);
    } catch (err) {
      logger.warn?.(`[qq-memory] 媒体信息回写失败：${err instanceof Error ? err.message : err}`);
    }
  }

  function enqueueMediaDownload(task) {
    return new Promise((resolve, reject) => {
      mediaQueue.push({ task, resolve, reject });
      pumpMedia();
    });
  }

  function pumpMedia() {
    while (mediaInFlight < 2 && mediaQueue.length > 0) {
      const item = mediaQueue.shift();
      mediaInFlight += 1;
      void downloadFile(item.task)
        .then(item.resolve, item.reject)
        .finally(() => {
          mediaInFlight -= 1;
          pumpMedia();
        });
    }
  }

  async function downloadFile({ url, absolute, maxBytes, kind }) {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') throw new Error(`只允许 https 媒体地址：${parsed.protocol}`);
    const response = await fetch(url, { signal: AbortSignal.timeout(MEDIA_TIMEOUT_MS), redirect: 'follow' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) throw new Error(`超过大小上限 ${Math.round(maxBytes / 1024 / 1024)}MB`);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, buffer);
    const digest = createHash('sha1').update(buffer).digest('hex');
    // 表情包规则需要宽高（解析不了就留 null，按字节数判断）
    const size = kind === 'image' ? readImageSize(buffer) : null;
    return { bytes: buffer.length, sha1: digest, width: size?.width ?? null, height: size?.height ?? null };
  }

  /** 立即清空队列（测试/卸载时用）。 */
  async function drain() {
    await flush();
    return queue.length;
  }

  function dispose() {
    closed = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    queue = [];
    mediaQueue.length = 0;
  }

  return { ingest, flush, drain, dispose, get pending() { return queue.length; } };
}

/** 清理媒体文件（保留目录结构）。 */
export function removeMediaFile(mediaDir, relativePath) {
  if (!relativePath) return;
  try {
    rmSync(join(mediaDir, relativePath), { force: true });
  } catch {
    /* 忽略 */
  }
}

/** 媒体缓存文件名（给 HTTP 端做 ETag 等用途）。 */
export function mediaEtag(relativePath) {
  return createHash('sha1').update(String(relativePath)).digest('hex').slice(0, 16);
}
