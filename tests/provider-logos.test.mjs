import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { providerLogoFileName, referencedLogoFiles, staleProviderLogoFiles, isManagedProviderLogoFile } from '../service/provider-logos.mjs';
import { collectFileKeys } from '../service/local.mjs';

test('提供商徽标文件名与 OpenChamber 的 sha1+updatedAt 规则一致', () => {
  assert.equal(providerLogoFileName('workbuddy', { mime: 'image/webp', updatedAt: 1798099381938 }), 'provider-1c41cb55883b7d5dfd79cccb91f95f1908893c0b-1798099381938.webp');
  assert.equal(providerLogoFileName('hohai', { mime: 'image/svg+xml', updatedAt: 7 }), 'provider-c11d8d1776a8dba15981e4de45c77716665322aa-7.svg');
  assert.equal(providerLogoFileName('bad', { mime: 'image/gif', updatedAt: 7 }), null);
  assert.equal(providerLogoFileName('bad', { mime: 'image/webp', updatedAt: 0 }), null);
});

test('只把当前设置未引用的托管徽标判为旧文件，不碰同目录其他文件', () => {
  const current = providerLogoFileName('workbuddy', { mime: 'image/webp', updatedAt: 200 });
  const old = providerLogoFileName('workbuddy', { mime: 'image/webp', updatedAt: 100 });
  const keep = referencedLogoFiles({ workbuddy: { mime: 'image/webp', updatedAt: 200 }, broken: { mime: 'image/gif', updatedAt: 1 } });
  assert.deepEqual([...keep], [current]);
  const files = [current, old, 'provider-not-a-hash-1.webp', 'README.txt', 'nested/provider-x.webp'];
  assert.deepEqual(staleProviderLogoFiles(files, { workbuddy: { mime: 'image/webp', updatedAt: 200 } }), [old]);
  assert.equal(isManagedProviderLogoFile(current), true);
  assert.equal(isManagedProviderLogoFile('provider-not-a-hash-1.webp'), false);
});

test('采集设置内容时包含 provider-logos 图片文件', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-logos-'));
  try {
    const openchamber = path.join(root, 'openchamber');
    const opencode = path.join(root, 'opencode');
    const name = providerLogoFileName('workbuddy', { mime: 'image/webp', updatedAt: 200 });
    await fs.mkdir(path.join(openchamber, 'provider-logos'), { recursive: true });
    await fs.mkdir(opencode, { recursive: true });
    await fs.writeFile(path.join(openchamber, 'settings.json'), JSON.stringify({ customProviderLogos: { workbuddy: { mime: 'image/webp', updatedAt: 200 } } }));
    await fs.writeFile(path.join(openchamber, 'provider-logos', name), Buffer.from('RIFFfakewebp'));
    const keys = (await collectFileKeys({
      selection: { sessions: false, settings: true, extensions: false, providers: false },
      directories: { openchamber, opencode },
    })).map(entry => entry.key).sort();
    assert.deepEqual(keys, ['openchamber/provider-logos/' + name, 'openchamber/settings.json']);
    const withoutSettings = (await collectFileKeys({
      selection: { settings: false, extensions: true, providers: true },
      directories: { openchamber, opencode },
    })).map(entry => entry.key);
    assert.equal(withoutSettings.some(key => key.startsWith('openchamber/provider-logos/')), false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
