#!/usr/bin/env node
// 只读盘点加密同步 0.3.x 及更早版本导入到本机的会话副本。
// 不修改 OpenCode 数据库、同步台账或会话缓存；只读取并生成清单，清理必须另行确认。
import * as fs from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const args = process.argv.slice(2);
const arg = name => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};
const home = os.homedir();
const dataDir = arg('--data-dir') || process.env.ENCRYPTED_SYNC_DATA_DIR || path.join(home, '.config', 'openchamber', 'guest-data', 'encrypted-sync');
const dbFile = arg('--db') || path.join(home, '.local', 'share', 'opencode', 'opencode.db');
const claimsFile = arg('--claims') || path.join(home, '.config', 'openchamber', 'nodes', 'claims.json');
const outDir = arg('--out');
const nowIso = new Date().toISOString();

const norm = value => String(value || '').split('\\').join('/').replace(/\/+$/, '').toLowerCase();
const readJson = async (file, fallback) => {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return fallback; }
};
const tail = (text, max = 900) => (text.length > max ? `${text.slice(0, max)}…` : text);
const esc = value => String(value ?? '').replaceAll('|', '\\|').replace(/\r?\n/g, ' ');

const config = await readJson(path.join(dataDir, 'config.json'), {});
const baselineDoc = await readJson(path.join(dataDir, 'baseline.json'), {});
const baseline = baselineDoc.baseline || {};
const sessionBaselineKeys = Object.keys(baseline).filter(key => key.startsWith('sessions/'));
const claims = (await readJson(claimsFile, {})).claims || {};
const cacheDir = path.join(dataDir, 'cache', 'sessions');
const cacheFiles = await fs.readdir(cacheDir).catch(() => []);
const cache = new Map();
for (const name of cacheFiles.filter(name => /^ses_[A-Za-z0-9]+\.json$/.test(name))) {
  const id = name.slice(0, -5);
  try {
    const doc = JSON.parse(await fs.readFile(path.join(cacheDir, name), 'utf8'));
    cache.set(id, {
      directory: doc?.info?.location?.directory || '',
      archived: Boolean(doc?.info?.time?.archived),
      parentID: doc?.info?.parentID || '',
      title: doc?.info?.title || '',
    });
  } catch { /* 坏缓存不是盘点证据，继续 */ }
}

const logText = await fs.readFile(path.join(dataDir, 'sync.log'), 'utf8').catch(() => '');
const importedIds = new Set([...logText.matchAll(/会话 (ses_[A-Za-z0-9]+) 已导入/g)].map(match => match[1]));
const skippedImportIds = new Set([...logText.matchAll(/会话 (ses_[A-Za-z0-9]+) 已存在，跳过导入/g)].map(match => match[1]));

const mappedDirectory = value => {
  let dir = norm(value);
  for (const rule of Array.isArray(config.mapDirectories) ? config.mapDirectories : []) {
    const from = norm(rule?.from);
    const to = norm(rule?.to);
    if (!from) continue;
    if (dir === from) return to;
    if (dir.startsWith(`${from}/`)) return to + dir.slice(from.length);
  }
  return dir;
};
const fallbackDir = config.fallbackDirectory
  ? `${norm(config.fallbackDirectory)}/跨机同步`
  : path.join(home, '.config', 'openchamber', 'chats', '跨机同步').split('\\').join('/').toLowerCase();

const db = new DatabaseSync(dbFile, { readOnly: true });
const tableRows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name);
const sessionTable = tableRows.includes('session_v2') ? 'session_v2' : 'session';
const sessions = new Map();
if (tableRows.includes(sessionTable)) {
  for (const row of db.prepare(`SELECT id, parent_id, title, directory, time_created, time_updated, time_archived FROM ${sessionTable}`).all()) {
    sessions.set(row.id, {
      id: row.id,
      parentId: row.parent_id || '',
      title: row.title || '',
      directory: row.directory || '',
      created: Number(row.time_created) || 0,
      updated: Number(row.time_updated) || 0,
      archived: Boolean(row.time_archived),
      messages: 0,
    });
  }
}
const messageTable = tableRows.includes('session_message') ? 'session_message' : (tableRows.includes('message') ? 'message' : null);
if (messageTable) {
  try {
    const idColumn = messageTable === 'session_message' ? 'session_id' : 'sessionID';
    for (const row of db.prepare(`SELECT ${idColumn} AS id, count(*) AS count FROM ${messageTable} GROUP BY ${idColumn}`).all()) {
      const session = sessions.get(row.id);
      if (session) session.messages = Number(row.count) || 0;
    }
  } catch { /* 消息表结构不同不影响候选判断 */ }
}
db.close();

const ancestorOf = session => {
  const seen = new Set();
  let current = session;
  while (current?.parentId && sessions.has(current.parentId) && !seen.has(current.parentId)) {
    seen.add(current.parentId);
    current = sessions.get(current.parentId);
  }
  return current || session;
};

const directEvidence = new Map();
for (const session of sessions.values()) {
  const evidence = [];
  const dbDir = norm(session.directory);
  if (dbDir === fallbackDir || dbDir.startsWith(`${fallbackDir}/`)) evidence.push('fallback-dir');
  if (importedIds.has(session.id)) evidence.push('log-imported');
  const cached = cache.get(session.id);
  if (cached?.directory) {
    const original = norm(cached.directory);
    if (mappedDirectory(original) !== dbDir) evidence.push('cache-source-dir');
  }
  if (skippedImportIds.has(session.id)) evidence.push('log-import-skipped');
  if (claims[session.id]) evidence.push('native-remote-claim');
  directEvidence.set(session.id, evidence);
}

const hasStrongDirect = evidence => evidence.some(item => item === 'fallback-dir' || item === 'log-imported');
const strongRoots = new Set([...sessions.values()].filter(session => hasStrongDirect(directEvidence.get(session.id))).map(session => ancestorOf(session).id));

const rows = [...sessions.values()].map(session => {
  const direct = directEvidence.get(session.id);
  const root = ancestorOf(session);
  const inherited = root.id !== session.id && strongRoots.has(root.id) && !hasStrongDirect(direct);
  const evidence = inherited ? [...direct, 'inherited-from-parent'] : direct;
  const strong = hasStrongDirect(direct) || inherited;
  const review = !strong && evidence.some(item => item === 'cache-source-dir' || item === 'log-import-skipped' || item === 'native-remote-claim');
  return {
    ...session,
    groupId: root.id,
    groupTitle: root.title || '',
    evidence,
    confidence: strong ? 'strong' : (review ? 'review' : 'none'),
    candidate: strong,
  };
});

const byGroup = new Map();
for (const row of rows.filter(row => row.candidate)) {
  const group = byGroup.get(row.groupId) || {
    groupId: row.groupId,
    title: row.groupTitle,
    directory: row.directory,
    sessions: [],
  };
  group.sessions.push(row);
  byGroup.set(row.groupId, group);
}
const groups = [...byGroup.values()].map(group => ({
  ...group,
  sessionCount: group.sessions.length,
  activeCount: group.sessions.filter(row => !row.archived).length,
  archivedCount: group.sessions.filter(row => row.archived).length,
  messageCount: group.sessions.reduce((sum, row) => sum + row.messages, 0),
  evidence: [...new Set(group.sessions.flatMap(row => row.evidence))],
})).sort((a, b) => b.sessionCount - a.sessionCount || a.title.localeCompare(b.title));

const candidates = rows.filter(row => row.candidate).sort((a, b) => a.groupId.localeCompare(b.groupId) || a.created - b.created);
const reviewRows = rows.filter(row => row.confidence === 'review');
const titleGroups = new Map();
for (const row of rows.filter(row => row.title && !row.candidate)) {
  if (!titleGroups.has(row.title)) titleGroups.set(row.title, []);
  titleGroups.get(row.title).push(row);
}
const duplicateObserved = [...titleGroups.entries()].filter(([, list]) => list.length > 1).map(([title, list]) => ({
  title,
  ids: list.map(row => row.id),
  directories: [...new Set(list.map(row => row.directory))],
}));

const summary = {
  generatedAt: nowIso,
  dataDir,
  database: dbFile,
  sessionTable,
  totalLocalSessions: sessions.size,
  baselineSessionKeys: sessionBaselineKeys.length,
  cacheFilesWithSessionIds: cache.size,
  logImportedIds: importedIds.size,
  logSkippedImportIds: skippedImportIds.size,
  nativeRemoteClaims: Object.keys(claims).length,
  candidateGroups: groups.length,
  candidateSessions: candidates.length,
  candidateActive: candidates.filter(row => !row.archived).length,
  candidateArchived: candidates.filter(row => row.archived).length,
  candidateMessages: candidates.reduce((sum, row) => sum + row.messages, 0),
  reviewSessions: reviewRows.length,
  duplicateTitleGroupsOutsideCandidates: duplicateObserved.length,
  fallbackDirectory: fallbackDir,
  mapRulesCount: Array.isArray(config.mapDirectories) ? config.mapDirectories.length : 0,
  note: '只读盘点；候选强证据仅限回退目录、日志明确“已导入”、或继承自强证据父会话；缓存来源目录/跳过导入/同名仅作人工观察，不作为清理依据；未确认前不删除、不归档、不修改数据库。',
};
const report = {
  summary,
  groups: groups.map(group => ({
    groupId: group.groupId,
    title: group.title,
    directory: group.directory,
    sessionCount: group.sessionCount,
    activeCount: group.activeCount,
    archivedCount: group.archivedCount,
    messageCount: group.messageCount,
    evidence: group.evidence,
    sessions: group.sessions.map(row => ({
      id: row.id,
      parentId: row.parentId || null,
      title: row.title,
      directory: row.directory,
      archived: row.archived,
      messages: row.messages,
      updated: row.updated,
      evidence: row.evidence,
    })),
  })),
  review: reviewRows.map(row => ({ id: row.id, title: row.title, archived: row.archived, evidence: row.evidence })),
  duplicateTitleGroupsOutsideCandidates: duplicateObserved,
};

const date = value => value ? new Date(value).toISOString().slice(0, 10) : '';
const markdown = () => {
  const lines = [];
  lines.push('# 会话导入副本只读盘点', '');
  lines.push(`生成时间：${summary.generatedAt}`, '');
  lines.push('> 只读清单：未修改 OpenCode 数据库、同步台账或缓存。候选为证据判定，清理前需逐项确认。', '');
  lines.push('## 概况', '');
  lines.push(`- 本地会话总数：${summary.totalLocalSessions}（表 ${summary.sessionTable}）`);
  lines.push(`- 疑似导入副本：${summary.candidateSessions} 条，分布在 ${summary.candidateGroups} 组；其中未归档 ${summary.candidateActive} 条、已归档 ${summary.candidateArchived} 条，共 ${summary.candidateMessages} 条消息`);
  lines.push(`- 同步台账会话键：${summary.baselineSessionKeys}；会话缓存文件：${summary.cacheFilesWithSessionIds}；日志明确导入过：${summary.logImportedIds}`);
  lines.push(`- 原生远端声明会话：${summary.nativeRemoteClaims}；待人工观察项：${summary.reviewSessions}；候选之外同名组：${summary.duplicateTitleGroupsOutsideCandidates}`);
  lines.push('- 证据规则：强证据为回退目录 `' + summary.fallbackDirectory + '`、日志明确“已导入”，以及继承自强证据父会话的子会话；缓存来源目录不一致、跳过导入记录、原生远端声明、同名只是待人工观察证据，不作为清理依据。');
  lines.push('', '## 候选分组', '');
  if (!groups.length) lines.push('没有发现符合证据规则的导入副本候选。', '');
  else {
    lines.push('| 组 | 会话数 | 未归档/已归档 | 消息数 | 证据 | 标题 |');
    lines.push('|---|---:|---:|---:|---|---|');
    for (const group of groups) {
      lines.push(`| ${esc(group.groupId)} | ${group.sessionCount} | ${group.activeCount}/${group.archivedCount} | ${group.messageCount} | ${esc(group.evidence.join(', '))} | ${esc(group.title || '(无标题)')} |`);
    }
    lines.push('');
  }
  lines.push('## 候选明细', '');
  for (const group of groups) {
    lines.push(`### ${esc(group.title || '(无标题)')} · ${group.groupId}`, '');
    lines.push(`目录：${esc(group.directory)} · 证据：${esc(group.evidence.join(', '))}`, '');
    lines.push('| 会话 ID | 父会话 | 状态 | 消息 | 更新 | 证据 | 标题 | 目录 |');
    lines.push('|---|---|---|---:|---|---|---|---|');
    for (const row of group.sessions) {
      lines.push(`| ${esc(row.id)} | ${esc(row.parentId || '')} | ${row.archived ? '已归档' : '未归档'} | ${row.messages} | ${date(row.updated)} | ${esc(row.evidence.join(', '))} | ${esc(row.title)} | ${esc(row.directory)} |`);
    }
    lines.push('');
  }
  if (reviewRows.length) {
    lines.push('## 待人工观察（证据不足，不在候选内）', '');
    lines.push('| 会话 ID | 状态 | 证据 | 标题 | 目录 |');
    lines.push('|---|---|---|---|---|');
    for (const row of reviewRows) lines.push(`| ${esc(row.id)} | ${row.archived ? '已归档' : '未归档'} | ${esc(row.evidence.join(', '))} | ${esc(row.title)} | ${esc(row.directory)} |`);
    lines.push('');
  }
  if (duplicateObserved.length) {
    lines.push('## 候选之外的同名会话（仅供核对，不是清理依据）', '');
    for (const group of duplicateObserved) lines.push(`- ${esc(group.title)}：${group.ids.map(esc).join(', ')}`);
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
};

if (outDir) {
  await fs.mkdir(outDir, { recursive: true });
  await fs.writeFile(path.join(outDir, 'session-inventory.json'), JSON.stringify(report, null, 2));
  await fs.writeFile(path.join(outDir, 'session-inventory.md'), markdown());
  console.log(`只读盘点已写入 ${outDir}`);
}
console.log(JSON.stringify(summary, null, 2));
