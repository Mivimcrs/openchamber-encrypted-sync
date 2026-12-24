import { seal, open } from '../crypto.mjs';
import { normalizeLedger } from './model.mjs';

const LEDGER_KEY = 'capabilities/ledger.oc';
const artifactKey = digest => `capabilities/artifacts/${digest}.oc`;

// 能力账本和制品与旧文件同步分开存放；可复用同一个存储后端和主同步库密钥，
// 但读写的是独立对象，不参与旧的“按更新时间取新”的文件冲突规则。
export class CapabilityRepo {
  constructor({ store, key }) {
    if (!store || !Buffer.isBuffer(key)) throw new Error('能力仓库缺少存储或密钥');
    this.store = store;
    this.key = key;
  }

  async loadLedger() {
    const raw = await this.store.get(LEDGER_KEY);
    if (!raw) return null;
    return normalizeLedger(JSON.parse(open(this.key, raw, 'cap-ledger').toString('utf8')));
  }

  async saveLedger(ledger) {
    const data = Buffer.from(JSON.stringify(normalizeLedger(ledger)));
    await this.store.put(LEDGER_KEY, seal(this.key, data, 'cap-ledger', { compress: true }));
  }

  async putArtifact(buffer, digest) {
    if (!digest) throw new Error('制品缺少内容摘要');
    await this.store.put(artifactKey(digest), seal(this.key, buffer, `cap-artifact:${digest}`, { compress: true }));
  }

  async getArtifact(digest) {
    if (!digest) return null;
    const raw = await this.store.get(artifactKey(digest));
    if (!raw) return null;
    return open(this.key, raw, `cap-artifact:${digest}`);
  }
}
