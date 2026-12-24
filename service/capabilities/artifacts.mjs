import * as fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { randomId } from '../crypto.mjs';
import { atomicWrite, safePath } from '../files.mjs';

export const ARTIFACT_VERSION = 1;
const IGNORED = new Set(['.git', 'node_modules', '__pycache__', '.cache', 'cache', 'logs', 'log', '.DS_Store', 'Thumbs.db']);
const MAX_FILES = 4000;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 48 * 1024 * 1024;

const sha256 = data => createHash('sha256').update(data).digest('hex');
export const bufferDigest = data => sha256(data);

const cleanRel = rel => {
  if (typeof rel !== 'string' || !rel || rel.includes('\\') || rel.includes('\0') || rel.startsWith('/') || /^[a-zA-Z]:/.test(rel)) throw new Error('制品包含非法路径');
  if (rel.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('制品包含越界路径');
  return rel;
};

// 目录被打包为一个确定性 JSON 制品：路径、权限和内容的 base64 全部排序。
// 不保留仓库历史、缓存和依赖目录；可重建的依赖由适配器在目标机安装。
export async function packDirectory(root, { ignore = [] } = {}) {
  const skip = new Set([...IGNORED, ...ignore]);
  const files = [];
  let total = 0;
  const walk = async (dir, rel = '') => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (skip.has(entry.name)) continue;
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) { await walk(full, childRel); continue; }
      if (!entry.isFile()) continue;
      if (files.length >= MAX_FILES) throw new Error(`目录文件过多（上限 ${MAX_FILES}），不适合作为能力制品`);
      const stat = await fs.stat(full);
      if (stat.size > MAX_FILE_BYTES) throw new Error(`文件过大：${childRel}`);
      total += stat.size;
      if (total > MAX_TOTAL_BYTES) throw new Error('目录超过 48 MiB，不能作为能力制品');
      const data = await fs.readFile(full);
      files.push({ path: cleanRel(childRel), mode: stat.mode & 0o111 ? 0o755 : 0o644, data: data.toString('base64') });
    }
  };
  const stat = await fs.stat(root);
  if (!stat.isDirectory()) throw new Error('只支持目录能力制品');
  await walk(root);
  files.sort((a, b) => a.path.localeCompare(b.path));
  return serialize({ v: ARTIFACT_VERSION, files });
}

export function serialize(artifact) {
  return Buffer.from(JSON.stringify(artifact));
}

export function parseArtifact(buffer) {
  let doc;
  try { doc = JSON.parse(Buffer.from(buffer).toString('utf8')); } catch { throw new Error('能力制品格式无效'); }
  if (doc?.v !== ARTIFACT_VERSION || !Array.isArray(doc.files)) throw new Error('不支持的能力制品版本');
  if (doc.files.length > MAX_FILES) throw new Error('制品文件过多');
  let total = 0;
  const seen = new Set();
  const files = doc.files.map(file => {
    const rel = cleanRel(file.path);
    if (seen.has(rel)) throw new Error(`制品路径重复：${rel}`);
    seen.add(rel);
    if (typeof file.data !== 'string') throw new Error(`制品文件内容无效：${rel}`);
    const data = Buffer.from(file.data, 'base64');
    total += data.length;
    if (data.length > MAX_FILE_BYTES || total > MAX_TOTAL_BYTES) throw new Error('制品超过大小限制');
    return { path: rel, mode: file.mode === 0o755 ? 0o755 : 0o644, data };
  });
  return files;
}

export function artifactDigest(buffer) {
  return sha256(parseArtifact(buffer).map(f => `${f.path}\0${sha256(f.data)}\0${f.mode}`).join('\n'));
}

export async function writeTree(dest, buffer) {
  const files = parseArtifact(buffer);
  const parent = path.dirname(dest);
  await fs.mkdir(parent, { recursive: true });
  const staging = path.join(parent, `.${path.basename(dest)}.${randomId()}.staging`);
  const backup = path.join(parent, `.${path.basename(dest)}.${randomId()}.old`);
  await fs.rm(staging, { recursive: true, force: true });
  try {
    for (const file of files) {
      const target = await safePath(staging, file.path);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, file.data, { mode: file.mode });
    }
    let movedOld = false;
    try {
      await fs.rename(dest, backup);
      movedOld = true;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    try {
      await fs.rename(staging, dest);
    } catch (error) {
      if (movedOld) await fs.rename(backup, dest).catch(() => {});
      throw error;
    }
    if (movedOld) await fs.rm(backup, { recursive: true, force: true }).catch(() => {});
  } finally {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

export async function treeDigest(dir) {
  try {
    return artifactDigest(await packDirectory(dir));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function writeFileManaged(file, data) {
  const existing = await fs.readFile(file).catch(() => null);
  if (existing && existing.equals(data)) return false;
  if (existing) {
    const backup = `${file}.cap-backup`;
    await atomicWrite(backup, existing);
  }
  await atomicWrite(file, data);
  return true;
}
