import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import * as fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Vault, SyncEngine, mergeRemote, moreLoopGuard, accumulateProgress, staleAfterMs } from './engine.mjs';
import { createStore } from './storage.mjs';
import { newVault, unlockVault, seal, open, keyHash } from './crypto.mjs';
import { readJSON, writeJSON, atomicWrite, safeKey, safePath } from './files.mjs';
import { SETTINGS_KEY, projectSettings, mergeSettings } from './settings-guard.mjs';
import { staleProviderLogoFiles } from './provider-logos.mjs';
import { collectFileKeys, fileAdapter, readLocalMap, writeRestoredFile, deleteRestoredFile, roots } from './local.mjs';
import { protect, unprotect, dpapiAvailable } from './dpapi.mjs';
import { safePreview, listBackups } from './preview.mjs';
import { Hydrator } from './downloads.mjs';
import { CapabilityManager } from './capabilities/manager.mjs';
import { CapabilityRepo } from './capabilities/repo.mjs';
import { CapabilitySecrets } from './capabilities/secrets.mjs';
import { skillAdapter } from './capabilities/adapters/skill.mjs';
import { mcpAdapter } from './capabilities/adapters/mcp.mjs';
import { pluginAdapter } from './capabilities/adapters/plugin.mjs';
import { extensionAdapter } from './capabilities/adapters/extension.mjs';
import { isLegacyCapabilityKey } from './capabilities/ownership.mjs';
import { isSessionKey, retireSessionSelection, stripSessionRecords, stripSessionPendingDeletions } from './session-retirement.mjs';

const dataDir = process.env.OPENCHAMBER_SERVICE_DATA_DIR || path.join(process.cwd(), '.data');
const port = Number(process.env.OPENCHAMBER_SERVICE_PORT || 0);
const token = process.env.OPENCHAMBER_SERVICE_TOKEN || '';
const configFile = path.join(dataDir, 'config.json');
const secretsFile = path.join(dataDir, 'secrets.bin');
const stateFile = path.join(dataDir, 'baseline.json');
const backupDir = path.join(dataDir, 'backups');
const zipDir = path.join(dataDir, 'zips');
const logFile = path.join(dataDir, 'sync.log');
const serviceStartedAt = Date.now();
const capabilityStateFile = path.join(dataDir, 'capabilities-state.json');

// 设备本地/已停用文件：只属于这台机器或由能力层接管，绝不参与旧文件同步
const LOCAL_ONLY = new Set(['openchamber/sessions-directories.json', 'openchamber/extensions.json']);
const isLocalOnly = key => LOCAL_ONLY.has(key);
const IGNORED_KEY = /(^|\/)__pycache__(\/|$)|\.pyc$/i;
const shouldIgnoreKey = key => isLocalOnly(key) || IGNORED_KEY.test(key);
// 不在本轮同步范围内的键（已停用的会话域、能力层接管的键、当前未勾选的内容）要同时从台账、本机、远端三侧滤掉，
// 否则会生成 record 为 null 的空推送项，直接让 /preview 崩掉。
const outOfScopeKey = key => shouldIgnoreKey(key) || !inScope(key);
const execFileAsync = promisify(execFile);

const FAILURE_TTL = 10 * 60 * 1000;
// 0.2.9 A3：写入失败缓存（junction 拒绝、文件锁等每轮必挂的键），
// TTL 内不再进 plan，也不拖慢 more 循环；写入成功即出列。
const writeFailures = new Map();
// 0.2.9 A2：自动同步退避截止时刻——上轮同步因积压停滞收尾时，推迟下一次自动同步
let autoBackoffUntil = 0;
// 0.2.11：连续「零落地」同步的连击数，驱动 stale 阈值 75s → 5min → 15min
let idleStreak = 0;
const hashCache = new Map();

const deviceId = createHash('sha256').update(`${process.env.COMPUTERNAME || 'device'}:${dataDir}`).digest('hex').slice(0, 40);
const defaults = {
  version: 1,
  storage: { type: 'folder', folder: '' },
  selection: { sessions: false, settings: true, extensions: true, providers: false },
  auto: { enabled: true, idleMs: 60000, startupMs: 30000, autoDelete: false },
  directories: {},
  rememberKey: true,
  deviceLabel: String(os.hostname() || 'this-pc').replace(/[^\p{L}\p{N}_.-]/gu, '-'),
  capabilities: { auto: true },
};
let config = { ...defaults };
let secrets = {};
let vault = null;
let engine = null;
let lastError = '';
let lastResult = null;
let busy = null;
let job = null;
let hydrator = null;
let followUps = 0;
let lastChangeAt = 0;
let signature = '';
let capJob = null;
let capSecretKey = null;

// 长任务改造：请求立刻返回，真正干活留在后台，面板轮询 /state 看进度
const PASS_MS = 120_000;
const PASS_BYTES = 60 * 1024 * 1024;
// 0.2.10：6 个/轮配不动几百个对象的积压（291 个 queued 要磨几小时）。
// 0.2.8 起中间轮不提交、收尾统一提交，放大配额是安全的；带宽仍由 60 MB 字节预算兜底。
const PASS_OBJECTS = 48;
const JOB_LIMIT_MS = 30 * 60 * 1000;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function jobView() {
  if (!job) return null;
  return {
    id: job.id, kind: job.kind, phase: job.phase, done: job.done, total: job.total,
    round: job.round || 0, running: job.running, startedAt: job.startedAt, updatedAt: job.updatedAt,
    error: job.error || '',
    // 0.2.9 B1：跨轮累计进度（done/total 不随单轮重置），面板与状态栏用它画百分比
    progress: job.progress || null,
  };
}

function startJob(kind, task) {
  if (job?.running) return false;
  followUps = 0;
  const id = createHash('sha256').update(`${Date.now()}:${Math.random()}`).digest('hex').slice(0, 12);
  const current = { id, kind, phase: 'start', done: 0, total: 0, round: 0, startedAt: Date.now(), updatedAt: Date.now(), running: true, error: '', result: null };
  job = current;
  void Promise.resolve()
    .then(task)
    .then(result => { current.result = result ?? null; current.phase = 'done'; })
    .catch(error => { current.error = error?.message || String(error); current.phase = 'failed'; })
    .finally(() => { current.running = false; current.updatedAt = Date.now(); });
  return true;
}

const log = async (message) => {
  try { await fs.appendFile(logFile, `${new Date().toISOString()} ${message}\n`); } catch { /* 日志失败不阻塞同步 */ }
};

function capJobView() {
  if (!capJob) return null;
  return { id: capJob.id, kind: capJob.kind, phase: capJob.phase, running: capJob.running, startedAt: capJob.startedAt, updatedAt: capJob.updatedAt, error: capJob.error || '', result: capJob.result || null };
}

function startCapJob(kind, task) {
  if (capJob?.running) return false;
  const id = createHash('sha256').update(`cap:${Date.now()}:${Math.random()}`).digest('hex').slice(0, 12);
  const current = { id, kind, phase: 'running', startedAt: Date.now(), updatedAt: Date.now(), running: true, error: '', result: null };
  capJob = current;
  void Promise.resolve().then(task)
    .then(result => { current.result = result ?? null; current.phase = 'done'; })
    .catch(error => { current.error = error?.message || String(error); current.phase = 'failed'; void log(`能力任务失败：${current.error}`); })
    .finally(() => { current.running = false; current.updatedAt = Date.now(); });
  return true;
}

function capabilityPaths() {
  const r = roots(config.directories);
  return {
    home: os.homedir(),
    openchamber: r.openchamber,
    opencode: r.opencode,
    agents: process.env.OPENCHAMBER_CAP_AGENTS_DIR || path.join(os.homedir(), '.agents', 'skills'),
  };
}

function capSecretVault() {
  const vaultApi = new CapabilitySecrets(storageOf());
  if (capSecretKey) vaultApi.setKey(capSecretKey);
  return vaultApi;
}

function capManager() {
  if (!vault) throw new Error('请先解锁同步库');
  const repo = new CapabilityRepo({ store: storageOf(), key: vault.key });
  return new CapabilityManager({
    repo,
    adapters: [skillAdapter, mcpAdapter, pluginAdapter, extensionAdapter],
    stateFile: capabilityStateFile,
    getPaths: async () => capabilityPaths(),
    platform: process.platform,
    deviceLabel: config.deviceLabel || defaults.deviceLabel,
    bootAt: serviceStartedAt,
    log: message => log(`[能力] ${message}`),
    getSecret: async ref => {
      if (!capSecretKey) return null;
      try { return await capSecretVault().get(ref); }
      catch (error) { await log(`[能力] 密钥读取失败：${ref}（${error.message}）`); return null; }
    },
  });
}

async function capState() {
  const secretVault = capSecretVault();
  const meta = await secretVault.meta().catch(() => null);
  const secrets = { configured: Boolean(meta), unlocked: Boolean(capSecretKey) };
  if (!vault) return { locked: true, deviceLabel: config.deviceLabel || defaults.deviceLabel, auto: config.capabilities?.auto !== false, job: capJobView(), secrets, rows: [], counts: {}, rev: 0 };
  const manager = capManager();
  const status = await manager.status();
  return { ...status, deviceLabel: config.deviceLabel || defaults.deviceLabel, auto: config.capabilities?.auto !== false, job: capJobView(), secrets };
}

async function loadSecrets() {
  try {
    const raw = await fs.readFile(secretsFile);
    const text = dpapiAvailable() ? await unprotect(raw) : raw.toString('utf8');
    secrets = JSON.parse(text);
  } catch { secrets = {}; }
  capSecretKey = typeof secrets.capSecretKey === 'string' && /^[A-Za-z0-9+/]{43}=?$/.test(secrets.capSecretKey) ? Buffer.from(secrets.capSecretKey, 'base64') : null;
  if (capSecretKey?.length !== 32) capSecretKey = null;
}
async function saveSecrets() {
  const text = JSON.stringify(secrets);
  const raw = dpapiAvailable() ? await protect(text) : Buffer.from(text);
  await atomicWrite(secretsFile, raw);
}
let configMigrated = false;
async function loadConfig() {
  const saved = await readJSON(configFile, null);
  const next = {
    ...defaults,
    ...(saved || {}),
    selection: retireSessionSelection({ ...defaults.selection, ...(saved?.selection || {}) }),
    auto: { ...defaults.auto, ...(saved?.auto || {}) },
    capabilities: { ...defaults.capabilities, ...(saved?.capabilities || {}) },
  };
  // 会话同步已停用：旧配置里的会话开关、目录映射和会话归档选项在升级时一次清掉。
  configMigrated = Boolean(saved && (
    saved.selection?.sessions !== false
    || 'mapDirectories' in saved
    || 'fallbackDirectory' in saved
    || 'archiveImported' in saved
    || 'cli' in saved
  ));
  for (const key of ['mapDirectories', 'fallbackDirectory', 'archiveImported', 'cli']) delete next[key];
  config = next;
}
const saveConfig = () => writeJSON(configFile, config);

function storageOf() {
  const merged = { ...config.storage, ...(secrets.storage || {}) };
  return createStore(merged);
}
function makeVault(store) {
  return new Vault({ store, key: null, deviceId, stateFile, readJSON, writeJSON, newVault, unlockVault });
}

// 下载协调层只建一次：跨轮、跨请求的下载进度都留在它里面，
// 否则每轮新建会把「正在下载」的对象忘掉、从头再拉一遍。
function ensureHydrator(store) {
  if (!hydrator) {
    hydrator = new Hydrator({
      store,
      getVault: () => vault,
      fileOf: hash => (config.storage.type === 'folder' && config.storage.folder
        ? path.join(config.storage.folder, 'objects', hash.slice(0, 2), hash)
        : null),
      stateFile: path.join(dataDir, 'downloads.json'),
      log: message => log(message),
    });
    void hydrator.load();
  }
  hydrator.store = store;
  return hydrator;
}

async function localRecords() {
  // 能力层接管的扩展/插件/Skill/MCP 和已停用的会话域都不进入旧文件同步。
  const entries = (await collectFileKeys({ selection: config.selection, directories: config.directories }))
    .filter(entry => !isLegacyCapabilityKey(entry.key) && !isSessionKey(entry.key));
  const map = {};
  for (const entry of entries) {
    const cached = hashCache.get(entry.key);
    if (cached && cached.size === entry.size && cached.mtimeMs === entry.updatedAt) { map[entry.key] = cached.record; continue; }
    const rawData = await fs.readFile(entry.file);
    // 设置只对共享键做哈希：设备本地键（项目/主目录/令牌）不参与跨机比对
    const data = entry.key === SETTINGS_KEY ? Buffer.from(projectSettings(rawData)) : rawData;
    const record = { hash: keyHash(vault.key, data), updatedAt: entry.updatedAt, deviceId, deleted: false };
    hashCache.set(entry.key, { size: entry.size, mtimeMs: entry.updatedAt, record });
    map[entry.key] = record;
  }
  return { map, entries };
}

function inScope(key) {
  if (isSessionKey(key)) return false;
  if (isLegacyCapabilityKey(key)) return false;
  if (key.startsWith('extensions/')) return Boolean(config.selection.extensions);
  if (key.startsWith('secrets/')) return Boolean(config.selection.providers);
  if (key === 'opencode/opencode.json' && !config.selection.settings) return Boolean(config.selection.providers);
  return Boolean(config.selection.settings);
}

// 设置合并后，清理 provider-logos 里已被新设置替换或删除的旧徽标文件。
// 只删除符合 OpenChamber 命名规则且不在 customProviderLogos 里的文件；先备份再删。
async function pruneStaleProviderLogos(settingsRaw) {
  let doc;
  try { doc = JSON.parse(Buffer.isBuffer(settingsRaw) ? settingsRaw.toString('utf8') : String(settingsRaw)); } catch { return; }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return;
  if (!Object.prototype.hasOwnProperty.call(doc, 'customProviderLogos')) return;
  const logos = doc.customProviderLogos;
  if (!logos || typeof logos !== 'object' || Array.isArray(logos)) return;
  const dir = path.join(roots(config.directories).openchamber, 'provider-logos');
  const names = await fs.readdir(dir).catch(() => []);
  for (const name of staleProviderLogoFiles(names, logos)) {
    const key = `openchamber/provider-logos/${name}`;
    try { await backupFile(key, null); } catch (e) { await log(`旧徽标备份失败，暂不清理：${name}（${e.message}）`); continue; }
    try {
      await fs.rm(path.join(dir, name), { force: true });
      await log(`已清理失效的提供商徽标：${name}`);
    } catch (e) { await log(`旧徽标清理失败：${name}（${e.message}）`); }
  }
}

async function buildEngine() {
  const store = storageOf();
  if (!vault) throw new Error('同步库尚未解锁');
  vault.store = store;
  const { map, entries } = await localRecords();
  const byKey = new Map(entries.map(e => [e.key, e]));
  globalThis.__localIndex = byKey;
  const state = await vault.state();

  // 一次性迁移：设备本地文件从台账移除，不产生删除提交
  let migrated = false;
  for (const key of Object.keys(state.baseline)) {
    if (shouldIgnoreKey(key)) { delete state.baseline[key]; migrated = true; }
  }
  if (migrated) await vault.saveState(state);

  const local = { ...map };
  for (const key of Object.keys(state.baseline)) {
    if (local[key] || !inScope(key)) continue;
    // 只是“本机现在找不到”：标记为待确认，绝不自动生成删除提交
    local[key] = { ...state.baseline[key], deleted: true, updatedAt: Date.now() };
  }
  engine = new SyncEngine({
    vault,
    hydrator: ensureHydrator(store),
    ignoreKey: outOfScopeKey,
    readLocal: async () => local,
    readLocalData: async key => {
      if (isSessionKey(key)) throw new Error('会话同步已停用，不会读取会话缓存');
      const entry = byKey.get(key);
      if (!entry) throw new Error(`本机文件已不存在，无法上传：${key}`);
      const raw = await fs.readFile(entry.file);
      return key === SETTINGS_KEY ? Buffer.from(projectSettings(raw)) : raw;
    },
    writeLocal: async (key, data) => {
      if (isSessionKey(key)) throw new Error('会话同步已停用，不会导入会话');
      await backupFile(key, data);
      if (key === SETTINGS_KEY) {
        // 远端设置只覆盖共享键；项目登记、主目录、令牌保留本机，项目按路径求并集
        const target = fileAdapter({ key, file: '', directories: config.directories }).target;
        const localRaw = target ? await fs.readFile(target).catch(() => null) : null;
        const merged = mergeSettings({ localRaw, remoteRaw: data });
        await writeRestoredFile(key, Buffer.from(merged), config.directories);
        await pruneStaleProviderLogos(merged);
        let kept = 0;
        try { const doc = JSON.parse(merged); if (Array.isArray(doc.projects)) kept = doc.projects.length; } catch { /* 合并不成 JSON 时只记 0 */ }
        await log(`设置已合并：保留本机项目 ${kept} 个`);
        return;
      }
      await writeRestoredFile(key, data, config.directories);
      if (key.startsWith('extensions/')) await ensureExtensionInstalled(key);
    },
    deleteLocal: async key => {
      if (isSessionKey(key)) throw new Error('会话同步已停用，不会删除会话');
      await backupFile(key, null);
      await deleteRestoredFile(key, config.directories);
    },
  });
  // 0.2.9 A3：写入/删除失败记入 writeFailures（TTL 内不进 plan，不再每轮空转重试）
  const noteWriteFail = (key, e) => writeFailures.set(key, { at: Date.now(), message: e?.message || String(e) });
  const origWrite = engine.writeLocal.bind(engine), origDelete = engine.deleteLocal.bind(engine);
  engine.writeLocal = async (key, data) => {
    try { return await origWrite(key, data); }
    catch (e) { noteWriteFail(key, e); throw e; }
  };
  engine.deleteLocal = async key => {
    try { return await origDelete(key); }
    catch (e) { noteWriteFail(key, e); throw e; }
  };
  return engine;
}

// 本机原本没有这个扩展：补进扩展清单，让宿主下次扫描时加载
async function ensureExtensionInstalled(key) {
  const id = key.slice('extensions/'.length).split('/')[0];
  if (!id) return;
  const dir = path.join(roots(config.directories).openchamber, 'extensions', id);
  try {
    const stat = await fs.stat(dir);
    if (!stat.isDirectory()) return;
  } catch { return; }
  const file = path.join(roots(config.directories).openchamber, 'extensions.json');
  const doc = await fs.readFile(file, 'utf8').then(JSON.parse).catch(() => ({}));
  const paths = new Set(Array.isArray(doc.paths) ? doc.paths : []);
  if (paths.has(dir)) return;
  paths.add(dir);
  await atomicWrite(file, JSON.stringify({ ...doc, paths: [...paths] }, null, 2));
  await log(`扩展 ${id} 已自动登记，重启宿主后生效`);
}

// 扩展备份：本机留一份可直接安装的 zip，云端留一份加密副本
async function packExtensions() {
  const base = path.join(roots(config.directories).openchamber, 'extensions');
  const zips = await fs.readdir(base).catch(() => []);
  const rows = [];
  await fs.mkdir(zipDir, { recursive: true });
  for (const id of zips) {
    if (id === 'encrypted-sync') continue;
    const src = path.join(base, id);
    const stat = await fs.stat(src).catch(() => null);
    if (!stat?.isDirectory()) continue;
    const target = path.join(zipDir, `${id}.zip`);
    try {
      await fs.rm(target, { force: true });
      const quoted = source => `'${source.replaceAll("'", "''")}'`;
      await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Compress-Archive -Path ${quoted(path.join(src, '*'))} -DestinationPath ${quoted(target)} -Force`], { windowsHide: true, timeout: 180000 });
      const data = await fs.readFile(target);
      if (vault) await storageOf().put(`packs/extensions/${id}.zip.oc`, seal(vault.key, data, `pack:${id}`, { compress: false }));
      rows.push({ id, zip: target, bytes: data.length });
    } catch (e) { rows.push({ id, error: e.message }); }
  }
  return rows;
}

async function backupFile(key, incoming) {
  if (!vault?.key) return;
  const target = fileAdapter({ key, file: '', directories: config.directories }).target;
  if (!target) return;
  try {
    const current = await fs.readFile(target);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    await atomicWrite(path.join(backupDir, stamp, `${key.replaceAll('/', '_')}.oc`), seal(vault.key, current, 'backup'));
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
}

const KIND_LABELS = { extension: '扩展', plugin: '插件与技能', setting: '设置', credential: '凭据' };
const SETTING_LABELS = {
  'openchamber/settings.json': 'OpenChamber 设置',
  'openchamber/preferences.json': 'OpenChamber 首选项',
  'openchamber/classification.json': '会话分类',
  'openchamber/routing.json': '模型路由',
  'openchamber/plugin-switches.json.last-good': '插件开关',
  'opencode/opencode.json': 'OpenCode 配置',
  'opencode/opencode.jsonc': 'OpenCode 配置',
  'opencode/config.json': 'OpenCode 配置',
  'opencode/AGENTS.md': '全局 AGENTS.md',
  'opencode/cli.json': 'CLI 配置',
  'secrets/opencode-auth.json': '登录与 API 凭据',
};
const PLUGIN_DIRS = { agents: '代理', commands: '命令', skills: '技能', plugins: '插件' };

function kindOf(key) {
  if (key.startsWith('extensions/')) return 'extension';
  if (key.startsWith('secrets/')) return 'credential';
  if (/^opencode\/(agents|commands|skills|plugins)\//.test(key)) return 'plugin';
  return 'setting';
}

let extensionNames = new Map();
async function loadExtensionNames() {
  const base = path.join(roots(config.directories).openchamber, 'extensions');
  const map = new Map();
  for (const id of await fs.readdir(base).catch(() => [])) {
    const meta = await fs.readFile(path.join(base, id, 'package.json'), 'utf8').then(JSON.parse).catch(() => null);
    map.set(id, { name: meta?.displayName || meta?.name || id, installed: true });
  }
  extensionNames = map;
}

function labelOf(key) {
  if (key.startsWith('extensions/')) {
    const id = key.slice('extensions/'.length).split('/')[0];
    const meta = extensionNames.get(id);
    if (meta) return `扩展 ${meta.name}（本机已安装）`;
    return `扩展 ${id}（本机未安装）`;
  }
  if (key === 'secrets/opencode-auth.json') return '登录与 API 凭据';
  const setting = SETTING_LABELS[key];
  if (setting) return setting;
  const plugin = key.match(/^opencode\/(agents|commands|skills|plugins)\/(.+)$/);
  if (plugin) {
    const name = plugin[2].split('/')[0].replace(/\.(md|ts|js|json|ya?ml)$/i, '');
    return `${PLUGIN_DIRS[plugin[1]]} ${name}${plugin[2].includes('/') ? '' : ` · ${plugin[2].split('.').pop()}`}`;
  }
  return key;
}

async function preview() {
  if (!vault) throw new Error('同步库尚未解锁');
  const eng = await buildEngine();
  await loadExtensionNames();
  const { plan, heads, missingCommits, unreadableCommits } = await eng.preview({ autoDelete: config.auto.autoDelete });
  return { plan, heads, missingCommits, unreadableCommits };
}

function summarize(plan) {
  const rows = [];
  const add = (item, extra) => rows.push({ key: item.key, kind: kindOf(item.key), group: KIND_LABELS[kindOf(item.key)], label: labelOf(item.key), ...extra });
  for (const item of plan.apply) add(item, { action: item.record?.deleted ? 'delete' : 'update', reason: item.reason, updatedAt: item.record?.updatedAt, deviceId: item.record?.deviceId });
  for (const item of plan.push) add(item, { action: item.record?.deleted ? 'delete' : 'update', direction: 'upload', reason: item.reason, updatedAt: item.record?.updatedAt, deviceId: item.record?.deviceId });
  for (const item of plan.deletions) add(item, { action: item.action === 'hold' ? 'delete-pending' : item.action === 'confirm-local' ? 'local-gone' : 'delete', updatedAt: item.record?.updatedAt });
  for (const item of plan.conflicts) add(item, { action: 'conflict', localAt: item.local?.updatedAt, remoteAt: item.remote?.updatedAt, localHash: item.local?.hash, remoteHash: item.remote?.hash });
  return rows;
}

function localEntry(key) {
  if (!globalThis.__localIndex) return null;
  return globalThis.__localIndex.get(key) || null;
}

async function doSync({ autoDelete, conflictChoices, deletionChoices, localDeletionChoices, skipKeys, join, autoResolve, onProgress } = {}) {
  if (busy) throw new Error('已有同步任务在进行');
  busy = (async () => {
    const startedAt = Date.now();
    const totals = {
      applied: new Set(), pushed: new Set(), archived: new Set(),
      autoMerged: new Map(), autoPicked: new Map(), failed: new Map(),
    };
    let rounds = 0, last = null, pending = [];
    let pendingRecords = null;   // 中间轮暂缓的待提交记录，收尾轮统一提交
    let pendingHeads = null;     // 暂缓提交轮次所基于的 heads
    let stalledBacklog = false;  // 0.2.9 A1：因积压毫无进展而主动停循环
    // 0.2.9 B1：跨轮累计进度的键集合（done/total 去重，不随单轮重置）
    const seenKeys = new Set(), doneKeys = new Set();
    // 读不到的提交每个 job 只记一次日志，别让 100 轮刷满 sync.log
    const loggedUnreadable = new Set();
    // 0.2.10：跨 job 接续——自动同步 30 分钟到点重开后，百分比从上个 job 的终点继续，
    // 不再从零回落。已完成的键在后续 job 不会重现（基线已推进），只有挂起键会重入 plan。
    let carry = (lastResult && lastResult.progressFinal) || { done: 0, total: 0 };
    // 崩溃安全：暂缓的提交先落盘，进程中断后下次同步启动时补交，已上传对象不丢。
    const pendingCommitFile = path.join(dataDir, 'pending-commit.json');
    const flushPendingCommit = async reason => {
      if (!pendingRecords || !Object.keys(pendingRecords).length) return;
      try {
        const store = storageOf();
        const eng = await buildEngine();
        eng.vault.store = store;
        const finalCommit = await eng.vault.commit(pendingRecords, pendingHeads || []);
        if (last) {
          last.commit = finalCommit;
          last.heads = [...(pendingHeads || []), finalCommit.id];
        }
        await log(`收尾统一提交（${reason}）：${Object.keys(pendingRecords).length} 条记录 ${rounds} 轮合成 1 个提交`);
        pendingRecords = null;
        pendingHeads = null;
        await fs.rm(pendingCommitFile, { force: true });
      } catch (e) {
        // 落盘的暂缓记录保留，下次同步启动时重试
        await log(`收尾提交失败：${e.message}（已落盘，下次同步补交）`);
      }
    };
    try {
      // 上次中断留下的暂缓提交先补进链，再开始本轮；旧版留下的会话记录不再提交
      const leftover = await readJSON(pendingCommitFile, null);
      const leftoverRecords = stripSessionRecords(leftover?.records);
      if (Object.keys(leftoverRecords).length) {
        pendingRecords = leftoverRecords;
        pendingHeads = leftover.heads || null;
        rounds = 0;
        await flushPendingCommit('补上次中断');
      } else if (leftover?.records && Object.keys(leftover.records).length) {
        await fs.rm(pendingCommitFile, { force: true });
        await log('已丢弃旧版遗留的暂缓会话提交');
      }
      // 网盘按需下载可能慢到分钟级，单轮只做一部分就收尾提交，
      // 后续轮次接着做；基线只为真正落地的项推进，中断不丢进度。
      // 0.2.9 A1：字节基准取 job 启动时已累计的下载量，只看本轮有没有真实增长
      let guard = { prevBytes: hydrator ? hydrator.bytesSum() : 0, stalledRounds: 0 };
      while (true) {
        rounds += 1;
        if (job) { job.round = rounds; job.phase = 'plan'; job.updatedAt = Date.now(); }
        const store = storageOf();
        const eng = await buildEngine();
        eng.vault.store = store;
        // 0.2.9 A3：写入失败的键 TTL 内不再进 plan
        const nowMs = Date.now();
        for (const [k, v] of writeFailures) if (nowMs - v.at >= FAILURE_TTL) writeFailures.delete(k);
        last = await eng.run({
          autoDelete: autoDelete ?? config.auto.autoDelete,
          conflictChoices: conflictChoices || {},
          deletionChoices: deletionChoices || {},
          localDeletionChoices: localDeletionChoices || {},
          skipKeys: [...(Array.isArray(skipKeys) ? skipKeys : []), ...writeFailures.keys()],
          preferRemote: Boolean(join),
          autoResolve: autoResolve ?? true,
          budget: { deadline: Date.now() + PASS_MS, maxBytes: PASS_BYTES, maxObjects: PASS_OBJECTS, objectCapMs: 90000 },
          // 每轮都不提交，收尾统一提交一次：否则一次任务几十轮就生成几十个提交，
          // 提交链被顶到递归上限（2026-11 起真实发生过，5200+ 提交撞栈后同步永久失败）。
          deferCommit: true,
          onProgress: info => {
            if (!job) return;
            job.phase = info.phase;
            job.done = info.done;
            job.total = info.total;
            job.updatedAt = Date.now();
            try { onProgress?.(info); } catch { /* 进度回调失败不影响同步 */ }
          },
        });
        if (last.pendingRecords) {
          pendingRecords = { ...(pendingRecords || {}), ...last.pendingRecords };
          pendingHeads = last.heads;
          await writeJSON(pendingCommitFile, { records: pendingRecords, heads: pendingHeads });
        }
        // 提交读不到 = 网盘占位还没落地（或驱动抽风）。0.2.12 起它只让这一条挂起，
        // 不再把整轮打成「同步失败」；写给现场留一条带文件名的线索。
        for (const item of last.unreadableCommits || []) {
          if (loggedUnreadable.has(item.key)) continue;
          loggedUnreadable.add(item.key);
          await log(`提交读取失败：${item.key}（${item.message}），本轮跳过，下一轮重试`);
        }
        for (const key of last.applied) { totals.applied.add(key); writeFailures.delete(key); }
        for (const key of last.pushed) totals.pushed.add(key);
        for (const key of last.archived || []) totals.archived.add(key);
        for (const item of last.autoMerged) totals.autoMerged.set(item.key, item);
        for (const item of last.autoPicked) totals.autoPicked.set(item.key, item);
        for (const item of last.failed || []) totals.failed.set(item.key, item);
        pending = last.pendingDownloads || [];
        // 0.2.9 B1：跨轮累计进度写进 job，面板/状态栏据此显示百分比
        const progress = accumulateProgress({
          seen: seenKeys, done: doneKeys, last,
          pendingDownloads: hydrator ? hydrator.summary().pending : 0,
        });
        if (job) {
          const doneAll = carry.done + progress.doneCount;
          const totalAll = Math.max(carry.total, carry.done + progress.total);
          job.progress = {
            done: doneAll, total: totalAll,
            percent: totalAll ? Math.min(100, Math.round(doneAll / totalAll * 100)) : 0,
            pendingDownloads: progress.pendingDownloads,
          };
          job.updatedAt = Date.now();
        }
        if (!last.more) break;
        if (Date.now() - startedAt > JOB_LIMIT_MS) break;
        // 0.2.9 A1：连续两轮既没落地、网盘下载字节也不增长，停止空转，留给积压状态展示
        const guardNext = moreLoopGuard({
          landed: (last.applied.length + last.pushed.length),
          hydratedBytes: hydrator ? hydrator.bytesSum() : 0,
          prevBytes: guard.prevBytes,
          stalledRounds: guard.stalledRounds,
        });
        if (guardNext.stop) { stalledBacklog = true; if (job) job.phase = 'stalled'; break; }
        guard = { prevBytes: guardNext.nextBytes, stalledRounds: guardNext.stalledRounds };
        if (job) { job.phase = 'wait'; job.updatedAt = Date.now(); }
        await sleep(rounds < 3 ? 3000 : 15000);
      }

      // 收尾统一提交：中间轮暂缓的 records 在这里一次提交进链
      await flushPendingCommit('收尾');

      lastError = '';
      // 0.2.9 A2：这轮因积压毫无进展而停 → 自动同步退避 5 分钟，别 60 秒后又空转一圈
      if (stalledBacklog) {
        autoBackoffUntil = Date.now() + 5 * 60_000;
        await log(`本轮连续 2 轮无进展（积压 ${pending.length} 项待网盘下载），已停止循环，5 分钟后自动同步自动续传`);
      }
      const watching = pending.length + (last?.missingCommits || []).length;
      lastResult = {
        at: Date.now(),
        applied: totals.applied.size,
        pushed: totals.pushed.size,
        conflicts: (last?.conflicts || []).length,
        deferred: pending.length,
        missingCommits: (last?.missingCommits || []).length,
        merged: totals.autoMerged.size,
        picked: totals.autoPicked.size,
        archived: totals.archived.size,
        failed: totals.failed.size,
        rounds,
        pendingDownloads: pending.map(item => item.reason),
        stalledBacklog,
        // 0.2.10：job 终点进度，下个自动同步 job 以此接续百分比
        progressFinal: job?.progress ? { done: job.progress.done, total: job.progress.total } : null,
      };
      const failures = [...totals.failed.values()];
      await log(`同步完成 应用 ${totals.applied.size} 上传 ${totals.pushed.size} 合并 ${totals.autoMerged.size} 自动取舍 ${totals.autoPicked.size} 归档 ${totals.archived.size} 冲突 ${(last?.conflicts || []).length}${failures.length ? ` 失败 ${failures.length}` : ''}${watching ? `，云端 ${watching} 项尚未到位` : ''}${rounds > 1 ? `（分 ${rounds} 轮）` : ''}`);
      // 0.2.11：零落地同步计入连击，把下次 auto-sync 的 stale 阈值拉长；有落地立即复位
      const landed = totals.applied.size + totals.pushed.size + totals.archived.size + totals.autoMerged.size + totals.autoPicked.size;
      idleStreak = landed > 0 ? 0 : idleStreak + 1;
      for (const item of failures) await log(`写入失败：${item.key} → ${item.message}`);
      for (const item of totals.autoPicked.values()) if (item.reason === 'remote-object-missing') await log(`冲突自动改判本机：${item.key}（远端对象缺失且记录已过期）`);
      for (const item of totals.autoMerged.values()) await log(`会话已合并：${item.key} 新增 ${item.added} 条，替换 ${item.replaced} 条`);

      const retrying = pending.filter(item => item.reason === 'downloading' || item.reason === 'stalled' || item.reason === 'queued');
      if (retrying.length) scheduleFollowUp(retrying.length);

      return {
        applied: [...totals.applied], pushed: [...totals.pushed],
        merged: totals.autoMerged.size, picked: totals.autoPicked.size, archived: totals.archived.size,
        conflicts: (last?.conflicts || []).length, deferred: pending.length,
        missingCommits: (last?.missingCommits || []).length, failed: failures.length,
        pendingDownloads: pending, rounds,
      };
    } catch (e) {
      lastError = e.message;
      await log(`同步失败：${e.message}`);
      // 失败路径也尝试把暂缓记录提交上去：对象已上传，丢了就要等下次全量推送
      try { await flushPendingCommit('失败路径'); } catch { /* 已落盘，下次同步补交 */ }
      throw e;
    } finally { busy = null; }
  })();
  return busy;
}

// 网盘还没下完的对象：60 秒后自动再来一轮，最多 5 次，避免无止境重试
function scheduleFollowUp(pendingCount) {
  if (followUps >= 5) return;
  followUps += 1;
  const delay = 60_000;
  void log(`本轮有 ${pendingCount} 项等待网盘下载，${Math.round(delay / 60000)} 分钟后继续（第 ${followUps} 次）`);
  const timer = setTimeout(async () => {
    if (busy || !vault) return;
    try { await doSync({}); } catch { /* 结果由状态展示 */ }
  }, delay);
  timer.unref?.();
}

async function state() {
  const stateDoc = await readJSON(stateFile, null);
  const configured = Boolean(config.storage.folder || config.storage.url || config.storage.repository);
  // 之前每次轮询都全量读一遍 1374 个提交（约 350 ms），面板 10 秒一次、
  // 状态栏 15 秒一次，纯浪费；台账里已经存了上次的远端时间。
  const remote = Number(stateDoc?.remoteUpdatedAt || 0);
  return {
    configured,
    locked: !vault,
    dpapi: dpapiAvailable(),
    storage: { type: config.storage.type, summary: config.storage.type === 'folder' ? config.storage.folder : config.storage.type === 'github' ? config.storage.repository : config.storage.url },
    selection: config.selection,
    auto: config.auto,
    directories: config.directories,
    rememberKey: config.rememberKey,
    lastSyncAt: stateDoc?.lastSyncAt || 0,
    remoteUpdatedAt: remote || 0,
    localUpdatedAt: stateDoc?.remoteUpdatedAt || 0,
    pendingDeletions: stripSessionPendingDeletions(stateDoc?.pendingDeletions),
    lastError,
    lastResult,
    remotePending: (lastResult?.deferred || 0) + (lastResult?.missingCommits || 0),
    busy: Boolean(busy) || Boolean(job?.running),
    job: jobView(),
    downloads: hydrator ? hydrator.summary() : null,
    deviceId,
  };
}

const send = (res, code, body) => {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': data.length, 'Cache-Control': 'no-store' });
  res.end(data);
};

async function body(req) {
  let size = 0; const chunks = [];
  for await (const chunk of req) { size += chunk.length; if (size > 1024 * 1024) throw new Error('请求体过大'); chunks.push(chunk); }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString()); } catch { throw new Error('请求 JSON 无效'); }
}

const routes = {
  'GET /health': async () => ({ ok: true }),
  'GET /state': () => state(),
  'POST /setup': async b => {
    if (!b.password && !vault) throw new Error('需要设置恢复口令');
    if (b.storage) {
      config.storage = { type: b.storage.type, ...(b.storage.type === 'folder' ? { folder: String(b.storage.folder || '') } : b.storage.type === 'github' ? { repository: String(b.storage.repository || ''), branch: String(b.storage.branch || 'main') } : { url: String(b.storage.url || ''), username: String(b.storage.username || '') }) };
      createStore({ ...config.storage, ...(b.storage.secrets || {}) });
      secrets.storage = { ...(b.storage.secrets || {}) };
      await saveSecrets();
    }
    if (b.selection) config.selection = retireSessionSelection({ ...config.selection, ...b.selection });
    if (b.auto) config.auto = { ...config.auto, ...b.auto };
    if (b.directories) config.directories = b.directories;
    if (b.rememberKey !== undefined) config.rememberKey = Boolean(b.rememberKey);
    if (b.capabilities) config.capabilities = { ...config.capabilities, ...b.capabilities };
    if (b.deviceLabel !== undefined) {
      const label = String(b.deviceLabel).trim();
      if (!/^[\p{L}\p{N}_.-]{1,64}$/u.test(label)) throw new Error('电脑标签只能是 1–64 个字母、数字、汉字、下划线、点或短横线');
      config.deviceLabel = label;
    }
    if (b.password) {
      const v = makeVault(storageOf());
      const meta = await v.meta();
      if (meta) await v.unlock(b.password); else await v.create(b.password);
      vault = v;
      hashCache.clear();
      if (config.rememberKey) { secrets.vaultKey = vault.key.toString('base64'); await saveSecrets(); }
    }
    await saveConfig();
    return state();
  },
  'POST /unlock': async b => {
    const v = makeVault(storageOf());
    await v.unlock(String(b.password || ''));
    vault = v;
    hashCache.clear();
    if (config.rememberKey) { secrets.vaultKey = v.key.toString('base64'); await saveSecrets(); }
    return state();
  },
  'POST /lock': async () => { vault = null; secrets.vaultKey = undefined; capSecretKey = null; delete secrets.capSecretKey; hashCache.clear(); await saveSecrets(); return state(); },
  'POST /config': async b => {
    if (b.selection) config.selection = retireSessionSelection({ ...config.selection, ...b.selection });
    if (b.auto) config.auto = { ...config.auto, ...b.auto };
    if (b.capabilities) config.capabilities = { ...config.capabilities, ...b.capabilities };
    if (b.deviceLabel !== undefined) {
      const label = String(b.deviceLabel).trim();
      if (!/^[\p{L}\p{N}_.-]{1,64}$/u.test(label)) throw new Error('电脑标签只能是 1–64 个字母、数字、汉字、下划线、点或短横线');
      config.deviceLabel = label;
    }
    await saveConfig();
    return state();
  },
  'POST /storage/test': async () => {
    const store = storageOf();
    const probe = `probe-${Date.now()}`;
    await store.put(`health/${probe}`, Buffer.from('ok'));
    const back = await store.get(`health/${probe}`);
    if (!back || back.toString() !== 'ok') throw new Error('存储读写校验失败');
    return { ok: true, writable: true };
  },
  'POST /preview': async () => {
    const { plan, missingCommits } = await preview();
    const rows = summarize(plan);
    // 远端预览要先拉对象，网盘没落地时会卡住整次请求；只保留小体积本地预览，
    // 面板的差异列表本来就没渲染这两个字段。
    for (const row of rows) {
      const entry = localEntry(row.key);
      if (!entry || Number(entry.size || 0) > 512 * 1024) continue;
      try { row.localPreview = await safePreview(row.key, await fs.readFile(entry.file)); } catch { /* 预览失败不影响差异列表 */ }
    }
    return {
      rows,
      counts: {
        apply: plan.apply.length, push: plan.push.length, conflicts: plan.conflicts.length,
        deletions: plan.deletions.filter(d => d.action === 'hold').length,
        localGone: plan.deletions.filter(d => d.action === 'confirm-local').length,
      },
      missingCommits: missingCommits.length,
    };
  },
  'POST /doctor': async () => {
    if (!vault) throw new Error('请先解锁同步库');
    const stateDoc = await vault.state();
    const store = storageOf();
    const missing = [], unreadable = [];
    let baseline = 0;
    for (const [key, record] of Object.entries(stateDoc.baseline)) {
      if (isSessionKey(key) || isLocalOnly(key) || IGNORED_KEY.test(key) || record?.deleted || !record?.hash) continue;
      baseline += 1;
      const objectKey = vault.objectKey(record.hash);
      // 只确认存在，不读内容：读占位对象会触发整包下载
      const present = store.exists ? await store.exists(objectKey).catch(() => false) : Boolean(await store.get(objectKey).catch(() => null));
      if (!present) missing.push(key);
    }
    const { commits } = await vault.loadCommits();
    return { missingObjects: missing, ghostSessions: [], commits: commits.length, baseline };
  },
  'POST /repair': async () => {
    if (!vault) throw new Error('请先解锁同步库');
    if (job?.running) return { started: false, running: true, job: jobView() };
    startJob('repair', async () => {
      const eng = await buildEngine();
      const report = await eng.repair();
      return { ...report, cleanedCache: [] };
    });
    return { started: true, job: jobView() };
  },
  'POST /extensions/pack': async () => {
    if (!vault) throw new Error('请先解锁同步库');
    if (job?.running) return { started: false, running: true, job: jobView() };
    startJob('pack', () => packExtensions());
    return { started: true, job: jobView() };
  },
  'POST /downloads/retry': async () => (hydrator ? hydrator.retryNow() : null),
  'GET /backups': async () => ({ rows: await listBackups({ backupDir }) }),
  'POST /restore-backup': async b => {
    if (!/^[\dTZ-]+$/.test(String(b.stamp || ''))) throw new Error('备份标识无效');
    if (!/^[\w.\-]+\.oc$/.test(String(b.file || ''))) throw new Error('备份文件名无效');
    if (!vault) throw new Error('请先解锁同步库');
    const backupRoot = path.join(backupDir, String(b.stamp));
    const file = await safePath(backupRoot, String(b.file));
    const data = open(vault.key, await fs.readFile(file), 'backup');
    const key = String(b.file).replace(/\.oc$/, '').replaceAll('_', '/');
    if (isSessionKey(key)) throw new Error('会话同步已停用，不能恢复会话备份');
    await backupFile(key);
    await writeRestoredFile(key, data, config.directories);
    return { ok: true, key };
  },
  'POST /join': async () => {
    if (job?.running) return { started: false, running: true, job: jobView() };
    startJob('join', () => doSync({ join: true }));
    return { started: true, job: jobView() };
  },
  'GET /capabilities/state': () => capState(),
  'POST /capabilities/capture': async () => {
    if (!vault) throw new Error('请先解锁同步库');
    if (capJob?.running) return { started: false, running: true, job: capJobView() };
    startCapJob('capture', async () => {
      const manager = capManager();
      const captured = await manager.capture();
      const applied = await manager.apply();
      return { changed: captured.changed, problems: captured.problems, installed: applied.installed, failed: applied.failed };
    });
    return { started: true, job: capJobView() };
  },
  'POST /capabilities/sync': async () => {
    if (!vault) throw new Error('请先解锁同步库');
    if (capJob?.running) return { started: false, running: true, job: capJobView() };
    startCapJob('apply', () => capManager().apply());
    return { started: true, job: capJobView() };
  },
  'POST /capabilities/remove': async b => {
    if (!vault) throw new Error('请先解锁同步库');
    const id = String(b.id || '');
    if (!id) throw new Error('缺少能力标识');
    if (capJob?.running) return { started: false, running: true, job: capJobView() };
    startCapJob('remove', async () => {
      const manager = capManager();
      await manager.removeCapability(id);
      return manager.apply();
    });
    return { started: true, job: capJobView() };
  },
  'POST /capabilities/approve': async b => {
    if (!vault) throw new Error('请先解锁同步库');
    const id = String(b.id || '');
    if (!id) throw new Error('缺少能力标识');
    return capManager().approve(id);
  },
  'POST /capabilities/secrets/setup': async b => {
    const vaultApi = capSecretVault();
    await vaultApi.create(String(b.password || ''));
    capSecretKey = vaultApi.key;
    if (config.rememberKey) { secrets.capSecretKey = capSecretKey.toString('base64'); await saveSecrets(); }
    return { ok: true, unlocked: true };
  },
  'POST /capabilities/secrets/unlock': async b => {
    const vaultApi = capSecretVault();
    await vaultApi.unlock(String(b.password || ''));
    capSecretKey = vaultApi.key;
    if (config.rememberKey) { secrets.capSecretKey = capSecretKey.toString('base64'); await saveSecrets(); }
    return { ok: true, unlocked: true };
  },
  'POST /capabilities/secrets/put': async b => {
    const vaultApi = capSecretVault();
    const result = await vaultApi.put(String(b.ref || ''), String(b.value || ''));
    if (vault && capSecretKey && !capJob?.running) startCapJob('secret-apply', () => capManager().apply());
    return { ok: true, ref: result.ref };
  },
  'POST /capabilities/secrets/lock': async () => {
    capSecretKey = null;
    delete secrets.capSecretKey;
    await saveSecrets();
    return { ok: true, unlocked: false };
  },
  'POST /sync': async b => {
    // 立刻返回，真正同步留在后台：宿主给 service 请求的硬上限就是 20 秒，
    // 网盘按需下载又可能是分钟级，同步等下去只会被宿主 abort 并连带杀掉服务。
    if (job?.running) return { started: false, running: true, job: jobView() };
    startJob('sync', () => doSync(b || {}));
    return { started: true, job: jobView() };
  },
};

const server = http.createServer(async (req, res) => {
  try {
    if (token && req.headers.authorization !== `Bearer ${token}`) return send(res, 401, { error: '未授权' });
    const url = new URL(req.url, 'http://127.0.0.1');
    const handler = routes[`${req.method} ${url.pathname}`];
    if (!handler) return send(res, 404, { error: '未知接口' });
    const result = await handler(req.method === 'GET' ? {} : await body(req));
    send(res, 200, result);
  } catch (e) {
    send(res, 400, { error: e.message || '请求失败' });
  }
});

async function bootstrap() {
  await fs.mkdir(dataDir, { recursive: true });
  await loadConfig();
  if (configMigrated) await saveConfig();
  await loadSecrets();
  if (secrets.vaultKey) {
    try {
      const v = makeVault(storageOf());
      const key = Buffer.from(secrets.vaultKey, 'base64');
      const meta = await v.meta();
      if (!meta) throw new Error('同步库不存在');
      if (open(key, Buffer.from(meta.check, 'base64'), 'check').toString() !== meta.id) throw new Error('本机保存的密钥与同步库不匹配');
      v.key = key;
      vault = v;
    } catch (e) { lastError = `自动解锁失败：${e.message}`; }
  }
  server.listen(port, '127.0.0.1', () => log(`服务已启动，端口 ${port}`));
}

// 能力层独立于旧文件同步：定时拉账本并修复受管能力，长安装与旧同步互不占用同一任务。
const CAPABILITY_PERIODIC_MS = 5 * 60_000;
const capabilityTimer = setInterval(() => {
  if (config.capabilities?.auto === false || !vault || capJob?.running || busy) return;
  startCapJob('auto', () => capManager().apply());
}, CAPABILITY_PERIODIC_MS);
capabilityTimer.unref?.();

async function fingerprint() {
  const r = roots(config.directories);
  const files = [
    'settings.json', 'preferences.json', 'extensions.json',
    'plugin-switches.json.last-good', 'classification.json', 'routing.json',
  ].map(f => path.join(r.openchamber, f)).concat([
    path.join(r.opencode, 'opencode.json'), path.join(r.opencode, 'config.json'), path.join(r.opencode, 'cli.json'), path.join(r.opencode, 'auth.json'),
  ]);
  const parts = [];
  for (const file of files) {
    try { const s = await fs.stat(file); parts.push(`${file}:${s.mtimeMs}:${s.size}`); } catch { parts.push(`${file}:0`); }
  }
  for (const dir of [path.join(r.openchamber, 'extensions'), path.join(r.opencode, 'agents'), path.join(r.opencode, 'commands'), path.join(r.opencode, 'skills'), path.join(r.opencode, 'plugins')]) {
    try { const s = await fs.stat(dir); parts.push(`${dir}:${s.mtimeMs}`); } catch { /* 目录不存在 */ }
  }
  return createHash('sha256').update(parts.join('|')).digest('hex');
}

// 定时对齐：本机有变化就尽快同步；否则每 60 秒无条件双向检查一次。
// 不需要实时，所以不做长轮询；这个频率只保证“坐下来用的时候是最新的”。
const PERIODIC_SYNC_MS = 60000;
setInterval(async () => {
  if (!config.auto.enabled || !vault || busy) return;
  // 0.2.9 A2：上轮同步因积压停滞收尾时，退避到点之前不再自动开新 job
  if (Date.now() < autoBackoffUntil) return;
  try {
    const next = await fingerprint();
    const changed = Boolean(signature) && next !== signature;
    signature = next;
    const stateDoc = await readJSON(stateFile, null);
    // 0.2.11：stale 阈值随空转连击拉长（60s → 5min → 15min），本机有变化（changed）不受影响
    const stale = Date.now() - (stateDoc?.lastSyncAt || 0) >= staleAfterMs(idleStreak, PERIODIC_SYNC_MS);
    if (!changed && !stale) return;
    const idleFor = Date.now() - (stateDoc?.lastSyncAt || 0);
    if (changed && idleFor < config.auto.idleMs) return;
    await doSync();
  } catch { /* 自动同步失败由状态展示，不中断循环 */ }
}, 15000).unref();

setTimeout(async () => {
  if (!config.auto.enabled || !vault) return;
  try { await doSync(); } catch { /* 启动同步失败保留错误 */ }
}, Math.max(5000, Number(config.auto.startupMs) || 30000)).unref();

process.on('unhandledRejection', e => log(`未处理异常：${e?.message || e}`));
bootstrap();
