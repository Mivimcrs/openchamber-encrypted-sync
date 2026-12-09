import { seal, open, keyHash, randomId } from './crypto.mjs';
import { safeKey } from './files.mjs';

const same = (a, b) => (a?.hash || null) === (b?.hash || null) && Boolean(a?.deleted) === Boolean(b?.deleted);
// 记录新旧：先比 updatedAt（数值，可能带小数），再比设备标识避免并列时抖动
const newer = (a, b) => {
  if (!b) return true;
  const at = Number(a?.updatedAt || 0), bt = Number(b?.updatedAt || 0);
  if (at !== bt) return at > bt;
  return String(a?.deviceId || '') >= String(b?.deviceId || '');
};
// 远端记录超过这么久还拉不到对象，就视为永久缺失（网盘丢件/坏台账），冲突不再无限 deferred。
const STALE_REMOTE_MS = 60 * 60 * 1000;

export function planSync({ baseline = {}, local = {}, remote = {}, autoDelete = false }) {
  const keys = [...new Set([...Object.keys(baseline), ...Object.keys(local), ...Object.keys(remote)])].sort();
  const push = [], apply = [], conflicts = [], deletions = [], cleanup = [];
  for (const key of keys) {
    safeKey(key);
    const base = baseline[key] || null, mine = local[key] || null;
    // 历史版本写入过 record 为 null 的空提交项（曾让 /preview 崩掉）：
    // 空远端记录不携带任何内容，按「云端没有这个键」处理，绝不能进 apply/push 让引擎读 null.hash。
    let theirs = remote[key] || null;
    if (theirs && !theirs.hash && !theirs.deleted) theirs = null;
    const localChanged = !same(mine, base), remoteChanged = !same(theirs, base);
    if (!localChanged && !remoteChanged) continue;

    // 远端丢了这条记录（坏提交会被 loadCommits 静默跳过，它的键就从 remote 里消失）：
    // 不能下发空对象（引擎会在 record.hash 处崩掉）；本机有内容就重传修复，否则保持现状。
    if (!theirs && base) {
      if (mine && !mine.deleted) push.push({ key, record: mine });
      continue;
    }

    // 删除类记录单独处理，避免“删除 vs 修改”被误判为并发冲突
    if (mine?.deleted && theirs?.deleted) { cleanup.push(key); continue; }
    // 云端有删除记录，但本机与台账都没有这个键：陈旧墓碑，直接丢弃
    if (theirs?.deleted && !mine && !base) { cleanup.push(key); continue; }
    if (mine?.deleted) {
      if (!theirs) { deletions.push({ key, action: 'confirm-local', record: mine }); continue; }
      // 云端仍有（且可能更新）：以云端为准，不因本机一次扫描失败就抹掉内容
      if (!same(theirs, base)) { apply.push({ key, record: theirs, reason: 'remote-wins-over-delete' }); continue; }
      deletions.push({ key, action: 'confirm-local', record: mine });
      continue;
    }
    if (theirs?.deleted) {
      // 本机改过、云端删了：保留本机内容并重新上传（本机暂缺时不能推空记录，按待确认删除处理）
      if (localChanged && mine) { push.push({ key, record: mine, reason: 'local-wins-over-delete' }); continue; }
      deletions.push({ key, action: autoDelete ? 'apply-delete' : 'hold', record: theirs });
      continue;
    }

    if (localChanged && remoteChanged) {
      if (same(mine, theirs)) continue;
      // 本机暂缺内容（如会话导出临时失败）：以云端为准下发，不生成空推送项
      if (!mine) { apply.push({ key, record: theirs }); continue; }
      if (same(mine, base)) { apply.push({ key, record: theirs }); continue; }
      if (same(theirs, base)) { push.push({ key, record: mine }); continue; }
      const winner = compare(mine, theirs) > 0 ? mine : theirs;
      conflicts.push({ key, local: mine, remote: theirs, baseline: base, newer: winner === mine ? 'local' : 'remote', diverged: true });
      continue;
    }
    if (remoteChanged) { apply.push({ key, record: theirs }); continue; }
    // 本机暂缺且远端没变：跳过，不把 record 为 null 的空项塞进 push（会在 putObject 处崩）
    if (mine) push.push({ key, record: mine });
  }
  return { push, apply, conflicts, deletions, cleanup };
}

function compare(a, b) {
  const at = Number(a?.updatedAt || 0), bt = Number(b?.updatedAt || 0);
  if (at !== bt) return at - bt;
  return String(a?.deviceId || '').localeCompare(String(b?.deviceId || ''));
}

export function resolveConflict(conflict, choice, deviceId) {
  if (choice !== 'local' && choice !== 'remote') throw new Error('冲突选择无效');
  const record = choice === 'local' ? conflict.local : conflict.remote;
  if (!record) throw new Error('冲突记录已不存在');
  return { key: conflict.key, record: { ...record, updatedAt: Date.now(), deviceId } };
}

export function mergeRemote(commits, headIds) {
  const byId = new Map(commits.map(c => [c.id, c]));
  const seen = new Set(), order = [], missing = [];
  // 提交链是每次同步追加一条的线性长链（几千个很常见），递归版会撞栈上限：
  // 改用显式栈的先序遍历，行为与递归版等价（记录合并按 updatedAt 比新旧，与遍历顺序无关）。
  const stack = [...headIds];
  while (stack.length) {
    const id = stack.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    const c = byId.get(id);
    // 父提交还没落到本地（网盘/文件夹后端常见的新旧文件乱序到达）：
    // 当作边界停下，不阻塞其余可用记录；缺失的提交等它到达后自然并入。
    if (!c) { missing.push(id); continue; }
    for (let i = (c.parents || []).length - 1; i >= 0; i--) stack.push(c.parents[i]);
    order.push(c);
  }
  const records = {};
  for (const c of order) for (const [key, rec] of Object.entries(c.records || {})) {
    safeKey(key);
    if (!rec) continue; // 历史坏提交里的空记录不进合并结果
    if (newer(rec, records[key])) records[key] = rec;
  }
  return { records, order, missing: [...new Set(missing)] };
}

export class Vault {
  constructor({ store, key, deviceId, stateFile, readJSON, writeJSON, newVault, unlockVault }) {
    Object.assign(this, { store, key, deviceId, stateFile, readJSON, writeJSON, newVault, unlockVault });
    // 提交文件是内容寻址、写一次就不再改的：按 id 缓存解密后的结果，
    // 之后每轮只读新出现的文件（详见 loadCommits）。
    this.commitCache = new Map();
    this.commitStoreKey = '';
  }
  objectKey(hash) { return `objects/${hash.slice(0, 2)}/${hash}`; }
  commitKey(id) { return `commits/${id}.oc`; }
  // 缓存只在存储位置不变时有效：同一台机器切到 WebDAV/S3 后旧缓存必须作废。
  storeLocation() {
    const store = this.store;
    if (!store) return '';
    if (store.root) return `folder:${store.root}`;
    if (store.repo) return `github:${store.repo}@${store.branch}`;
    if (store.base?.href) return `webdav:${store.base.href}`;
    if (store.c?.endpoint) return `s3:${store.c.endpoint}/${store.c.bucket}`;
    return store.constructor?.name || 'unknown';
  }
  async state() {
    const s = await this.readJSON(this.stateFile, null);
    return s?.version === 1 ? s : { version: 1, baseline: {}, pendingDeletions: [], lastSyncAt: 0, remoteUpdatedAt: 0 };
  }
  async saveState(s) { await this.writeJSON(this.stateFile, { ...s, version: 1 }); }
  async putObject(payload) {
    const data = Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload));
    const h = keyHash(this.key, data);
    await this.store.put(this.objectKey(h), seal(this.key, data, `object:${h}`, { compress: true }));
    return { hash: h, size: data.length };
  }
  async getObject(hash) {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('对象标识无效');
    const raw = await this.store.get(this.objectKey(hash));
    if (!raw) {
      const e = new Error('同步对象缺失，请稍后重试');
      e.code = 'OBJECT_MISSING';
      throw e;
    }
    const data = open(this.key, raw, `object:${hash}`);
    if (keyHash(this.key, data) !== hash) throw new Error('同步对象校验失败');
    return data;
  }
  async meta() {
    const raw = await this.store.get('vault.json');
    if (!raw) return null;
    let m;
    try { m = JSON.parse(raw.toString()); } catch { throw new Error('同步库元数据损坏'); }
    if (m?.version !== 1 || typeof m.id !== 'string') throw new Error('同步库元数据无效');
    return m;
  }
  async create(password) {
    if (await this.meta()) throw new Error('同步库已存在，请直接解锁');
    const { key, meta } = await this.newVault(password);
    this.key = key;
    await this.store.put('vault.json', Buffer.from(JSON.stringify(meta)));
    return meta;
  }
  async unlock(password) {
    const m = await this.meta();
    if (!m) throw new Error('存储中还没有同步库');
    this.key = await this.unlockVault(m, password);
    return m;
  }
  // 每轮 preview 都会调用；提交只增不改，所以第一轮之后基本只读新文件。
  // 单个提交读不到（网盘占位还没落地、驱动抽风）不再打断整轮同步：记进 unreadable 跳过，
  // 它在链上的位置由 mergeRemote 当缺失边界处理，下一轮补上。
  async loadCommits() {
    const storeKey = this.storeLocation();
    if (storeKey !== this.commitStoreKey) { this.commitCache.clear(); this.commitStoreKey = storeKey; }
    const keys = (await this.store.list('commits')).filter(k => k.endsWith('.oc'));
    const commits = [];
    const unreadable = [];
    for (const k of keys) {
      const id = k.slice(8, -3);
      const cached = this.commitCache.get(id);
      if (cached) { commits.push(cached); continue; }
      let raw;
      try { raw = await this.store.get(k); }
      catch (error) { unreadable.push({ key: k, id, message: error?.message || String(error) }); continue; }
      if (!raw) continue;
      let c;
      try { c = JSON.parse(open(this.key, raw, `commit:${id}`).toString()); } catch { continue; }
      if (c?.version !== 1 || c.id !== id || !/^[a-f0-9]{40}$/.test(c.id)) continue;
      this.commitCache.set(id, c);
      commits.push(c);
    }
    // 被别的提交引用过的不算头：先收集父引用，避免 5000+ 提交时 O(n²) 扫。
    const referenced = new Set();
    for (const c of commits) for (const p of c.parents || []) referenced.add(p);
    const heads = commits.map(c => c.id).filter(id => !referenced.has(id));
    return { commits, heads, unreadable };
  }
  async commit(records, parents) {
    const id = randomId();
    const c = { version: 1, id, deviceId: this.deviceId, createdAt: Date.now(), parents, records };
    await this.store.put(this.commitKey(id), seal(this.key, Buffer.from(JSON.stringify(c)), `commit:${id}`, { compress: true }));
    return c;
  }
}

export class SyncEngine {
  constructor({ vault, readLocal, readLocalData, writeLocal, deleteLocal, archiveLocal, mergeSession, ignoreKey, hydrator, now = Date.now }) {
    Object.assign(this, { vault, readLocal, readLocalData, writeLocal, deleteLocal, archiveLocal, mergeSession, ignoreKey, hydrator, now });
  }
  async preview({ autoDelete = false } = {}) {
    const state = await this.vault.state();
    const keep = source => {
      if (!this.ignoreKey) return source;
      return Object.fromEntries(Object.entries(source || {}).filter(([key]) => !this.ignoreKey(key)));
    };
    const local = keep(await this.readLocal());
    const { commits, heads, unreadable } = await this.vault.loadCommits();
    const merged = mergeRemote(commits, heads);
    const plan = planSync({ baseline: keep(state.baseline), local, remote: keep(merged.records), autoDelete });
    // 读不到的提交本身也算「云端还没到位」：否则它若是链头，合并结果会静默停在旧状态，
    // 看起来像「远端没有任何新东西」。两者并集交给上层展示与重试。
    const missingCommits = [...new Set([...merged.missing, ...unreadable.map(item => item.id)])];
    return { state, local, remote: merged.records, heads, commits, plan, missingCommits, unreadableCommits: unreadable };
  }
  async run({ autoDelete = false, conflictChoices = {}, deletionChoices = {}, localDeletionChoices = {}, preferRemote = false, autoResolve = false, skipKeys = [], budget = {}, deferCommit = false, onProgress = null } = {}) {
    const { state, local, remote, heads, plan, missingCommits, unreadableCommits } = await this.preview({ autoDelete });
    if (skipKeys.length) {
      const skip = new Set(skipKeys);
      plan.apply = plan.apply.filter(item => !skip.has(item.key));
      plan.push = plan.push.filter(item => !skip.has(item.key));
      plan.conflicts = plan.conflicts.filter(item => !skip.has(item.key));
      plan.deletions = plan.deletions.filter(item => !skip.has(item.key));
      plan.cleanup = (plan.cleanup || []).filter(key => !skip.has(key));
    }
    if (preferRemote) for (const conflict of plan.conflicts) conflictChoices[conflict.key] = 'remote';
    const applied = [], pushed = [], deferred = [], deferredDetails = [], records = {}, resolved = {}, autoMerged = [], autoPicked = [], kept = [];

    // 单轮预算：网盘按需下载可能慢到分钟级，一轮只做一部分，剩余留给下一轮，
    // 基线只为真正落地的项推进，所以中断也不会丢进度。
    const deadline = Number(budget.deadline) || 0;
    const maxBytes = Number(budget.maxBytes) || 0;
    const maxObjects = Number(budget.maxObjects) || 0;
    const capMs = Number(budget.objectCapMs) || 90000;
    let pulledObjects = 0, pulledBytes = 0;
    const exhausted = () => (deadline > 0 && this.now() >= deadline)
      || (maxObjects > 0 && pulledObjects >= maxObjects)
      || (maxBytes > 0 && pulledBytes >= maxBytes);
    const defer = (key, reason) => {
      if (!deferred.includes(key)) deferred.push(key);
      deferredDetails.push({ key, reason: reason || 'unknown' });
    };
    const report = (phase, done, total) => { try { onProgress?.({ phase, done, total }); } catch { /* 进度上报失败不影响同步 */ } };

    // 双保险：空远端记录不进 apply，标记挂起而不是在 record.hash 上崩掉
    for (const item of plan.apply) if (!item.record) defer(item.key, 'empty-remote-record');
    plan.apply = plan.apply.filter(item => Boolean(item.record));

    // 小对象先落地：网盘慢的时候也能持续推进，13 MB 的会话排到最后
    if (this.hydrator?.sizeOf) {
      const sized = await Promise.all(plan.apply.map(async item => ({
        item,
        size: (await this.hydrator.sizeOf(item.record.hash).catch(() => null)) ?? Number.MAX_SAFE_INTEGER,
      })));
      sized.sort((a, b) => a.size - b.size);
      plan.apply = sized.map(entry => entry.item);
    }

    // 对象文件与提交文件一样可能乱序到达：拉不到就先挂起，基线不推进，下一轮继续；
    // 有 hydrator 时由它负责「催网盘下载 + 字节数 + 哈希」三重确认。
    const pull = async (key, record) => {
      if (this.hydrator) {
        const data = await this.hydrator.ensure(record.hash, { key, capMs });
        if (!data) { defer(key, this.hydrator.reasonOf(record.hash)); return null; }
        pulledObjects += 1;
        pulledBytes += data.length;
        return { data };
      }
      try { return { data: await this.vault.getObject(record.hash) }; }
      catch (e) { if (e.code === 'OBJECT_MISSING') { defer(key, 'missing'); return null; } throw e; }
    };
    const failed = [];
    const applyOne = async (item, data) => {
      await this.writeLocal(item.key, data, item.record);
      applied.push(item.key);
    };
    let queue = [];
    const applyTotal = plan.apply.length;
    let applyDone = 0;
    for (const item of plan.apply) {
      applyDone += 1;
      if (exhausted()) { defer(item.key, 'budget'); continue; }
      report('apply', applyDone, applyTotal);
      const pulled = await pull(item.key, item.record);
      if (!pulled) continue;
      try { await applyOne(item, pulled.data); }
      catch (e) {
        // 子会话比父会话先排到：挂起，等本轮父会话落地后再补
        if (e?.code === 'PARENT_MISSING') { queue.push({ ...item, data: pulled.data }); continue; }
        failed.push({ key: item.key, message: e?.message || String(e) });
      }
    }
    // 每轮都会让更多父会话落地；三轮仍未就绪的（父在别的设备/尚未上传）留给下次同步。
    for (let round = 0; round < 3 && queue.length; round++) {
      const next = [];
      for (const item of queue) {
        try { await applyOne(item, item.data); }
        catch (e) {
          if (e?.code === 'PARENT_MISSING' && round < 2) next.push(item);
          else failed.push({ key: item.key, message: e?.message || String(e) });
        }
      }
      queue = next;
    }
    for (const { key, action, record } of plan.deletions) {
      if (action === 'apply-delete') {
        if (this.archiveLocal && key.startsWith('sessions/')) { await this.archiveLocal(key, record); kept.push(key); }
        else { await this.deleteLocal(key); applied.push(key); }
        delete state.baseline[key];
      } else if (action === 'hold') {
        state.pendingDeletions = [...new Set([...(state.pendingDeletions || []), key])];
      } else if (action === 'confirm-local') {
        const choice = localDeletionChoices[key];
        if (choice === 'delete') {
          records[key] = { ...record, updatedAt: this.now() };
          pushed.push(key);
        } else if (choice === 'forget') {
          delete state.baseline[key];
        }
        // 未确认：保留记录，下次继续提示；不产生删除提交
      } else if (action === 'skip') {
        state.baseline[key] = record;
      }
    }
    for (const [key, choice] of Object.entries(deletionChoices)) {
      const rec = remote[key];
      if (!rec?.deleted) continue;
      if (choice === 'keep') {
        state.pendingDeletions = (state.pendingDeletions || []).filter(k => k !== key);
        const mine = local[key];
        if (mine) { await this.vault.putObject(await this.readLocalData(key)); records[key] = mine; pushed.push(key); }
        continue;
      }
      if (choice === 'archive' && this.archiveLocal) {
        await this.archiveLocal(key, rec);
        delete state.baseline[key];
        state.pendingDeletions = (state.pendingDeletions || []).filter(k => k !== key);
        kept.push(key);
        continue;
      }
      if (choice !== 'delete') continue;
      await this.deleteLocal(key);
      delete state.baseline[key];
      state.pendingDeletions = (state.pendingDeletions || []).filter(k => k !== key);
      applied.push(key);
    }
    for (const conflict of plan.conflicts) {
      const choice = conflictChoices[conflict.key];
      if (!choice && !autoResolve) continue;
      if (!choice && autoResolve && conflict.local && conflict.remote) {
        // 会话：消息级并集，两边都不丢
        if (conflict.key.startsWith('sessions/') && this.mergeSession) {
          if (exhausted()) { defer(conflict.key, 'budget'); continue; }
          const pulled = await pull(conflict.key, conflict.remote);
          if (!pulled) continue;
          try {
            const mine = await this.readLocalData(conflict.key);
            const merged = this.mergeSession(mine, pulled.data);
            const data = Buffer.from(JSON.stringify(merged.payload));
            const record = { hash: keyHash(this.vault.key, data), updatedAt: this.now(), deviceId: this.vault.deviceId, deleted: false };
            const stored = await this.vault.putObject(data);
            if (stored.hash !== record.hash) throw new Error('合并结果校验失败');
            await this.writeLocal(conflict.key, data, record);
            records[conflict.key] = record;
            resolved[conflict.key] = record;
            pushed.push(conflict.key);
            autoMerged.push({ key: conflict.key, added: merged.added, replaced: merged.replaced });
            continue;
          } catch { /* 合并失败则退回人工选择，不覆盖任何一侧 */ }
        }
        // 其他文件：较新的一方获胜，旧版已在写入前备份
        const remoteWins = compare(conflict.remote, conflict.local) > 0;
        if (remoteWins) {
          if (exhausted()) { defer(conflict.key, 'budget'); continue; }
          const pulled = await pull(conflict.key, conflict.remote);
          if (!pulled) {
            // 远端对象长期拉不到：改判本机胜出并重新上传，避免这一条永远挂在 deferred 上。
            if (this.now() - Number(conflict.remote.updatedAt || 0) > STALE_REMOTE_MS) {
              const stored = await this.vault.putObject(await this.readLocalData(conflict.key));
              const localRecord = { hash: stored.hash, updatedAt: this.now(), deviceId: this.vault.deviceId, deleted: false };
              const at = deferred.indexOf(conflict.key);
              if (at >= 0) deferred.splice(at, 1);
              records[conflict.key] = localRecord;
              resolved[conflict.key] = localRecord;
              pushed.push(conflict.key);
              autoPicked.push({ key: conflict.key, side: 'local', reason: 'remote-object-missing' });
            }
            continue;
          }
          await this.writeLocal(conflict.key, pulled.data, conflict.remote);
          state.baseline[conflict.key] = conflict.remote;
          applied.push(conflict.key);
          autoPicked.push({ key: conflict.key, side: 'remote' });
        } else {
          records[conflict.key] = conflict.local;
          resolved[conflict.key] = conflict.local;
          pushed.push(conflict.key);
          autoPicked.push({ key: conflict.key, side: 'local' });
        }
        continue;
      }
      if (!choice) continue;
      if (preferRemote && choice === 'remote') {
        if (exhausted()) { defer(conflict.key, 'budget'); continue; }
        const pulled = await pull(conflict.key, conflict.remote);
        if (!pulled) continue;
        await this.writeLocal(conflict.key, pulled.data, conflict.remote);
        state.baseline[conflict.key] = conflict.remote;
        applied.push(conflict.key);
        continue;
      }
      const answer = resolveConflict(conflict, choice, this.vault.deviceId);
      if (choice === 'remote') {
        if (exhausted()) { defer(conflict.key, 'budget'); continue; }
        const pulled = await pull(conflict.key, answer.record);
        if (!pulled) continue;
        await this.writeLocal(conflict.key, pulled.data, answer.record);
        applied.push(conflict.key);
      } else {
        // 采用本机时必须先把内容传上去，否则其他设备拉不到对象
        await this.vault.putObject(await this.readLocalData(conflict.key));
      }
      records[conflict.key] = answer.record;
      resolved[conflict.key] = answer.record;
      pushed.push(conflict.key);
    }
    for (const { key, record } of plan.push) {
      let stored;
      try { stored = await this.vault.putObject(await this.readLocalData(key)); }
      catch (error) {
        // 扫描之后文件没了/读不到（扩展的运行时状态文件很常见）：挂起这一条，下一轮重试。
        // 单条易变文件绝不能把整轮同步打成「同步失败」。
        defer(key, 'local-gone');
        continue;
      }
      if (stored.hash !== record.hash) {
        // 扫描后又被改写（live-tps 这类每分钟落盘状态文件的扩展）：本轮跳过，基线不推进，
        // 下一轮用新内容重传。曾经这里的 throw 让整轮同步作废（2026-12-09 15:25 实际发生）。
        defer(key, 'local-changed');
        continue;
      }
      records[key] = record;
      pushed.push(key);
    }
    // 有预算剩余（后面还有下一轮）时先不提交，把 records 带回去在收尾轮统一提交，
    // 避免一次任务几十轮就生成几十个提交、把提交链顶到爆栈。
    const commit = Object.keys(records).length && !deferCommit ? await this.vault.commit(records, heads) : null;
    const failedKeys = new Set(failed.map(f => f.key));
    for (const { key, record } of plan.apply) if (!deferred.includes(key) && !failedKeys.has(key)) state.baseline[key] = record;
    for (const { key, record } of plan.push) state.baseline[key] = record;
    for (const [key, record] of Object.entries(resolved)) state.baseline[key] = record;
    for (const key of plan.cleanup || []) delete state.baseline[key];
    if ((plan.cleanup || []).length) {
      const cleaned = new Set(plan.cleanup);
      state.pendingDeletions = (state.pendingDeletions || []).filter(key => !cleaned.has(key));
    }
    state.lastSyncAt = this.now();
    state.remoteUpdatedAt = Math.max(state.remoteUpdatedAt || 0, ...Object.values(remote).map(r => r?.updatedAt || 0), 0);
    await this.vault.saveState(state);
    report('done', applyTotal, applyTotal);
    const more = deferredDetails.some(item => item.reason === 'budget');
    const waiting = deferredDetails.filter(item => ['downloading', 'stalled', 'queued', 'missing'].includes(item.reason));
    return {
      applied, pushed, deferred, deferredDetails, missingCommits, unreadableCommits, conflicts: plan.conflicts, deletions: plan.deletions,
      autoMerged, autoPicked, archived: kept, failed, commit,
      heads: commit ? [...heads, commit.id] : heads,
      // 暂缓提交时把待提交记录带回去，收尾轮由 doSync 统一提交
      pendingRecords: deferCommit ? records : null,
      more,
      pendingDownloads: waiting.map(item => ({ key: item.key, reason: item.reason })),
    };
  }

  // 自检修复：把台账里有、云端缺的对象用本机内容重新传一遍
  async repair() {
    const state = await this.vault.state();
    const local = await this.readLocal();
    const reuploaded = [], failed = [];
    for (const [key, record] of Object.entries(state.baseline)) {
      if (!record?.hash || record.deleted || this.ignoreKey?.(key)) continue;
      let present = null;
      try { present = await this.vault.store.get(this.vault.objectKey(record.hash)); } catch { present = null; }
      if (present) continue;
      const mine = local[key];
      if (!mine || mine.deleted) { failed.push(key); continue; }
      try {
        const stored = await this.vault.putObject(await this.readLocalData(key));
        if (stored.hash === record.hash) reuploaded.push(key);
        else failed.push(key);
      } catch { failed.push(key); }
    }
    return { reuploaded, failed };
  }
}

// 0.2.11：自动同步空转退避判据（纯函数，可单测）。
// 连续 0 落地的同步每来一轮就把下次的 stale 阈值拉长：base → 5×base → 15×base 封顶；
// 任何实际进展（应用/上传/归档/合并/取舍）把连击清零，立即恢复 base 间隔。
export function staleAfterMs(idleStreak = 0, baseMs = 60_000) {
  if (idleStreak >= 4) return 15 * baseMs;
  if (idleStreak >= 2) return 5 * baseMs;
  return baseMs;
}

// 0.2.9 A1：more 循环的停止判据（纯函数，可单测）。
// 「落地」（applied+pushed）与「网盘下载字节增长」都算进展；连续 2 轮毫无进展
// 说明剩下的工作当前追不上（网盘停摆 / 远端缺件），停止空转，状态交给积压展示。
export function moreLoopGuard({ landed = 0, hydratedBytes = 0, prevBytes = 0, stalledRounds = 0 } = {}) {
  const progressed = landed > 0 || hydratedBytes > prevBytes;
  const nextRounds = progressed ? 0 : stalledRounds + 1;
  return {
    progressed,
    nextBytes: Math.max(prevBytes, hydratedBytes),
    stalledRounds: nextRounds,
    stop: nextRounds >= 2,
  };
}

// 0.2.9 B1：跨轮累计进度的纯函数（可单测）。done/total 按去重键累计，不随单轮重置：
// processed = 本轮真正处理过的（应用/上传/归档/删除/写入失败），waiting = 挂起等下载的，
// 冲突键未处理完也计入 total，这样 percent 才反映真实剩余工作量。
export function accumulateProgress({ seen = new Set(), done = new Set(), last = {}, pendingDownloads = 0 } = {}) {
  const processed = [
    ...(last.applied || []),
    ...(last.pushed || []),
    ...(last.archived || []),
    ...(last.deletions || []).map(d => d.key),
    ...(last.failed || []).map(f => f.key),
  ];
  const waiting = [...(last.deferred || [])];
  const conflictKeys = (last.conflicts || []).map(c => c.key);
  for (const k of [...processed, ...waiting, ...conflictKeys]) seen.add(k);
  for (const k of processed) done.add(k);
  const total = seen.size, doneCount = done.size;
  return {
    seen, done, total, doneCount,
    percent: total ? Math.min(100, Math.round(doneCount / total * 100)) : 0,
    pendingDownloads,
  };
}
