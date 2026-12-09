import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import type { ItemType, RecipeDef, SkillDef } from '@xj/shared/config/types';
import { STRUCTURE_LATER_KEYS, STRUCTURE_TYPE_KEYS } from '@xj/shared/structure/types';
import { buildConfigPack, ConfigError } from './configBuilder';
import {
  buildStructureConfig,
  generateKitRecipe,
  KIT_MATERIALS,
  kitPriceOf,
  loadStructureConfigRaw,
  type StructureBuildContext,
  type StructureConfigRaw,
} from './config/structures';

const configDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../config');
const assetDir = resolve(configDir, '../素材');
const M5_KEYS = STRUCTURE_TYPE_KEYS.filter((k) => !STRUCTURE_LATER_KEYS.includes(k));

/** 不依赖整包构建的最小上下文：套件材料、燃料棒、两个技能、中文名 */
function ctx(withPlanetary = true): StructureBuildContext {
  const mat = (key: string, basePrice: number, category: ItemType['category'] = 'material'): ItemType => ({ key, category, volume: 1, basePrice, stackable: true, icon: key, npcTrade: 'none', tradable: true });
  const items: Record<string, ItemType> = {
    energy_core: mat('energy_core', 6_000),
    alloy_component: mat('alloy_component', 400),
    fuel_rod: mat('fuel_rod', 240),
  };
  if (withPlanetary) {
    items.prefab_module = mat('prefab_module', 6_000, 'planetary');
    items.fortification_component = mat('fortification_component', 6_000, 'planetary');
  }
  // M6 任务 2 开放势力核心、超级船坞，它们的套件名在 m6-structures.yaml
  const names = {
    ...(parse(readFileSync(join(configDir, 'names/m5-structures.yaml'), 'utf8')) as Record<string, string>),
    ...(parse(readFileSync(join(configDir, 'names/m6-structures.yaml'), 'utf8')) as Record<string, string>),
  };
  return {
    items,
    itemFile: {},
    recipes: {} as Record<string, RecipeDef>,
    names: { ...names },
    skills: { structure_construction: {} as SkillDef, deployment_engineering: {} as SkillDef },
  };
}
const raw = (): StructureConfigRaw => structuredClone(loadStructureConfigRaw(configDir));
function expectError(r: StructureConfigRaw, msg: RegExp): void {
  let err: unknown;
  try {
    buildStructureConfig(r, ctx());
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(ConfigError);
  expect((err as Error).message).toMatch(msg);
}

describe('M5 建筑配置（任务 4）', () => {
  it('structure types follow 4.9 and 9.6', () => {
    const c = ctx();
    const { structureTypes: t } = buildStructureConfig(raw(), c);
    expect(Object.keys(t).sort()).toEqual([...STRUCTURE_TYPE_KEYS].sort());
    for (const k of STRUCTURE_TYPE_KEYS) expect(!!t[k].later, k).toBe(STRUCTURE_LATER_KEYS.includes(k));
    expect(t.stationSmall).toMatchObject({ size: 'S', deployTimeS: 3_600, fuelPerHour: 10, placements: ['planet', 'moon'], officeLimit: 3, turretSlots: { heavy: 2, aa: 0 }, resist: 0.25 });
    expect(t.stationSmall.hp).toEqual({ shield: 1_000_000, armor: 1_500_000, structure: 2_000_000 });
    expect(t.stationSmall.functions.sort()).toEqual(['clone', 'dock', 'office', 'repair']);
    expect(t.stationMedium).toMatchObject({ size: 'M', deployTimeS: 21_600, fuelPerHour: 25, placements: ['planet'], officeLimit: 10, turretSlots: { heavy: 4, aa: 2 } });
    expect(t.stationMedium.functions).toEqual(expect.arrayContaining(['market', 'engineering', 'refinery', 'shipyard']));
    expect(t.stationLarge).toMatchObject({ size: 'L', deployTimeS: 86_400, fuelPerHour: 60, officeLimit: null, turretSlots: { heavy: 6, aa: 4 } });
    expect(t.stationLarge.hp).toEqual({ shield: 8_000_000, armor: 10_000_000, structure: 12_000_000 });
    expect(t.miningFacility).toMatchObject({ size: 'S', deployTimeS: 7_200, fuelPerHour: 10, placements: ['moon'], functions: ['mining'] });
    expect(t.listeningPost).toMatchObject({ deployTimeS: 3_600, fuelPerHour: 5, functions: ['listening'] });
    expect(t.heavyTurret).toMatchObject({ deployTimeS: 1_800, fuelPerHour: 5, turret: 'heavy', functions: ['turret'] });
    expect(t.aaTurret).toMatchObject({ turret: 'aa', hp: { shield: 20_000, armor: 40_000, structure: 40_000 } });
    // later 建筑保留 key，没有套件
    for (const k of STRUCTURE_LATER_KEYS) expect(c.items[t[k].kitItem]).toBeUndefined();
  });

  it('constants per decisions 12 and 13', () => {
    const { structure: k } = buildStructureConfig(raw(), ctx());
    expect(k).toMatchObject({ slotsPerPlanet: 3, slotsPerMoon: 1, rangeM: 50_000, deployHpRatio: 0.5, deploySkill: 'deployment_engineering', deploySkillReduction: 0.05, unanchorTimeRatio: 0.5, fuelItem: 'fuel_rod', fuelTickS: 60, selfDestructDays: 7, aggressionWindowS: 900 });
    expect(k.kitVolume).toEqual({ S: 5_000, M: 20_000, L: 80_000 });
    expect(k.turrets.heavy).toMatchObject({ dps: 1_200, optimalM: 100_000, falloffM: 50_000, tracking: 0.01, signatureRes: 1_000, maxTargets: 1, lockS: 5 });
    expect(k.turrets.aa).toMatchObject({ dps: 300, optimalM: 30_000, tracking: 0.3, signatureRes: 40, maxTargets: 3 });
    expect(k.playerStation).toMatchObject({ refineBase: 0.66, refineBaseLarge: 0.7, engineering: { timeReduction: 0.15, materialReduction: 0.01 }, engineeringLarge: { timeReduction: 0.25, materialReduction: 0.02 }, systemFee: 0.005 });
    expect(k.playerStation).toMatchObject({ ownerFeeMax: { marketTax: 0.05, brokerFee: 0.03 }, market: { salesTax: 0.01, brokerFee: 0.005 } });
    expect(k.listening).toEqual({ jumps: 3, sizeError: 0.2 });
    expect(k.mining).toEqual({ m3PerHour: 100, storageM3: 10_000 });
  });

  it('kit items, recipes and blueprints', () => {
    const c = ctx();
    const { structureTypes: t } = buildStructureConfig(raw(), c);
    for (const key of M5_KEYS) {
      const kit = c.items[t[key].kitItem];
      expect(kit, key).toMatchObject({ category: 'structureKit', structureType: key, volume: { S: 5_000, M: 20_000, L: 80_000 }[t[key].size], tradable: true });
      const r = c.recipes[kit.key];
      expect(r.timeS).toBe({ S: 86_400, M: 259_200, L: 604_800 }[t[key].size]);
      expect(r.facility).toBe(t[key].size === 'L' ? 'shipyard' : undefined);
      expect(r.requiredSkills).toEqual([{ skill: 'structure_construction', level: 1 }]);
      expect(Object.keys(r.inputs).sort()).toEqual(Object.values(KIT_MATERIALS).sort());
      // 2.2 配比：建筑预制模块占材料价值约一半
      const value = (m: string) => r.inputs[m] * c.items[m].basePrice;
      const total = Object.keys(r.inputs).reduce((s, m) => s + value(m), 0);
      expect(value(KIT_MATERIALS.prefab) / total).toBeCloseTo(0.5, 1);
      // 套件基准价 = 配方推导，与 4.9 造价偏差 ≤ 5%，建筑类型的 price 同步
      expect(kit.basePrice).toBe(kitPriceOf(r, (m) => c.items[m].basePrice));
      expect(t[key].price).toBe(kit.basePrice);
      const bp = c.items[`${kit.key}_bpo`];
      expect(bp).toMatchObject({ category: 'blueprint', blueprintOf: kit.key, basePrice: kit.basePrice * 5, stackable: false });
      expect(c.names[bp.key]).toBe(`${c.names[kit.key]}蓝图`);
    }
    const target = Object.fromEntries(raw().types.map((r) => [r.key, r.targetPrice]));
    expect(target).toMatchObject({ stationSmall: 15_000_000, stationMedium: 120_000_000, stationLarge: 600_000_000, miningFacility: 10_000_000, listeningPost: 8_000_000, heavyTurret: 6_000_000, aaTurret: 3_000_000 });
    for (const key of M5_KEYS) expect(Math.abs(t[key].price - target[key]) / target[key], key).toBeLessThanOrEqual(0.05);
  });

  it('stored kit recipes match the generator', () => {
    const c = ctx();
    const r = raw();
    for (const row of r.types.filter((x) => !x.later)) {
      const fresh = generateKitRecipe(row, (m) => c.items[m].basePrice);
      expect(r.recipes.find((x) => x.key === row.kitItem), row.key).toEqual(fresh);
    }
  });

  it('missing planetary materials skip kit recipes without failing', () => {
    const c = ctx(false);
    const res = buildStructureConfig(raw(), c);
    expect(Object.keys(res.skippedRecipes).sort()).toEqual(M5_KEYS.map((k) => res.structureTypes[k].kitItem).sort());
    expect(res.skippedRecipes.kit_station_small.sort()).toEqual(['fortification_component', 'prefab_module']);
    expect(c.items.kit_station_small.basePrice).toBe(15_000_000);
    expect(c.recipes.kit_station_small).toBeUndefined();
    expect(c.items.kit_station_small_bpo).toBeUndefined();
  });

  it('rejects invalid structure config', () => {
    let r = raw();
    r.types = r.types.filter((x) => x.key !== 'beaconTower');
    expectError(r, /beaconTower.*缺少这种建筑类型/);
    r = raw();
    r.types.find((x) => x.key === 'jumpBridge')!.later = undefined;
    expectError(r, /later 标记/);
    r = raw();
    r.kits.push({ key: 'kit_jump_bridge', category: 'structureKit', structureType: 'jumpBridge' });
    expectError(r, /后续版本/);
    r = raw();
    r.recipes.find((x) => x.key === 'kit_station_small')!.inputs.prefab_module *= 2;
    expectError(r, /偏差/);
    r = raw();
    delete r.recipes.find((x) => x.key === 'kit_station_large')!.facility;
    expectError(r, /船坞/);
    r = raw();
    r.types.find((x) => x.key === 'heavyTurret')!.hp.shield = 1;
    expectError(r, /独立炮台血量/);
  });

  it('config pack carries structures', () => {
    const pack = buildConfigPack(configDir, { assetDir });
    expect(Object.keys(pack.structureTypes).sort()).toEqual([...STRUCTURE_TYPE_KEYS].sort());
    expect(pack.structure.fuelItem).toBe('fuel_rod');
    expect(pack.items.fuel_rod).toBeDefined();
    for (const key of M5_KEYS) {
      const kitKey = pack.structureTypes[key].kitItem;
      expect(pack.items[kitKey]?.category, key).toBe('structureKit');
      expect(pack.recipes[kitKey], key).toBeDefined();
      expect(pack.items[`${kitKey}_bpo`]?.blueprintOf).toBe(kitKey);
      expect(pack.names[key]).toBeTruthy();
    }
  });
});
