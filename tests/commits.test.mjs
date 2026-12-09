import test from 'node:test';
import assert from 'node:assert/strict';
import { Vault, SyncEngine } from '../service/engine.mjs';
import { seal } from '../service/crypto.mjs';

const key = Buffer.alloc(32, 5);
const id = n => String(n).padStart(40, '0');

// 假存储：list/get 模拟文件夹后端，broken 集合里的键按网盘占位的真实报错抛出。
function makeVault({ root = 'C:\\fake\\sync' } = {}) {
  const files = new Map();
  const reads = [];
  const broken = new Set();
  const store = {
    root,
    async list(prefix) { return [...files.keys()].filter(k => k.startsWith(`${prefix}/`)).sort(); },
    async get(k) {
      reads.push(k);
      if (broken.has(k)) throw new Error(`同步库读取失败：${k}（UNKNOWN, read）`);
      return files.get(k) ?? null;
    },
  };
  const vault = new Vault({ store, key, deviceId: 'dev', readJSON: async () => null });
  const put = commit => files.set(`commits/${commit.id}.oc`, seal(key, Buffer.from(JSON.stringify(commit)), `commit:${commit.id}`, { compress: true }));
  return { vault, store, put, reads, broken, files };
}

const commit = (n, parents = [], records = {}) => ({ version: 1, id: id(n), deviceId: 'dev', createdAt: n, parents, records });

test('loadCommits：提交按父引用算头，不读不存在的文件', async () => {
  const { vault, put } = makeVault();
  put(commit(1, [], { k: { hash: 'h1', updatedAt: 1, deviceId: 'dev', deleted: false } }));
  put(commit(2, [id(1)], { k: { hash: 'h2', updatedAt: 2, deviceId: 'dev', deleted: false } }));
  const { commits, heads, unreadable } = await vault.loadCommits();
  assert.equal(commits.length, 2);
  assert.deepEqual(heads, [id(2)]);
  assert.deepEqual(unreadable, []);
});

test('loadCommits：解析结果缓存，第二轮只读新出现的提交', async () => {
  const { vault, put, reads } = makeVault();
  put(commit(1, [], {}));
  put(commit(2, [id(1)], {}));
  await vault.loadCommits();
  assert.equal(reads.length, 2);
  await vault.loadCommits();
  assert.equal(reads.length, 2); // 没有新文件，一个都不再读
  put(commit(3, [id(2)], {}));
  const { commits, heads } = await vault.loadCommits();
  assert.equal(reads.length, 3);
  assert.equal(commits.length, 3);
  assert.deepEqual(heads, [id(3)]);
});

test('loadCommits：单个提交读不到时跳过它，其余照常合并，并报出文件名', async () => {
  const { vault, put, broken } = makeVault();
  put(commit(1, [], {}));
  put(commit(2, [id(1)], { k: { hash: 'h2', updatedAt: 2, deviceId: 'dev', deleted: false } }));
  broken.add(`commits/${id(2)}.oc`);
  const { commits, heads, unreadable } = await vault.loadCommits();
  assert.equal(commits.length, 1);
  assert.deepEqual(heads, [id(1)]);
  assert.equal(unreadable.length, 1);
  assert.equal(unreadable[0].key, `commits/${id(2)}.oc`);
  assert.match(unreadable[0].message, /UNKNOWN/);
});

test('loadCommits：读不到的提交补读成功后进入缓存', async () => {
  const { vault, put, broken } = makeVault();
  put(commit(1, [], {}));
  broken.add(`commits/${id(1)}.oc`);
  assert.equal((await vault.loadCommits()).commits.length, 0);
  broken.clear();
  assert.equal((await vault.loadCommits()).commits.length, 1);
  broken.add(`commits/${id(1)}.oc`);
  assert.equal((await vault.loadCommits()).commits.length, 1); // 命中缓存，不再读存储
});

test('loadCommits：换存储位置（folder → 另一个根）后缓存作废', async () => {
  const { vault, put, reads } = makeVault();
  put(commit(1, [], {}));
  await vault.loadCommits();
  assert.equal(reads.length, 1);
  vault.store.root = 'D:\\another\\sync';
  await vault.loadCommits();
  assert.equal(reads.length, 2);
});

test('preview：读不到的提交计入 missingCommits，不会被当成「远端没有新东西」', async () => {
  const { vault, put, broken } = makeVault();
  put(commit(1, [], {}));
  put(commit(2, [id(1)], { k: { hash: 'h2', updatedAt: 2, deviceId: 'dev', deleted: false } }));
  broken.add(`commits/${id(2)}.oc`);
  const engine = new SyncEngine({ vault, readLocal: async () => ({}), now: () => 1 });
  const { missingCommits, unreadableCommits } = await engine.preview({});
  assert.deepEqual(missingCommits, [id(2)]);
  assert.equal(unreadableCommits.length, 1);
});

test('run：本机文件在扫描后被改写时本轮挂起该键，不打挂整轮同步', async () => {
  const { vault, put } = makeVault();
  put(commit(1, [], {}));
  const engine = new SyncEngine({
    vault,
    readLocal: async () => ({ 'extensions/live-tps/state.json': { hash: 'h1', updatedAt: 5, deviceId: 'dev', deleted: false } }),
    readLocalData: async () => Buffer.from('扫描后又被改过的内容'),
    now: () => 1,
  });
  vault.putObject = async () => ({ hash: 'h2', size: 12 });
  vault.commit = async () => ({ id: id(9) });
  vault.saveState = async () => {};
  const result = await engine.run({});
  assert.deepEqual(result.deferred, ['extensions/live-tps/state.json']);
  assert.equal(result.deferredDetails[0].reason, 'local-changed');
  assert.equal(result.pushed.length, 0);
});

test('run：本机文件在扫描后被删除/读不到时同样只挂起该键', async () => {
  const { vault, put } = makeVault();
  put(commit(1, [], {}));
  const engine = new SyncEngine({
    vault,
    readLocal: async () => ({ 'opencode/AGENTS.md': { hash: 'h1', updatedAt: 5, deviceId: 'dev', deleted: false } }),
    readLocalData: async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
    now: () => 1,
  });
  vault.saveState = async () => {};
  const result = await engine.run({});
  assert.deepEqual(result.deferred, ['opencode/AGENTS.md']);
  assert.equal(result.deferredDetails[0].reason, 'local-gone');
});
