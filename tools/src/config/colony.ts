/**
 * M5 任务 3：行星产品、燃料棒与殖民地配置的读取与校验。
 *
 * 目录：`config/colony/constants.yaml`（殖民地常数）、`config/colony/recipes.yaml`（行星加工配方）、
 * `config/colony/fuelRod.yaml`（燃料棒配方，冰产物随后续版本，只做校验）；物品在 `config/itemType/planetary.yaml`，
 * NPC 商人在 `config/npcMarket/m5.yaml`。
 *
 * 规格：《经济与产业设计》1.6（行星资源与四级产品）、1.9（孢质）、2.5（殖民地）、3.2（行星加工链）、4.7（燃料棒）、5.6；
 * 《宇宙结构与社交设计》7.1；M5 计划工程决定 11、拍板 1。
 *
 * 构建校验：
 * - 每种行星产品有来源：原料（tier 0）在某种星球类型的可开采表里；初级～高级品（tier 1～3）有且只有一个加工配方；
 *   燃料棒由 NPC 商人出售；行星中级、高级品都进 NPC 商人表（拍板 1）。
 * - 配方：输入是低一级的行星产品，输入种数 = 等级（初级 1 种、中级 2 种、高级 3 种），加工厂和周期按等级（2.5）。
 * - 基准价与 1.6 一致：输入基准价之和 × 行星加工溢价 ÷ 产量，与产品基准价偏差 ≤ 5%（同 M2 规则）。
 * - 物品的 planetaryTier 由这里写入（行星原料和四级产品，含 M4 已定义为 material 的那几种）。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { FACTIONS } from '@xj/shared/config/types';
import type { ColonyConfig, ColonyFacilityDef, ConfigPack, ItemType, NpcMarketEntry, PlanetaryRecipeDef, SkillDef } from '@xj/shared/config/types';
import { PLANET_KIND_NAME, type PlanetKind } from '@xj/shared/world/celestialKinds';
import { ConfigError } from '../configBuilder';
import { MAX_PRICE_DEVIATION, PROCESS_PREMIUM } from '../recipes';

/**
 * 行星加工溢价：产品基准价 ≈ 输入基准价之和 × 1.3 ÷ 产量。
 * 1.6 的四级基准价（5 / 40 / 400 / 6,000）配 2.5 的加工比例（600 → 100、各 80 → 20、各 20 → 5），
 * 每级增值约 25%～33%，用制造的 1.10 推不出来；取 1.3 时初级 39（2.5%）、中级 416（4%）、高级 6,240（4%）都在 5% 以内。
 */
export const PLANETARY_PREMIUM = 1.3;

/** 各等级的加工厂与周期（2.5）：初级 1 小时、中级 2 小时、高级 4 小时 */
export const PLANETARY_TIER_SPEC: Record<1 | 2 | 3, { facility: PlanetaryRecipeDef['facility']; cycleS: number }> = {
  1: { facility: 'basicPlant', cycleS: 3_600 },
  2: { facility: 'advancedPlant', cycleS: 7_200 },
  3: { facility: 'highTechPlant', cycleS: 14_400 },
};

/** 燃料棒物品 key（建筑燃料、开发维持、贡赋） */
export const FUEL_ROD_KEY = 'fuel_rod';

const PLANET_KINDS = Object.keys(PLANET_KIND_NAME) as PlanetKind[];
const FACILITY_KEYS = ['extractor', 'basicPlant', 'advancedPlant', 'highTechPlant', 'storage', 'launchpad'] as const;

const CONSTANTS_FILE = 'colony/constants.yaml';
const RECIPES_FILE = 'colony/recipes.yaml';
const FUEL_FILE = 'colony/fuelRod.yaml';

/** 燃料棒配方（4.7）：冰产物还不是物品，写在 pendingItems 里（名称、基准价） */
export interface FuelRodRecipeRaw {
  product: string;
  outputQuantity: number;
  timeS: number;
  inputs: Record<string, number>;
  pendingItems?: Record<string, { name: string; basePrice: number }>;
}

/** 从 config/ 读出的原始数据（未校验） */
export interface ColonyRaw {
  constants: ColonyConfig;
  recipes: PlanetaryRecipeDef[];
  fuelRod: FuelRodRecipeRaw;
}

/** 校验需要的上下文（其他配置表）。items 会被写入 planetaryTier。 */
export interface ColonyContext {
  items: Record<string, ItemType>;
  npcMarket: Record<string, NpcMarketEntry>;
  skills: Record<string, SkillDef>;
}

export type ColonyContent = Pick<ConfigPack, 'planetaryRecipes' | 'colony'>;

function readYaml(configDir: string, file: string): unknown {
  const path = join(configDir, file);
  if (!existsSync(path)) throw new ConfigError(file, '-', '找不到配置文件');
  return parse(readFileSync(path, 'utf8')) as unknown;
}

function readObject<T>(configDir: string, file: string): T {
  const data = readYaml(configDir, file);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new ConfigError(file, '-', '文件内容必须是对象');
  return data as T;
}

/** 读取殖民地配置文件（不校验） */
export function loadColonyRaw(configDir: string): ColonyRaw {
  const recipes = readYaml(configDir, RECIPES_FILE);
  if (!Array.isArray(recipes)) throw new ConfigError(RECIPES_FILE, '-', '文件内容必须是数组');
  return {
    constants: readObject(configDir, CONSTANTS_FILE),
    recipes: recipes as PlanetaryRecipeDef[],
    fuelRod: readObject(configDir, FUEL_FILE),
  };
}

/** 读取并校验殖民地配置（configBuilder 调用） */
export function readColonyConfig(configDir: string, ctx: ColonyContext): ColonyContent {
  return buildColonyConfig(loadColonyRaw(configDir), ctx);
}

const isPosNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
const isPosInt = (v: unknown): v is number => Number.isInteger(v) && (v as number) > 0;
const isRatio = (v: unknown): v is number => typeof v === 'number' && v > 0 && v < 1;

/** 配方推导的单价：输入基准价之和 × 溢价 ÷ 产量 */
export function derivedUnitPrice(inputs: Record<string, number>, outputQuantity: number, price: (key: string) => number, premium: number): number {
  let sum = 0;
  for (const [k, q] of Object.entries(inputs)) sum += q * price(k);
  return (sum * premium) / outputQuantity;
}

/** 校验并整理殖民地配置；给行星产品写入 planetaryTier。 */
export function buildColonyConfig(raw: ColonyRaw, ctx: ColonyContext): ColonyContent {
  const { items } = ctx;
  const c = raw.constants;
  const F = CONSTANTS_FILE;

  // —— 星球类型 → 原料 ——
  const tier = new Map<string, number>();
  const rawSource = (file: string, where: string, key: string): void => {
    const it = items[key];
    if (!it) throw new ConfigError(file, where, `原料 “${key}” 不存在`);
    if (it.category !== 'planetary') throw new ConfigError(file, where, `原料 ${key} 的类别必须是 planetary`);
    tier.set(key, 0);
  };
  if (!c.planetResources || typeof c.planetResources !== 'object') throw new ConfigError(F, 'planetResources', '缺少星球类型 → 原料表');
  for (const k of Object.keys(c.planetResources)) {
    if (!PLANET_KINDS.includes(k as PlanetKind)) throw new ConfigError(F, `planetResources.${k}`, '未知的星球类型');
  }
  const planetResources = {} as Record<PlanetKind, string[]>;
  for (const kind of PLANET_KINDS) {
    const list = c.planetResources[kind];
    if (!Array.isArray(list)) throw new ConfigError(F, `planetResources.${kind}`, '缺少该星球类型（没有原料写空数组）');
    if (kind === 'relic' && list.length) throw new ConfigError(F, 'planetResources.relic', '遗迹星球不能建殖民地，原料表必须为空');
    if (kind !== 'relic' && !list.length) throw new ConfigError(F, `planetResources.${kind}`, '至少要有一种原料');
    if (new Set(list).size !== list.length) throw new ConfigError(F, `planetResources.${kind}`, '原料重复');
    for (const r of list) rawSource(F, `planetResources.${kind}`, r);
    planetResources[kind] = [...list];
  }
  const specialResources: ColonyConfig['specialResources'] = [];
  for (const [i, s] of (c.specialResources ?? []).entries()) {
    const where = `specialResources[${i}]`;
    if (!FACTIONS.includes(s.faction)) throw new ConfigError(F, where, `未知的势力 ${s.faction}`);
    if (!Array.isArray(s.planetTypes) || !s.planetTypes.length) throw new ConfigError(F, where, '至少要有一种星球类型');
    for (const t of s.planetTypes) {
      if (!PLANET_KINDS.includes(t) || t === 'relic') throw new ConfigError(F, where, `星球类型 ${t} 不存在或不能建殖民地`);
    }
    rawSource(F, where, s.resource);
    specialResources.push({ faction: s.faction, planetTypes: [...s.planetTypes], resource: s.resource });
  }

  // —— 指挥中心、设施 ——
  const cmd = c.command;
  if (!cmd || !Array.isArray(cmd.slotsByLevel) || !cmd.slotsByLevel.length) throw new ConfigError(F, 'command.slotsByLevel', '缺少各级槽位');
  cmd.slotsByLevel.forEach((v, i) => {
    if (!isPosInt(v) || (i > 0 && v <= cmd.slotsByLevel[i - 1])) throw new ConfigError(F, 'command.slotsByLevel', '槽位必须是递增的正整数');
  });
  if (!Array.isArray(cmd.upgradeCost) || cmd.upgradeCost.length !== cmd.slotsByLevel.length) {
    throw new ConfigError(F, 'command.upgradeCost', '升级费的个数必须与等级数相同（下标 0 = 1 级）');
  }
  if (cmd.upgradeCost[0] !== 0) throw new ConfigError(F, 'command.upgradeCost', '1 级免费（下标 0 必须为 0）');
  cmd.upgradeCost.forEach((v, i) => {
    if (i > 0 && (!isPosInt(v) || v <= cmd.upgradeCost[i - 1])) throw new ConfigError(F, 'command.upgradeCost', '升级费必须是递增的正整数');
  });
  const facilities = {} as ColonyConfig['facilities'];
  for (const k of Object.keys(c.facilities ?? {})) {
    if (!(FACILITY_KEYS as readonly string[]).includes(k)) throw new ConfigError(F, `facilities.${k}`, '未知的设施');
  }
  for (const k of FACILITY_KEYS) {
    const f = c.facilities?.[k];
    if (!f) throw new ConfigError(F, `facilities.${k}`, '缺少设施');
    if (!isPosInt(f.slots)) throw new ConfigError(F, `facilities.${k}.slots`, '占槽必须是正整数');
    if (!isPosInt(f.cost)) throw new ConfigError(F, `facilities.${k}.cost`, '建造费必须是正整数');
    const needCap = k === 'storage' || k === 'launchpad';
    if (needCap && !isPosNum(f.capacityM3)) throw new ConfigError(F, `facilities.${k}.capacityM3`, '仓储、发射台必须有容量');
    if (!needCap && f.capacityM3 !== undefined) throw new ConfigError(F, `facilities.${k}.capacityM3`, '只有仓储、发射台有容量');
    const def: ColonyFacilityDef = { slots: f.slots, cost: f.cost, ...(needCap ? { capacityM3: f.capacityM3 } : {}) };
    facilities[k] = def;
  }

  // —— 开采 ——
  const ex = c.extraction;
  if (!ex) throw new ConfigError(F, 'extraction', '缺少开采参数');
  if (!isPosNum(ex.basePerHour)) throw new ConfigError(F, 'extraction.basePerHour', '基础产量必须是正数');
  if (!Array.isArray(ex.programs) || !ex.programs.length) throw new ConfigError(F, 'extraction.programs', '至少要有一种开采程序');
  ex.programs.forEach((p, i) => {
    if (!isPosInt(p.days) || (i > 0 && p.days <= ex.programs[i - 1].days)) throw new ConfigError(F, 'extraction.programs', '程序天数必须是递增的正整数');
    if (!isPosNum(p.factor)) throw new ConfigError(F, 'extraction.programs', '程序系数必须是正数');
  });
  if (!isPosInt(ex.cells)) throw new ConfigError(F, 'extraction.cells', '浓度图格数必须是正整数');
  if (!isRatio(ex.floor)) throw new ConfigError(F, 'extraction.floor', '浓度下限必须在 (0, 1)');
  if (!ex.initial || !(ex.initial.min >= ex.floor) || !(ex.initial.max >= ex.initial.min) || !(ex.initial.max <= 1)) {
    throw new ConfigError(F, 'extraction.initial', '开服浓度区间必须满足 下限 ≤ min ≤ max ≤ 1');
  }
  if (!isRatio(ex.depletionPerDay)) throw new ConfigError(F, 'extraction.depletionPerDay', '枯竭速度必须在 (0, 1)');
  if (!isRatio(ex.recoveryPerDay)) throw new ConfigError(F, 'extraction.recoveryPerDay', '恢复速度必须在 (0, 1)');

  // —— 其他常数 ——
  if (!c.limit || !isPosInt(c.limit.base)) throw new ConfigError(F, 'limit.base', '殖民地基础上限必须是正整数');
  if (!ctx.skills[c.limit.skill]) throw new ConfigError(F, 'limit.skill', `技能 “${c.limit.skill}” 不存在`);
  if (!isPosNum(c.transferS)) throw new ConfigError(F, 'transferS', '转运时间必须是正数');
  if (!isPosNum(c.orbitalRangeM)) throw new ConfigError(F, 'orbitalRangeM', '轨道货站距离必须是正数');
  if (!(typeof c.stationProcessingFee === 'number' && c.stationProcessingFee >= 0 && c.stationProcessingFee < 1)) {
    throw new ConfigError(F, 'stationProcessingFee', '行星加工设施费必须在 [0, 1)');
  }

  // —— 行星加工配方 ——
  const R = RECIPES_FILE;
  const planetaryRecipes: Record<string, PlanetaryRecipeDef> = {};
  for (const r of raw.recipes) {
    if (!r || !r.key) throw new ConfigError(R, '-', '缺少 key');
    if (planetaryRecipes[r.key]) throw new ConfigError(R, r.key, 'key 重复');
    if (r.product !== r.key) throw new ConfigError(R, r.key, `配方 key 必须与产品 key 相同（product = ${r.product}）`);
    const it = items[r.product];
    if (!it) throw new ConfigError(R, r.key, `产品 “${r.product}” 不存在`);
    if (it.category !== 'planetary' && it.category !== 'material') throw new ConfigError(R, r.key, '行星产品的类别必须是 planetary（M4 已有的可以是 material）');
    if (tier.get(r.product) === 0) throw new ConfigError(R, r.key, '原料不能由配方产出');
    if (r.tier !== 1 && r.tier !== 2 && r.tier !== 3) throw new ConfigError(R, r.key, '等级必须是 1～3');
    const spec = PLANETARY_TIER_SPEC[r.tier];
    if (r.facility !== spec.facility) throw new ConfigError(R, r.key, `${r.tier} 级品要在 ${spec.facility} 里加工`);
    if (r.cycleS !== spec.cycleS) throw new ConfigError(R, r.key, `${r.tier} 级品的周期是 ${spec.cycleS} s`);
    if (!isPosInt(r.outputQuantity)) throw new ConfigError(R, r.key, '每周期产量必须是正整数');
    if (!r.inputs || Object.keys(r.inputs).length !== r.tier) throw new ConfigError(R, r.key, `${r.tier} 级品要有 ${r.tier} 种输入`);
    for (const [input, qty] of Object.entries(r.inputs)) {
      if (!items[input]) throw new ConfigError(R, r.key, `输入引用了不存在的物品 “${input}”`);
      if (!isPosInt(qty)) throw new ConfigError(R, r.key, `输入 ${input} 的数量必须是正整数`);
    }
    planetaryRecipes[r.key] = { key: r.key, product: r.product, tier: r.tier, inputs: { ...r.inputs }, outputQuantity: r.outputQuantity, cycleS: r.cycleS, facility: r.facility };
    tier.set(r.product, r.tier);
  }
  for (const r of Object.values(planetaryRecipes)) {
    for (const input of Object.keys(r.inputs)) {
      const t = tier.get(input);
      if (t !== r.tier - 1) throw new ConfigError(R, r.key, `输入 ${input} 必须是 ${r.tier - 1} 级行星产品（实际 ${t ?? '不是行星产品'}）`);
    }
    const price = derivedUnitPrice(r.inputs, r.outputQuantity, (k) => items[k].basePrice, PLANETARY_PREMIUM);
    const target = items[r.product].basePrice;
    const dev = Math.abs(price - target) / target;
    if (dev > MAX_PRICE_DEVIATION) {
      throw new ConfigError(R, r.key, `配方推导的基准价 ${price.toFixed(1)} 与 ${target} 偏差 ${(dev * 100).toFixed(1)}%，超过 5%`);
    }
  }

  // —— 来源：每种行星物品要么是星球原料、要么有加工配方；中级、高级品进 NPC 商人表（拍板 1）——
  for (const it of Object.values(items)) {
    if (it.category === 'planetary' && !tier.has(it.key)) {
      throw new ConfigError('itemType/planetary.yaml', it.key, '行星物品没有来源（不在任何星球的原料表里，也没有加工配方）');
    }
  }
  for (const [key, t] of tier) {
    if (t >= 2 && !ctx.npcMarket[key]) throw new ConfigError('npcMarket', key, `行星${t === 2 ? '中' : '高'}级品要进 NPC 商人表（M5 拍板 1）`);
    items[key].planetaryTier = t;
  }

  // —— 燃料棒（4.7）：配方材料里的冰产物随后续版本；本阶段只靠 NPC 商人 ——
  const fr = raw.fuelRod;
  const FR = FUEL_FILE;
  const rod = items[fr?.product];
  if (!rod) throw new ConfigError(FR, 'product', `燃料棒 “${fr?.product}” 不存在`);
  if (fr.product !== FUEL_ROD_KEY) throw new ConfigError(FR, 'product', `燃料棒 key 约定为 ${FUEL_ROD_KEY}`);
  if (rod.category !== 'material') throw new ConfigError(FR, 'product', '燃料棒的类别是 material');
  if (!ctx.npcMarket[fr.product]) throw new ConfigError(FR, 'product', '燃料棒暂时只有 NPC 商人出售，必须进 NPC 商人表（拍板 1）');
  if (!isPosInt(fr.outputQuantity)) throw new ConfigError(FR, 'outputQuantity', '每批产量必须是正整数');
  if (!isPosNum(fr.timeS)) throw new ConfigError(FR, 'timeS', '生产时间必须是正数');
  const pending = fr.pendingItems ?? {};
  for (const [k, p] of Object.entries(pending)) {
    if (items[k]) throw new ConfigError(FR, `pendingItems.${k}`, '已经是物品了，从 pendingItems 删掉');
    if (!p?.name || !isPosNum(p.basePrice)) throw new ConfigError(FR, `pendingItems.${k}`, '缺少名称或基准价');
  }
  if (!fr.inputs || !Object.keys(fr.inputs).length) throw new ConfigError(FR, 'inputs', '材料不能为空');
  for (const [k, q] of Object.entries(fr.inputs)) {
    if (!items[k] && !pending[k]) throw new ConfigError(FR, `inputs.${k}`, '材料既不是物品也不在 pendingItems 里');
    if (!isPosInt(q)) throw new ConfigError(FR, `inputs.${k}`, '数量必须是正整数');
  }
  const rodPrice = derivedUnitPrice(fr.inputs, fr.outputQuantity, (k) => items[k]?.basePrice ?? pending[k].basePrice, PROCESS_PREMIUM);
  const rodDev = Math.abs(rodPrice - rod.basePrice) / rod.basePrice;
  if (rodDev > MAX_PRICE_DEVIATION) {
    throw new ConfigError(FR, 'inputs', `配方推导的基准价 ${rodPrice.toFixed(1)} 与燃料棒 ${rod.basePrice} 偏差 ${(rodDev * 100).toFixed(1)}%，超过 5%`);
  }

  const colony: ColonyConfig = {
    planetResources,
    specialResources,
    command: { slotsByLevel: [...cmd.slotsByLevel], upgradeCost: [...cmd.upgradeCost] },
    facilities,
    extraction: {
      basePerHour: ex.basePerHour,
      programs: ex.programs.map((p) => ({ days: p.days, factor: p.factor })),
      cells: ex.cells,
      initial: { min: ex.initial.min, max: ex.initial.max },
      depletionPerDay: ex.depletionPerDay,
      recoveryPerDay: ex.recoveryPerDay,
      floor: ex.floor,
    },
    limit: { base: c.limit.base, skill: c.limit.skill },
    transferS: c.transferS,
    orbitalRangeM: c.orbitalRangeM,
    stationProcessingFee: c.stationProcessingFee,
  };
  return { planetaryRecipes, colony };
}
