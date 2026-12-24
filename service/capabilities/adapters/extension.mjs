import * as fs from 'node:fs/promises';
import path from 'node:path';
import { packDirectory, writeTree, treeDigest, artifactDigest } from '../artifacts.mjs';
import { exists, readJsonFile, writeJsonFile } from './common.mjs';

const RUNTIME_FILES = ['data', '.data', 'storage', 'logs', 'log', 'secrets.bin', 'config.json'];
const SELF_ID = 'encrypted-sync';

function manifestPermissions(manifest) {
  const exec = manifest?.openchamber?.contributes?.service?.permissions?.exec;
  return Array.isArray(exec) ? exec.filter(x => typeof x === 'string') : [];
}

export async function capture(ctx) {
  const records = [];
  const problems = [];
  const base = path.join(ctx.openchamberDir, 'extensions');
  for (const entry of await fs.readdir(base, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'tmp' || entry.name === SELF_ID) continue;
    const source = path.join(base, entry.name);
    try {
      const manifest = await readJsonFile(path.join(source, 'package.json'), null);
      if (!manifest?.openchamber?.apiVersion) throw new Error('目录不是 OpenChamber 扩展');
      const buffer = await packDirectory(source, { ignore: RUNTIME_FILES });
      const digestValue = artifactDigest(buffer);
      await ctx.putArtifact(buffer, digestValue);
      records.push({
        id: `extension:${entry.name}`,
        kind: 'extension',
        name: entry.name,
        artifactDigest: digestValue,
        spec: {
          extensionId: entry.name,
          manifest: {
            name: manifest.name || entry.name,
            version: manifest.version || '',
            permissions: manifestPermissions(manifest),
            engine: manifest.openchamber?.engines?.openchamber || '',
          },
        },
        updatedAt: Date.now(),
        updatedBy: ctx.deviceLabel,
      });
    } catch (error) { problems.push({ name: `extension:${entry.name}`, error: error.message }); }
  }
  return { records, problems };
}

export async function install(record, ctx, { artifact, previous }) {
  if (record.spec.extensionId === SELF_ID) throw new Error('不能通过能力同步替换正在运行的同步扩展本身');
  const artifactHash = artifactDigest(artifact);
  const target = path.join(ctx.openchamberDir, 'extensions', record.spec.extensionId);
  const current = await treeDigest(target);
  if (current && current !== artifactHash) {
    if (!previous) throw new Error(`扩展 ${record.spec.extensionId} 已存在且内容不同，拒绝覆盖未托管扩展`);
    if (previous.artifactDigest !== current) throw new Error(`扩展 ${record.spec.extensionId} 在本机被修改过，拒绝覆盖`);
  }
  if (current !== artifactHash) await writeTree(target, artifact);
  const file = path.join(ctx.openchamberDir, 'extensions.json');
  const doc = await readJsonFile(file, {});
  const paths = new Set(Array.isArray(doc.paths) ? doc.paths : []);
  const resolved = path.resolve(target);
  if (!paths.has(resolved)) {
    paths.add(resolved);
    await writeJsonFile(file, { ...doc, paths: [...paths] });
  }
  return { id: record.id, artifactDigest: artifactHash, target, appliedAt: Date.now() };
}

export async function check(record, ctx, receipt) {
  if (!receipt) return { state: 'missing', detail: '尚未安装' };
  if (receipt.artifactDigest !== record.artifactDigest) return { state: 'missing', detail: '版本需要更新' };
  const current = await treeDigest(receipt.target);
  if (!current) return { state: 'missing', detail: '扩展目录不存在' };
  if (current !== receipt.artifactDigest) return { state: 'drifted', detail: '扩展文件与本机上次应用结果不同' };
  const doc = await readJsonFile(path.join(ctx.openchamberDir, 'extensions.json'), {});
  if (!Array.isArray(doc.paths) || !doc.paths.includes(path.resolve(receipt.target))) return { state: 'missing', detail: '扩展未登记到宿主' };
  if (ctx.bootAt <= receipt.appliedAt) return { state: 'pending-restart', detail: '已安装并登记，等待宿主重启加载' };
  if (record.spec.manifest.permissions?.length && !receipt.approvedAt) return { state: 'pending-approval', detail: `需在宿主中确认扩展权限：${record.spec.manifest.permissions.join('、')}` };
  return { state: 'ok', detail: '文件与宿主登记一致' };
}

export async function remove(record, ctx, receipt) {
  if (record.spec.extensionId === SELF_ID) throw new Error('不能移除正在运行的同步扩展本身');
  const current = await treeDigest(receipt.target);
  if (current && current !== receipt.artifactDigest) throw new Error(`扩展 ${record.spec.extensionId} 在本机被修改过，未删除`);
  await fs.rm(receipt.target, { recursive: true, force: true });
  const file = path.join(ctx.openchamberDir, 'extensions.json');
  const doc = await readJsonFile(file, {});
  if (Array.isArray(doc.paths)) {
    const resolved = path.resolve(receipt.target);
    const paths = doc.paths.filter(p => p !== resolved);
    if (paths.length !== doc.paths.length) await writeJsonFile(file, { ...doc, paths });
  }
}

export const extensionAdapter = { kind: 'extension', capture, install, check, remove };
