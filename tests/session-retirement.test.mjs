import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isSessionKey, retireSessionSelection, stripSessionRecords, stripSessionPendingDeletions } from '../service/session-retirement.mjs';
import { collectFileKeys } from '../service/local.mjs';
import { SyncEngine } from '../service/engine.mjs';
import { isLegacyCapabilityKey } from '../service/capabilities/ownership.mjs';

const rec = (hash, updatedAt = 100, deviceId = 'd1', deleted = false) => ({ hash, updatedAt, deviceId, deleted });

test('会话选择永远被锁定为关闭，旧映射和遗留记录可安全过滤', () => {
  assert.deepEqual(retireSessionSelection({ sessions: true, settings: true }), { sessions: false, settings: true });
  assert.deepEqual(retireSessionSelection(undefined), { sessions: false });
  assert.equal(isSessionKey('sessions/ses_test.json'), true);
  assert.equal(isSessionKey('openchamber/settings.json'), false);
  const records = { 'sessions/ses_test.json': rec('a'.repeat(64)), 'openchamber/settings.json': rec('b'.repeat(64)) };
  assert.deepEqual(Object.keys(stripSessionRecords(records)), ['openchamber/settings.json']);
  assert.deepEqual(stripSessionPendingDeletions(['sessions/ses_test.json', 'openchamber/settings.json']), ['openchamber/settings.json']);
});

test('采集旧同步内容时即使配置里还写着 sessions 也不会扫描会话缓存', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-retire-'));
  try {
    const openchamber = path.join(root, 'openchamber');
    const opencode = path.join(root, 'opencode');
    const dataDir = path.join(root, 'data');
    await fs.mkdir(path.join(openchamber, 'settings.json', '..'), { recursive: true });
    await fs.writeFile(path.join(openchamber, 'settings.json'), JSON.stringify({ theme: 'dark' }));
    await fs.mkdir(path.join(opencode), { recursive: true });
    await fs.mkdir(path.join(dataDir, 'cache', 'sessions'), { recursive: true });
    await fs.writeFile(path.join(dataDir, 'cache', 'sessions', 'ses_test.json'), '{"info":{"id":"ses_test"}}');
    const entries = await collectFileKeys({
      selection: { sessions: true, settings: true, extensions: false, providers: false },
      directories: { openchamber, opencode },
      dataDir,
    });
    assert.deepEqual(entries.map(entry => entry.key), ['openchamber/settings.json']);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('忽略会话键后远端删除提交不会导入、归档或删除本机会话，台账里的历史会话键保持原样', async () => {
  const sessionKey = 'sessions/ses_test.json';
  const localRecord = rec('a'.repeat(64));
  const tombstone = { ...localRecord, deleted: true, updatedAt: 200 };
  const commit = { id: 'b'.repeat(40), parents: [], deviceId: 'remote', createdAt: 300, records: { [sessionKey]: tombstone } };
  let saved = null;
  let touched = false;
  let storeReads = 0;
  const vault = {
    deviceId: 'local',
    store: { get: async () => { storeReads += 1; return Buffer.from('x'); } },
    getObject: async () => { throw new Error('不应读取会话对象'); },
    putObject: async () => { throw new Error('不应上传会话对象'); },
    commit: async () => { throw new Error('不应提交会话记录'); },
    saveState: async state => { saved = state; },
    state: async () => ({ version: 1, baseline: { [sessionKey]: localRecord }, pendingDeletions: [sessionKey], lastSyncAt: 0, remoteUpdatedAt: 0 }),
    loadCommits: async () => ({ commits: [commit], heads: [commit.id], unreadable: [] }),
  };
  const engine = new SyncEngine({
    vault,
    ignoreKey: key => isSessionKey(key) || isLegacyCapabilityKey(key),
    readLocal: async () => ({ [sessionKey]: localRecord }),
    readLocalData: async () => { touched = true; throw new Error('不应读取本机会话'); },
    writeLocal: async () => { touched = true; },
    deleteLocal: async () => { touched = true; },
    archiveLocal: async () => { touched = true; },
  });

  const { plan, remote } = await engine.preview({ autoDelete: true });
  assert.equal(remote[sessionKey], undefined);
  assert.equal(plan.apply.length, 0);
  assert.equal(plan.push.length, 0);
  assert.equal(plan.deletions.length, 0);
  assert.equal(plan.conflicts.length, 0);

  const result = await engine.run({ autoDelete: true, deletionChoices: { [sessionKey]: 'delete' } });
  assert.deepEqual(result.applied, []);
  assert.deepEqual(result.pushed, []);
  assert.equal(result.archived.length, 0);
  assert.equal(touched, false);
  assert.deepEqual(saved.baseline[sessionKey], localRecord);

  const repaired = await engine.repair();
  assert.deepEqual(repaired, { reuploaded: [], failed: [] });
  assert.equal(storeReads, 0);
});
