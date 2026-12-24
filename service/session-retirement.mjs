// 会话不再由加密同步跨机传输：旧台账里的会话键一律视为废弃域，
// 只从预览、上传、应用、删除和修复路径中滤掉，不改动已有台账与远端历史对象。
export const SESSION_KEY_PREFIX = 'sessions/';

export function isSessionKey(key) {
  return typeof key === 'string' && key.startsWith(SESSION_KEY_PREFIX);
}

export function retireSessionSelection(selection = {}) {
  return { ...(selection || {}), sessions: false };
}

export function stripSessionRecords(records) {
  if (!records || typeof records !== 'object') return {};
  return Object.fromEntries(Object.entries(records).filter(([key]) => !isSessionKey(key)));
}

export function stripSessionPendingDeletions(pendingDeletions) {
  return (Array.isArray(pendingDeletions) ? pendingDeletions : []).filter(key => !isSessionKey(key));
}
