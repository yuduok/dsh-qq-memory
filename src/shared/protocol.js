/** host/client 共享协议：HTTP 路由路径与客户端槽位常量（纯常量，零依赖）。 */

export const API_BASE = '/qq-memory/api';

export const PATHS = {
  status: `${API_BASE}/status`,
  groups: `${API_BASE}/groups`,
  graph: `${API_BASE}/graph`,
  members: `${API_BASE}/members`,
  memories: `${API_BASE}/memories`,
  timeline: `${API_BASE}/timeline`,
  extract: `${API_BASE}/extract`,
  title: `${API_BASE}/title`,
  entity: `${API_BASE}/entity`,
  // 表情包：列表（?groupId=&limit=）与安全读图（?groupId=&id=）
  stickers: `${API_BASE}/stickers`,
  stickerFile: `${API_BASE}/sticker-file`,
  // 表情包动作：手动删除（软删除留墓碑）与按需让视觉模型给未打标图补标签
  stickerDelete: `${API_BASE}/sticker-delete`,
  stickerTag: `${API_BASE}/sticker-tag`,
};

/** 左侧栏主面板 id（sidebar.panellist / main 槽位的 key）。 */
export const PANEL_ID = 'qq-memory';

/** 客户端展示名。 */
export const PANEL_LABEL = '群记忆';
