/**
 * dsh-qq-memory · client 半（单文件源码，由 scripts/build-client.mjs 打成
 * `lib/client.js` 的 ModuleLoader 工厂包）。
 *
 * 形态参考官方 @tencent-connect/dsh-qqbot 的 lib/client.js：
 * - 只依赖 react（平台种子表提供；本文件只用 createElement / hooks，不用 jsx-runtime）；
 * - 宿主通信走同源 fetch（Desktop 下由壳的 IPC 桥附加 Host 认证）；
 * - 侧栏入口用 `sidebar.panellist` 席位，主面板用 `main` keyed 席位，
 *   通过布局服务 `layout.selectPanel('qq-memory')` 打开（同官方插件模式）。
 *
 * 面板内容：顶部群选择器 + 刷新 + 手动提炼 + 状态徽标；主体左侧 canvas
 * 力导向图谱、右侧节点详情；底部成员 / 记忆 / 时间线 / 表情包 / 搜索五个 Tab。
 * 视觉跟随 dsh 主题变量（--dsw-alias-*，带中性兜底）；样式以幂等 style 标签注入。
 */
import * as react from 'react';
import { PANEL_ID, PANEL_LABEL, PATHS } from '../shared/protocol.js';

const {
  createElement: h,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} = react;

/** 样式标签 id（幂等注入）。 */
const STYLE_ID = 'dsh-qq-memory-styles';
/** 记住上次选择的群。 */
const LAST_GROUP_KEY = 'dsh-qq-memory:last-group';

/** 节点类型 → 颜色（力导向图 / 图例 / 类型徽标共用）。 */
const TYPE_COLORS = {
  member: '#4d6bfe',
  group: '#8b5cf6',
  topic: '#0ea5e9',
  interest: '#f59e0b',
  game: '#ec4899',
  person: '#10b981',
  place: '#14b8a6',
  thing: '#64748b',
  bot: '#f97316',
};
const TYPE_LABELS = {
  member: '成员',
  group: '群',
  topic: '话题',
  interest: '兴趣',
  game: '游戏',
  person: '人物',
  place: '地点',
  thing: '事物',
  bot: '机器人',
};
const KIND_LABELS = {
  identity: '身份',
  preference: '偏好',
  event: '事件',
  fact: '事实',
  convention: '约定',
  joke: '梗',
  relation: '关系',
};
const LAYER_LABELS = {
  member: '成员',
  group: '群',
  relation: '关系',
  episode: '事件',
};
const REL_LABELS = {
  likes: '喜欢',
  dislikes: '不喜欢',
  knows: '认识',
  member_of: '属于',
  discussed: '聊过',
  plays: '在玩',
  related_to: '相关',
};

const typeColor = (type) => TYPE_COLORS[type] ?? '#94a3b8';
const typeLabel = (type) => TYPE_LABELS[type] ?? type ?? '未知';

/** 模块级布局服务引用：apply 时从 ctx 捕获，供入口点击跳转。 */
let layoutRef = null;

function safeGet(ctx, name) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get(name) : undefined;
  } catch {
    return undefined;
  }
}

function safeStorageGet(key) {
  try {
    if (typeof localStorage === 'undefined') return '';
    return localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

function safeStorageSet(key, value) {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(key, value);
  } catch {
    /* 隐私模式等：忽略 */
  }
}

/** 打开主面板（layout.selectPanel；服务缺失时静默）。 */
function openMemoryPanel() {
  try {
    layoutRef?.selectPanel?.(PANEL_ID);
  } catch (err) {
    console.warn('[qq-memory] 打开面板失败（layout 服务不可用？）', err);
  }
}

// ────────────────────────── 样式 ──────────────────────────

function installStyles() {
  if (typeof document === 'undefined') return;
  if (document.getElementById(STYLE_ID) !== null) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
.qqm-root, .qqm-onboarding, .qqm-settings {
  --qqm-border: var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.28));
  --qqm-border-soft: var(--dsw-alias-border-l, rgba(128, 128, 128, 0.16));
  --qqm-text: var(--dsw-alias-label-primary, #1f2329);
  --qqm-text-2: var(--dsw-alias-label-secondary, rgba(31, 35, 41, 0.72));
  --qqm-text-3: var(--dsw-alias-label-tertiary, rgba(31, 35, 41, 0.52));
  --qqm-brand: var(--dsw-alias-brand, #4d6bfe);
  --qqm-hover: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.12));
  --qqm-bg: var(--dsw-alias-bg-layer-1, rgba(128, 128, 128, 0.04));
  --qqm-input: var(--dsw-alias-bg-input, rgba(128, 128, 128, 0.08));
  --qqm-danger: var(--dsw-alias-danger, #e5484d);
}
.qqm-root {
  box-sizing: border-box; display: flex; flex-direction: column; gap: 10px;
  height: 100%; min-height: 420px; padding: 12px 14px 14px;
  color: var(--qqm-text); font-size: 13px; line-height: 1.5;
}
.qqm-root * { box-sizing: border-box; }
.qqm-root button, .qqm-root select, .qqm-root input { font: inherit; color: inherit; }
.qqm-top { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; flex: none; }
.qqm-title { font-size: 15px; font-weight: 600; margin-right: 2px; }
.qqm-spacer { flex: 1; }
.qqm-select {
  height: 30px; min-width: 140px; max-width: 260px; padding: 0 8px;
  border-radius: 8px; border: 1px solid var(--qqm-border); background: var(--qqm-input);
  outline: none;
}
.qqm-select:focus-visible { border-color: var(--qqm-brand); }
.qqm-input {
  height: 30px; padding: 0 10px; border-radius: 8px; min-width: 160px;
  border: 1px solid var(--qqm-border); background: var(--qqm-input); outline: none;
}
.qqm-input:focus { border-color: var(--qqm-brand); }
.qqm-btn {
  height: 30px; padding: 0 12px; border-radius: 8px; cursor: pointer;
  border: 1px solid var(--qqm-border); background: transparent;
  transition: background-color .15s ease, border-color .15s ease, opacity .15s ease;
}
.qqm-btn:hover:not(:disabled) { background: var(--qqm-hover); }
.qqm-btn:disabled { opacity: .5; cursor: default; }
.qqm-btn--primary { border-color: transparent; background: var(--qqm-brand); color: #fff; font-weight: 500; }
.qqm-btn--primary:hover:not(:disabled) { background: var(--dsw-alias-brand-strong, #3b5cf0); }
.qqm-btn--ghost { border-color: transparent; background: transparent; color: var(--qqm-text-2); }
.qqm-btn--ghost:hover:not(:disabled) { background: var(--qqm-hover); color: var(--qqm-text); }
.qqm-badges { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.qqm-badge {
  display: inline-flex; align-items: center; gap: 4px; height: 22px; padding: 0 8px;
  border-radius: 999px; font-size: 11px; color: var(--qqm-text-2);
  background: var(--qqm-bg); border: 1px solid var(--qqm-border-soft);
  white-space: nowrap;
}
.qqm-badge--error { color: var(--qqm-danger); border-color: var(--qqm-danger); }
.qqm-notice {
  flex: none; display: flex; align-items: center; gap: 8px; padding: 6px 10px;
  border-radius: 8px; font-size: 12px; border: 1px solid var(--qqm-border-soft);
  background: var(--qqm-bg);
}
.qqm-notice--error { color: var(--qqm-danger); border-color: var(--qqm-danger); }
.qqm-notice-close { margin-left: auto; border: none; background: none; cursor: pointer; color: inherit; opacity: .7; }
.qqm-main {
  flex: 1; min-height: 240px; display: grid; gap: 10px;
  grid-template-columns: minmax(0, 1fr) minmax(250px, 330px);
}
.qqm-graph-pane {
  position: relative; min-height: 0; display: flex; flex-direction: column;
  border: 1px solid var(--qqm-border-soft); border-radius: 12px; overflow: hidden;
  background: var(--qqm-bg);
}
.qqm-graph-toolbar {
  flex: none; display: flex; flex-wrap: wrap; align-items: center; gap: 8px;
  padding: 6px 10px; border-bottom: 1px solid var(--qqm-border-soft); font-size: 12px;
  color: var(--qqm-text-2);
}
.qqm-legend { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.qqm-legend-item { display: inline-flex; align-items: center; gap: 4px; }
.qqm-legend-dot { width: 8px; height: 8px; border-radius: 999px; flex: none; }
.qqm-canvas-wrap { position: relative; flex: 1; min-height: 0; }
.qqm-canvas { display: block; width: 100%; height: 100%; cursor: grab; touch-action: none; }
.qqm-canvas-empty {
  position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
  padding: 20px; text-align: center; font-size: 12px; color: var(--qqm-text-3);
  pointer-events: none;
}
.qqm-detail {
  min-height: 0; overflow: auto; border: 1px solid var(--qqm-border-soft);
  border-radius: 12px; padding: 10px 12px; background: var(--qqm-bg);
}
.qqm-detail-head { display: flex; align-items: center; gap: 6px; margin-bottom: 8px; flex-wrap: wrap; }
.qqm-detail-back { height: 22px; padding: 0 8px; font-size: 11px; }
.qqm-detail-title { font-size: 14px; font-weight: 600; margin: 0; word-break: break-all; }
.qqm-type-badge {
  flex: none; padding: 0 7px; height: 20px; line-height: 20px; border-radius: 999px;
  font-size: 11px; color: #fff;
}
.qqm-section { margin-top: 10px; }
.qqm-section-title { margin: 0 0 4px; font-size: 12px; font-weight: 600; color: var(--qqm-text-2); }
.qqm-kv { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 2px 10px; font-size: 12px; }
.qqm-kv dt { color: var(--qqm-text-3); }
.qqm-kv dd { margin: 0; word-break: break-all; }
.qqm-rel, .qqm-mem {
  display: flex; flex-direction: column; gap: 1px; width: 100%; text-align: left;
  padding: 6px 8px; margin-bottom: 4px; border-radius: 8px; cursor: pointer;
  border: 1px solid var(--qqm-border-soft); background: transparent;
}
.qqm-rel:hover, .qqm-mem:hover { background: var(--qqm-hover); }
.qqm-rel-head { display: flex; align-items: center; gap: 6px; font-size: 12px; }
.qqm-rel-type { flex: none; color: var(--qqm-brand); }
.qqm-rel-other { font-weight: 500; word-break: break-all; }
.qqm-mem-meta { display: flex; flex-wrap: wrap; gap: 6px; font-size: 11px; color: var(--qqm-text-3); }
.qqm-mem-content { font-size: 12px; word-break: break-word; }
.qqm-detail-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
.qqm-muted { color: var(--qqm-text-3); font-size: 12px; }
.qqm-error { color: var(--qqm-danger); font-size: 12px; }
.qqm-bottom {
  flex: none; display: flex; flex-direction: column; min-height: 0;
  max-height: 38%; border: 1px solid var(--qqm-border-soft); border-radius: 12px;
  overflow: hidden; background: var(--qqm-bg);
}
.qqm-tabs { flex: none; display: flex; gap: 2px; padding: 4px 6px 0; border-bottom: 1px solid var(--qqm-border-soft); }
.qqm-tab {
  height: 28px; padding: 0 12px; cursor: pointer; border: none; background: transparent;
  border-radius: 8px 8px 0 0; color: var(--qqm-text-2); font-size: 12px;
}
.qqm-tab:hover { background: var(--qqm-hover); color: var(--qqm-text); }
.qqm-tab--active { color: var(--qqm-text); background: var(--qqm-hover); box-shadow: inset 0 -2px 0 var(--qqm-brand); }
.qqm-tab-body { flex: 1; min-height: 0; overflow: auto; padding: 8px 10px; }
.qqm-list { display: flex; flex-direction: column; gap: 4px; }
.qqm-member-row {
  display: grid; grid-template-columns: minmax(80px, 1.1fr) minmax(0, 2fr) auto auto;
  gap: 10px; align-items: center; width: 100%; text-align: left; padding: 6px 8px;
  border-radius: 8px; border: 1px solid var(--qqm-border-soft); background: transparent;
  cursor: pointer; font-size: 12px;
}
.qqm-member-row:hover { background: var(--qqm-hover); }
.qqm-member-name { font-weight: 500; word-break: break-all; }
.qqm-member-identity { color: var(--qqm-text-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.qqm-member-meta, .qqm-member-time { color: var(--qqm-text-3); white-space: nowrap; font-size: 11px; }
.qqm-episode { padding: 6px 8px; margin-bottom: 6px; border-radius: 8px; border: 1px solid var(--qqm-border-soft); }
.qqm-episode-head { display: flex; flex-wrap: wrap; gap: 8px; font-size: 11px; color: var(--qqm-text-3); }
.qqm-episode-summary { font-size: 12px; margin: 2px 0; word-break: break-word; }
.qqm-tags { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 2px; }
.qqm-tag { font-size: 11px; padding: 0 6px; height: 18px; line-height: 18px; border-radius: 999px; background: var(--qqm-hover); color: var(--qqm-text-2); }
.qqm-search-row { display: flex; gap: 6px; margin-bottom: 8px; }
.qqm-search-row .qqm-input { flex: 1; min-width: 0; }
.qqm-empty { padding: 18px 10px; text-align: center; color: var(--qqm-text-3); font-size: 12px; }
.qqm-onboarding {
  height: 100%; min-height: 320px; display: flex; flex-direction: column;
  align-items: center; justify-content: center; gap: 10px; text-align: center;
  padding: 28px 20px; color: var(--qqm-text);
}
.qqm-onboarding-icon { font-size: 36px; line-height: 1; }
.qqm-onboarding-title { margin: 0; font-size: 16px; font-weight: 600; }
.qqm-onboarding-hint { margin: 0; max-width: 560px; color: var(--qqm-text-2); line-height: 1.7; }
.qqm-onboarding-steps {
  display: flex; flex-wrap: wrap; gap: 8px; justify-content: center; max-width: 640px;
  margin-top: 4px; font-size: 12px; color: var(--qqm-text-2);
}
.qqm-onboarding-step { padding: 6px 10px; border-radius: 999px; border: 1px solid var(--qqm-border-soft); background: var(--qqm-bg); }
.qqm-settings { display: flex; flex-direction: column; gap: 8px; padding: 4px 0 8px; font-size: 13px; line-height: 1.5; color: var(--qqm-text); }
.qqm-settings-head { display: flex; align-items: baseline; gap: 8px; }
.qqm-settings-title { font-size: 14px; font-weight: 600; }
.qqm-onboarding { font-size: 13px; line-height: 1.5; }
.qqm-sticker-grid {
  display: grid; grid-template-columns: repeat(auto-fill, minmax(96px, 1fr)); gap: 8px;
  align-content: start;
}
.qqm-sticker-card {
  margin: 0; min-width: 0; display: flex; flex-direction: column; gap: 4px; padding: 6px;
  border-radius: 10px; border: 1px solid var(--qqm-border-soft); background: var(--qqm-bg);
}
.qqm-sticker-thumb {
  aspect-ratio: 1 / 1; display: flex; align-items: center; justify-content: center;
  overflow: hidden; border-radius: 8px; background: var(--qqm-input);
}
.qqm-sticker-thumb img { max-width: 100%; max-height: 100%; object-fit: contain; }
.qqm-sticker-meta { display: flex; flex-direction: column; gap: 1px; min-width: 0; font-size: 11px; color: var(--qqm-text-3); }
.qqm-sticker-tag { color: var(--qqm-text-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.qqm-sticker-context { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.qqm-sticker-actions { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 2px; }
.qqm-btn--tiny { height: 22px; padding: 0 6px; border-radius: 6px; font-size: 11px; line-height: 20px; }
.qqm-btn--danger { color: var(--qqm-danger); border-color: var(--qqm-danger); }
.qqm-btn--danger:hover:not(:disabled) { background: color-mix(in srgb, var(--qqm-danger) 10%, transparent); }
@media (max-width: 880px) {
  .qqm-main { grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(220px, 1fr) minmax(160px, auto); }
  .qqm-bottom { max-height: 44%; }
  .qqm-member-row { grid-template-columns: minmax(70px, 1fr) minmax(0, 1.5fr); }
  .qqm-member-meta, .qqm-member-time { display: none; }
}
`;
  document.head.appendChild(style);
}

// ────────────────────────── 同源 API ──────────────────────────

/** HTTP 错误（带状态码，便于 404/503 的引导文案分支）。 */
class ApiError extends Error {
  constructor(status, message, payload = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.payload = payload;
  }
}

function buildUrl(path, params = {}) {
  // 相对同源路径：fetch 会按当前文档地址解析（Desktop 下即宿主 webServer）
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    search.set(key, String(value));
  }
  const query = search.toString();
  return query.length > 0 ? `${path}?${query}` : path;
}

async function readJsonResponse(response) {
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const message = payload?.error ? String(payload.error) : `HTTP ${response.status}`;
    throw new ApiError(response.status, message, payload);
  }
  return payload ?? {};
}

async function apiGet(path, params = {}) {
  let response;
  try {
    response = await fetch(buildUrl(path, params), {
      method: 'GET',
      cache: 'no-store',
      credentials: 'same-origin',
      headers: { accept: 'application/json' },
    });
  } catch (err) {
    throw new ApiError(0, `网络请求失败：${err instanceof Error ? err.message : String(err)}`);
  }
  return readJsonResponse(response);
}

async function apiPost(path, body) {
  let response;
  try {
    response = await fetch(buildUrl(path), {
      method: 'POST',
      cache: 'no-store',
      credentials: 'same-origin',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    });
  } catch (err) {
    throw new ApiError(0, `网络请求失败：${err instanceof Error ? err.message : String(err)}`);
  }
  return readJsonResponse(response);
}

const apiStatus = () => apiGet(PATHS.status);
const apiGraph = (groupId, params = {}) => apiGet(PATHS.graph, { groupId, ...params });
const apiMembers = (groupId, params = {}) => apiGet(PATHS.members, { groupId, ...params });
const apiMemories = (groupId, params = {}) => apiGet(PATHS.memories, { groupId, ...params });
const apiTimeline = (groupId, params = {}) => apiGet(PATHS.timeline, { groupId, ...params });
const apiStickers = (groupId, params = {}) => apiGet(PATHS.stickers, { groupId, ...params });
const apiStickerDelete = (groupId, id) => apiPost(PATHS.stickerDelete, { groupId, id });
const apiStickerTag = (groupId, id) => apiPost(PATHS.stickerTag, { groupId, id });

/** 表情包缩略图 URL（同源 GET /sticker-file，带 host 侧防穿越校验）。 */
function stickerFileUrl(groupId, stickerId) {
  const search = new URLSearchParams({ groupId: String(groupId ?? ''), id: String(stickerId ?? '') });
  return `${PATHS.stickerFile}?${search.toString()}`;
}
const apiExtract = (groupId) => apiPost(PATHS.extract, { groupId });
const apiSetTitle = (groupId, title) => apiPost(PATHS.title, { groupId, title });

/** 把异常转成可展示文案。 */
function describeError(err) {
  if (err instanceof ApiError) return err.message;
  return err instanceof Error ? err.message : String(err);
}

// ────────────────────────── 格式化 ──────────────────────────

function formatTime(ts) {
  if (!ts) return '—';
  try {
    return new Date(ts).toLocaleString('zh-CN', {
      month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    });
  } catch {
    return '—';
  }
}

function formatRelative(ts) {
  if (!ts) return '—';
  const delta = Date.now() - Number(ts);
  if (!Number.isFinite(delta)) return '—';
  const abs = Math.max(0, delta);
  const minute = 60 * 1000;
  const hour = 60 * minute;
  const day = 24 * hour;
  if (abs < minute) return '刚刚';
  if (abs < hour) return `${Math.floor(abs / minute)} 分钟前`;
  if (abs < day) return `${Math.floor(abs / hour)} 小时前`;
  if (abs < 30 * day) return `${Math.floor(abs / day)} 天前`;
  return formatTime(ts);
}

function formatRange(start, end) {
  if (!start && !end) return '—';
  return `${formatTime(start)} → ${formatTime(end)}`;
}

function formatCount(value) {
  return Number.isFinite(Number(value)) ? String(Number(value)) : '0';
}

function groupLabel(group) {
  if (group === null || group === undefined) return '';
  const title = typeof group.title === 'string' ? group.title.trim() : '';
  if (title.length > 0) return title;
  const suffix = String(group.id ?? '').replace(/^g_/, '').slice(0, 6);
  return `${group.scope === 'c2c' ? '私聊' : '群'} ${suffix || '未知'}`;
}

// ────────────────────────── Canvas 力导向图 ──────────────────────────

/** 节点半径：salience + degree 共同决定（4~18px 世界坐标）。 */
function nodeRadius(node) {
  const salience = Number(node?.salience);
  const degree = Number(node?.degree);
  const s = Number.isFinite(salience) ? Math.min(1, Math.max(0, salience)) : 0.5;
  const d = Number.isFinite(degree) ? Math.min(12, Math.max(0, degree)) : 0;
  return 4 + s * 7 + d * 0.6;
}

/** 初始化节点位置：黄金角螺旋 + 轻微抖动（确定性，不用随机）。 */
function seedNodes(nodes) {
  const count = nodes.length;
  const golden = Math.PI * (3 - Math.sqrt(5));
  const base = Math.max(80, Math.sqrt(Math.max(1, count)) * 55);
  return nodes.map((node, index) => {
    const angle = index * golden;
    const radius = count <= 1 ? 0 : base * Math.sqrt((index + 0.5) / count);
    return {
      id: String(node.id ?? index),
      name: String(node.name ?? node.id ?? '未命名'),
      type: String(node.type ?? 'thing'),
      salience: Number(node.salience ?? 0.5),
      degree: Number(node.degree ?? 0),
      refId: node.refId ?? null,
      raw: node,
      radius: nodeRadius(node),
      x: Math.cos(angle) * radius,
      y: Math.sin(angle) * radius,
      vx: 0,
      vy: 0,
    };
  });
}

function createSim(nodes, edges) {
  const simNodes = seedNodes(Array.isArray(nodes) ? nodes : []);
  const byId = new Map(simNodes.map((node) => [node.id, node]));
  const simEdges = [];
  for (const edge of Array.isArray(edges) ? edges : []) {
    const a = byId.get(String(edge.srcId ?? ''));
    const b = byId.get(String(edge.dstId ?? ''));
    if (a === undefined || b === undefined || a === b) continue;
    simEdges.push({
      id: String(edge.id ?? `${a.id}->${b.id}`),
      relType: edge.relType ?? 'related_to',
      weight: Math.min(1, Math.max(0, Number(edge.weight ?? 0.5))),
      evidenceCount: Number(edge.evidenceCount ?? 1),
      a,
      b,
    });
  }
  return {
    nodes: simNodes,
    edges: simEdges,
    byId,
    scale: 1,
    offsetX: 0,
    offsetY: 0,
    alpha: 1,
    width: 0,
    height: 0,
    dpr: 1,
    selectedId: null,
    hoverId: null,
    drag: null,
    pan: null,
    pressed: null,
    fitted: false,
    theme: { label: '#1f2329', brand: '#4d6bfe', edge: 'rgba(128, 128, 128, 0.5)' },
  };
}

/** 一步力导向迭代：O(n²) 斥力 + 边弹簧 + 向心引力 + 阻尼。 */
function stepSimulation(sim) {
  const nodes = sim.nodes;
  const count = nodes.length;
  if (count === 0) {
    sim.alpha = 0;
    return;
  }
  const repulsion = 2400;
  const gravity = 0.0016;
  const spring = 0.012;
  for (let i = 0; i < count; i += 1) {
    const a = nodes[i];
    for (let j = i + 1; j < count; j += 1) {
      const b = nodes[j];
      let dx = b.x - a.x;
      let dy = b.y - a.y;
      let distanceSq = dx * dx + dy * dy;
      if (distanceSq < 0.01) {
        dx = ((i % 2 === 0) ? 1 : -1) * 0.4;
        dy = ((j % 2 === 0) ? 1 : -1) * 0.4;
        distanceSq = 0.32;
      }
      const distance = Math.sqrt(distanceSq);
      const force = Math.min(repulsion / distanceSq, 14);
      const fx = (dx / distance) * force;
      const fy = (dy / distance) * force;
      a.vx -= fx;
      a.vy -= fy;
      b.vx += fx;
      b.vy += fy;
    }
  }
  for (const edge of sim.edges) {
    const a = edge.a;
    const b = edge.b;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const distance = Math.hypot(dx, dy) || 0.01;
    const rest = 46 + a.radius + b.radius + (1 - edge.weight) * 50;
    const force = (distance - rest) * spring * (0.45 + edge.weight);
    const fx = (dx / distance) * force;
    const fy = (dy / distance) * force;
    a.vx += fx;
    a.vy += fy;
    b.vx -= fx;
    b.vy -= fy;
  }
  for (const node of nodes) {
    if (node === sim.drag) {
      node.vx = 0;
      node.vy = 0;
      continue;
    }
    node.vx -= node.x * gravity;
    node.vy -= node.y * gravity;
    node.vx *= 0.82;
    node.vy *= 0.82;
    const speed = Math.hypot(node.vx, node.vy);
    if (speed > 26) {
      node.vx = (node.vx / speed) * 26;
      node.vy = (node.vy / speed) * 26;
    }
    node.x += node.vx * (0.25 + sim.alpha);
    node.y += node.vy * (0.25 + sim.alpha);
  }
  sim.alpha *= 0.965;
  if (sim.alpha < 0.02) sim.alpha = 0;
}

function toScreenX(sim, wx) {
  return wx * sim.scale + sim.offsetX;
}

function toScreenY(sim, wy) {
  return wy * sim.scale + sim.offsetY;
}

function fitView(sim) {
  const nodes = sim.nodes;
  if (nodes.length === 0 || sim.width <= 0 || sim.height <= 0) {
    sim.scale = 1;
    sim.offsetX = sim.width / 2;
    sim.offsetY = sim.height / 2;
    return;
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const node of nodes) {
    minX = Math.min(minX, node.x - node.radius);
    minY = Math.min(minY, node.y - node.radius);
    maxX = Math.max(maxX, node.x + node.radius);
    maxY = Math.max(maxY, node.y + node.radius);
  }
  const padding = 40;
  const boundsW = Math.max(1, maxX - minX);
  const boundsH = Math.max(1, maxY - minY);
  const raw = Math.min((sim.width - padding * 2) / boundsW, (sim.height - padding * 2) / boundsH);
  sim.scale = Math.min(2.4, Math.max(0.15, Number.isFinite(raw) ? raw : 1));
  sim.offsetX = sim.width / 2 - ((minX + maxX) / 2) * sim.scale;
  sim.offsetY = sim.height / 2 - ((minY + maxY) / 2) * sim.scale;
}

function focusNode(sim, nodeId) {
  const node = sim.byId.get(String(nodeId ?? ''));
  if (node === undefined || sim.width <= 0) return;
  sim.scale = Math.max(0.9, Math.min(2.2, sim.scale));
  sim.offsetX = sim.width / 2 - node.x * sim.scale;
  sim.offsetY = sim.height / 2 - node.y * sim.scale;
}

/** 命中测试（屏幕坐标）；返回最近的节点或 null。 */
function hitTest(sim, sx, sy) {
  let best = null;
  let bestDistance = Infinity;
  for (const node of sim.nodes) {
    const nx = toScreenX(sim, node.x);
    const ny = toScreenY(sim, node.y);
    const radius = Math.max(6, node.radius * Math.min(1.6, Math.max(0.6, sim.scale))) + 4;
    const distance = Math.hypot(sx - nx, sy - ny);
    if (distance <= radius && distance < bestDistance) {
      best = node;
      bestDistance = distance;
    }
  }
  return best;
}

/** 绘制一帧。 */
function drawSim(sim, ctx) {
  if (sim.width <= 0 || sim.height <= 0) return;
  const { width, height, dpr, scale } = sim;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  const theme = sim.theme;
  const selected = sim.selectedId ? sim.byId.get(String(sim.selectedId)) : null;
  const hover = sim.hoverId ? sim.byId.get(String(sim.hoverId)) : null;

  // 边：透明度 / 线宽按 weight；选中节点的邻居边高亮
  for (const edge of sim.edges) {
    const ax = toScreenX(sim, edge.a.x);
    const ay = toScreenY(sim, edge.a.y);
    const bx = toScreenX(sim, edge.b.x);
    const by = toScreenY(sim, edge.b.y);
    const incident = selected !== null && (edge.a === selected || edge.b === selected);
    ctx.beginPath();
    ctx.moveTo(ax, ay);
    ctx.lineTo(bx, by);
    ctx.lineWidth = incident ? 1.6 + edge.weight * 1.6 : 0.6 + edge.weight * 1.6;
    ctx.strokeStyle = incident ? theme.brand : `rgba(128, 136, 150, ${0.14 + edge.weight * 0.3})`;
    ctx.globalAlpha = incident ? 0.7 : 1;
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  // 节点
  for (const node of sim.nodes) {
    const sx = toScreenX(sim, node.x);
    const sy = toScreenY(sim, node.y);
    const radius = node.radius * Math.min(1.6, Math.max(0.6, scale));
    const color = typeColor(node.type);
    const isSelected = selected === node;
    const isHover = hover === node;
    if (isSelected) {
      ctx.beginPath();
      ctx.arc(sx, sy, radius + 5, 0, Math.PI * 2);
      ctx.fillStyle = `${color}33`;
      ctx.fill();
    }
    ctx.beginPath();
    ctx.arc(sx, sy, radius, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.globalAlpha = isSelected || isHover ? 1 : 0.88;
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.lineWidth = isSelected ? 2.4 : 1;
    ctx.strokeStyle = isSelected ? theme.brand : 'rgba(255, 255, 255, 0.55)';
    ctx.stroke();
  }

  // 标签：缩放足够大 / 重要节点 / 选中或悬停时显示
  ctx.textAlign = 'center';
  ctx.textBaseline = 'bottom';
  for (const node of sim.nodes) {
    const isSelected = selected === node;
    const isHover = hover === node;
    const show = isSelected || isHover || scale >= 0.85 || node.salience >= 0.62 || node.degree >= 4;
    if (!show) continue;
    const sx = toScreenX(sim, node.x);
    const sy = toScreenY(sim, node.y) - node.radius * Math.min(1.6, Math.max(0.6, scale)) - 3;
    const text = node.name.length > 12 ? `${node.name.slice(0, 12)}…` : node.name;
    ctx.font = `${isSelected ? '600 ' : ''}11px system-ui, -apple-system, "PingFang SC", sans-serif`;
    ctx.fillStyle = theme.label;
    ctx.globalAlpha = isSelected || isHover ? 1 : 0.78;
    ctx.fillText(text, sx, sy);
    ctx.globalAlpha = 1;
  }
}

/** 从画布读取主题色（标签/品牌色），带兜底。 */
function readTheme(canvas) {
  const fallback = { label: '#1f2329', brand: '#4d6bfe', edge: 'rgba(128, 128, 128, 0.5)' };
  try {
    const canvasStyle = typeof window !== 'undefined' ? window.getComputedStyle(canvas) : null;
    const rootStyle = typeof document !== 'undefined' ? window.getComputedStyle(document.documentElement) : null;
    const brand = rootStyle?.getPropertyValue('--dsw-alias-brand')?.trim();
    return {
      label: canvasStyle?.color || fallback.label,
      brand: brand && brand.length > 0 ? brand : fallback.brand,
      edge: fallback.edge,
    };
  } catch {
    return fallback;
  }
}

/**
 * 力导向图画布组件。
 *
 * @param {object} props
 * @param {object[]} props.nodes 图谱节点（repo.graph 形状）
 * @param {object[]} props.edges 图谱边
 * @param {string|null} props.selectedId 选中节点 id
 * @param {(id: string|null) => void} props.onSelect 点击选中/取消
 * @param {number} props.layoutNonce 变化时重新布局
 * @param {{id: string, seq: number}|null} props.focusRequest 请求聚焦某节点
 * @param {object|null} [props.overlay] 画布上的覆盖层（如加载失败提示）
 */
function GraphCanvas({ nodes, edges, selectedId, onSelect, layoutNonce, focusRequest, overlay = null }) {
  const wrapRef = useRef(null);
  const canvasRef = useRef(null);
  const engineRef = useRef(null);
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;

  useEffect(() => {
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    if (wrap === null || canvas === null || typeof canvas.getContext !== 'function') return undefined;
    const ctx = canvas.getContext('2d');
    if (ctx === null) return undefined;

    const sim = createSim(nodes, edges);
    sim.selectedId = selectedId ?? null;
    sim.theme = readTheme(canvas);
    let rafId = 0;
    let disposed = false;

    const draw = () => drawSim(sim, ctx);
    const loop = () => {
      rafId = 0;
      if (disposed) return;
      const active = sim.alpha > 0.02 || sim.drag !== null || sim.pan !== null;
      if (sim.alpha > 0.02) stepSimulation(sim);
      draw();
      if (active) rafId = requestAnimationFrame(loop);
    };
    const ensureLoop = () => {
      if (disposed) return;
      if (rafId === 0) rafId = requestAnimationFrame(loop);
    };

    const resize = () => {
      const nextW = Math.max(120, Math.round(wrap.clientWidth || 0));
      const nextH = Math.max(120, Math.round(wrap.clientHeight || 0));
      const dpr = typeof window !== 'undefined' ? Math.min(2, Math.max(1, window.devicePixelRatio || 1)) : 1;
      const prevW = sim.width;
      const prevH = sim.height;
      canvas.width = Math.round(nextW * dpr);
      canvas.height = Math.round(nextH * dpr);
      sim.width = nextW;
      sim.height = nextH;
      sim.dpr = dpr;
      if (!sim.fitted) {
        // 首次拿到真实尺寸后再自适应，避免 0 尺寸时算出的视图偏移
        fitView(sim);
        sim.fitted = true;
      } else {
        // 容器尺寸变化时保持中心点视觉稳定
        sim.offsetX += (nextW - prevW) / 2;
        sim.offsetY += (nextH - prevH) / 2;
      }
      sim.theme = readTheme(canvas);
      draw();
    };

    const localPoint = (event) => {
      const rect = canvas.getBoundingClientRect();
      return { x: event.clientX - rect.left, y: event.clientY - rect.top };
    };

    const onPointerDown = (event) => {
      const point = localPoint(event);
      const hit = hitTest(sim, point.x, point.y);
      try {
        canvas.setPointerCapture?.(event.pointerId);
      } catch {
        /* 忽略 */
      }
      if (hit !== null) {
        sim.drag = hit;
        sim.pressed = { id: hit.id, x: point.x, y: point.y, moved: false };
        sim.alpha = Math.max(sim.alpha, 0.3);
        canvas.style.cursor = 'grabbing';
      } else {
        sim.pan = { x: point.x, y: point.y, offsetX: sim.offsetX, offsetY: sim.offsetY, moved: false };
        canvas.style.cursor = 'grabbing';
      }
      ensureLoop();
    };

    const onPointerMove = (event) => {
      const point = localPoint(event);
      if (sim.drag !== null) {
        if (sim.pressed !== null && Math.hypot(point.x - sim.pressed.x, point.y - sim.pressed.y) > 3) {
          sim.pressed.moved = true;
        }
        sim.drag.x = (point.x - sim.offsetX) / sim.scale;
        sim.drag.y = (point.y - sim.offsetY) / sim.scale;
        sim.drag.vx = 0;
        sim.drag.vy = 0;
        sim.alpha = Math.max(sim.alpha, 0.24);
        ensureLoop();
        return;
      }
      if (sim.pan !== null) {
        const dx = point.x - sim.pan.x;
        const dy = point.y - sim.pan.y;
        if (Math.abs(dx) > 3 || Math.abs(dy) > 3) sim.pan.moved = true;
        sim.offsetX = sim.pan.offsetX + dx;
        sim.offsetY = sim.pan.offsetY + dy;
        ensureLoop();
        return;
      }
      const hover = hitTest(sim, point.x, point.y);
      const nextHoverId = hover === null ? null : hover.id;
      if (nextHoverId !== sim.hoverId) {
        sim.hoverId = nextHoverId;
        canvas.style.cursor = hover === null ? 'grab' : 'pointer';
        ensureLoop();
      }
    };

    const endPointer = () => {
      if (sim.drag !== null) {
        sim.drag.vx = 0;
        sim.drag.vy = 0;
        sim.drag = null;
        sim.alpha = Math.max(sim.alpha, 0.12);
      }
      if (sim.pressed !== null) {
        if (!sim.pressed.moved) onSelectRef.current?.(sim.pressed.id);
        sim.pressed = null;
      } else if (sim.pan !== null && !sim.pan.moved) {
        onSelectRef.current?.(null);
      }
      sim.pan = null;
      canvas.style.cursor = 'grab';
      ensureLoop();
    };

    const onPointerUp = () => endPointer();
    const onPointerLeave = () => {
      if (sim.drag === null && sim.pan === null) {
        if (sim.hoverId !== null) {
          sim.hoverId = null;
          ensureLoop();
        }
      }
    };

    const onWheel = (event) => {
      event.preventDefault();
      const point = localPoint(event);
      const factor = Math.exp(-event.deltaY * 0.0014);
      const nextScale = Math.min(4, Math.max(0.15, sim.scale * factor));
      const worldX = (point.x - sim.offsetX) / sim.scale;
      const worldY = (point.y - sim.offsetY) / sim.scale;
      sim.scale = nextScale;
      sim.offsetX = point.x - worldX * nextScale;
      sim.offsetY = point.y - worldY * nextScale;
      ensureLoop();
    };

    const onDoubleClick = (event) => {
      const point = localPoint(event);
      const hit = hitTest(sim, point.x, point.y);
      if (hit !== null) {
        sim.scale = Math.min(2.2, Math.max(1.2, sim.scale * 1.4));
        sim.offsetX = sim.width / 2 - hit.x * sim.scale;
        sim.offsetY = sim.height / 2 - hit.y * sim.scale;
        ensureLoop();
      }
    };

    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', onPointerUp);
    canvas.addEventListener('pointercancel', onPointerUp);
    canvas.addEventListener('pointerleave', onPointerLeave);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.addEventListener('dblclick', onDoubleClick);

    let observer = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => resize());
      observer.observe(wrap);
    } else if (typeof window !== 'undefined') {
      window.addEventListener('resize', resize);
    }
    resize();

    engineRef.current = {
      sim,
      redraw: () => {
        draw();
        ensureLoop();
      },
      fit: () => {
        fitView(sim);
        ensureLoop();
      },
      focus: (id) => {
        focusNode(sim, id);
        ensureLoop();
      },
    };
    // 先同步预迭代到稳定布局，再自适应视图：避免初始几帧节点飞出画布
    for (let step = 0; step < 160; step += 1) stepSimulation(sim);
    sim.alpha = 0;
    fitView(sim);
    draw();
    ensureLoop();

    return () => {
      disposed = true;
      if (rafId !== 0) cancelAnimationFrame(rafId);
      if (observer !== null) observer.disconnect();
      else if (typeof window !== 'undefined') window.removeEventListener('resize', resize);
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('pointercancel', onPointerUp);
      canvas.removeEventListener('pointerleave', onPointerLeave);
      canvas.removeEventListener('wheel', onWheel);
      canvas.removeEventListener('dblclick', onDoubleClick);
      engineRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nodes, edges, layoutNonce]);

  useEffect(() => {
    const engine = engineRef.current;
    if (engine === null) return;
    engine.sim.selectedId = selectedId ?? null;
    engine.redraw();
  }, [selectedId]);

  useEffect(() => {
    const engine = engineRef.current;
    if (engine === null || focusRequest === null || focusRequest === undefined) return;
    engine.focus(focusRequest.id);
  }, [focusRequest]);

  const hasNodes = Array.isArray(nodes) && nodes.length > 0;
  const overlayContent = overlay !== null && overlay !== undefined
    ? overlay
    : (hasNodes ? null : '图谱还是空的：群里聊几句 → 提炼后这里会出现成员、话题与关系。');
  return h(
    'div',
    { className: 'qqm-canvas-wrap', ref: wrapRef },
    h('canvas', { className: 'qqm-canvas', ref: canvasRef }),
    overlayContent !== null && overlayContent !== undefined
      ? h('div', { className: 'qqm-canvas-empty' }, overlayContent)
      : null,
  );
}

/** 图谱面板（工具栏 + 画布 + 空态），对 GraphCanvas 做一层包装。 */
function GraphPane({ nodes, edges, selectedId, onSelect, layoutNonce, focusRequest, loading, error, onRetry, onRelayout }) {
  const types = useMemo(() => {
    const found = new Set();
    for (const node of nodes ?? []) {
      if (node && node.type) found.add(node.type);
    }
    return [...found].slice(0, 8);
  }, [nodes]);

  return h(
    'section',
    { className: 'qqm-graph-pane' },
    h(
      'div',
      { className: 'qqm-graph-toolbar' },
      h('span', null, `关系图 · ${formatCount((nodes ?? []).length)} 节点 / ${formatCount((edges ?? []).length)} 关系`),
      h(
        'span',
        { className: 'qqm-legend' },
        types.map((type) => h(
          'span',
          { key: type, className: 'qqm-legend-item' },
          h('span', { className: 'qqm-legend-dot', style: { background: typeColor(type) } }),
          typeLabel(type),
        )),
      ),
      h('span', { className: 'qqm-spacer' }),
      h('button', { type: 'button', className: 'qqm-btn qqm-btn--ghost', onClick: onRelayout, title: '重新排布节点' }, '重新布局'),
      h('button', { type: 'button', className: 'qqm-btn qqm-btn--ghost', onClick: onRetry, title: '重新加载当前群图谱' }, loading ? '加载中…' : '刷新图谱'),
    ),
    h(GraphCanvas, {
      nodes: nodes ?? [],
      edges: edges ?? [],
      selectedId,
      onSelect,
      layoutNonce,
      focusRequest,
      overlay: loading === true
        ? '正在加载图谱…'
        : error !== null && error !== undefined
          ? h('span', { className: 'qqm-error' }, `图谱加载失败：${describeError(error)}（点「刷新图谱」重试）`)
          : null,
    }),
  );
}

// ────────────────────────── 详情 / Tab ──────────────────────────

/** 选中节点详情：属性、关系、相关记忆、操作按钮。 */
function NodeDetail({ node, graph, members, detailMemories, detailLoading, onSelect, onFocus, onSearch, onExtract, busy }) {
  if (node === null || node === undefined) {
    return h(
      'aside',
      { className: 'qqm-detail' },
      h('p', { className: 'qqm-muted' }, '点击左侧图谱节点查看属性、关系与相关记忆。'),
      h('div', { className: 'qqm-detail-actions' },
        h('button', { type: 'button', className: 'qqm-btn qqm-btn--primary', disabled: busy, onClick: onExtract }, busy ? '提炼中…' : '手动提炼')),
    );
  }
  const edges = graph?.edges ?? [];
  const nodes = graph?.nodes ?? [];
  const nameById = new Map(nodes.map((item) => [item.id, item]));
  const related = edges.filter((edge) => edge.srcId === node.id || edge.dstId === node.id).slice(0, 30);
  // 图谱 member 节点的 refId 是 members.id（m_xxx），这里同时兼容 openid / 昵称，
  // 否则成员画像永远匹配不上，详情里看不到画像。
  const member = (members ?? []).find((item) => (
    (node.refId && (item.id === node.refId || item.openid === node.refId))
    || (item.displayName && item.displayName === node.name)
  )) ?? null;
  let attributes = node.attributes;
  if (attributes === undefined || attributes === null) attributes = {};
  const attributeEntries = typeof attributes === 'object' && !Array.isArray(attributes)
    ? Object.entries(attributes).slice(0, 12)
    : [];

  return h(
    'aside',
    { className: 'qqm-detail' },
    h(
      'div',
      { className: 'qqm-detail-head' },
      h(
        'button',
        {
          type: 'button',
          className: 'qqm-btn qqm-btn--ghost qqm-detail-back',
          onClick: () => onSelect(null),
          title: '收起详情，回到全局图谱',
        },
        '← 返回图谱',
      ),
      h('span', { className: 'qqm-type-badge', style: { background: typeColor(node.type) } }, typeLabel(node.type)),
      h('h3', { className: 'qqm-detail-title' }, node.name),
    ),
    h(
      'dl',
      { className: 'qqm-kv' },
      h('dt', null, '重要度'), h('dd', null, Number(node.salience ?? 0.5).toFixed(2)),
      h('dt', null, '连接度'), h('dd', null, formatCount(node.degree)),
      h('dt', null, '首次出现'), h('dd', null, formatTime(node.firstSeenAt)),
      h('dt', null, '最近出现'), h('dd', null, formatTime(node.lastSeenAt)),
      member !== null ? h('dt', null, '成员画像') : null,
      member !== null ? h('dd', null, member.profileSummary || member.identity || '—') : null,
    ),
    attributeEntries.length > 0
      ? h(
        'div',
        { className: 'qqm-section' },
        h('p', { className: 'qqm-section-title' }, '属性'),
        h(
          'dl',
          { className: 'qqm-kv' },
          ...attributeEntries.flatMap(([key, value]) => [
            h('dt', { key: `k-${key}` }, key),
            h('dd', { key: `v-${key}` }, typeof value === 'object' ? JSON.stringify(value) : String(value)),
          ]),
        ),
      )
      : null,
    h(
      'div',
      { className: 'qqm-section' },
      h('p', { className: 'qqm-section-title' }, `关系（${related.length}）`),
      related.length === 0
        ? h('p', { className: 'qqm-muted' }, '暂无关系边')
        : related.map((edge) => {
          const otherId = edge.srcId === node.id ? edge.dstId : edge.srcId;
          const other = nameById.get(otherId);
          return h(
            'button',
            {
              key: edge.id,
              type: 'button',
              className: 'qqm-rel',
              onClick: () => onSelect(otherId),
              title: '查看该节点',
            },
            h(
              'span',
              { className: 'qqm-rel-head' },
              h('span', { className: 'qqm-rel-type' }, REL_LABELS[edge.relType] ?? edge.relType),
              h('span', { className: 'qqm-rel-other' }, other?.name ?? String(otherId).slice(0, 8)),
            ),
            h(
              'span',
              { className: 'qqm-mem-meta' },
              h('span', null, `强度 ${(Number(edge.weight ?? 0.5)).toFixed(2)}`),
              h('span', null, `证据 ${formatCount(edge.evidenceCount)}`),
            ),
          );
        }),
    ),
    h(
      'div',
      { className: 'qqm-section' },
      h('p', { className: 'qqm-section-title' }, '相关记忆'),
      detailLoading === true
        ? h('p', { className: 'qqm-muted' }, '检索中…')
        : (detailMemories ?? []).length === 0
          ? h('p', { className: 'qqm-muted' }, '没有匹配的记忆条目')
          : detailMemories.map((memory) => h(
            'div',
            { key: memory.id, className: 'qqm-mem' },
            h('span', { className: 'qqm-mem-content' }, memory.content),
            h(
              'span',
              { className: 'qqm-mem-meta' },
              h('span', null, KIND_LABELS[memory.kind] ?? memory.kind),
              h('span', null, `重要度 ${formatCount(memory.importance)}`),
              h('span', null, formatRelative(memory.updatedAt)),
            ),
          )),
    ),
    h(
      'div',
      { className: 'qqm-detail-actions' },
      h('button', { type: 'button', className: 'qqm-btn', onClick: () => onFocus(node.id) }, '聚焦节点'),
      h('button', { type: 'button', className: 'qqm-btn', onClick: () => onSearch(node.name) }, '搜索相关记忆'),
      h('button', { type: 'button', className: 'qqm-btn qqm-btn--primary', disabled: busy, onClick: onExtract }, busy ? '提炼中…' : '手动提炼'),
    ),
  );
}

function EmptyHint({ children }) {
  return h('div', { className: 'qqm-empty' }, children);
}

function MembersTab({ members, graph, onSelectNode }) {
  if ((members ?? []).length === 0) {
    return h(EmptyHint, null, '还没有成员画像：群里聊几句并完成一次提炼后，成员会出现在这里。');
  }
  const nodes = graph?.nodes ?? [];
  return h(
    'div',
    { className: 'qqm-list' },
    members.map((member) => {
      const node = nodes.find((item) => item.type === 'member' && (item.refId === member.openid || item.name === member.displayName));
      return h(
        'button',
        {
          key: member.id ?? member.openid,
          type: 'button',
          className: 'qqm-member-row',
          onClick: node ? () => onSelectNode(node.id) : undefined,
          title: node ? '在关系图中查看' : '还没有对应的图谱节点',
        },
        h('span', { className: 'qqm-member-name' }, member.displayName || `成员 ${String(member.openid ?? '').slice(-6)}`),
        h('span', { className: 'qqm-member-identity' }, member.identity || member.profileSummary || '—'),
        h('span', { className: 'qqm-member-meta' }, `${formatCount(member.messageCount)} 条 · 置信 ${(Number(member.confidence ?? 0)).toFixed(2)}`),
        h('span', { className: 'qqm-member-time' }, formatRelative(member.lastSeenAt)),
      );
    }),
  );
}

function MemoriesTab({ memories }) {
  if ((memories ?? []).length === 0) {
    return h(EmptyHint, null, '还没有记忆条目：达到提炼阈值后会自动产出，也可以点顶部「手动提炼」。');
  }
  return h(
    'div',
    { className: 'qqm-list' },
    memories.map((memory) => h(
      'div',
      { key: memory.id, className: 'qqm-mem' },
      h('span', { className: 'qqm-mem-content' }, memory.content),
      h(
        'span',
        { className: 'qqm-mem-meta' },
        h('span', null, LAYER_LABELS[memory.layer] ?? memory.layer),
        h('span', null, KIND_LABELS[memory.kind] ?? memory.kind),
        h('span', null, `重要度 ${formatCount(memory.importance)}`),
        h('span', null, `置信 ${(Number(memory.confidence ?? 0)).toFixed(2)}`),
        h('span', null, formatRelative(memory.updatedAt)),
      ),
    )),
  );
}

function TimelineTab({ episodes }) {
  if ((episodes ?? []).length === 0) {
    return h(EmptyHint, null, '还没有事件摘要（episode）：每次提炼会生成一段“最近发生了什么”。');
  }
  return h(
    'div',
    null,
    episodes.map((episode) => h(
      'div',
      { key: episode.id, className: 'qqm-episode' },
      h(
        'div',
        { className: 'qqm-episode-head' },
        h('span', null, formatRange(episode.startedAt, episode.endedAt)),
        h('span', null, `${formatCount(episode.messageCount)} 条消息`),
        episode.mood ? h('span', null, `氛围：${episode.mood}`) : null,
      ),
      h('p', { className: 'qqm-episode-summary' }, episode.summary),
      (episode.topics ?? []).length > 0
        ? h('div', { className: 'qqm-tags' }, (episode.topics ?? []).map((topic, index) => h('span', { key: `${topic}-${index}`, className: 'qqm-tag' }, topic)))
        : null,
      (episode.participants ?? []).length > 0
        ? h('div', { className: 'qqm-tags' }, (episode.participants ?? []).map((person, index) => h('span', { key: `${person.openid ?? index}`, className: 'qqm-tag' }, person.name ?? String(person.openid ?? '').slice(-6))))
        : null,
    )),
  );
}

function StickersTab({
  groupId,
  stickers,
  total,
  loading,
  error,
  busy,
  pendingDeleteId,
  onRequestTag,
  onRequestDelete,
  onCancelDelete,
}) {
  if (loading) return h(EmptyHint, null, '正在加载表情包…');
  if (error !== null && error !== undefined) {
    return h('p', { className: 'qqm-error' }, `表情包加载失败：${describeError(error)}`);
  }
  const items = Array.isArray(stickers) ? stickers : [];
  if (items.length === 0) {
    return h(EmptyHint, null, '还没有收集到表情包，群里多发几张图就有了');
  }
  return h(
    'div',
    null,
    h('p', { className: 'qqm-muted', style: { margin: '0 0 6px' } }, `共 ${formatCount(total ?? items.length)} 张（按收录时间倒序）`),
    h(
      'div',
      { className: 'qqm-sticker-grid' },
      items.map((sticker) => {
        const tags = Array.isArray(sticker.tags) ? sticker.tags : [];
        const label = tags.length > 0 ? tags.join('、') : '未打标签';
        const isTagging = busy?.id === sticker.id && busy?.action === 'tag';
        const isDeleting = busy?.id === sticker.id && busy?.action === 'delete';
        const confirmingDelete = pendingDeleteId === sticker.id;
        return h(
          'figure',
          { key: sticker.id, className: 'qqm-sticker-card', title: sticker.context || label },
          h(
            'div',
            { className: 'qqm-sticker-thumb' },
            h('img', {
              src: stickerFileUrl(groupId, sticker.id),
              alt: sticker.context || label,
              loading: 'lazy',
              decoding: 'async',
              onError: (event) => {
                const target = event?.currentTarget ?? event?.target;
                if (target) target.style.visibility = 'hidden';
              },
            }),
          ),
          h(
            'figcaption',
            { className: 'qqm-sticker-meta' },
            h('span', { className: 'qqm-sticker-tag' }, label),
            sticker.context ? h('span', { className: 'qqm-sticker-context' }, sticker.context) : null,
            h('span', { className: 'qqm-sticker-usage' }, `使用 ${formatCount(sticker.usageCount)} 次`),
            h(
              'div',
              { className: 'qqm-sticker-actions' },
              tags.length === 0
                ? h(
                  'button',
                  {
                    key: 'tag',
                    type: 'button',
                    className: 'qqm-btn qqm-btn--tiny',
                    disabled: busy !== null && busy !== undefined,
                    title: '调用视觉模型给这张未打标签的表情包打标签',
                    onClick: () => onRequestTag(sticker.id),
                  },
                  isTagging ? 'AI 打标中…' : 'AI 打标',
                )
                : null,
              confirmingDelete
                ? h(
                  'button',
                  {
                    key: 'confirm-delete',
                    type: 'button',
                    className: 'qqm-btn qqm-btn--tiny qqm-btn--danger',
                    disabled: busy !== null && busy !== undefined,
                    title: '确认从本群表情包池删除',
                    onClick: () => onRequestDelete(sticker.id),
                  },
                  isDeleting ? '删除中…' : '确认删除',
                )
                : h(
                  'button',
                  {
                    key: 'delete',
                    type: 'button',
                    className: 'qqm-btn qqm-btn--tiny',
                    disabled: busy !== null && busy !== undefined,
                    title: '从本群表情包池删除',
                    onClick: () => onRequestDelete(sticker.id),
                  },
                  '删除',
                ),
              confirmingDelete
                ? h(
                  'button',
                  {
                    key: 'cancel-delete',
                    type: 'button',
                    className: 'qqm-btn qqm-btn--tiny',
                    disabled: busy !== null && busy !== undefined,
                    onClick: onCancelDelete,
                  },
                  '取消',
                )
                : null,
            ),
          ),
        );
      }),
    ),
  );
}

function SearchTab({ query, onQueryChange, onSubmit, results, loading, onSelectNode, graph }) {
  const nodes = graph?.nodes ?? [];
  const memories = results?.memories ?? [];
  const matchedMembers = results?.members ?? [];
  return h(
    'div',
    null,
    h(
      'form',
      {
        className: 'qqm-search-row',
        onSubmit: (event) => {
          event.preventDefault();
          onSubmit(query);
        },
      },
      h('input', {
        className: 'qqm-input',
        type: 'search',
        value: query,
        placeholder: '搜索记忆、成员（回车）',
        onChange: (event) => onQueryChange(event.target.value),
      }),
      h('button', { type: 'submit', className: 'qqm-btn', disabled: loading }, loading ? '搜索中…' : '搜索'),
    ),
    results === null || results === undefined
      ? h(EmptyHint, null, '输入关键词后回车，检索记忆库与成员画像。')
      : results.error
        ? h('p', { className: 'qqm-error' }, `搜索失败：${results.error}`)
        : h(
          'div',
          null,
          h('p', { className: 'qqm-section-title' }, `记忆命中（${memories.length}）`),
          memories.length === 0
            ? h('p', { className: 'qqm-muted' }, '没有命中的记忆条目')
            : memories.map((memory) => h(
              'div',
              { key: memory.id, className: 'qqm-mem' },
              h('span', { className: 'qqm-mem-content' }, memory.content),
              h('span', { className: 'qqm-mem-meta' },
                h('span', null, KIND_LABELS[memory.kind] ?? memory.kind),
                h('span', null, `重要度 ${formatCount(memory.importance)}`),
                h('span', null, formatRelative(memory.updatedAt))),
            )),
          h('p', { className: 'qqm-section-title', style: { marginTop: '10px' } }, `成员命中（${matchedMembers.length}）`),
          matchedMembers.length === 0
            ? h('p', { className: 'qqm-muted' }, '没有命中的成员')
            : matchedMembers.map((member) => {
              const node = nodes.find((item) => item.type === 'member' && (item.refId === member.openid || item.name === member.displayName));
              return h(
                'button',
                {
                  key: member.id ?? member.openid,
                  type: 'button',
                  className: 'qqm-member-row',
                  onClick: node ? () => onSelectNode(node.id) : undefined,
                },
                h('span', { className: 'qqm-member-name' }, member.displayName || `成员 ${String(member.openid ?? '').slice(-6)}`),
                h('span', { className: 'qqm-member-identity' }, member.identity || member.profileSummary || '—'),
                h('span', { className: 'qqm-member-meta' }, `置信 ${(Number(member.confidence ?? 0)).toFixed(2)}`),
                h('span', { className: 'qqm-member-time' }, formatRelative(member.lastSeenAt)),
              );
            }),
        ),
  );
}

/** 空库 / 服务缺失的引导页。 */
function Onboarding({ error, stats, onRetry }) {
  const missing = error !== null && error !== undefined && (error.status === 404 || error.status === 503);
  const title = missing ? '群记忆服务未就绪' : '还没有群记忆';
  const hint = missing
    ? '宿主里没有找到 /qq-memory/api 路由：确认 dsh-qq-memory 插件已启用（必要时重启 Desktop），然后点「重新加载」。'
    : 'QQ 群里的消息会先落在本机 SQLite；达到阈值（默认 200 条，或未提炼消息约 6000 token）后自动提炼，也可以随时手动提炼。';
  return h(
    'div',
    { className: 'qqm-onboarding' },
    h('div', { className: 'qqm-onboarding-icon' }, missing ? '🔌' : '🧠'),
    h('h2', { className: 'qqm-onboarding-title' }, title),
    h('p', { className: 'qqm-onboarding-hint' }, hint),
    h(
      'div',
      { className: 'qqm-onboarding-steps' },
      h('span', { className: 'qqm-onboarding-step' }, '① 在 QQ 群里聊几句'),
      h('span', { className: 'qqm-onboarding-step' }, '② 消息自动入库（L0）'),
      h('span', { className: 'qqm-onboarding-step' }, '③ 提炼出摘要 / 画像 / 图谱'),
    ),
    stats !== null && stats !== undefined
      ? h('p', { className: 'qqm-muted' }, `当前库：${formatCount(stats.messages)} 条消息 · ${formatCount(stats.memories)} 条记忆 · ${formatCount(stats.entities)} 个实体`)
      : null,
    error !== null && error !== undefined && !missing
      ? h('p', { className: 'qqm-error' }, `加载失败：${describeError(error)}`)
      : null,
    h('button', { type: 'button', className: 'qqm-btn qqm-btn--primary', onClick: onRetry }, '重新加载'),
  );
}

// ────────────────────────── 主面板 ──────────────────────────

/**
 * 主面板：群选择 / 状态 / 图谱 / 详情 / 底部 Tab。
 * 数据全部通过同源 fetch 访问 host 路由；接口 404/失败时展示引导文案。
 */
function MemoryPanel() {
  const [status, setStatus] = useState(null);
  const [statusError, setStatusError] = useState(null);
  const [statusLoading, setStatusLoading] = useState(true);
  const [statusNonce, setStatusNonce] = useState(0);
  const [groups, setGroups] = useState([]);
  const [groupId, setGroupId] = useState(() => safeStorageGet(LAST_GROUP_KEY));
  const [dataNonce, setDataNonce] = useState(0);
  const [graph, setGraph] = useState({ nodes: [], edges: [] });
  const [graphError, setGraphError] = useState(null);
  const [graphLoading, setGraphLoading] = useState(false);
  const [members, setMembers] = useState([]);
  const [memories, setMemories] = useState([]);
  const [episodes, setEpisodes] = useState([]);
  const [stickers, setStickers] = useState([]);
  const [stickerTotal, setStickerTotal] = useState(0);
  const [stickersLoading, setStickersLoading] = useState(false);
  const [stickersError, setStickersError] = useState(null);
  const [stickerAction, setStickerAction] = useState(null);
  const [pendingDeleteId, setPendingDeleteId] = useState(null);
  const [selectedId, setSelectedId] = useState(null);
  const [tab, setTab] = useState('members');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(null);
  const [searchInput, setSearchInput] = useState('');
  const [searchResults, setSearchResults] = useState(null);
  const [searchLoading, setSearchLoading] = useState(false);
  const [detailMemories, setDetailMemories] = useState([]);
  const [detailLoading, setDetailLoading] = useState(false);
  const [layoutNonce, setLayoutNonce] = useState(0);
  const [focusRequest, setFocusRequest] = useState(null);
  const [renaming, setRenaming] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const groupIdRef = useRef(groupId);
  groupIdRef.current = groupId;

  // 切群时取消未确认删除/旧请求的忙碌提示；旧请求返回后会按 groupIdRef 丢弃结果。
  useEffect(() => {
    setStickerAction(null);
    setPendingDeleteId(null);
  }, [groupId]);

  const selectedNode = useMemo(
    () => (selectedId ? (graph.nodes ?? []).find((node) => node.id === selectedId) ?? null : null),
    [graph.nodes, selectedId],
  );
  const groupStatus = useMemo(() => {
    const fromGroups = (groups ?? []).find((group) => group.id === groupId);
    if (fromGroups !== undefined) return fromGroups;
    const fromStatus = (status?.groups ?? []).find((group) => group.id === groupId);
    return fromStatus ?? null;
  }, [groups, status, groupId]);

  // 状态 + 群列表
  useEffect(() => {
    let alive = true;
    setStatusLoading(true);
    (async () => {
      try {
        const data = await apiStatus();
        if (!alive) return;
        setStatus(data);
        setStatusError(null);
        const nextGroups = Array.isArray(data?.groups) ? data.groups : [];
        setGroups(nextGroups);
        setGroupId((previous) => {
          if (previous && nextGroups.some((group) => group.id === previous)) return previous;
          return nextGroups[0]?.id ?? '';
        });
      } catch (err) {
        if (!alive) return;
        setStatusError(err);
      } finally {
        if (alive) setStatusLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [statusNonce]);

  // 当前群数据（并行加载 + 各自容错）
  useEffect(() => {
    if (!groupId) {
      setGraph({ nodes: [], edges: [] });
      setMembers([]);
      setMemories([]);
      setEpisodes([]);
      setStickers([]);
      setStickerTotal(0);
      setStickersLoading(false);
      setStickersError(null);
      setGraphError(null);
      setSelectedId(null);
      setSearchResults(null);
      return undefined;
    }
    safeStorageSet(LAST_GROUP_KEY, groupId);
    let alive = true;
    setGraphLoading(true);
    setGraphError(null);
    setSelectedId(null);
    setSearchResults(null);
    setStickersLoading(true);
    (async () => {
      // 并行拉取当前群的全部面板数据；每个数组都必须与下方解构一一对应，
      // 任何一个请求/渲染异常都要在 finally 里解除 loading，否则面板会永远停在「正在加载图谱」。
      try {
        const results = await Promise.allSettled([
          apiGraph(groupId),
          apiMembers(groupId, { limit: 200 }),
          apiMemories(groupId, { limit: 50 }),
          apiTimeline(groupId, { limit: 30 }),
          // 表情包墙是手动管理入口：尽量把当前池子全部拉出来（后端上限 200）。
          apiStickers(groupId, { limit: 200 }),
        ]);
        if (!alive) return;
        const [graphRes, membersRes, memoriesRes, timelineRes, stickersRes] = results;
        if (graphRes.status === 'fulfilled') {
          setGraph({
            nodes: Array.isArray(graphRes.value?.nodes) ? graphRes.value.nodes : [],
            edges: Array.isArray(graphRes.value?.edges) ? graphRes.value.edges : [],
          });
          setGraphError(null);
        } else {
          setGraph({ nodes: [], edges: [] });
          setGraphError(graphRes.reason);
        }
        setMembers(membersRes.status === 'fulfilled' ? (membersRes.value?.members ?? []) : []);
        setMemories(memoriesRes.status === 'fulfilled' ? (memoriesRes.value?.items ?? []) : []);
        setEpisodes(timelineRes.status === 'fulfilled' ? (timelineRes.value?.episodes ?? []) : []);
        if (stickersRes.status === 'fulfilled') {
          setStickers(Array.isArray(stickersRes.value?.items) ? stickersRes.value.items : []);
          setStickerTotal(Number(stickersRes.value?.total ?? 0));
          setStickersError(null);
        } else {
          setStickers([]);
          setStickerTotal(0);
          setStickersError(stickersRes.reason);
        }
      } catch (err) {
        if (alive) setGraphError(err);
      } finally {
        if (alive) {
          setStickersLoading(false);
          setGraphLoading(false);
        }
      }
    })();
    return () => {
      alive = false;
    };
  }, [groupId, dataNonce]);

  // 选中节点的相关记忆
  useEffect(() => {
    if (!groupId || !selectedId) {
      setDetailMemories([]);
      setDetailLoading(false);
      return undefined;
    }
    const node = (graph.nodes ?? []).find((item) => item.id === selectedId);
    if (node === undefined) {
      setDetailMemories([]);
      return undefined;
    }
    let alive = true;
    setDetailLoading(true);
    (async () => {
      try {
        const data = await apiMemories(groupId, { query: node.name, limit: 6 });
        if (!alive) return;
        setDetailMemories(data?.items ?? []);
      } catch {
        if (alive) setDetailMemories([]);
      } finally {
        if (alive) setDetailLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groupId, selectedId, graph.nodes]);

  const refreshAll = useCallback(() => {
    setStatusNonce((value) => value + 1);
    setDataNonce((value) => value + 1);
  }, []);

  const doExtract = useCallback(async () => {
    if (!groupId || busy) return;
    setBusy(true);
    setNotice(null);
    try {
      const result = await apiExtract(groupId);
      const summary = result?.result ?? null;
      const details = [];
      if (Number.isFinite(Number(summary?.messageCount))) details.push(`${Number(summary.messageCount)} 条消息`);
      if (Number.isFinite(Number(summary?.memoryCount))) details.push(`${Number(summary.memoryCount)} 条记忆`);
      setNotice({
        ok: true,
        text: `提炼完成${details.length > 0 ? `：${details.join(' / ')}` : ''}，正在刷新数据…`,
      });
      refreshAll();
    } catch (err) {
      setNotice({ ok: false, text: `手动提炼失败：${describeError(err)}` });
    } finally {
      setBusy(false);
    }
  }, [groupId, busy, refreshAll]);

  const tagSticker = useCallback(async (stickerId) => {
    if (!groupId || stickerAction !== null) return;
    const targetGroupId = groupId;
    setStickerAction({ id: stickerId, action: 'tag' });
    setPendingDeleteId(null);
    setNotice(null);
    try {
      const result = await apiStickerTag(targetGroupId, stickerId);
      if (groupIdRef.current !== targetGroupId) return;
      const tags = Array.isArray(result?.tags) ? result.tags : [];
      setStickers((previous) => previous.map((sticker) => (
        sticker.id === stickerId ? { ...sticker, tags } : sticker
      )));
      setNotice({ ok: true, text: `已为表情包打上标签：${tags.join('、') || '（空）'}` });
    } catch (err) {
      if (groupIdRef.current !== targetGroupId) return;
      const tags = err instanceof ApiError && Array.isArray(err.payload?.tags) ? err.payload.tags : null;
      if (tags !== null) {
        setStickers((previous) => previous.map((sticker) => (
          sticker.id === stickerId ? { ...sticker, tags } : sticker
        )));
      }
      setNotice({ ok: false, text: `AI 打标签失败：${describeError(err)}` });
    } finally {
      if (groupIdRef.current === targetGroupId) {
        setStickerAction((previous) => (
          previous?.id === stickerId && previous?.action === 'tag' ? null : previous
        ));
      }
    }
  }, [groupId, stickerAction]);

  const deleteSticker = useCallback(async (stickerId) => {
    if (!groupId || stickerAction !== null) return;
    const targetGroupId = groupId;
    setStickerAction({ id: stickerId, action: 'delete' });
    setNotice(null);
    try {
      await apiStickerDelete(targetGroupId, stickerId);
      if (groupIdRef.current !== targetGroupId) return;
      setStickers((previous) => previous.filter((sticker) => sticker.id !== stickerId));
      setStickerTotal((previous) => Math.max(0, Number(previous) - 1));
      setPendingDeleteId(null);
      setNotice({ ok: true, text: '已删除这张表情包（之后不会再被历史回填收回来）。' });
    } catch (err) {
      if (groupIdRef.current !== targetGroupId) return;
      setPendingDeleteId(null);
      setNotice({ ok: false, text: `删除表情包失败：${describeError(err)}` });
    } finally {
      if (groupIdRef.current === targetGroupId) {
        setStickerAction((previous) => (
          previous?.id === stickerId && previous?.action === 'delete' ? null : previous
        ));
      }
    }
  }, [groupId, stickerAction]);

  const requestStickerDelete = useCallback((stickerId) => {
    if (!groupId || stickerAction !== null) return;
    if (pendingDeleteId !== stickerId) {
      setPendingDeleteId(stickerId);
      return;
    }
    void deleteSticker(stickerId);
  }, [groupId, stickerAction, pendingDeleteId, deleteSticker]);

  const cancelStickerDelete = useCallback(() => setPendingDeleteId(null), []);

  const beginRename = useCallback(() => {
    if (!groupId || busy) return;
    setTitleDraft(groupStatus?.title ?? '');
    setRenaming(true);
  }, [groupId, busy, groupStatus]);

  const submitRename = useCallback(async () => {
    if (!groupId || busy) return;
    const title = titleDraft.trim();
    if (title.length === 0) return;
    setBusy(true);
    try {
      await apiSetTitle(groupId, title);
      setNotice({ ok: true, text: `群名已更新为「${title}」。` });
      setRenaming(false);
      setStatusNonce((value) => value + 1);
    } catch (err) {
      setNotice({ ok: false, text: `改名失败：${describeError(err)}` });
    } finally {
      setBusy(false);
    }
  }, [groupId, busy, titleDraft]);

  const runSearch = useCallback(async (raw) => {
    const query = String(raw ?? '').trim();
    setSearchInput(raw ?? '');
    setTab('search');
    if (!groupId || query.length === 0) {
      setSearchResults(null);
      return;
    }
    setSearchLoading(true);
    try {
      const data = await apiMemories(groupId, { query, limit: 30 });
      const needle = query.toLowerCase();
      const matchedMembers = (members ?? []).filter((member) => {
        const haystack = [member.displayName, member.identity, member.profileSummary, ...(member.aliases ?? [])]
          .filter((value) => typeof value === 'string' && value.length > 0)
          .join(' ')
          .toLowerCase();
        return haystack.includes(needle);
      });
      setSearchResults({ query, memories: data?.items ?? [], members: matchedMembers });
    } catch (err) {
      setSearchResults({ query, memories: [], members: [], error: describeError(err) });
    } finally {
      setSearchLoading(false);
    }
  }, [groupId, members]);

  const selectNode = useCallback((nodeId) => {
    setSelectedId(nodeId ?? null);
  }, []);

  const focusNodeInGraph = useCallback((nodeId) => {
    setSelectedId(nodeId);
    setFocusRequest({ id: nodeId, seq: Date.now() });
  }, []);

  const onMemberSelect = useCallback((nodeId) => {
    setSelectedId(nodeId);
    setFocusRequest({ id: nodeId, seq: Date.now() });
  }, []);

  // 初始加载失败且没有数据：整页引导
  const fatal = status === null && statusError !== null && !statusLoading;
  if (fatal) {
    return h(Onboarding, {
      error: statusError,
      stats: null,
      onRetry: () => setStatusNonce((value) => value + 1),
    });
  }
  if (status === null && statusLoading) {
    return h('div', { className: 'qqm-onboarding' }, h('p', { className: 'qqm-muted' }, '正在加载群记忆…'));
  }
  const emptyLibrary = (status?.totals?.groups ?? 0) === 0 && groups.length === 0;
  if (emptyLibrary) {
    return h(Onboarding, {
      error: null,
      stats: status?.stats ?? null,
      onRetry: () => setStatusNonce((value) => value + 1),
    });
  }

  const pendingCount = Number(groupStatus?.pending ?? 0);
  const failCount = Number(groupStatus?.failCount ?? 0);
  const lastRun = groupStatus?.lastRun ?? null;
  const lastRunFailed = lastRun !== null && lastRun.status === 'failed';
  const extractEnabled = status?.extractor?.enabled === true;

  return h(
    'div',
    { className: 'qqm-root' },
    h(
      'header',
      { className: 'qqm-top' },
      h('span', { className: 'qqm-title' }, PANEL_LABEL),
      h(
        'select',
        {
          className: 'qqm-select',
          value: groupId,
          onChange: (event) => setGroupId(event.target.value),
          title: '选择要查看的群',
        },
        groups.map((group) => h('option', { key: group.id, value: group.id }, groupLabel(group))),
      ),
      h(GroupStatusBadges, { pending: pendingCount, lastExtractAt: groupStatus?.lastExtractAt, failCount, lastRunFailed, lastRun, extractEnabled }),
      h('span', { className: 'qqm-spacer' }),
      h('button', { type: 'button', className: 'qqm-btn qqm-btn--ghost', onClick: beginRename, disabled: busy, title: '给当前群起个名字' }, '改名'),
      h('button', { type: 'button', className: 'qqm-btn', onClick: refreshAll, disabled: statusLoading || graphLoading, title: '重新加载数据' }, statusLoading || graphLoading ? '刷新中…' : '刷新'),
      h('button', { type: 'button', className: 'qqm-btn qqm-btn--primary', onClick: doExtract, disabled: busy || !groupId || !extractEnabled, title: extractEnabled ? '为当前群立即提炼一批消息' : '提炼服务未启用' }, busy ? '提炼中…' : '手动提炼'),
    ),
    h(
      'form',
      {
        className: 'qqm-search-row',
        style: { flex: 'none', marginBottom: '0' },
        onSubmit: (event) => {
          event.preventDefault();
          void runSearch(searchInput);
        },
      },
      h('input', {
        className: 'qqm-input',
        type: 'search',
        value: searchInput,
        placeholder: '搜索记忆 / 成员，回车打开「搜索」页',
        onChange: (event) => setSearchInput(event.target.value),
      }),
      h('button', { type: 'submit', className: 'qqm-btn', disabled: !groupId || searchLoading }, '搜索'),
    ),
    statusError !== null && status !== null
      ? h(
        'div',
        { className: 'qqm-notice qqm-notice--error' },
        h('span', null, `状态刷新失败：${describeError(statusError)}`),
        h('button', { type: 'button', className: 'qqm-notice-close', title: '重试', onClick: () => setStatusNonce((value) => value + 1) }, '重试'),
      )
      : null,
    notice !== null
      ? h(
        'div',
        { className: `qqm-notice${notice.ok ? '' : ' qqm-notice--error'}` },
        h('span', null, notice.text),
        h('button', { type: 'button', className: 'qqm-notice-close', title: '关闭', onClick: () => setNotice(null) }, '×'),
      )
      : null,
    renaming
      ? h(
        'form',
        {
          className: 'qqm-search-row',
          style: { flex: 'none', marginBottom: '0' },
          onSubmit: (event) => {
            event.preventDefault();
            void submitRename();
          },
        },
        h('input', {
          className: 'qqm-input',
          type: 'text',
          value: titleDraft,
          maxLength: 200,
          placeholder: '给这个群起个名字（显示在群记忆面板）',
          onChange: (event) => setTitleDraft(event.target.value),
          autoFocus: true,
        }),
        h('button', { type: 'submit', className: 'qqm-btn qqm-btn--primary', disabled: busy || titleDraft.trim().length === 0 }, busy ? '保存中…' : '保存'),
        h('button', { type: 'button', className: 'qqm-btn', onClick: () => setRenaming(false), disabled: busy }, '取消'),
      )
      : null,
    h(
      'div',
      { className: 'qqm-main' },
      h(GraphPane, {
        nodes: graph.nodes,
        edges: graph.edges,
        selectedId,
        onSelect: selectNode,
        layoutNonce,
        focusRequest,
        loading: graphLoading,
        error: graphError,
        onRetry: () => setDataNonce((value) => value + 1),
        onRelayout: () => setLayoutNonce((value) => value + 1),
      }),
      h(NodeDetail, {
        node: selectedNode,
        graph,
        members,
        detailMemories,
        detailLoading,
        onSelect: selectNode,
        onFocus: focusNodeInGraph,
        onSearch: (query) => runSearch(query),
        onExtract: doExtract,
        busy,
      }),
    ),
    h(
      'div',
      { className: 'qqm-bottom' },
      h(
        'nav',
        { className: 'qqm-tabs' },
        ...[
          ['members', `成员（${formatCount((members ?? []).length)}）`],
          ['memories', `记忆（${formatCount((memories ?? []).length)}）`],
          ['timeline', `时间线（${formatCount((episodes ?? []).length)}）`],
          ['stickers', `表情包（${formatCount(stickerTotal || (stickers ?? []).length)}）`],
          ['search', '搜索'],
        ].map(([key, label]) => h(
          'button',
          {
            key,
            type: 'button',
            className: `qqm-tab${tab === key ? ' qqm-tab--active' : ''}`,
            onClick: () => setTab(key),
          },
          label,
        )),
      ),
      h(
        'div',
        { className: 'qqm-tab-body' },
        tab === 'members' ? h(MembersTab, { members, graph, onSelectNode: onMemberSelect }) : null,
        tab === 'memories' ? h(MemoriesTab, { memories }) : null,
        tab === 'timeline' ? h(TimelineTab, { episodes }) : null,
        tab === 'stickers'
          ? h(StickersTab, {
            groupId,
            stickers,
            total: stickerTotal,
            loading: stickersLoading,
            error: stickersError,
            busy: stickerAction,
            pendingDeleteId,
            onRequestTag: (stickerId) => { void tagSticker(stickerId); },
            onRequestDelete: requestStickerDelete,
            onCancelDelete: cancelStickerDelete,
          })
          : null,
        tab === 'search'
          ? h(SearchTab, {
            query: searchInput,
            onQueryChange: setSearchInput,
            onSubmit: (value) => void runSearch(value),
            results: searchResults,
            loading: searchLoading,
            onSelectNode: onMemberSelect,
            graph,
          })
          : null,
      ),
    ),
  );
}

/** 顶部状态徽标：待提炼条数 / 最近提炼时间 / 错误。 */
function GroupStatusBadges({ pending, lastExtractAt, failCount, lastRunFailed, lastRun, extractEnabled }) {
  return h(
    'span',
    { className: 'qqm-badges' },
    h('span', { className: 'qqm-badge', title: '尚未被提炼覆盖的消息条数' }, `待提炼 ${formatCount(pending)}`),
    h('span', { className: 'qqm-badge', title: lastExtractAt ? formatTime(lastExtractAt) : '还没有成功提炼过' }, lastExtractAt ? `最近提炼 ${formatRelative(lastExtractAt)}` : '尚未提炼'),
    failCount > 0 || lastRunFailed
      ? h(
        'span',
        { className: 'qqm-badge qqm-badge--error', title: lastRun?.error ?? '提炼失败记录' },
        `失败 ${formatCount(Math.max(failCount, lastRunFailed ? 1 : 0))} 次`,
      )
      : null,
    extractEnabled === false
      ? h('span', { className: 'qqm-badge', title: '配置 extraction.enabled=false 或提炼器未就绪' }, '提炼未启用')
      : null,
  );
}

// ────────────────────────── 槽位组件 / 插件入口 ──────────────────────────

/** 左侧栏入口图标（owner props 提供 size；currentColor 跟随侧栏配色）。 */
function SidebarIcon({ size = 16 } = {}) {
  return h(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      'aria-hidden': true,
      onClick: () => openMemoryPanel(),
    },
    h('circle', { cx: 12, cy: 5, r: 2.4, fill: 'currentColor' }),
    h('circle', { cx: 5, cy: 18, r: 2.4, fill: 'currentColor' }),
    h('circle', { cx: 19, cy: 18, r: 2.4, fill: 'currentColor' }),
    h('path', {
      d: 'M12 7.4 6.6 15.6M12 7.4l5.4 8.2M7.4 18h9.2',
      stroke: 'currentColor',
      strokeWidth: 1.6,
      strokeLinecap: 'round',
    }),
  );
}

/** 设置页栏目（可选席位）：一句简介 + 打开主面板。 */
function SettingsSection() {
  return h(
    'div',
    { className: 'qqm-settings' },
    h('div', { className: 'qqm-settings-head' },
      h('span', { className: 'qqm-settings-title' }, PANEL_LABEL),
      h('span', { className: 'qqm-muted' }, 'QQ 群聊长期记忆 · 分层提炼 · 关系图谱')),
    h('p', { className: 'qqm-muted' }, '全量采集群消息为 L0，按阈值提炼出事件摘要（L1）、成员/群画像（L2）与关系图谱（L3）；回复时自动注入相关记忆。数据只存在本机 SQLite。'),
    h('button', { type: 'button', className: 'qqm-btn qqm-btn--primary', onClick: () => openMemoryPanel() }, '打开群记忆面板'),
  );
}

/** client 插件名（ModuleLoader 以包名标识，这里用 client 半 id）。 */
export const name = 'dsh-qq-memory-client';
/** 依赖的 client 服务；layout 用 ctx.inject 可选探测，不在此声明。 */
export const inject = ['slots'];

/**
 * client 半入口。
 * @param {object} ctx dsh client 插件上下文
 */
export function apply(ctx) {
  installStyles();
  const slots = ctx?.slots;
  const disposers = [];
  const remember = (dispose) => {
    if (typeof dispose === 'function') disposers.push(dispose);
  };

  const registerSlot = (slotName, metadata, component) => {
    if (slots === null || slots === undefined) return;
    if (typeof slots.inject !== 'function' || typeof slots.register !== 'function') return;
    try {
      remember(slots.inject(slotName, () => slots.register(metadata, component)));
    } catch (err) {
      console.warn(`[qq-memory] 注册槽位 ${slotName} 失败`, err);
    }
  };

  // 左侧栏入口 + 主面板（sidebar.panellist 的 row 点击由壳通过 layout.selectPanel 完成；
  // 图标自身再调一次 selectPanel 作为兜底）。
  registerSlot('sidebar.panellist', {
    name: 'sidebar.panellist',
    id: PANEL_ID,
    order: 11,
    label: PANEL_LABEL,
  }, SidebarIcon);
  registerSlot('main', { name: 'main', key: PANEL_ID }, MemoryPanel);
  // 设置页栏目（可选增强，失败不影响主流程）
  registerSlot('settings.section', {
    name: 'settings.section',
    id: PANEL_ID,
    order: 7,
    label: PANEL_LABEL,
  }, SettingsSection);

  // 布局服务：优先 ctx.get，其次官方同款 ctx.inject(['layout'])（服务缺失时静默降级）
  const directLayout = safeGet(ctx, 'layout');
  if (directLayout !== null && directLayout !== undefined) layoutRef = directLayout;
  if (typeof ctx?.inject === 'function') {
    try {
      remember(ctx.inject(['layout'], (pageCtx) => {
        const layout = pageCtx?.layout ?? safeGet(pageCtx ?? ctx, 'layout');
        if (layout !== null && layout !== undefined) layoutRef = layout;
        return () => {
          if (layoutRef === layout) layoutRef = null;
        };
      }));
    } catch (err) {
      console.warn('[qq-memory] 注入 layout 服务失败', err);
    }
  }

  const cleanup = () => {
    layoutRef = null;
    for (const dispose of disposers.reverse()) {
      try {
        dispose();
      } catch (err) {
        console.warn('[qq-memory] client 半卸载失败', err);
      }
    }
    disposers.length = 0;
  };
  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => cleanup, 'qq-memory-client');
  }
}
