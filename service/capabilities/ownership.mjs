// 能力层接管后，旧的文件同步不再写这些键，避免两套机制互相复活文件，
// 也避免 MCP 在目标机写入的密钥被旧同步当作普通配置上传。
const MANAGED_PREFIXES = ['extensions/', 'opencode/skills/', 'opencode/plugins/'];
const MANAGED_KEYS = new Set(['opencode/opencode.json']);

export function isLegacyCapabilityKey(key) {
  return MANAGED_KEYS.has(key) || MANAGED_PREFIXES.some(prefix => key.startsWith(prefix));
}
