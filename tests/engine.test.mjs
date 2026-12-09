import test from 'node:test';
import assert from 'node:assert/strict';
import { planSync, mergeRemote, moreLoopGuard, accumulateProgress, staleAfterMs } from '../service/engine.mjs';

const rec = (hash, updatedAt = 100, deviceId = 'd1', deleted = false) => ({ hash, updatedAt, deviceId, deleted });

test('远端记录缺失（坏提交）时不下发空对象：本机有内容就重传修复', () => {
  const r = rec('a'.repeat(64));
  const plan = planSync({ baseline: { 'k/x': r }, local: { 'k/x': r }, remote: {} });
  assert.equal(plan.apply.length, 0);
  assert.deepEqual(plan.push.map(p => p.key), ['k/x']);
  assert.ok(plan.push[0].record);
});

test('远端记录缺失且本机是删除墓碑时保持现状，不崩', () => {
  const r = rec('a'.repeat(64));
  const tomb = { ...r, deleted: true, updatedAt: 200 };
  const plan = planSync({ baseline: { 'k/x': r }, local: { 'k/x': tomb }, remote: {} });
  assert.equal(plan.apply.length, 0);
  assert.equal(plan.push.length, 0);
});

test('历史空提交项（record 为 null）等同远端缺失：不进 apply，本机有内容就重传', () => {
  const r = rec('a'.repeat(64));
  const plan = planSync({ baseline: { 'k/x': r }, local: { 'k/x': r }, remote: { 'k/x': null } });
  assert.equal(plan.apply.length, 0);
  assert.deepEqual(plan.push.map(p => p.key), ['k/x']);
  assert.ok(plan.push[0].record);
});

test('mergeRemote 五万条线性提交链不爆栈，记录按 updatedAt 取新', () => {
  const n = 50000;
  const commits = [];
  for (let i = 0; i < n; i++) {
    commits.push({
      id: String(i).padStart(40, '0'),
      parents: i ? [String(i - 1).padStart(40, '0')] : [],
      records: { k: { hash: 'h' + i, updatedAt: i, deviceId: 'd', deleted: false } },
    });
  }
  const { records, missing } = mergeRemote(commits, [commits[n - 1].id]);
  assert.equal(records.k.hash, 'h' + (n - 1));
  assert.equal(missing.length, 0);
});

test('mergeRemote：分叉链合并、缺失父提交记入 missing 不阻塞', () => {
  const id = s => s.padStart(40, '0');
  const c1 = { id: id('1'), parents: [], records: { x: rec('hx', 1) } };
  const c2 = { id: id('2'), parents: [id('1')], records: { x: rec('hy', 2) } };
  const c3 = { id: id('3'), parents: [id('2'), id('9')], records: { y: rec('hz', 3) } };
  const { records, missing } = mergeRemote([c1, c2, c3], [id('3')]);
  assert.equal(records.x.hash, 'hy');
  assert.equal(records.y.hash, 'hz');
  assert.deepEqual(missing, [id('9')]);
});

// ---- 0.2.9 A1：more 循环停止判据 ----

test('moreLoopGuard：有落地算进展，连续计数归零', () => {
  const g = moreLoopGuard({ landed: 2, hydratedBytes: 1000, prevBytes: 500, stalledRounds: 1 });
  assert.equal(g.progressed, true);
  assert.equal(g.stalledRounds, 0);
  assert.equal(g.stop, false);
});

test('moreLoopGuard：落地为 0 但网盘字节在增长，不算停滞', () => {
  const g = moreLoopGuard({ landed: 0, hydratedBytes: 3000, prevBytes: 1000, stalledRounds: 1 });
  assert.equal(g.progressed, true);
  assert.equal(g.stalledRounds, 0);
  assert.equal(g.stop, false);
});

test('moreLoopGuard：连续 2 轮零落地且字节零增长 → 停止循环', () => {
  // prevBytes 以 job 启动时的字节为基准；两轮字节不变即连续 2 轮停滞
  let g = moreLoopGuard({ landed: 0, hydratedBytes: 500, prevBytes: 500, stalledRounds: 0 });
  assert.equal(g.progressed, false);
  assert.equal(g.stop, false);
  g = moreLoopGuard({ landed: 0, hydratedBytes: 500, prevBytes: g.nextBytes, stalledRounds: g.stalledRounds });
  assert.equal(g.progressed, false);
  assert.equal(g.stalledRounds, 2);
  assert.equal(g.stop, true);
});

test('moreLoopGuard：停滞一轮后恢复进展，不触发停止', () => {
  let g = moreLoopGuard({ landed: 0, hydratedBytes: 100, prevBytes: 100, stalledRounds: 0 });
  assert.equal(g.stop, false);
  g = moreLoopGuard({ landed: 3, hydratedBytes: 100, prevBytes: g.nextBytes, stalledRounds: g.stalledRounds });
  assert.equal(g.stop, false);
  assert.equal(g.stalledRounds, 0);
});

// ---- 0.2.9 B1：跨轮累计进度 ----

test('accumulateProgress：done/total 跨轮去重累计，不随单轮重置', () => {
  const seen = new Set(), done = new Set();
  let p = accumulateProgress({ seen, done, last: { applied: ['a'], pushed: ['b'], deferred: ['c'], conflicts: [], deletions: [], failed: [], archived: [] }, pendingDownloads: 1 });
  assert.equal(p.total, 3);
  assert.equal(p.doneCount, 2);
  assert.equal(p.percent, 67);
  p = accumulateProgress({ seen, done, last: { applied: ['c', 'd'], pushed: [], deferred: ['e'], conflicts: [], deletions: [], failed: [], archived: [] }, pendingDownloads: 1 });
  assert.equal(p.total, 5);
  assert.equal(p.doneCount, 4);
  assert.equal(p.percent, 80);
  p = accumulateProgress({ seen, done, last: { applied: ['a', 'c'], pushed: [], deferred: ['e'], conflicts: [], deletions: [], failed: [], archived: [] }, pendingDownloads: 1 });
  assert.equal(p.total, 5);
  assert.equal(p.doneCount, 4);
});

test('accumulateProgress：写入失败与冲突键计入 total，percent 诚实反映积压', () => {
  const p = accumulateProgress({
    seen: new Set(), done: new Set(),
    last: { applied: [], pushed: ['x'], deferred: ['y'], conflicts: [{ key: 'z' }, { key: 'w' }], deletions: [{ key: 'v', action: 'hold' }], failed: [{ key: 'u', message: '拒绝符号链接' }], archived: [] },
    pendingDownloads: 2,
  });
  assert.equal(p.total, 6);     // x 落地 y 挂起 z w 冲突未处理 u 写入失败 v 挂删除
  assert.equal(p.doneCount, 3); // x u v 已处理
  assert.equal(p.percent, 50);
  assert.equal(p.pendingDownloads, 2);
});

// ---- 0.2.9 A3：本机暂缺（会话导出临时失败等）不再生成空推送项 ----

test('本机暂缺且远端没变：跳过，不产出 record 为 null 的推送项', () => {
  const r = rec('a'.repeat(64));
  const plan = planSync({ baseline: { 'k/x': r }, local: {}, remote: { 'k/x': r } });
  assert.equal(plan.push.length, 0);
  assert.equal(plan.apply.length, 0);
});

test('本机暂缺且远端有更新：以云端为准下发 apply，不崩', () => {
  const r = rec('a'.repeat(64), 100);
  const r2 = rec('b'.repeat(64), 200);
  const plan = planSync({ baseline: { 'k/x': r }, local: {}, remote: { 'k/x': r2 } });
  assert.deepEqual(plan.apply.map(p => p.key), ['k/x']);
  assert.ok(plan.apply[0].record);
  assert.equal(plan.push.length, 0);
});

test('云端删除而本机暂缺：按待确认删除处理，不推空记录', () => {
  const r = rec('a'.repeat(64));
  const tomb = { ...r, deleted: true, updatedAt: 200 };
  const plan = planSync({ baseline: { 'k/x': r }, local: {}, remote: { 'k/x': tomb } });
  assert.equal(plan.push.length, 0);
  assert.equal(plan.deletions.length, 1);
  assert.equal(plan.deletions[0].action, 'hold');
});

// ---- 0.2.11：自动同步空转退避 ----

test('staleAfterMs：无空转用基准间隔，连击 2-3 轮 5 倍，4 轮起 15 倍封顶', () => {
  assert.equal(staleAfterMs(0, 60000), 60000);
  assert.equal(staleAfterMs(1, 60000), 60000);
  assert.equal(staleAfterMs(2, 60000), 300000);
  assert.equal(staleAfterMs(3, 60000), 300000);
  assert.equal(staleAfterMs(4, 60000), 900000);
  assert.equal(staleAfterMs(99, 60000), 900000);
});
