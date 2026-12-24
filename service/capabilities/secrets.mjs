import { createHash } from 'node:crypto';
import { newVault, unlockVault, seal, open } from '../crypto.mjs';

const META_KEY = 'cap-secrets/vault.json';
const objectKey = ref => `cap-secrets/objects/${createHash('sha256').update(ref).digest('hex')}`;
const context = ref => `cap-secret:${ref}`;

// 静态密钥使用独立口令、独立密钥和独立对象前缀；能力账本里永远只有 ref 名称。
export class CapabilitySecrets {
  constructor(store) { this.store = store; this.key = null; }

  async meta() {
    const raw = await this.store.get(META_KEY);
    if (!raw) return null;
    try { return JSON.parse(raw.toString('utf8')); } catch { throw new Error('能力密钥库元数据损坏'); }
  }

  async create(password) {
    if (await this.meta()) throw new Error('能力密钥库已经存在');
    const vault = await newVault(String(password || ''));
    const meta = { ...vault.meta, scope: 'cap-secrets' };
    await this.store.put(META_KEY, Buffer.from(JSON.stringify(meta)));
    this.key = vault.key;
  }

  async unlock(password) {
    const meta = await this.meta();
    if (!meta) throw new Error('尚未创建能力密钥库');
    if (meta.scope !== 'cap-secrets') throw new Error('对象不是能力密钥库');
    this.key = await unlockVault(meta, String(password || ''));
  }

  setKey(key) {
    if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('能力密钥库密钥无效');
    this.key = key;
  }

  requireKey() { if (!this.key) throw new Error('能力密钥库尚未解锁'); return this.key; }

  async put(ref, value) {
    if (typeof ref !== 'string' || !ref || ref.length > 300) throw new Error('密钥引用无效');
    if (typeof value !== 'string' || !value || Buffer.byteLength(value) > 64 * 1024) throw new Error('密钥值无效或过长');
    const key = this.requireKey();
    const payload = Buffer.from(JSON.stringify({ value, updatedAt: Date.now() }));
    await this.store.put(objectKey(ref), seal(key, payload, context(ref), { compress: true }));
    return { ref, stored: true };
  }

  async get(ref) {
    if (typeof ref !== 'string' || !ref) return null;
    const key = this.requireKey();
    const raw = await this.store.get(objectKey(ref));
    if (!raw) return null;
    const doc = JSON.parse(open(key, raw, context(ref)).toString('utf8'));
    return typeof doc.value === 'string' ? doc.value : null;
  }
}
