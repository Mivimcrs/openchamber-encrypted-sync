import { createHash } from 'node:crypto';

export const CAPABILITY_KINDS = ['skill', 'plugin', 'extension', 'mcp'];
export const LEDGER_SCHEMA = 1;

const stable = value => {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
  return value;
};
export const stableStringify = value => JSON.stringify(stable(value));

// 只对“能力是什么”取指纹；更新时间、发布设备不属于语义，避免每次同步都被判为变更。
export function fingerprint(record) {
  const semantic = { ...record };
  delete semantic.updatedAt;
  delete semantic.updatedBy;
  return createHash('sha256').update(stableStringify(semantic)).digest('hex');
}

export function validateRecord(record) {
  if (!record || typeof record !== 'object') throw new Error('能力记录必须是对象');
  if (!CAPABILITY_KINDS.includes(record.kind)) throw new Error(`未知能力类型：${record.kind}`);
  if (!record.id || record.id !== `${record.kind}:${record.name}`) throw new Error('能力标识与类型或名称不一致');
  if (!/^[\p{L}\p{N}_.@:+-]+$/u.test(record.name) || record.name.length > 180) throw new Error('能力名称无效');
  if (!/^[\p{L}\p{N}_.@:+-]+$/u.test(record.id) || record.id.length > 200) throw new Error('能力标识无效');
  if (record.platforms && (!Array.isArray(record.platforms) || record.platforms.some(p => !['win32', 'darwin', 'linux'].includes(p)))) throw new Error('能力平台声明无效');
  if (record.devices?.include && record.devices.include.some(d => typeof d !== 'string' || !d)) throw new Error('能力设备包含规则无效');
  if (record.devices?.exclude && record.devices.exclude.some(d => typeof d !== 'string' || !d)) throw new Error('能力设备排除规则无效');
  return record;
}

export function newLedger() {
  return { schema: LEDGER_SCHEMA, rev: 0, capabilities: {}, tombstones: {} };
}

export function normalizeLedger(doc) {
  if (doc == null) return newLedger();
  if (doc.schema !== LEDGER_SCHEMA || typeof doc.rev !== 'number' || !doc.capabilities || typeof doc.capabilities !== 'object') throw new Error('能力账本格式不受支持');
  return { schema: LEDGER_SCHEMA, rev: doc.rev, capabilities: { ...doc.capabilities }, tombstones: doc.tombstones && typeof doc.tombstones === 'object' ? { ...doc.tombstones } : {} };
}

export function isExpected(record, { platform, deviceLabel }) {
  if (record.platforms?.length && !record.platforms.includes(platform)) return false;
  const include = record.devices?.include || [];
  const exclude = record.devices?.exclude || [];
  if (include.length && !include.includes(deviceLabel)) return false;
  if (exclude.includes(deviceLabel)) return false;
  return true;
}

// 账本按能力粒度做三方合并。同一能力两边都改且结果不同就是冲突，绝不按时间挑赢家。
export function mergeLedgers(base, local, remote) {
  base = normalizeLedger(base);
  local = normalizeLedger(local);
  remote = normalizeLedger(remote);
  const ids = new Set([...Object.keys(base.capabilities), ...Object.keys(local.capabilities), ...Object.keys(remote.capabilities),
    ...Object.keys(base.tombstones), ...Object.keys(local.tombstones), ...Object.keys(remote.tombstones)]);
  const capabilities = {};
  const tombstones = {};
  const conflicts = [];
  const fp = record => record ? fingerprint(record) : null;
  for (const id of ids) {
    const b = base.capabilities[id] || null;
    const l = local.capabilities[id] || null;
    const r = remote.capabilities[id] || null;
    const bf = fp(b), lf = fp(l), rf = fp(r);
    let chosen;
    if (lf === bf) chosen = r;
    else if (rf === bf) chosen = l;
    else if (lf === rf) chosen = l;
    else {
      conflicts.push({ id, reason: 'both-modified', local: l, remote: r, base: b });
      chosen = l;
    }
    if (chosen) capabilities[id] = chosen;
    else if (local.tombstones[id] && remote.tombstones[id]) tombstones[id] = { deletedAt: Math.max(local.tombstones[id].deletedAt || 0, remote.tombstones[id].deletedAt || 0) };
    else if (local.tombstones[id] || remote.tombstones[id]) tombstones[id] = local.tombstones[id] || remote.tombstones[id];
  }
  return {
    ledger: { schema: LEDGER_SCHEMA, rev: Math.max(local.rev, remote.rev) + (conflicts.length ? 0 : 1), capabilities, tombstones },
    conflicts,
  };
}

export function assertLedger(doc) {
  const ledger = normalizeLedger(doc);
  for (const record of Object.values(ledger.capabilities)) validateRecord(record);
  return ledger;
}
