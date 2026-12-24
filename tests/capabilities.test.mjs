import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CapabilityManager } from '../service/capabilities/manager.mjs';
import { CapabilityRepo } from '../service/capabilities/repo.mjs';
import { CapabilitySecrets } from '../service/capabilities/secrets.mjs';
import { skillAdapter } from '../service/capabilities/adapters/skill.mjs';
import { mcpAdapter } from '../service/capabilities/adapters/mcp.mjs';
import { pluginAdapter } from '../service/capabilities/adapters/plugin.mjs';
import { extensionAdapter } from '../service/capabilities/adapters/extension.mjs';
import { mergeLedgers, fingerprint } from '../service/capabilities/model.mjs';
import { isLegacyCapabilityKey } from '../service/capabilities/ownership.mjs';

class MemoryStore {
  constructor() { this.map = new Map(); }
  async get(key) { return this.map.get(key) || null; }
  async put(key, data) { this.map.set(key, Buffer.from(data)); }
}

class MemoryRepo {
  constructor() { this.ledger = null; this.artifacts = new Map(); }
  async loadLedger() { return this.ledger ? structuredClone(this.ledger) : null; }
  async saveLedger(ledger) { this.ledger = structuredClone(ledger); }
  async putArtifact(buffer, digest) { this.artifacts.set(digest, Buffer.from(buffer)); }
  async getArtifact(digest) { return this.artifacts.get(digest) || null; }
}

const adapters = [skillAdapter, mcpAdapter, pluginAdapter, extensionAdapter];
const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), 'oc-cap-'));
const write = async (file, text) => { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, text); };

async function machine(root, label, { bootAt = 1, getSecret, installPackage } = {}) {
  const paths = { home: root, openchamber: path.join(root, 'openchamber'), opencode: path.join(root, 'opencode'), agents: path.join(root, 'agents', 'skills') };
  const repo = machine.repo;
  return new CapabilityManager({
    repo, adapters, stateFile: path.join(root, 'data', 'cap-state.json'),
    getPaths: async () => paths, platform: process.platform, deviceLabel: label, bootAt, getSecret, installPackage,
  });
}

async function fakeInstall(spec, ctx) {
  const pkgFile = path.join(ctx.opencodeDir, 'package.json');
  let pkg = { dependencies: {} };
  try { pkg = JSON.parse(await fs.readFile(pkgFile, 'utf8')); } catch { /* 新目录 */ }
  pkg.dependencies = { ...(pkg.dependencies || {}), [spec.packageName]: spec.package };
  await write(pkgFile, JSON.stringify(pkg));
  await write(path.join(ctx.opencodeDir, 'node_modules', spec.packageName, 'package.json'), JSON.stringify({ name: spec.packageName, version: '1.2.3' }));
}

async function makeSource(root) {
  await write(path.join(root, 'real-skills', 'demo', 'SKILL.md'), '# demo\n');
  await fs.mkdir(path.join(root, 'agents', 'skills'), { recursive: true });
  await fs.symlink(path.join(root, 'real-skills', 'demo'), path.join(root, 'agents', 'skills', 'demo'), process.platform === 'win32' ? 'junction' : 'dir');
  await write(path.join(root, 'opencode', 'opencode.json'), JSON.stringify({
    plugin: ['demo-plugin@1.2.3'],
    mcp: { tools: { type: 'local', command: [process.execPath, 'mcp.js'], environment: { API_KEY: 'super-secret-value' } } },
  }, null, 2));
  await write(path.join(root, 'opencode', 'plugins', 'hello.ts'), 'export default 1\n');
  await write(path.join(root, 'openchamber', 'extensions', 'demo-ext', 'package.json'), JSON.stringify({
    name: 'demo-ext', version: '1.0.0', openchamber: { apiVersion: 1, contributes: { service: { permissions: { exec: ['node'] } } } },
  }));
  await write(path.join(root, 'openchamber', 'extensions', 'demo-ext', 'index.js'), 'export {}\n');
  await write(path.join(root, 'openchamber', 'extensions.json'), JSON.stringify({ paths: [] }));
}

test('四类能力从链接/配置/本地源采集，在另一套目录重建并验证', async () => {
  const a = await tmp();
  const b = await tmp();
  machine.repo = new MemoryRepo();
  await makeSource(a);
  const ma = await machine(a, 'A');
  const captured = await ma.capture();
  assert.equal(captured.changed, true);
  assert.deepEqual(captured.problems, []);
  assert.deepEqual(Object.keys(captured.ledger.capabilities).sort(), ['extension:demo-ext', 'mcp:tools', 'plugin:local:hello.ts', 'plugin:package:demo-plugin', 'skill:demo']);
  const serialized = JSON.stringify(captured.ledger);
  assert.equal(serialized.includes('super-secret-value'), false, '能力账本不能带密钥值');

  const t0 = Date.now();
  const mb = await machine(b, 'B', { bootAt: t0 - 1000, installPackage: fakeInstall });
  const first = await mb.apply();
  assert.deepEqual(first.failed, []);
  let status = first.status;
  assert.equal(status.rows.find(r => r.id === 'skill:demo').state, 'ok');
  assert.equal(status.rows.find(r => r.id === 'mcp:tools').state, 'missing-secret');
  assert.equal(status.rows.find(r => r.id === 'plugin:local:hello.ts').state, 'pending-restart');
  assert.equal(status.rows.find(r => r.id === 'plugin:package:demo-plugin').state, 'pending-restart');
  assert.equal(status.rows.find(r => r.id === 'extension:demo-ext').state, 'pending-restart');
  assert.equal(await fs.readFile(path.join(b, 'agents', 'skills', 'demo', 'SKILL.md'), 'utf8'), '# demo\n');
  assert.equal(await fs.readFile(path.join(b, 'opencode', 'plugins', 'hello.ts'), 'utf8'), 'export default 1\n');

  machine.repo = machine.repo;
  let secretValues = {};
  const mb2 = await machine(b, 'B', { bootAt: Date.now() + 60_000, getSecret: async ref => secretValues[ref] || null, installPackage: fakeInstall });
  secretValues = { 'mcp:tools:env:API_KEY': 'from-secret-channel' };
  const second = await mb2.apply();
  assert.deepEqual(second.failed, []);
  const cfg = JSON.parse(await fs.readFile(path.join(b, 'opencode', 'opencode.json'), 'utf8'));
  assert.equal(cfg.mcp.tools.environment.API_KEY, 'from-secret-channel');
  status = second.status;
  assert.equal(status.rows.find(r => r.id === 'mcp:tools').state, 'ok');
  assert.equal(status.rows.find(r => r.id === 'plugin:package:demo-plugin').state, 'ok');
  assert.equal(status.rows.find(r => r.id === 'extension:demo-ext').state, 'pending-approval');
  await mb2.approve('extension:demo-ext');
  assert.equal((await mb2.status()).rows.find(r => r.id === 'extension:demo-ext').state, 'ok');
});

test('设备例外不安装；显式删除只清理未被本机修改的受管内容', async () => {
  const a = await tmp();
  const b = await tmp();
  machine.repo = new MemoryRepo();
  await makeSource(a);
  const ma = await machine(a, 'A');
  const { ledger } = await ma.capture();
  ledger.capabilities['skill:demo'].devices = { exclude: ['B'] };
  await machine.repo.saveLedger(ledger);
  const mb = await machine(b, 'B', { bootAt: 2000, installPackage: fakeInstall });
  await mb.apply();
  assert.equal(await fs.stat(path.join(b, 'agents', 'skills', 'demo')).then(() => true).catch(() => false), false);
  assert.equal((await mb.status()).rows.some(r => r.id === 'skill:demo'), false);

  const list = await machine.repo.loadLedger();
  list.capabilities['skill:demo'].devices = {};
  await machine.repo.saveLedger(list);
  await mb.apply();
  assert.equal((await mb.status()).rows.find(r => r.id === 'skill:demo').state, 'ok');
  await mb.removeCapability('skill:demo');
  const after = await mb.apply();
  assert.ok(after.removed.includes('skill:demo'));
  assert.equal(await fs.stat(path.join(b, 'agents', 'skills', 'demo')).then(() => true).catch(() => false), false);
});

test('同一能力两边同时修改时三方合并报告冲突，不按时间挑赢家', () => {
  const rec = (name, v) => ({ id: `skill:${name}`, kind: 'skill', name, artifactDigest: v, spec: {}, updatedAt: 1 });
  const base = { schema: 1, rev: 1, capabilities: { 'skill:x': rec('x', 'a') }, tombstones: {} };
  const local = { schema: 1, rev: 2, capabilities: { 'skill:x': rec('x', 'b'), 'skill:y': rec('y', 'a') }, tombstones: {} };
  const remote = { schema: 1, rev: 2, capabilities: { 'skill:x': rec('x', 'c') }, tombstones: {} };
  const merged = mergeLedgers(base, local, remote);
  assert.deepEqual(merged.conflicts.map(c => c.id), ['skill:x']);
  const other = mergeLedgers(base, { ...local, capabilities: { 'skill:x': rec('x', 'a'), 'skill:y': rec('y', 'a') } }, remote);
  assert.equal(other.conflicts.length, 0);
  assert.equal(other.ledger.capabilities['skill:y'].artifactDigest, 'a');
  assert.equal(fingerprint(rec('x', 'a')), fingerprint({ ...rec('x', 'a'), updatedAt: 999 }));
});

test('旧文件同步交出四类路径与 opencode.json，不再上传 MCP 密钥', () => {
  for (const key of ['opencode/opencode.json', 'extensions/demo/index.js', 'opencode/skills/demo/SKILL.md', 'opencode/plugins/hello.ts']) assert.equal(isLegacyCapabilityKey(key), true, key);
  for (const key of ['opencode/agents/a.md', 'opencode/commands/c.md', 'openchamber/settings.json', 'sessions/x.json']) assert.equal(isLegacyCapabilityKey(key), false, key);
});

test('MCP 采集拒绝把密钥写在参数或地址里的定义', async () => {
  const dir = await tmp();
  await write(path.join(dir, 'opencode', 'opencode.json'), JSON.stringify({ mcp: {
    good: { type: 'remote', url: 'https://example.test/mcp', headers: { Authorization: 'Bearer secret-value' } },
    badQuery: { type: 'remote', url: 'https://example.test/mcp?token=secret-value' },
    badArg: { type: 'local', command: ['node', 'tool.js', '--api-key=secret-value'] },
  } }));
  const ctx = { opencodeDir: path.join(dir, 'opencode'), deviceLabel: 'A' };
  const result = await mcpAdapter.capture(ctx);
  assert.deepEqual(result.records.map(r => r.name), ['good']);
  assert.deepEqual(result.problems.map(p => p.name).sort(), ['mcp:badArg', 'mcp:badQuery']);
  assert.equal(JSON.stringify(result.records).includes('secret-value'), false);
});

test('能力密钥库使用独立口令，密文对象不暴露明文', async () => {
  const store = new MemoryStore();
  const s1 = new CapabilitySecrets(store);
  await s1.create('separate-passphrase-123');
  await s1.put('mcp:tools:env:API_KEY', 'top-secret');
  assert.equal([...store.map.values()].some(v => v.toString('utf8').includes('top-secret')), false);
  const s2 = new CapabilitySecrets(store);
  await assert.rejects(() => s2.unlock('wrong-passphrase-1234'), /口令|验证|解密/);
  await s2.unlock('separate-passphrase-123');
  assert.equal(await s2.get('mcp:tools:env:API_KEY'), 'top-secret');
});

test('加密仓库读写账本与制品', async () => {
  const { createHash, randomBytes } = await import('node:crypto');
  const store = new MemoryStore();
  const key = randomBytes(32);
  const repo = new CapabilityRepo({ store, key });
  const ledger = { schema: 1, rev: 3, capabilities: {}, tombstones: {} };
  await repo.saveLedger(ledger);
  assert.equal((await repo.loadLedger()).rev, 3);
  const buf = Buffer.from('artifact-data');
  const d = createHash('sha256').update(buf).digest('hex');
  await repo.putArtifact(buf, d);
  assert.equal((await repo.getArtifact(d)).toString(), 'artifact-data');
  assert.equal([...store.map.values()].some(v => v.includes(Buffer.from('artifact-data'))), false);
});
