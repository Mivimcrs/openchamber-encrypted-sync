import test from 'node:test';
import assert from 'node:assert/strict';
import { planSync, mergeRemote } from '../service/engine.mjs';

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
