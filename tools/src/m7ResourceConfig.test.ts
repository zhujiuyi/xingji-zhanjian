import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { loadConfigPack } from '@xj/shared/config/pack';
import { refineOutputs } from '@xj/shared/formulas/industry';
import { baseOreKey, depositKind, isRareOre } from '@xj/shared/resource/config';
import { reactionBatch } from '@xj/shared/resource/reactions';
import { fuelRodRecipe, loadColonyRaw } from './config/colony';
import { readReactionConfig, readResourceCatalog } from './config/resources';

const configDir = fileURLToPath(new URL('../../config', import.meta.url));
const assetDir = fileURLToPath(new URL('../../素材', import.meta.url));
const pack = loadConfigPack();
// 从已生成的包保留原有原料和技能，用于独立检查新增的数据表。
const stageItems = new Set(['oxygen_crystal', 'condensed_salt', 'deuterium_crystal', 'attribute_booster']);
const existing = (key: string) => !stageItems.has(key) && !/^(ice_|gas_)|_(enriched|pure)$/.test(key);
const base = {
  items: Object.fromEntries(Object.entries(pack.items).filter(([key]) => existing(key))),
  names: Object.fromEntries(Object.entries(pack.names).filter(([key]) => existing(key))),
  skills: pack.skills,
};
const resources = readResourceCatalog(configDir, base, assetDir);
const items = { ...base.items, ...resources.items };
const reactionInput = { ...base, items, names: { ...base.names, ...resources.names } };
const { reactions } = readReactionConfig(configDir, reactionInput, assetDir);

it('loads mineable ice and gas by region and refines ice in single blocks', () => {
  const { catalog } = resources;
  expect(catalog.ice.nodeCount).toEqual({ min: 10, max: 20 });
  expect(catalog.ice.unitsPerNode).toEqual({ min: 300, max: 1000 });
  expect(Object.keys(catalog.ice.types)).toHaveLength(4);
  expect(catalog.ice.types.ice_starmarrow.regions).toEqual(['null']);
  expect(items.ice_blue).toMatchObject({ category: 'ore', volume: 100, refine: { batch: 1 } });
  expect(refineOutputs(items.ice_blue, 1, 0.6)).toEqual({
    batches: 1, leftover: 0, outputs: { ice_marrow: 30, oxygen_crystal: 180, deuterium_crystal: 18 },
  });
  expect(catalog.gas.riftCloudCount).toEqual({ min: 1, max: 2 });
  expect(Object.keys(catalog.gas.types)).toHaveLength(6);
  expect(catalog.gas.types.gas_void_embers).toEqual({ regions: ['rift'], texture: '气云_寂灭余烬' });
  expect(items.gas_void_embers).toMatchObject({ category: 'material', volume: 5, basePrice: 1000 });
  expect(depositKind(catalog, 'ice_dark')).toBe('ice');
  expect(depositKind(catalog, 'gas_void_embers')).toBe('gas');
});

it('preserves the ore grade bonus when the entire refinery batch is rounded', () => {
  const { catalog } = resources;
  expect(Object.keys(catalog.oreVariants)).toHaveLength(20);
  expect(catalog.richOre).toMatchObject({ reserveMultiplier: { min: 5, max: 10 }, variantChance: 0.50 });
  expect(baseOreKey(catalog, 'ore_void_pure')).toBe('ore_void');
  expect(isRareOre(catalog, 'ore_void_pure')).toBe(true);
  expect(isRareOre(catalog, 'ore_obsidian_enriched')).toBe(false);
  expect(items.ore_obsidian_enriched).toMatchObject({ icon: items.ore_obsidian.icon, volume: items.ore_obsidian.volume });
  expect(refineOutputs(items.ore_obsidian_enriched, 1000, 1).outputs.glow_titanium).toBe(63);
  expect(refineOutputs(items.ore_obsidian_pure, 1000, 1).outputs.glow_titanium).toBe(66);
});

it('calculates batch materials and production under simple and complex reaction facility rules', () => {
  expect(Object.keys(reactions.recipes)).toHaveLength(11);
  const { carbon_fiber: simple, void_resonator: complex, attribute_booster: booster } = reactions.recipes;
  expect(reactionBatch(reactions, simple, 2, { kind: 'npc', band: 'high' })).toEqual({
    materials: { gas_ink_cloud: 200, oxygen_crystal: 400, grey_iron: 4000 }, outputQuantity: 400, timeS: 8640,
  });
  expect(reactionBatch(reactions, simple, 1, { kind: 'refinery', band: 'high' })?.timeS).toBe(3600);
  expect(reactionBatch(reactions, complex, 1, { kind: 'refinery', band: 'high' })).toBeNull();
  expect(reactionBatch(reactions, complex, 1, { kind: 'npc', band: 'low' })).toMatchObject({
    materials: { gas_void_embers: 50 }, outputQuantity: 100, timeS: 7200,
  });
  expect(booster).toMatchObject({ inputs: { gas_amber_mist: 50, bio_medium: 20, swarm_tissue: 5 }, outputQuantity: 20 });
  expect(() => readReactionConfig(configDir, base)).toThrow(/gas_ink_cloud/);
});

it('reads the canonical fuel rod recipe using refinery outputs as regular ingredients', () => {
  expect(fuelRodRecipe(loadColonyRaw(configDir).fuelRod, items)).toEqual({
    key: 'fuel_rod', product: 'fuel_rod', outputQuantity: 40, timeS: 600,
    inputs: { ice_marrow: 40, oxygen_crystal: 120, deuterium_crystal: 20, propellant: 4, coolant: 2 },
  });
});
