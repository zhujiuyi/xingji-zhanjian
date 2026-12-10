import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { factionModuleIcon } from '@xj/shared/config/pack';
import { FACTIONS, FACTION_NAME } from '@xj/shared/config/types';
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
    for (const f of FACTIONS) {
      expect(factionModuleIcon(pack.modules.drone_light_imp, f)).toBe(`无人机_轻型_${FACTION_NAME[f]}`);
      expect(factionModuleIcon(pack.modules.fighter, f)).toBe(`舰载机_${FACTION_NAME[f]}`);
    }
    expect(pack.version).toMatch(/^[0-9a-f]{8}$/);
    expect(Object.keys(pack.ships)).toEqual(
      expect.arrayContaining(['shuttle_spear', 'axe_halberd', 'long_ji', 'raider_boat', 'waylayer', 'blade_tooth']),
    );
    expect(pack.sites.anomaly_unflagged_t1).toMatchObject({ tier: 1, group: 'unflagged' });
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

describe('M1 config', () => {
  const assetDir = resolve(configDir, '../素材');

  it('buildConfig derives item types with spec volumes', () => {
    const pack = buildConfigPack(configDir);
    expect(pack.items.rapid_gun_s).toMatchObject({ category: 'module', volume: 5 });
    expect(pack.items.rapid_gun_m.volume).toBe(10);
    expect(pack.items.shuttle_spear).toMatchObject({ category: 'ship', volume: 2_500 });
    expect(pack.items.axe_halberd.volume).toBe(5_000);
    expect(pack.items.long_ji.volume).toBe(10_000);
  });

  it('qicheng fitting is valid and bound', () => {
    const pack = buildConfigPack(configDir, { assetDir });
    expect(pack.ships.qicheng.bound).toBe(true);
    expect(pack.ships.qicheng.slots).toMatchObject({ weapon: 2, active: 2, passive: 2 });
    expect(pack.fittings.fit_qicheng.modules).toHaveLength(5);
    expect(pack.stations.station_wanxiang_hub.radius).toBe(20_000);
  });

  it('buildConfig fails on station with unknown model', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cfg-'));
    copyDir(configDir, dir);
    const f = join(dir, 'stationType/m1.yaml');
    writeFileSync(f, readFileSync(f, 'utf8').replace('model: 独立空间站', 'model: 不存在的站'));
    expect(() => buildConfigPack(dir, { assetDir })).toThrow(/station_independent.*不存在的站/);
  });
});
