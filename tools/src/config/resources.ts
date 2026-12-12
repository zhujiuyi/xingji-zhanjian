import { existsSync, readFileSync } from 'node:fs';
import { generatedModel } from '../assets/foundry/inventory';
import { join } from 'node:path';
import { parse } from 'yaml';
import type { ConfigPack, ItemType, SkillRequirement } from '@xj/shared/config/types';
import { iceVisualName, ORE_GRADES, oreVariantKey, type ResourceCatalog } from '@xj/shared/resource/config';
import { REACTION_TIERS, type ReactionConfig, type ReactionRecipe, type ReactionTier } from '@xj/shared/resource/reactions';
import { Checker } from './content';

const BANDS = ['high', 'low', 'null'] as const;
const REGIONS = [...BANDS, 'rift'] as const;
const POSITIVE = Number.MIN_VALUE;
const MAX = Number.MAX_SAFE_INTEGER;
type ItemTables = Pick<ConfigPack, 'items' | 'names'>;

function load(c: Checker, configDir: string): unknown {
  const path = join(configDir, c.file);
  if (!existsSync(path)) c.fail('-', '找不到配置文件');
  return parse(readFileSync(path, 'utf8'));
}

function entries(c: Checker, path: string, raw: unknown): [string, unknown][] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) c.fail(path, '必须是非空对象');
  const list = Object.entries(raw);
  if (!list.length) c.fail(path, '必须是非空对象');
  return list;
}

function regions<T extends string>(c: Checker, path: string, raw: unknown, allowed: readonly T[]): T[] {
  const list = c.strs(path, raw).map((region) => c.oneOf(path, region, allowed));
  if (new Set(list).size !== list.length) c.fail(path, '区域不能重复');
  return list;
}

function existingItem(c: Checker, path: string, key: string, items: Record<string, ItemType>): ItemType {
  if (!Object.hasOwn(items, key)) c.fail(path, `引用了不存在的物品 “${key}”`);
  return items[key];
}

function quantities(c: Checker, path: string, raw: unknown, items: Record<string, ItemType>): Record<string, number> {
  return Object.fromEntries(entries(c, path, raw).map(([key, value]) => {
    existingItem(c, `${path}.${key}`, key, items);
    return [key, c.int(`${path}.${key}`, value, 1, MAX)];
  }));
}

function addItem(c: Checker, path: string, base: ItemTables, additions: ItemTables, item: ItemType, name: string, assetDir?: string): void {
  const { key, icon } = item;
  if (Object.hasOwn(base.items, key) || Object.hasOwn(additions.items, key)) c.fail(path, `物品 “${key}” 已存在`);
  if (Object.hasOwn(base.names, key)) c.fail(path, `名称 “${key}” 已存在`);
  if (assetDir && !existsSync(join(assetDir, '图标', '物品', `${icon}.png`))) c.fail(path, `缺少物品图标 ${icon}`);
  additions.items[key] = item;
  additions.names[key] = name;
}

function stackableItem(key: string, name: string, category: ItemType['category'], volume: number, basePrice: number): ItemType {
  return { key, category, volume, basePrice, icon: name, stackable: true, tradable: true, npcTrade: 'none' };
}

/** 新物品与名称作为增量返回，供配置构建时在 NPC 商人与经济映射前合并。 */
export function readResourceCatalog(configDir: string, base: ItemTables, assetDir?: string): ItemTables & { catalog: ResourceCatalog } {
  const c = new Checker('resource/catalog.yaml');
  const raw = c.keys('-', load(c, configDir), ['oreGrades', 'rareOres', 'richOre', 'ice', 'gas']);
  const additions: ItemTables = { items: {}, names: {} };
  const oreVariants: ResourceCatalog['oreVariants'] = {};
  const grades = c.keys('oreGrades', raw.oreGrades, ORE_GRADES);
  const ores = Object.values(base.items).filter((item) => item.category === 'ore' && item.refine);
  for (const grade of ORE_GRADES) {
    const path = `oreGrades.${grade}`;
    const row = c.keys(path, grades[grade], ['prefix', 'yieldMultiplier']);
    const prefix = c.str(`${path}.prefix`, row.prefix);
    const multiplier = c.num(`${path}.yieldMultiplier`, row.yieldMultiplier, 1, 2);
    for (const ore of ores) {
      const key = oreVariantKey(ore.key, grade);
      const name = `${prefix}${base.names[ore.key] ?? ore.icon}`;
      // 保留小数；精炼按整单批数和产率取整，避免先丢失小产出的变种加成。
      const outputs = Object.fromEntries(Object.entries(ore.refine!.outputs).map(([product, amount]) => [product, Number((amount * multiplier).toFixed(6))]));
      const refine = { batch: ore.refine!.batch, outputs };
      const basePrice = Math.round(ore.basePrice * multiplier * 100) / 100;
      addItem(c, path, base, additions, { ...ore, key, basePrice, refine, npcTrade: 'none' }, name);
      oreVariants[key] = { baseKey: ore.key, grade };
    }
  }
  const rareOres = c.strs('rareOres', raw.rareOres);
  if (new Set(rareOres).size !== rareOres.length) c.fail('rareOres', '矿种不能重复');
  for (const key of rareOres) if (existingItem(c, 'rareOres', key, base.items).category !== 'ore') c.fail('rareOres', `${key} 不是原矿`);

  const rich = c.keys('richOre', raw.richOre, ['regions', 'reserveMultiplier', 'variantChance', 'riftWeights']);
  const riftWeights = Object.fromEntries(entries(c, 'richOre.riftWeights', rich.riftWeights).map(([key, value]) => {
    if (!rareOres.includes(key)) c.fail(`richOre.riftWeights.${key}`, '裂隙富矿必须是稀有原矿');
    return [key, c.num(`richOre.riftWeights.${key}`, value, POSITIVE, MAX)];
  }));
  const richOre = {
    regions: regions(c, 'richOre.regions', rich.regions, ['low', 'null', 'rift'] as const),
    reserveMultiplier: c.range('richOre.reserveMultiplier', rich.reserveMultiplier, 1, MAX),
    variantChance: c.num('richOre.variantChance', rich.variantChance, 0, 1),
    riftWeights,
  };

  const iceRaw = c.keys('ice', raw.ice, ['volume', 'nodeCount', 'unitsPerNode', 'productVolume', 'products', 'types']);
  const iceVolume = c.num('ice.volume', iceRaw.volume, POSITIVE, MAX);
  const productVolume = c.num('ice.productVolume', iceRaw.productVolume, POSITIVE, MAX);
  const iceProducts: Record<string, ItemType> = {};
  for (const [key, value] of entries(c, 'ice.products', iceRaw.products)) {
    const path = `ice.products.${key}`;
    const row = c.keys(path, value, ['name', 'basePrice']);
    const name = c.str(`${path}.name`, row.name);
    const price = c.num(`${path}.basePrice`, row.basePrice, POSITIVE, MAX);
    const item = stackableItem(key, name, 'mineral', productVolume, price);
    addItem(c, path, base, additions, item, name, assetDir);
    iceProducts[key] = item;
  }
  const ice: ResourceCatalog['ice'] = {
    nodeCount: c.range('ice.nodeCount', iceRaw.nodeCount, 1, MAX, { int: true }),
    unitsPerNode: c.range('ice.unitsPerNode', iceRaw.unitsPerNode, 1, MAX, { int: true }),
    types: {},
  };
  for (const [key, value] of entries(c, 'ice.types', iceRaw.types)) {
    const path = `ice.types.${key}`;
    const row = c.keys(path, value, ['name', 'basePrice', 'regions', 'outputs']);
    const name = c.str(`${path}.name`, row.name);
    const model = iceVisualName(name);
    if (assetDir && !generatedModel('场景物体', model) && !existsSync(join(assetDir, '场景物体', `${model}.glb`))) c.fail(path, `缺少冰山模型 ${model}`);
    const price = c.num(`${path}.basePrice`, row.basePrice, POSITIVE, MAX);
    const outputs = quantities(c, `${path}.outputs`, row.outputs, iceProducts);
    const item = { ...stackableItem(key, name, 'ore', iceVolume, price), refine: { batch: 1, outputs } };
    addItem(c, path, base, additions, item, name, assetDir);
    ice.types[key] = { regions: regions(c, `${path}.regions`, row.regions, BANDS) };
  }

  const gasRaw = c.keys('gas', raw.gas, ['volume', 'unitsPerCloud', 'riftCloudCount', 'types']);
  const gasVolume = c.num('gas.volume', gasRaw.volume, POSITIVE, MAX);
  const gas: ResourceCatalog['gas'] = {
    unitsPerCloud: c.range('gas.unitsPerCloud', gasRaw.unitsPerCloud, 1, MAX, { int: true }),
    riftCloudCount: c.range('gas.riftCloudCount', gasRaw.riftCloudCount, 1, MAX, { int: true }),
    types: {},
  };
  for (const [key, value] of entries(c, 'gas.types', gasRaw.types)) {
    const path = `gas.types.${key}`;
    const row = c.keys(path, value, ['name', 'basePrice', 'regions']);
    const name = c.str(`${path}.name`, row.name);
    const price = c.num(`${path}.basePrice`, row.basePrice, POSITIVE, MAX);
    const texture = `气云_${name}`;
    if (assetDir && !existsSync(join(assetDir, '贴图', `${texture}.png`))) c.fail(path, `缺少气云贴图 ${texture}`);
    addItem(c, path, base, additions, stackableItem(key, name, 'material', gasVolume, price), name, assetDir);
    gas.types[key] = { regions: regions(c, `${path}.regions`, row.regions, REGIONS), texture };
  }
  if (!Object.values(gas.types).some((type) => type.regions.includes('rift'))) c.fail('gas.types', '裂隙需要至少一种气云');
  return { ...additions, catalog: { rareOres, oreVariants, richOre, ice, gas } };
}

export function readReactionConfig(
  configDir: string,
  base: ItemTables & Pick<ConfigPack, 'skills'>,
  assetDir?: string,
): ItemTables & { reactions: ReactionConfig } {
  const c = new Checker('resource/reactions.yaml');
  const raw = c.keys('-', load(c, configDir), ['highSecurityNpcTimeMultiplier', 'tiers', 'recipes'], ['products']);
  const additions: ItemTables = { items: {}, names: {} };
  if (raw.products != null) for (const [key, value] of entries(c, 'products', raw.products)) {
    const path = `products.${key}`;
    const row = c.keys(path, value, ['name', 'volume', 'basePrice']);
    const name = c.str(`${path}.name`, row.name);
    const volume = c.num(`${path}.volume`, row.volume, POSITIVE, MAX);
    const price = c.num(`${path}.basePrice`, row.basePrice, POSITIVE, MAX);
    addItem(c, path, base, additions, stackableItem(key, name, 'material', volume, price), name, assetDir);
  }
  const items = { ...base.items, ...additions.items };
  const rawTiers = c.keys('tiers', raw.tiers, REACTION_TIERS);
  const tiers = {} as Record<ReactionTier, Pick<ReactionRecipe, 'timeS' | 'outputQuantity' | 'requiredSkill'>>;
  for (const tier of REACTION_TIERS) {
    const path = `tiers.${tier}`;
    const row = c.keys(path, rawTiers[tier], ['timeS', 'outputQuantity', 'requiredSkill']);
    const requirement = c.keys(`${path}.requiredSkill`, row.requiredSkill, ['skill', 'level']);
    const skill = c.str(`${path}.requiredSkill.skill`, requirement.skill);
    if (!Object.hasOwn(base.skills, skill)) c.fail(`${path}.requiredSkill.skill`, `技能 “${skill}” 不存在`);
    const requiredSkill: SkillRequirement = { skill, level: c.int(`${path}.requiredSkill.level`, requirement.level, 1, 5) };
    tiers[tier] = {
      outputQuantity: c.int(`${path}.outputQuantity`, row.outputQuantity, 1, MAX),
      timeS: c.int(`${path}.timeS`, row.timeS, 1, MAX), requiredSkill,
    };
  }
  const recipes: ReactionConfig['recipes'] = {};
  for (const [product, value] of entries(c, 'recipes', raw.recipes)) {
    const path = `recipes.${product}`;
    if (existingItem(c, path, product, items).category !== 'material') c.fail(path, '产物必须是材料');
    const row = c.keys(path, value, ['tier', 'inputs'], ['outputQuantity']);
    const tier = c.oneOf(`${path}.tier`, row.tier, REACTION_TIERS);
    const inputs = quantities(c, `${path}.inputs`, row.inputs, items);
    if (Object.hasOwn(inputs, product)) c.fail(`${path}.inputs`, '不能将产物作为所需材料');
    for (const key of Object.keys(inputs)) {
      const item = items[key];
      if (!item.stackable || !['ore', 'mineral', 'material', 'planetary'].includes(item.category)) c.fail(`${path}.inputs.${key}`, '反应原料必须是可堆叠的材料');
    }
    const defaults = tiers[tier];
    const outputQuantity = row.outputQuantity === undefined ? defaults.outputQuantity : c.int(`${path}.outputQuantity`, row.outputQuantity, 1, MAX);
    recipes[product] = { ...defaults, product, tier, inputs, outputQuantity };
  }
  for (const key of Object.keys(additions.items)) if (!Object.hasOwn(recipes, key)) c.fail(`products.${key}`, '缺少反应配方');
  return { ...additions, reactions: { highSecurityNpcTimeMultiplier: c.num('highSecurityNpcTimeMultiplier', raw.highSecurityNpcTimeMultiplier, 1, MAX), recipes } };
}
