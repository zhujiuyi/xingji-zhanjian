import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildConfigAndMap, ConfigError } from './configBuilder';
import { buildColonyConfig, derivedUnitPrice, FUEL_ROD_KEY, loadColonyRaw, PLANETARY_PREMIUM, type ColonyContext } from './config/colony';
import { MAX_PRICE_DEVIATION, PROCESS_PREMIUM } from './recipes';

const configDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../config');
const { pack } = buildConfigAndMap(configDir);
/** 每次拿一份新的原始配置和物品表（测试里改它们不影响别的用例） */
const fresh = () => ({ raw: structuredClone(loadColonyRaw(configDir)), ctx: { items: structuredClone(pack.items), npcMarket: pack.npcMarket, skills: pack.skills } as ColonyContext });

/** 1.6 的四级基准价与体积 */
const TIER_PRICE = [5, 40, 400, 6000];
const TIER_VOLUME = [0.01, 0.25, 1, 5];

const RAW = ['rock_salt', 'silica_sand', 'heavy_metal_sludge', 'lava_sulfur', 'rare_earth_sand', 'microbial_mat', 'algae_slurry', 'raw_water', 'frozen_methane', 'helium_hydrogen', 'ion_wind'];
const PRIMARY = ['industrial_salt', 'silicon_substrate', 'refined_heavy_metal', 'sulfide', 'rare_earth_element', 'biomass', 'nutrient_paste', 'pure_water', 'methane_fuel', 'inert_gas', 'plasma'];
const INTERMEDIATE = ['ration', 'medkit', 'circuit_board', 'alloy_component', 'propellant', 'coolant', 'superconducting_coil', 'chemical_feedstock', 'polymer'];
const ADVANCED = ['prefab_module', 'colony_supplies', 'precision_instrument', 'fortification_component', 'energy_core'];

describe('M5 planetary products and colony config', () => {
  it('has 11 raw, 11 primary, 9 intermediate and 5 advanced products per 1.6', () => {
    const byTier = [RAW, PRIMARY, INTERMEDIATE, ADVANCED];
    byTier.forEach((keys, t) => {
      for (const k of keys) {
        const it = pack.items[k];
        expect(it, k).toBeTruthy();
        expect(it.planetaryTier, k).toBe(t);
        expect(it.basePrice, k).toBe(TIER_PRICE[t]);
        expect(it.volume, k).toBe(TIER_VOLUME[t]);
      }
    });
    const tiered = Object.values(pack.items).filter((it) => it.planetaryTier !== undefined && it.key !== 'spore' && it.key !== 'active_spore');
    expect(tiered.map((it) => it.key).sort()).toEqual(byTier.flat().sort());
    // 新增的都是 planetary 类，M4 已有的保留 material
    expect(pack.items.ration.category).toBe('planetary');
    expect(pack.items.coolant.category).toBe('material');
    expect(pack.names.colony_supplies).toBe('殖民补给箱');
  });

  it('planetary recipes follow 2.5 ratios and 1.6 prices', () => {
    const recipes = Object.values(pack.planetaryRecipes);
    expect(recipes).toHaveLength(PRIMARY.length + 1 + INTERMEDIATE.length + ADVANCED.length);
    expect(pack.planetaryRecipes.ration.inputs).toEqual({ nutrient_paste: 80, pure_water: 80 });
    expect(pack.planetaryRecipes.colony_supplies.inputs).toEqual({ ration: 20, medkit: 20, polymer: 20 });
    expect(pack.planetaryRecipes.fortification_component.inputs).toEqual({ alloy_component: 20, superconducting_coil: 20, polymer: 20 });
    for (const r of recipes) {
      const shape = { 1: [600, 100, 3600, 'basicPlant'], 2: [80, 20, 7200, 'advancedPlant'], 3: [20, 5, 14400, 'highTechPlant'] }[r.tier]!;
      expect(Object.values(r.inputs).every((q) => q === shape[0]), r.key).toBe(true);
      expect([r.outputQuantity, r.cycleS, r.facility], r.key).toEqual(shape.slice(1));
      for (const input of Object.keys(r.inputs)) expect(pack.items[input].planetaryTier, `${r.key} ← ${input}`).toBe(r.tier - 1);
      const price = derivedUnitPrice(r.inputs, r.outputQuantity, (k) => pack.items[k].basePrice, PLANETARY_PREMIUM);
      const target = pack.items[r.product].basePrice;
      expect(Math.abs(price - target) / target, r.key).toBeLessThanOrEqual(MAX_PRICE_DEVIATION);
    }
  });

  it('every planetary product has a source and planet types map to raw materials', () => {
    const c = pack.colony;
    expect(c.planetResources.terran).toEqual(['microbial_mat', 'algae_slurry', 'raw_water']);
    expect(c.planetResources.gas).toEqual(['helium_hydrogen', 'frozen_methane']);
    expect(c.planetResources.relic).toEqual([]);
    expect(c.specialResources).toEqual([{ faction: 'oseria', planetTypes: ['terran', 'ocean'], resource: 'spore' }]);
    const minable = new Set(Object.values(c.planetResources).flat());
    for (const k of RAW) expect(minable.has(k), k).toBe(true);
    for (const k of [...PRIMARY, ...INTERMEDIATE, ...ADVANCED, 'active_spore']) expect(pack.planetaryRecipes[k], k).toBeTruthy();
    // 中级、高级品和燃料棒进 NPC 商人表（拍板 1）；原料、初级品（除 M4 的生物质）不进
    for (const k of [...INTERMEDIATE, ...ADVANCED, FUEL_ROD_KEY]) expect(pack.items[k].npcTrade, k).toBe('buySell');
    for (const k of RAW) expect(pack.items[k].npcTrade, k).toBe('none');
    expect(pack.npcMarket.fuel_rod).toMatchObject({ rho: 0.15 });
    expect(pack.npcMarket.prefab_module.hubs).toBe('core');
  });

  it('fuel rods can be manufactured from ice products and are still NPC-sold at about 240', () => {
    const rod = pack.items[FUEL_ROD_KEY];
    expect(rod.category).toBe('material');
    const { fuelRod } = loadColonyRaw(configDir);
    expect(pack.recipes[FUEL_ROD_KEY]).toMatchObject({ ...fuelRod, outputQuantity: 40, timeS: 600 });
    expect(pack.items.fuel_rod_bpo.blueprintOf).toBe(FUEL_ROD_KEY);
    expect(pack.npcMarket.fuel_rod_bpo.hubs).toBe('core');
    const price = derivedUnitPrice(fuelRod.inputs, fuelRod.outputQuantity, (k) => pack.items[k].basePrice, PROCESS_PREMIUM);
    expect(Math.abs(price - 240) / 240).toBeLessThanOrEqual(MAX_PRICE_DEVIATION);
    expect(rod.basePrice).toBe(Math.round(price));
  });

  it('colony facilities, programs and depletion per 2.5 and 7.1', () => {
    const c = pack.colony;
    expect(c.command).toEqual({ slotsByLevel: [4, 6, 8, 10, 12], upgradeCost: [0, 200_000, 600_000, 1_500_000, 4_000_000] });
    expect(c.facilities.highTechPlant).toEqual({ slots: 2, cost: 1_000_000 });
    expect(c.facilities.storage.capacityM3).toBe(12_000);
    expect(c.facilities.launchpad.capacityM3).toBe(10_000);
    expect(c.extraction.programs).toEqual([
      { days: 1, factor: 1.2 },
      { days: 3, factor: 1 },
      { days: 7, factor: 0.85 },
      { days: 14, factor: 0.7 },
    ]);
    expect(c.extraction).toMatchObject({ basePerHour: 300, cells: 12, depletionPerDay: 0.02, recoveryPerDay: 0.01, floor: 0.3 });
    expect(c.limit).toEqual({ base: 1, skill: 'planetology' });
    expect([c.transferS, c.orbitalRangeM, c.stationProcessingFee]).toEqual([300, 50_000, 0.02]);
  });

  it('rejects a product without source, a wrong-tier input and a price off by more than 5%', () => {
    let { raw, ctx } = fresh();
    raw.recipes = raw.recipes.filter((r) => r.key !== 'prefab_module');
    expect(() => buildColonyConfig(raw, ctx)).toThrow(ConfigError);
    expect(() => buildColonyConfig(raw, ctx)).toThrow(/没有来源/);

    ({ raw, ctx } = fresh());
    raw.recipes.find((r) => r.key === 'ration')!.inputs = { nutrient_paste: 80, raw_water: 80 };
    expect(() => buildColonyConfig(raw, ctx)).toThrow(/1 级行星产品/);

    ({ raw, ctx } = fresh());
    ctx.items.medkit.basePrice = 500;
    expect(() => buildColonyConfig(raw, ctx)).toThrow(/超过 5%/);
  });
});
