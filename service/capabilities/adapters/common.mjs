import * as fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { atomicWrite } from '../../files.mjs';
import { stableStringify } from '../model.mjs';

export const digest = value => createHash('sha256').update(value).digest('hex');
export const objectHash = value => digest(stableStringify(value));
export const exists = async file => { try { await fs.access(file); return true; } catch { return false; } };

export async function readJsonFile(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT' && fallback !== undefined) return fallback; throw error; }
}

export async function writeJsonFile(file, doc) {
  const data = Buffer.from(`${JSON.stringify(doc, null, 2)}\n`);
  const old = await fs.readFile(file).catch(() => null);
  if (old && old.equals(data)) return false;
  if (old) await atomicWrite(`${file}.cap-backup`, old);
  await atomicWrite(file, data);
  return true;
}

export function opencodeConfigFile(ctx) {
  return path.join(ctx.opencodeDir, 'opencode.json');
}

export async function readOpencodeConfig(ctx) {
  return readJsonFile(opencodeConfigFile(ctx), {});
}

export async function writeOpencodeConfig(ctx, doc) {
  return writeJsonFile(opencodeConfigFile(ctx), doc);
}

export async function commandAvailable(command, ctx = {}) {
  if (!command || typeof command !== 'string') return false;
  if (path.isAbsolute(command) || command.includes('/') || command.includes('\\')) return exists(command);
  const envPath = ctx.pathEnv || process.env.PATH || process.env.Path || '';
  const exts = ctx.platform === 'win32' ? ['', '.exe', '.cmd', '.bat', '.com'] : [''];
  for (const dir of envPath.split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) if (await exists(path.join(dir, command + ext))) return true;
  }
  return false;
}

// 包声明拆成稳定的名称与完整规格：@scope/name@1.2.3 与 name@1.2.3。
export function packageParts(spec) {
  if (typeof spec !== 'string' || !spec.trim()) throw new Error('插件包声明无效');
  const clean = spec.trim();
  if (clean.includes('://') || clean.includes('#')) return { name: clean, package: clean, pinned: false };
  const at = clean.startsWith('@') ? clean.indexOf('@', 1) : clean.indexOf('@');
  const name = at > 0 ? clean.slice(0, at) : clean;
  return { name, package: clean, pinned: at > 0 };
}

export const conflictResult = detail => ({ state: 'conflict', detail });
export const missingResult = detail => ({ state: 'missing', detail });
