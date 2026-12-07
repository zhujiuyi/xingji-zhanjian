import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildConfigPack, ConfigError } from './configBuilder';

const configDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../config');

/** 递归复制目录。不用 fs.cpSync：Node 22 在 Windows 上复制中文路径时会直接崩溃退出。 */
function copyDir(src: string, dst: string): void {
  mkdirSync(dst, { recursive: true });
  for (const name of readdirSync(src)) {
    const s = join(src, name);
    const d = join(dst, name);
    if (statSync(s).isDirectory()) copyDir(s, d);
    else copyFileSync(s, d);
  }
}

describe('buildConfigPack', () => {
  it('buildConfig produces pack with all keys', () => {
    const pack = buildConfigPack(configDir);
    expect(pack.version).toMatch(/^[0-9a-f]{8}$/);
    expect(Object.keys(pack.ships)).toEqual(
      expect.arrayContaining(['shuttle_spear', 'axe_halberd', 'long_ji', 'raider_boat', 'waylayer', 'blade_tooth']),
    );
    expect(pack.sites.anomaly_unflagged_t1.waves).toHaveLength(2);
    expect(pack.names.long_ji).toBe('长戟');
  });

  it('buildConfig fails on unknown reference', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cfg-'));
    copyDir(configDir, dir);
    const f = join(dir, 'fitting/m0.yaml');
    writeFileSync(f, readFileSync(f, 'utf8').replace('shipType: shuttle_spear', 'shipType: no_such_ship'));
    expect(() => buildConfigPack(dir)).toThrow(ConfigError);
    expect(() => buildConfigPack(dir)).toThrow(/fitting\/m0\.yaml.*fit_spear_std.*no_such_ship/);
  });
});
