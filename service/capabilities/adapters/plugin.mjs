import * as fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { packDirectory, writeTree, treeDigest, artifactDigest, serialize, bufferDigest, writeFileManaged, parseArtifact } from '../artifacts.mjs';
import { commandAvailable, conflictResult, exists, packageParts, readJsonFile, readOpencodeConfig, writeJsonFile, writeOpencodeConfig } from './common.mjs';
import { atomicWrite } from '../../files.mjs';

const run = promisify(execFile);
const PACKAGE_SPEC = /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*(@[~^]?[0-9A-Za-z*][\w.+-]*)?$/i;
const PLUGIN_EXT = /\.(?:[cm]?[jt]sx?)$/i;

export function configPluginList(doc) {
  return Array.isArray(doc.plugin) ? doc.plugin.filter(item => typeof item === 'string') : [];
}

function packageDir(ctx, name) {
  return path.join(ctx.opencodeDir, 'node_modules', ...name.split('/'));
}

function pluginConfigurable(entry) {
  return entry.isDirectory() || (entry.isFile() && PLUGIN_EXT.test(entry.name));
}

export async function capture(ctx) {
  const records = [];
  const problems = [];
  const dirs = path.join(ctx.opencodeDir, 'plugins');
  for (const entry of await fs.readdir(dirs, { withFileTypes: true }).catch(() => [])) {
    if (entry.name.startsWith('.') || !pluginConfigurable(entry)) continue;
    const source = path.join(dirs, entry.name);
    try {
      let buffer;
      let artifactHash;
      if (entry.isDirectory()) {
        buffer = await packDirectory(source);
        artifactHash = artifactDigest(buffer);
      } else {
        const data = await fs.readFile(source);
        buffer = serialize({ v: 1, files: [{ path: entry.name, mode: 0o644, data: data.toString('base64') }] });
        artifactHash = bufferDigest(data);
      }
      await ctx.putArtifact(buffer, artifactHash);
      records.push({
        id: `plugin:local:${entry.name}`,
        kind: 'plugin',
        name: `local:${entry.name}`,
        artifactDigest: artifactHash,
        spec: { form: entry.isDirectory() ? 'dir' : 'file', filename: entry.name },
        updatedAt: Date.now(),
        updatedBy: ctx.deviceLabel,
      });
    } catch (error) { problems.push({ name: `plugin:${entry.name}`, error: error.message }); }
  }
  const doc = await readOpencodeConfig(ctx);
  for (const raw of configPluginList(doc)) {
    try {
      if (!PACKAGE_SPEC.test(raw)) throw new Error('只支持 npm 包声明，地址、本地路径或凭据请改用本地插件形式');
      const { name, package: spec, pinned } = packageParts(raw);
      records.push({
        id: `plugin:package:${name}`,
        kind: 'plugin',
        name: `package:${name}`,
        artifactDigest: bufferDigest(Buffer.from(`package:${spec}`)),
        spec: { form: 'package', package: spec, packageName: name, pinned },
        requires: { packages: [name] },
        updatedAt: Date.now(),
        updatedBy: ctx.deviceLabel,
      });
    } catch (error) { problems.push({ name: `plugin:${raw}`, error: error.message }); }
  }
  return { records, problems };
}

export async function capturePackageSpec(spec) {
  return { name: packageParts(spec).name, package: spec };
}

function ensureDesiredInPluginList(doc, record, previous) {
  const list = Array.isArray(doc.plugin) ? [...doc.plugin] : [];
  const wanted = record.spec.package;
  const name = record.spec.packageName;
  const sameName = list.filter(item => {
    try { return packageParts(item).name === name; } catch { return item === wanted; }
  });
  if (sameName.length > 1) throw new Error(`插件配置里存在多个同名的 ${name} 声明，请先手动处理`);
  if (sameName.length === 1) {
    if (sameName[0] === wanted) return { list, changed: false };
    const oldAllowed = previous?.package === sameName[0];
    if (!oldAllowed) throw new Error(`插件 ${name} 已被本机配置声明为 ${sameName[0]}，拒绝覆盖`);
    list[list.indexOf(sameName[0])] = wanted;
    return { list, changed: true };
  }
  list.push(wanted);
  return { list, changed: true };
}

async function installPackage(record, ctx) {
  if (ctx.installPackage) return ctx.installPackage(record.spec, ctx);
  const cwd = ctx.opencodeDir;
  await fs.mkdir(cwd, { recursive: true });
  const pkgFile = path.join(cwd, 'package.json');
  if (!(await exists(pkgFile))) await writeJsonFile(pkgFile, { private: true, dependencies: {} });
  const spec = record.spec.package;
  if (await commandAvailable('bun', ctx)) {
    await run('bun', ['add', '--exact', spec], { cwd, windowsHide: true, timeout: 300_000, maxBuffer: 4 * 1024 * 1024 });
    return;
  }
  if (await commandAvailable('npm', ctx)) {
    if (ctx.platform === 'win32') {
      // Windows 不能无 shell 直接 spawn npm.cmd；包规格已由 PACKAGE_SPEC 限定，不含空格与引号。
      const line = `npm install --save-exact --no-audit --no-fund --ignore-scripts ${spec}`;
      await run(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', line], { cwd, windowsHide: true, timeout: 300_000, maxBuffer: 4 * 1024 * 1024 });
    } else {
      await run('npm', ['install', '--save-exact', '--no-audit', '--no-fund', '--ignore-scripts', spec], { cwd, windowsHide: true, timeout: 300_000, maxBuffer: 4 * 1024 * 1024 });
    }
    return;
  }
  throw new Error('缺少 bun 或 npm，无法安装插件包');
}

export async function install(record, ctx, { artifact, previous }) {
  if (record.spec.form === 'package') {
    const doc = await readOpencodeConfig(ctx);
    const { list, changed } = ensureDesiredInPluginList(doc, record, previous);
    if (changed) await writeOpencodeConfig(ctx, { ...doc, plugin: list });
    const installed = await fs.stat(path.join(packageDir(ctx, record.spec.packageName), 'package.json')).then(() => true).catch(() => false);
    if (!installed) await installPackage(record, ctx);
    if (!(await fs.stat(path.join(packageDir(ctx, record.spec.packageName), 'package.json')).then(() => true).catch(() => false))) throw new Error(`插件包 ${record.spec.package} 安装后仍找不到`);
    return { id: record.id, form: 'package', package: record.spec.package, packageName: record.spec.packageName, artifactDigest: record.artifactDigest, appliedAt: Date.now() };
  }
  const artifactHash = artifactDigest(artifact);
  const pluginsDir = path.join(ctx.opencodeDir, 'plugins');
  const fileDigest = record.fileDigest || bufferDigest(parseArtifact(artifact)[0].data);
  const target = path.join(pluginsDir, record.name.slice('local:'.length));
  if (record.spec.form === 'dir') {
    const current = await treeDigest(target);
    if (current && current !== artifactHash) {
      if (!previous) throw new Error(`插件目录 ${record.spec.filename} 已存在且内容不同，拒绝覆盖未托管插件`);
      if (previous.artifactDigest !== current) throw new Error(`插件 ${record.spec.filename} 在本机被修改过，拒绝覆盖`);
    }
    if (current !== artifactHash) await writeTree(target, artifact);
    return { id: record.id, form: 'dir', artifactDigest: artifactHash, target, appliedAt: Date.now() };
  }
  const data = parseArtifact(artifact)[0].data;
  const old = await fs.readFile(target).catch(() => null);
  if (old && !old.equals(data)) {
    if (!previous) throw new Error(`插件文件 ${record.spec.filename} 已存在且内容不同，拒绝覆盖未托管插件`);
    if (previous.artifactDigest !== bufferDigest(old)) throw new Error(`插件 ${record.spec.filename} 在本机被修改过，拒绝覆盖`);
  }
  if (!old) await writeFileManaged(target, data);
  return { id: record.id, form: 'file', artifactDigest: fileDigest, target, appliedAt: Date.now() };
}

export async function check(record, ctx, receipt) {
  if (!receipt) return { state: 'missing', detail: '尚未安装' };
  if (record.spec.form === 'package') {
    const doc = await readOpencodeConfig(ctx);
    const declared = configPluginList(doc).includes(record.spec.package);
    if (!declared) return { state: 'drifted', detail: '配置里的插件声明与能力记录不同' };
    const installed = await fs.stat(path.join(packageDir(ctx, record.spec.packageName), 'package.json')).then(() => true).catch(() => false);
    if (!installed) return { state: 'missing-dependency', detail: `插件包 ${record.spec.packageName} 未安装` };
    if (ctx.bootAt <= receipt.appliedAt) return { state: 'pending-restart', detail: '已安装，等待 OpenCode 重启加载' };
    return { state: 'ok', detail: '声明与依赖均已安装' };
  }
  if (receipt.artifactDigest !== record.artifactDigest) return { state: 'missing', detail: '版本需要更新' };
  if (record.spec.form === 'dir') {
    const current = await treeDigest(receipt.target);
    if (!current) return { state: 'missing', detail: '插件目录不存在' };
    if (current !== receipt.artifactDigest) return { state: 'drifted', detail: '插件目录与本机上次应用结果不同' };
  } else {
    const data = await fs.readFile(receipt.target).catch(() => null);
    if (!data) return { state: 'missing', detail: '插件文件不存在' };
    if (bufferDigest(data) !== receipt.artifactDigest) return { state: 'drifted', detail: '插件文件与本机上次应用结果不同' };
  }
  if (ctx.bootAt <= receipt.appliedAt) return { state: 'pending-restart', detail: '已落盘，等待 OpenCode 重启加载' };
  return { state: 'ok', detail: '插件文件一致' };
}

export async function remove(record, ctx, receipt) {
  if (record.spec.form === 'package') {
    const doc = await readOpencodeConfig(ctx);
    const list = Array.isArray(doc.plugin) ? doc.plugin : [];
    if (!list.includes(record.spec.package)) return;
    const next = list.filter(item => item !== record.spec.package);
    await writeOpencodeConfig(ctx, { ...doc, plugin: next });
    // 不自动卸载 node_modules：可能还有别的插件共享同级依赖。配置撤销后由包管理器清理。
    return;
  }
  if (record.spec.form === 'dir') {
    const current = await treeDigest(receipt.target);
    if (current && current !== receipt.artifactDigest) throw new Error(`插件 ${record.spec.filename} 在本机被修改过，未删除`);
    await fs.rm(receipt.target, { recursive: true, force: true });
  } else {
    const data = await fs.readFile(receipt.target).catch(() => null);
    if (!data) return;
    if (bufferDigest(data) !== receipt.artifactDigest) throw new Error(`插件文件 ${record.spec.filename} 在本机被修改过，未删除`);
    await fs.rm(receipt.target, { force: true });
  }
}

export const pluginAdapter = { kind: 'plugin', capture, install, check, remove };
