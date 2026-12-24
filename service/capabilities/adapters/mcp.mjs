import { commandAvailable, conflictResult, objectHash, readOpencodeConfig, writeOpencodeConfig, packageParts } from './common.mjs';

const SECRET_QUERY = /^(token|key|api[-_]?key|secret|signature|sig|auth|access[-_]?token)$/i;
const SECRET_ARG = /^(--?(?:token|api[-_]?key|secret|password|authorization)=)(.+)$/i;
const SECRET_FLAG = /^--?(?:token|api[-_]?key|secret|password|authorization|bearer)$/i;

function unsafeReason(entry) {
  if (entry.type === 'local') {
    const command = Array.isArray(entry.command) ? entry.command : [entry.command];
    for (let index = 0; index < command.length; index += 1) {
      const arg = command[index];
      if (typeof arg !== 'string') continue;
      const match = arg.match(SECRET_ARG);
      if (match && match[2] && match[2].length >= 6) return '命令行参数里直接带了密钥，请改用环境变量';
      if (SECRET_FLAG.test(arg) && typeof command[index + 1] === 'string' && command[index + 1].length >= 6) return '命令行参数里直接带了密钥，请改用环境变量';
    }
  }
  if (entry.type === 'remote' && typeof entry.url === 'string') {
    try {
      const url = new URL(entry.url);
      if (url.username || url.password) return 'MCP 地址里直接带了账号或密码，请改用请求头';
      for (const key of url.searchParams.keys()) if (SECRET_QUERY.test(key)) return 'MCP 地址查询参数里直接带了密钥，请改用请求头';
    } catch { /* URL 合法性由使用方校验 */ }
  }
  return '';
}

function baseOf(entry) {
  const base = { ...entry };
  delete base.environment;
  delete base.headers;
  return base;
}

function desiredBase(spec) {
  const base = { type: spec.config.type, enabled: spec.config.enabled !== false };
  if (spec.config.type === 'local') base.command = [...spec.config.command];
  else base.url = spec.config.url;
  return base;
}

const pair = (record, key) => `${record.id}:${key}`;

export async function capture(ctx) {
  const doc = await readOpencodeConfig(ctx);
  const records = [];
  const problems = [];
  for (const [name, entry] of Object.entries(doc.mcp || {})) {
    try {
      if (!entry || typeof entry !== 'object') throw new Error('MCP 定义不是对象');
      if (entry.type !== 'local' && entry.type !== 'remote') throw new Error('只支持 local 与 remote 类型的 MCP');
      const bad = unsafeReason(entry);
      if (bad) throw new Error(bad);
      const envKeys = Object.keys(entry.environment || {}).filter(k => typeof k === 'string' && k);
      const headerKeys = Object.keys(entry.headers || {}).filter(k => typeof k === 'string' && k);
      const spec = {
        config: { type: entry.type, enabled: entry.enabled !== false, ...(entry.type === 'local' ? { command: [...entry.command] } : { url: entry.url }) },
        envKeys,
        headerKeys,
      };
      const record = {
        id: `mcp:${name}`,
        kind: 'mcp',
        name,
        spec,
        requires: { bins: entry.type === 'local' ? [entry.command?.[0]].filter(Boolean) : [] },
        secrets: [...envKeys.map(k => pair({ id: `mcp:${name}` }, `env:${k}`)), ...headerKeys.map(k => pair({ id: `mcp:${name}` }, `header:${k}`))],
        updatedAt: Date.now(),
        updatedBy: ctx.deviceLabel,
      };
      records.push(record);
    } catch (error) { problems.push({ name: `mcp:${name}`, error: error.message }); }
  }
  return { records, problems };
}

export async function install(record, ctx, { previous }) {
  const doc = await readOpencodeConfig(ctx);
  const mcp = { ...(doc.mcp || {}) };
  const existing = mcp[record.name];
  const base = desiredBase(record.spec);
  const baseHash = objectHash(base);
  if (existing) {
    const currentHash = objectHash(baseOf(existing));
    if (currentHash !== baseHash) {
      if (!previous) throw new Error(`MCP ${record.name} 已被本机配置定义且内容不同，拒绝覆盖`);
      if (previous.baseHash !== currentHash) throw new Error(`MCP ${record.name} 的配置在本机被修改过，拒绝覆盖`);
    }
  }
  const environment = { ...(existing?.type === 'local' ? existing.environment || {} : {}) };
  const headers = { ...(existing?.type === 'remote' ? existing.headers || {} : {}) };
  const inject = async (bucket, key, ref) => {
    const value = ctx.getSecret ? await ctx.getSecret(ref) : null;
    if (typeof value === 'string' && value) bucket[key] = value;
  };
  for (const key of record.spec.envKeys || []) await inject(environment, key, pair(record, `env:${key}`));
  for (const key of record.spec.headerKeys || []) await inject(headers, key, pair(record, `header:${key}`));
  const entry = { ...base };
  if (record.spec.envKeys?.length && Object.keys(environment).length) entry.environment = environment;
  if (record.spec.headerKeys?.length && Object.keys(headers).length) entry.headers = headers;
  mcp[record.name] = entry;
  if (objectHash(doc) !== objectHash({ ...doc, mcp })) await writeOpencodeConfig(ctx, { ...doc, mcp });
  return { id: record.id, baseHash, name: record.name, appliedAt: Date.now() };
}

function missingSecrets(record, entry) {
  const missing = [];
  for (const key of record.spec.envKeys || []) if (!entry.environment?.[key]) missing.push(`环境变量 ${key}`);
  for (const key of record.spec.headerKeys || []) if (!entry.headers?.[key]) missing.push(`请求头 ${key}`);
  return missing;
}

export async function check(record, ctx, receipt) {
  if (!receipt) return { state: 'missing', detail: '尚未写入配置' };
  const doc = await readOpencodeConfig(ctx);
  const entry = doc.mcp?.[record.name];
  if (!entry) return { state: 'missing', detail: 'MCP 配置不存在' };
  if (receipt.baseHash !== objectHash(baseOf(entry))) return { state: 'drifted', detail: 'MCP 定义与能力记录不同' };
  const missing = missingSecrets(record, entry);
  if (missing.length) return { state: 'missing-secret', detail: `缺少：${missing.join('、')}` };
  if (record.spec.config.type === 'local') {
    const command = record.spec.config.command?.[0];
    if (command && !(await commandAvailable(command, ctx))) return { state: 'missing-dependency', detail: `找不到命令：${command}` };
  }
  return { state: 'ok', detail: '配置已写入，密钥与命令齐全' };
}

export async function remove(record, ctx, receipt) {
  const doc = await readOpencodeConfig(ctx);
  const entry = doc.mcp?.[record.name];
  if (!entry) return;
  if (receipt.baseHash !== objectHash(baseOf(entry))) throw new Error(`MCP ${record.name} 在本机被修改过，未删除`);
  const mcp = { ...doc.mcp };
  delete mcp[record.name];
  await writeOpencodeConfig(ctx, { ...doc, mcp });
}

export const mcpAdapter = { kind: 'mcp', capture, install, check, remove };
