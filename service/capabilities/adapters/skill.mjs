import * as fs from 'node:fs/promises';
import path from 'node:path';
import { packDirectory, writeTree, treeDigest, artifactDigest, parseArtifact } from '../artifacts.mjs';
import { commandAvailable, conflictResult, exists, readJsonFile } from './common.mjs';

const hasSkillFile = async dir => exists(path.join(dir, 'SKILL.md'));

export async function capture(ctx) {
  const records = [];
  const problems = [];
  const seen = new Set();
  const roots = [ctx.agentsDir, path.join(ctx.opencodeDir, 'skills')];
  for (const base of roots) {
    const entries = await fs.readdir(base, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name.startsWith('.') || seen.has(entry.name)) continue;
      const source = path.join(base, entry.name);
      try {
        if (!(await fs.stat(source)).isDirectory()) continue;
        if (!(await hasSkillFile(source))) continue;
        const buffer = await packDirectory(source);
        const digestValue = artifactDigest(buffer);
        await ctx.putArtifact(buffer, digestValue);
        const record = {
          id: `skill:${entry.name}`,
          kind: 'skill',
          name: entry.name,
          artifactDigest: digestValue,
          spec: { links: ['opencode'], requiresBins: [] },
          updatedAt: Date.now(),
          updatedBy: ctx.deviceLabel,
        };
        const skillDoc = await readJsonFile(path.join(source, 'package.json'), null).catch(() => null) || {};
        record.requires = { bins: Array.isArray(skillDoc.capabilityBins) ? skillDoc.capabilityBins.filter(x => typeof x === 'string') : [] };
        records.push(record);
        seen.add(entry.name);
      } catch (error) { problems.push({ name: entry.name, error: error.message }); }
    }
  }
  return { records, problems };
}

async function linkPointsTo(linkPath, target) {
  try {
    const realLink = await fs.realpath(linkPath);
    const realTarget = await fs.realpath(target);
    return realLink === realTarget;
  } catch { return false; }
}

async function removeLink(linkPath) {
  const stat = await fs.lstat(linkPath).catch(() => null);
  if (!stat) return;
  await fs.rm(linkPath, { recursive: true, force: true });
}

async function materializeLink(linkPath, target, artifact, previous, ctx) {
  const stat = await fs.lstat(linkPath).catch(() => null);
  if (stat) {
    if (await linkPointsTo(linkPath, target)) return 'link';
    const current = await treeDigest(linkPath);
    if (current === artifactDigest(artifact) && !stat.isSymbolicLink()) return 'copy';
    if (previous?.mode === 'copy' && previous.artifactDigest !== current) throw new Error('OpenCode 技能副本在本机被修改过，拒绝覆盖');
    if (!previous && current !== artifactDigest(artifact)) throw new Error('OpenCode 技能目录已有同名技能且内容不同，拒绝覆盖');
    if (previous && stat.isSymbolicLink() && await linkPointsTo(linkPath, target)) return 'link';
    await removeLink(linkPath);
  }
  await fs.mkdir(path.dirname(linkPath), { recursive: true });
  try {
    await fs.symlink(target, linkPath, ctx.platform === 'win32' ? 'junction' : 'dir');
    return 'link';
  } catch {
    await writeTree(linkPath, artifact);
    return 'copy';
  }
}

export async function install(record, ctx, { artifact, previous }) {
  const artifactHash = artifactDigest(artifact);
  const target = path.join(ctx.agentsDir, record.name);
  const current = await treeDigest(target);
  if (current && current !== artifactHash) {
    if (!previous) throw new Error(`技能 ${record.name} 已存在且内容不同，拒绝覆盖未托管技能`);
    if (previous.artifactDigest !== current) throw new Error(`技能 ${record.name} 在本机被修改过，拒绝覆盖`);
  }
  if (current !== artifactHash) await writeTree(target, artifact);
  const linkPath = path.join(ctx.opencodeDir, 'skills', record.name);
  const mode = await materializeLink(linkPath, target, artifact, previous, ctx);
  return { id: record.id, artifactDigest: artifactHash, target, linkPath, mode, appliedAt: Date.now() };
}

export async function check(record, ctx, receipt) {
  if (!receipt) return { state: 'missing', detail: '尚未安装' };
  if (receipt.artifactDigest !== record.artifactDigest) return { state: 'missing', detail: '版本需要更新' };
  const current = await treeDigest(receipt.target);
  if (!current) return { state: 'missing', detail: '技能本体不存在' };
  if (current !== receipt.artifactDigest) return { state: 'drifted', detail: '技能文件与本机上次应用结果不同' };
  const linkStat = await fs.lstat(receipt.linkPath).catch(() => null);
  if (!linkStat) return { state: 'missing', detail: 'OpenCode 技能入口不存在' };
  if (receipt.mode === 'link') {
    if (!(await linkPointsTo(receipt.linkPath, receipt.target))) return { state: 'drifted', detail: 'OpenCode 技能入口未指向技能本体' };
  } else {
    const linked = await treeDigest(receipt.linkPath);
    if (linked !== receipt.artifactDigest) return { state: 'drifted', detail: 'OpenCode 技能副本与本体不一致' };
  }
  const missingBins = [];
  for (const bin of record.requires?.bins || []) if (!(await commandAvailable(bin, ctx))) missingBins.push(bin);
  if (missingBins.length) return { state: 'missing-dependency', detail: `缺少命令：${missingBins.join('、')}` };
  return { state: 'ok', detail: receipt.mode === 'link' ? '本体与链接一致' : '本体与副本一致（未能建链接）' };
}

export async function remove(record, ctx, receipt) {
  const current = await treeDigest(receipt.target);
  if (current && current !== receipt.artifactDigest) throw new Error(`技能 ${record.name} 在本机被修改过，未删除`);
  await fs.rm(receipt.target, { recursive: true, force: true });
  await fs.rm(receipt.linkPath, { recursive: true, force: true });
}

export const skillAdapter = { kind: 'skill', capture, install, check, remove };
