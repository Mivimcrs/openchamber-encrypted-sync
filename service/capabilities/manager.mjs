import path from 'node:path';
import { readJSON, writeJSON } from '../files.mjs';
import { newLedger, normalizeLedger, fingerprint, isExpected, mergeLedgers, validateRecord } from './model.mjs';

const KIND_ORDER = { skill: 0, mcp: 1, plugin: 2, extension: 3 };

export class CapabilityManager {
  constructor({ repo, adapters, stateFile, getPaths, platform = process.platform, deviceLabel = '', bootAt = Date.now(), log = async () => {}, getSecret = async () => null, installPackage } = {}) {
    if (!repo) throw new Error('能力管理缺少仓库');
    if (!stateFile) throw new Error('能力管理缺少本机状态文件');
    this.repo = repo;
    this.adapters = Object.fromEntries(adapters.map(adapter => [adapter.kind, adapter]));
    this.stateFile = stateFile;
    this.getPaths = getPaths;
    this.platform = platform;
    this.deviceLabel = deviceLabel || platform;
    this.bootAt = bootAt;
    this.log = log;
    this.getSecret = getSecret;
    this.installPackage = installPackage;
    this.queue = Promise.resolve();
  }

  exclusive(task) {
    const next = this.queue.then(task, task);
    this.queue = next.catch(() => {});
    return next;
  }

  async loadState() {
    const doc = await readJSON(this.stateFile, null);
    return {
      schema: 1,
      deviceLabel: this.deviceLabel,
      ledgerBase: doc?.ledgerBase || null,
      ledger: doc?.ledger || null,
      applied: doc?.applied && typeof doc.applied === 'object' ? doc.applied : {},
      failures: doc?.failures && typeof doc.failures === 'object' ? doc.failures : {},
      approvedAt: doc?.approvedAt && typeof doc.approvedAt === 'object' ? doc.approvedAt : {},
    };
  }

  saveState(state) { return writeJSON(this.stateFile, state); }

  async ctx() {
    const paths = await this.getPaths();
    const ctx = {
      platform: this.platform,
      deviceLabel: this.deviceLabel,
      bootAt: this.bootAt,
      home: paths.home,
      openchamberDir: paths.openchamber,
      opencodeDir: paths.opencode,
      agentsDir: paths.agents,
      pathEnv: paths.pathEnv,
      log: this.log,
      getSecret: ref => this.getSecret(ref, this),
      putArtifact: (buffer, digest) => this.repo.putArtifact(buffer, digest),
    };
    if (this.installPackage) ctx.installPackage = (spec, context) => this.installPackage(spec, context);
    return ctx;
  }

  // 把远端账本合进本机；只有确实有本地未发布修改时才做三方合并。
  async mergeIncoming(state, remote) {
    const base = state.ledgerBase || remote;
    const local = state.ledger || remote;
    const localChanged = fingerprintOfLedger(local) !== fingerprintOfLedger(base);
    const remoteChanged = remote.rev !== base.rev;
    if (!localChanged) return { ledger: remote, base: remote };
    if (!remoteChanged) return { ledger: local, base: base };
    const merged = mergeLedgers(base, local, remote);
    if (merged.conflicts.length) {
      const ids = merged.conflicts.map(c => c.id).join('、');
      const error = new Error(`同一能力在多台电脑上被同时修改：${ids}。请先解决冲突再同步`);
      error.code = 'CAP_CONFLICT';
      error.conflicts = merged.conflicts;
      throw error;
    }
    return { ledger: merged.ledger, base: remote };
  }

  async publish(state, ledger, expectedRemote) {
    const latest = await this.repo.loadLedger() || newLedger();
    if (latest.rev !== expectedRemote.rev) {
      const error = new Error('能力账本刚被另一台电脑更新，请重试本次操作');
      error.code = 'CAP_CONFLICT';
      throw error;
    }
    const next = { ...ledger, rev: latest.rev + 1 };
    await this.repo.saveLedger(next);
    state.ledger = next;
    state.ledgerBase = next;
    await this.saveState(state);
    return next;
  }

  pull() {
    return this.exclusive(async () => {
      const state = await this.loadState();
      const remote = await this.repo.loadLedger() || newLedger();
      const merged = await this.mergeIncoming(state, remote);
      state.ledger = merged.ledger;
      state.ledgerBase = merged.base;
      if (!state.ledgerBase.rev && merged.ledger === merged.base) state.ledgerBase = merged.ledger;
      await this.saveState(state);
      return state.ledger;
    });
  }

  capture(extraProblems = []) {
    return this.exclusive(async () => {
      const state = await this.loadState();
      const remote = await this.repo.loadLedger() || newLedger();
      const merged = await this.mergeIncoming(state, remote);
      const ledger = { ...merged.ledger, capabilities: { ...merged.ledger.capabilities }, tombstones: { ...merged.ledger.tombstones } };
      const ctx = await this.ctx();
      const problems = [...extraProblems];
      let changed = false;
      for (const kind of ['skill', 'mcp', 'plugin', 'extension']) {
        const adapter = this.adapters[kind];
        if (!adapter?.capture) continue;
        const captured = await adapter.capture(ctx);
        problems.push(...(captured.problems || []).map(p => ({ ...p, kind })));
        for (const found of captured.records) {
          const record = validateRecord({ ...found, updatedAt: Date.now(), updatedBy: this.deviceLabel });
          const old = ledger.capabilities[record.id];
          if (old && fingerprint(old) === fingerprint(record)) continue;
          ledger.capabilities[record.id] = record;
          delete ledger.tombstones[record.id];
          changed = true;
        }
      }
      state.ledger = ledger;
      state.ledgerBase = merged.base;
      if (!changed) { await this.saveState(state); return { changed: false, ledger, problems }; }
      const published = await this.publish(state, ledger, remote);
      return { changed: true, ledger: published, problems };
    });
  }

  removeCapability(id) {
    return this.exclusive(async () => {
      const state = await this.loadState();
      const remote = await this.repo.loadLedger() || newLedger();
      const merged = await this.mergeIncoming(state, remote);
      const ledger = { ...merged.ledger, capabilities: { ...merged.ledger.capabilities }, tombstones: { ...merged.ledger.tombstones } };
      if (!ledger.capabilities[id]) throw new Error('能力记录不存在');
      delete ledger.capabilities[id];
      ledger.tombstones[id] = { deletedAt: Date.now(), deletedBy: this.deviceLabel };
      state.ledger = ledger;
      await this.publish(state, ledger, remote);
      return ledger;
    });
  }

  apply() {
    return this.exclusive(async () => {
      const state = await this.loadState();
      const remote = await this.repo.loadLedger() || newLedger();
      state.ledger = remote;
      state.ledgerBase = remote;
      const ctx = await this.ctx();
      const expected = Object.values(remote.capabilities)
        .filter(record => isExpected(record, { platform: this.platform, deviceLabel: this.deviceLabel }))
        .sort((a, b) => (KIND_ORDER[a.kind] ?? 9) - (KIND_ORDER[b.kind] ?? 9) || a.id.localeCompare(b.id));
      const expectedIds = new Set(expected.map(record => record.id));
      const summary = { installed: [], removed: [], failed: [], unchanged: [] };
      for (const record of expected) {
        const applied = state.applied[record.id];
        const same = applied && applied.fingerprint === fingerprint(record);
        try {
          if (same) {
            const verdict = await this.adapters[record.kind].check(record, ctx, applied.receipt);
            if (!['missing', 'drifted', 'missing-secret'].includes(verdict.state)) { summary.unchanged.push({ id: record.id, state: verdict.state }); delete state.failures[record.id]; continue; }
          }
          if (!same) delete state.approvedAt[record.id];
          const needsArtifact = record.kind !== 'mcp' && !(record.kind === 'plugin' && record.spec?.form === 'package');
          const artifact = needsArtifact ? await this.repo.getArtifact(record.artifactDigest) : null;
          if (needsArtifact && !artifact) throw new Error('能力制品在同步库中缺失');
          const receipt = await this.adapters[record.kind].install(record, ctx, { artifact, previous: applied?.receipt || null });
          if (state.approvedAt[record.id] && !receipt.approvedAt) receipt.approvedAt = state.approvedAt[record.id];
          state.applied[record.id] = { fingerprint: fingerprint(record), record, receipt };
          delete state.failures[record.id];
          summary.installed.push(record.id);
        } catch (error) {
          state.failures[record.id] = error.message;
          summary.failed.push({ id: record.id, error: error.message });
          await this.log(`能力应用失败 ${record.id}：${error.message}`);
        }
      }
      // 显式删除（墓碑）或本机被排除的能力才尝试清理；未托管内容一律不碰。
      for (const [id, applied] of Object.entries(state.applied)) {
        if (expectedIds.has(id)) continue;
        const tombstone = Boolean(remote.tombstones[id]);
        const stillWanted = remote.capabilities[id] && isExpected(remote.capabilities[id], { platform: this.platform, deviceLabel: this.deviceLabel });
        if (!tombstone && stillWanted) continue;
        const record = applied.record;
        try {
          const verdict = await this.adapters[record.kind].check(record, ctx, applied.receipt);
          if (verdict.state !== 'missing') await this.adapters[record.kind].remove(record, ctx, applied.receipt);
          delete state.applied[id];
          delete state.failures[id];
          delete state.approvedAt[id];
          summary.removed.push(id);
        } catch (error) {
          state.failures[id] = error.message;
          summary.failed.push({ id, error: error.message });
        }
      }
      await this.saveState(state);
      return { ...summary, status: await this.statusFrom(state, ctx) };
    });
  }

  approve(id) {
    return this.exclusive(async () => {
      const state = await this.loadState();
      const applied = state.applied[id];
      if (!applied) throw new Error('能力尚未安装，不能确认权限');
      state.approvedAt[id] = Date.now();
      applied.receipt.approvedAt = Date.now();
      await this.saveState(state);
      return { id, approvedAt: state.approvedAt[id] };
    });
  }

  status() {
    return this.exclusive(async () => {
      const state = await this.loadState();
      const ledger = state.ledger || await this.repo.loadLedger() || newLedger();
      return this.statusFrom(state, await this.ctx(), ledger);
    });
  }

  async statusFrom(state, ctx, ledgerOverride) {
    const ledger = ledgerOverride || state.ledger || newLedger();
    const ids = new Set([...Object.keys(ledger.capabilities), ...Object.keys(state.applied)]);
    const rows = [];
    for (const id of ids) {
      const record = ledger.capabilities[id];
      const expected = Boolean(record && isExpected(record, { platform: this.platform, deviceLabel: this.deviceLabel }));
      if (!expected && state.applied[id]) {
        rows.push({ id, kind: state.applied[id].record.kind, name: state.applied[id].record.name, expected: false, state: ledger.tombstones[id] ? 'pending-remove' : 'excluded', detail: ledger.tombstones[id] ? '已标记删除，待本机清理' : '本机规则排除了这项能力' });
        continue;
      }
      if (!expected) continue;
      const applied = state.applied[id];
      const failure = state.failures[id];
      const baseRow = { id, kind: record.kind, name: record.name, expected: true, version: record.spec?.manifest?.version || '', devices: record.devices || null, platforms: record.platforms || null };
      if (failure) { rows.push({ ...baseRow, state: 'failed', detail: failure }); continue; }
      if (!applied || applied.fingerprint !== fingerprint(record)) { rows.push({ ...baseRow, state: 'missing', detail: '账本已有此项，本机尚未应用' }); continue; }
      try {
        const verdict = await this.adapters[record.kind].check(record, ctx, applied.receipt);
        rows.push({ ...baseRow, state: verdict.state, detail: verdict.detail });
      } catch (error) { rows.push({ ...baseRow, state: 'failed', detail: error.message }); }
    }
    rows.sort((a, b) => (KIND_ORDER[a.kind] ?? 9) - (KIND_ORDER[b.kind] ?? 9) || a.id.localeCompare(b.id));
    const counts = {};
    for (const row of rows) counts[row.state] = (counts[row.state] || 0) + 1;
    return { platform: this.platform, deviceLabel: this.deviceLabel, rev: ledger.rev, rows, counts };
  }
}

function fingerprintOfLedger(ledger) {
  const doc = normalizeLedger(ledger);
  const marks = {};
  for (const [id, record] of Object.entries(doc.capabilities).sort(([a], [b]) => a.localeCompare(b))) marks[id] = fingerprint(record);
  for (const [id, tomb] of Object.entries(doc.tombstones).sort(([a], [b]) => a.localeCompare(b))) marks[id] = `deleted:${tomb?.deletedAt || 0}`;
  return JSON.stringify(marks);
}
