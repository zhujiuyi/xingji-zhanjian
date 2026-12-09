import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import type { ConfigPack, ItemType, RecipeDef, ShipType, SkillRequirement } from '@xj/shared/config/types';
import { moduleSizeAllowed } from '@xj/shared/formulas/fitting';
import { replicaHullTier, scaleExclusiveEquipment } from '@xj/shared/formulas/fusion';
import { replicaModuleKey, type FusionConfig, type FusionDesign } from '@xj/shared/nation/fusion';
import { BLUEPRINT_SUFFIX, ConfigError } from '../configBuilder';
import { PROCESS_PREMIUM } from '../recipes';

type FusionContext = Pick<ConfigPack, 'items' | 'recipes' | 'ships' | 'modules' | 'fittings' | 'names' | 'economy'> & { itemFile?: Record<string, string> };
const FILE = 'nation/fusion.yaml';
const ratio = (value: number): boolean => Number.isFinite(value) && value > 0 && value <= 1;

function bad(key: string, message: string): never {
  throw new ConfigError(FILE, key, message);
}

function validateDesign(ctx: FusionContext, key: string, design: FusionDesign): [ShipType, ShipType] {
  if (!key.startsWith('fusion_') || ctx.items[key] || ctx.items[key + BLUEPRINT_SUFFIX] || typeof design?.name !== 'string' || !design.name.trim()
    || !Array.isArray(design.components) || design.components.length !== 2) bad(key, '需要唯一的 fusion_ 舰型、名称及两条路线');
  const [first, second] = design.components.map((component) => {
    const ship = ctx.ships[component?.hull];
    const equipment = ctx.modules[component?.equipment];
    if (!ship?.faction || !ship.route || ship.npcOnly || !replicaHullTier(ship.class) || !ctx.recipes[ship.key]) bad(key, '来源舰型必须能完成仿制和制造');
    if (!ship.mechanics?.includes(component.mechanic)) bad(key, `${ship.key} 不具备 ${component.mechanic}`);
    if (!Array.isArray(component.parameters) || new Set(component.parameters).size !== component.parameters.length
      || !component.parameters.every((name) => typeof name === 'string' && Number.isFinite(ship.params?.[name]))) bad(key, `${ship.key} 机制参数无效`);
    if (!equipment || equipment.route !== ship.route || !ctx.recipes[equipment.key] || !moduleSizeAllowed(ship, equipment)) {
      bad(key, `${component.equipment} 必须是该路线舰体可用的专属装备`);
    }
    return ship;
  });
  if (first.faction === second.faction || replicaHullTier(first.class) !== replicaHullTier(second.class)) bad(key, '来源舰型必须为不同 NPC 势力的同级仿制舰');
  const parameters = design.components.flatMap((component) => component.parameters);
  if (parameters.length !== new Set(parameters).size) bad(key, '两条机制的融合参数不能重名');
  return [first, second];
}

function product(ctx: FusionContext, blueprint: ItemType, item: ItemType, recipe: RecipeDef, name: string): void {
  const key = item.key;
  const blueprintKey = key + BLUEPRINT_SUFFIX;
  if (ctx.items[key] || ctx.items[blueprintKey]) bad(key, '派生物品与现有物品重名');
  const mult = item.category === 'ship' ? ctx.economy.npc.blueprintMult.ship : ctx.economy.npc.blueprintMult.module;
  ctx.items[key] = item;
  ctx.items[blueprintKey] = { ...blueprint, key: blueprintKey, blueprintOf: key, basePrice: item.basePrice * mult, faction: undefined, tradable: false };
  ctx.recipes[key] = recipe;
  ctx.names[key] = name;
  ctx.names[blueprintKey] = `${name}蓝图`;
  if (ctx.itemFile) ctx.itemFile[key] = ctx.itemFile[blueprintKey] = FILE;
}

function addReplicaEquipment(ctx: FusionContext, config: FusionConfig): void {
  for (const original of Object.values(ctx.modules)) {
    const recipe = ctx.recipes[original.key];
    const blueprint = ctx.items[original.key + BLUEPRINT_SUFFIX];
    if (!original.route || !recipe || !blueprint) continue;
    const key = replicaModuleKey(original.key);
    const module = { ...scaleExclusiveEquipment(original, config.replicaEffect), key, faction: undefined };
    product(ctx, blueprint, { ...ctx.items[original.key], key, faction: undefined, stackable: false, tradable: false },
      { ...recipe, key, product: key }, `仿制型${ctx.names[original.key] ?? original.key}`);
    ctx.modules[key] = module;
  }
}

function combineSkills(a: SkillRequirement[] = [], b: SkillRequirement[] = []): SkillRequirement[] {
  const requirements = new Map<string, number>();
  for (const { skill, level } of [...a, ...b]) requirements.set(skill, Math.max(level, requirements.get(skill) ?? 0));
  return [...requirements].map(([skill, level]) => ({ skill, level }));
}

function addFusionHull(ctx: FusionContext, config: FusionConfig, key: string, design: FusionDesign, parents: [ShipType, ShipType]): void {
  const [first, second] = parents;
  const [a, b] = parents.map((ship) => ctx.recipes[ship.key]);
  const inputs: Record<string, number> = {};
  for (const input of new Set([...Object.keys(a.inputs), ...Object.keys(b.inputs)])) {
    const average = ((a.inputs[input] ?? 0) + (b.inputs[input] ?? 0)) / 2;
    inputs[input] = Math.max(1, Math.round(average * config.manufacturingRatio));
  }
  const basePrice = Math.round(Object.entries(inputs).reduce((sum, [material, quantity]) => sum + ctx.items[material].basePrice * quantity, 0) * PROCESS_PREMIUM);
  const parameters = design.components.flatMap((component, i) => component.parameters.map((name) => [name, parents[i].params![name] * config.fusionEffect] as const));
  const ship: ShipType = {
    ...first, key, basePrice, faction: undefined, route: undefined, rankRequired: undefined, bound: true,
    attributes: { ...first.attributes }, slots: { ...first.slots },
    bonuses: parents.flatMap((parent) => parent.bonuses.map((bonus) => ({ ...bonus, value: bonus.value * config.fusionEffect / parents.length }))),
    requiredSkills: combineSkills(first.requiredSkills, second.requiredSkills),
    mechanics: design.components.map((component) => component.mechanic), params: Object.fromEntries(parameters),
  };
  const bpo = ctx.items[first.key + BLUEPRINT_SUFFIX];
  const item = { ...ctx.items[first.key], key, basePrice, faction: undefined, stackable: false, tradable: false };
  const recipe: RecipeDef = { key, product: key, inputs, outputQuantity: 1, timeS: Math.max(a.timeS, b.timeS), facility: a.facility ?? b.facility, requiredSkills: combineSkills(a.requiredSkills, b.requiredSkills) };
  product(ctx, bpo, item, recipe, design.name);
  ctx.ships[key] = ship;
  const template = Object.values(ctx.fittings).find((fit) => fit.shipType === first.key);
  if (template) {
    const fittingKey = `fit_${key}_std`;
    const selected = design.components[0].equipment;
    const modules = template.modules.flatMap((module) => module === selected ? [replicaModuleKey(module)] : ctx.modules[module].route ? [] : [module]);
    ctx.fittings[fittingKey] = { key: fittingKey, shipType: key, modules };
    ctx.names[fittingKey] = `${design.name}标准装配`;
  }
}

/** 在普通舰船、装备和蓝图的价格确定后生成仿制装备、融合舰与其制造配方。 */
export function readFusionConfig(configDir: string, ctx: FusionContext): FusionConfig | undefined {
  const file = join(configDir, FILE);
  if (!existsSync(file)) return undefined;
  const config = parse(readFileSync(file, 'utf8')) as FusionConfig;
  if (!config || !ratio(config.researchDataFraction) || !ratio(config.replicaEffect) || !ratio(config.fusionEffect)
    || config.fusionEffect > config.replicaEffect || !Number.isFinite(config.manufacturingRatio) || config.manufacturingRatio < 1) {
    bad('-', '研究、效果比例或制造系数无效');
  }
  if (!config.researchMaterials || Object.entries(config.researchMaterials).length === 0) bad('-', '缺少融合研究材料');
  for (const [item, quantity] of Object.entries(config.researchMaterials)) {
    if (!ctx.items[item] || !Number.isSafeInteger(quantity) || quantity < 1) bad(item, '融合研究材料或数量无效');
  }
  if (!config.designs || Array.isArray(config.designs) || Object.keys(config.designs).length === 0) bad('-', '缺少融合舰型');
  const designs = Object.entries(config.designs).map(([key, design]) => ({ key, design, parents: validateDesign(ctx, key, design) }));
  addReplicaEquipment(ctx, config);
  for (const { key, design, parents } of designs) addFusionHull(ctx, config, key, design, parents);
  return config;
}
