// 提供商徽标：settings.json 的 customProviderLogos 只存元数据，图片在 provider-logos/。
// 文件名由 OpenChamber 固定为 provider-<sha1(providerId)>-<updatedAt>.<ext>。
import { createHash } from 'node:crypto';

export const PROVIDER_LOGOS_KEY_PREFIX = 'openchamber/provider-logos/';

const EXTENSIONS = new Map([
  ['image/png', 'png'],
  ['image/jpeg', 'jpg'],
  ['image/webp', 'webp'],
  ['image/svg+xml', 'svg'],
]);

const MANAGED_FILE = /^provider-[0-9a-f]{40}-\d+\.(png|jpg|webp|svg)$/;

export function providerLogoFileName(providerId, logo) {
  if (typeof providerId !== 'string' || !providerId) return null;
  if (!logo || typeof logo !== 'object' || Array.isArray(logo)) return null;
  const ext = EXTENSIONS.get(logo.mime);
  if (!ext || !Number.isSafeInteger(logo.updatedAt) || logo.updatedAt <= 0) return null;
  const hash = createHash('sha1').update(providerId).digest('hex');
  return `provider-${hash}-${logo.updatedAt}.${ext}`;
}

export function referencedLogoFiles(customProviderLogos) {
  const keep = new Set();
  if (!customProviderLogos || typeof customProviderLogos !== 'object' || Array.isArray(customProviderLogos)) return keep;
  for (const [providerId, logo] of Object.entries(customProviderLogos)) {
    const name = providerLogoFileName(providerId, logo);
    if (name) keep.add(name);
  }
  return keep;
}

export function isManagedProviderLogoFile(name) {
  return typeof name === 'string' && !name.includes('/') && !name.includes('\\') && MANAGED_FILE.test(name);
}

// 只清理符合 OpenChamber 命名规则的旧徽标文件，目录里的其他文件一律不动。
export function staleProviderLogoFiles(names, customProviderLogos) {
  const keep = referencedLogoFiles(customProviderLogos);
  return (Array.isArray(names) ? names : []).filter(name => isManagedProviderLogoFile(name) && !keep.has(name));
}
