import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readWithRetry, FolderStore } from '../service/storage.mjs';

const transient = () => Object.assign(new Error('UNKNOWN: unknown error, read'), { code: 'UNKNOWN', errno: -4094, syscall: 'read' });
const noWait = { delays: [0, 0, 0] };

test('readWithRetry：网盘占位文件读取阶段失败会重试，读到就返回', async () => {
  let calls = 0;
  const data = await readWithRetry(async () => {
    calls += 1;
    if (calls < 3) throw transient();
    return Buffer.from('ok');
  }, 'commits/x.oc', noWait);
  assert.equal(data.toString(), 'ok');
  assert.equal(calls, 3);
});

test('readWithRetry：重试用尽后报错带存储路径，不再是无路径的一句 UNKNOWN', async () => {
  let calls = 0;
  await assert.rejects(
    () => readWithRetry(async () => { calls += 1; throw transient(); }, 'commits/x.oc', noWait),
    error => {
      assert.equal(calls, 4); // 首次 + 3 次重试
      assert.match(error.message, /同步库读取失败：commits\/x\.oc/);
      assert.match(error.message, /UNKNOWN/);
      assert.equal(error.code, 'UNKNOWN');
      assert.equal(error.storeKey, 'commits/x.oc');
      return true;
    },
  );
});

test('readWithRetry：ENOENT 不重试，原样抛给调用方当「对象还没到」', async () => {
  let calls = 0;
  const error = Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
  await assert.rejects(() => readWithRetry(async () => { calls += 1; throw error; }, 'commits/x.oc', noWait), e => e === error);
  assert.equal(calls, 1);
});

test('readWithRetry：非瞬时错误不重试，但同样带上存储路径', async () => {
  let calls = 0;
  const error = Object.assign(new Error('拒绝越界文件路径'), { code: 'ERR_INVALID_ARG_VALUE' });
  await assert.rejects(
    () => readWithRetry(async () => { calls += 1; throw error; }, 'commits/y.oc', noWait),
    e => /同步库读取失败：commits\/y\.oc/.test(e.message) && e.cause === error,
  );
  assert.equal(calls, 1);
});

test('FolderStore.get：文件不存在返回 null，存在返回内容', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sync-store-'));
  const store = new FolderStore(root);
  assert.equal(await store.get('commits/0000.oc'), null);
  await fs.mkdir(path.join(root, 'commits'), { recursive: true });
  await fs.writeFile(path.join(root, 'commits', '0000.oc'), 'body');
  assert.equal((await store.get('commits/0000.oc')).toString(), 'body');
});
