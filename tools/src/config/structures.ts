/**
 * 建筑配置的读取与校验（M5 任务 4）：`config/structureType/`（types.yaml、constants.yaml、kitRecipes.yaml）、
 * `config/itemType/structureKits.yaml` → ConfigPack 的 structureTypes、structure，并把建筑套件、套件蓝图追加进物品表，
 * 套件配方追加进 recipes（key = 套件 key）。
 *
 * 规格：《经济与产业设计》4.7（建筑制造时间 1 / 3 / 7 天，大型要船坞）、4.9（尺寸、造价、部署、燃料、安放、功能）；
 * 《舰船装配与战斗设计》9.3、9.6（血量、炮台位、炮台参数）；《技能与配方全表》第 1 章（建筑制造、部署工程）、
 * 2.1～2.2（套件配比：建筑预制模块 50%、防御工事组件 20%、能源核心 20%、合金构件 10%）；M5 计划工程决定 12、13，拍板 6。
 *
 * 任务 3（行星产品）并行中：套件配方用到的建筑预制模块、防御工事组件由任务 3 新增。配方材料在物品表里缺失时，
 * 该配方跳过（套件仍在，基准价暂取 4.9 造价、不派生蓝图），构建不失败；燃料棒缺失时同样不报错。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import type { ItemType, RecipeDef, SkillDef, StructureConstants, StructureTypeDef, TurretSpec } from '@xj/shared/config/types';
import { FACTION_NAME, FACTIONS } from '@xj/shared/config/types';
import type { StructureFunction, StructurePlacement, StructureSize } from '@xj/shared/structure/types';
import { STRUCTURE_LATER_KEYS, STRUCTURE_TYPE_KEYS } from '@xj/shared/structure/types';
import { ConfigError } from '../configBuilder';
import { MAX_PRICE_DEVIATION, PROCESS_PREMIUM, roundSig } from '../recipes';

// ———————————————— 常量 ————————————————

/** 建筑制造技能（《技能与配方全表》第 1 章「建筑制造」，1 级可制造建筑套件） */
export const STRUCTURE_SKILL = 'structure_construction';
/** 套件配方的材料 key（2.2 建筑套件配比）。建筑预制模块、防御工事组件由任务 3 新增，key 按 1.6 的名字约定。 */
export const KIT_MATERIALS = {
  prefab: 'prefab_module',
  fortification: 'fortification_component',
  energyCore: 'energy_core',
  alloy: 'alloy_component',
} as const;
/** 2.2 建筑套件配比（按价值占比） */
export const KIT_RATIOS: Record<string, number> = {
  [KIT_MATERIALS.prefab]: 0.5,
  [KIT_MATERIALS.fortification]: 0.2,
  [KIT_MATERIALS.energyCore]: 0.2,
  [KIT_MATERIALS.alloy]: 0.1,
};
/** 生成配方时物品表里还没有的材料按 1.6 的基准价估（高级品 6,000、中级品 400 币/单位） */
export const KIT_MATERIAL_FALLBACK_PRICE: Record<string, number> = {
  [KIT_MATERIALS.prefab]: 6_000,
  [KIT_MATERIALS.fortification]: 6_000,
  [KIT_MATERIALS.energyCore]: 6_000,
  [KIT_MATERIALS.alloy]: 400,
};
/** 4.7 建筑（小 / 中 / 大）单次制造时间：1 天 / 3 天 / 7 天 */
export const KIT_BUILD_TIME_S: Record<StructureSize, number> = { S: 86_400, M: 259_200, L: 604_800 };
/** 套件蓝图价格倍数（4.2 没写建筑，按舰船 × 5） */
export const KIT_BLUEPRINT_MULT = 5;
const BLUEPRINT_SUFFIX = '_bpo';
const BLUEPRINT_VOLUME = 0.01;

const SIZES: readonly StructureSize[] = ['S', 'M', 'L'];
const PLACEMENTS: readonly StructurePlacement[] = ['planet', 'moon', 'gate'];
/** M5 实现的功能（M6 任务 2 追加 factionCore、superShipyard）；jumpBridge、beacon 只出现在 later 建筑上 */
const M5_FUNCTIONS: readonly StructureFunction[] = ['dock', 'repair', 'clone', 'office', 'market', 'engineering', 'refinery', 'shipyard', 'turret', 'listening', 'mining', 'factionCore', 'superShipyard'];
const LATER_FUNCTIONS: readonly StructureFunction[] = ['jumpBridge', 'beacon'];

// ———————————————— 原始配置 ————————————————

/** types.yaml 的一行：targetPrice 是 4.9 造价，数据包里换成 price */
export type StructureTypeRow = Omit<StructureTypeDef, 'price'> & { targetPrice: number };
/** structureKits.yaml 的一行 */
export interface StructureKitRow {
  key: string;
  category: 'structureKit';
  structureType: string;
  icon?: string;
}

export interface StructureConfigRaw {
  types: StructureTypeRow[];
  constants: StructureConstants;
  kits: StructureKitRow[];
  recipes: RecipeDef[];
}

const TYPES_FILE = 'structureType/types.yaml';
const CONSTANTS_FILE = 'structureType/constants.yaml';
const RECIPES_FILE = 'structureType/kitRecipes.yaml';
const KITS_FILE = 'itemType/structureKits.yaml';

function readYaml<T>(configDir: string, file: string, fallback: T): T {
  const path = join(configDir, file);
  if (!existsSync(path)) return fallback;
  return (parse(readFileSync(path, 'utf8')) ?? fallback) as T;
}

/** 读原始配置（不校验）。 */
export function loadStructureConfigRaw(configDir: string): StructureConfigRaw {
  if (!existsSync(join(configDir, TYPES_FILE))) throw new ConfigError(TYPES_FILE, '-', '找不到建筑类型文件');
  if (!existsSync(join(configDir, CONSTANTS_FILE))) throw new ConfigError(CONSTANTS_FILE, '-', '找不到建筑常数文件');
  const types = readYaml<StructureTypeRow[]>(configDir, TYPES_FILE, []);
  const kits = readYaml<StructureKitRow[]>(configDir, KITS_FILE, []);
  const recipes = readYaml<RecipeDef[]>(configDir, RECIPES_FILE, []);
  for (const [file, v] of [[TYPES_FILE, types], [KITS_FILE, kits], [RECIPES_FILE, recipes]] as const) {
    if (!Array.isArray(v)) throw new ConfigError(file, '-', '文件内容必须是数组');
  }
  return { types, constants: readYaml<StructureConstants>(configDir, CONSTANTS_FILE, {} as StructureConstants), kits, recipes };
}

// ———————————————— 配方生成（2.1 步骤 2～4）————————————————

/**
 * 按 2.1 生成一个套件配方：材料预算 = 目标价 ÷ 1.10，按 2.2 配比拆给各材料，数量 = 预算 ÷ 材料基准价、两位有效数字（至少 1）；
 * 重算基准价偏差 > 5% 时调整用量最大的那种材料。priceOf：材料基准价。
 */
export function generateKitRecipe(type: Pick<StructureTypeRow, 'size' | 'targetPrice' | 'kitItem'>, priceOf: (key: string) => number): RecipeDef {
  const budget = type.targetPrice / PROCESS_PREMIUM;
  const inputs: Record<string, number> = {};
  for (const [mat, share] of Object.entries(KIT_RATIOS)) inputs[mat] = Math.max(1, Math.round(roundSig((budget * share) / priceOf(mat))));
  const value = (): number => Object.entries(inputs).reduce((s, [k, q]) => s + q * priceOf(k), 0);
  if (Math.abs(value() * PROCESS_PREMIUM - type.targetPrice) / type.targetPrice > MAX_PRICE_DEVIATION) {
    const [big] = Object.entries(inputs).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0];
    const others = value() - inputs[big] * priceOf(big);
    inputs[big] = Math.max(1, Math.round((budget - others) / priceOf(big)));
  }
  return {
    key: type.kitItem,
    product: type.kitItem,
    inputs,
    outputQuantity: 1,
    timeS: KIT_BUILD_TIME_S[type.size],
    ...(type.size === 'L' ? { facility: 'shipyard' as const } : {}),
    requiredSkills: [{ skill: STRUCTURE_SKILL, level: 1 }],
  };
}

/** 套件基准价 = Σ（材料数量 × 材料基准价）× 1.10 ÷ 每批产量，取整（同 recipes.ts 的 deriveBasePrices）。 */
export function kitPriceOf(recipe: RecipeDef, priceOf: (key: string) => number): number {
  const sum = Object.entries(recipe.inputs).reduce((s, [k, q]) => s + q * priceOf(k), 0);
  return Math.round((sum * PROCESS_PREMIUM) / recipe.outputQuantity);
}

// ———————————————— 校验与组装 ————————————————

export interface StructureBuildContext {
  /** 物品表：追加套件和套件蓝图；套件配方的材料从这里查价 */
  items: Record<string, ItemType>;
  itemFile: Record<string, string>;
  /** 配方表：追加套件配方 */
  recipes: Record<string, RecipeDef>;
  /** 中文名：校验建筑类型和套件有名字，追加套件蓝图名 */
  names: Record<string, string>;
  skills: Record<string, SkillDef>;
  /** 素材目录：给出时校验建筑模型和建筑图标（四个势力各一份） */
  assetDir?: string;
}

export interface StructureBuildResult {
  structureTypes: Record<string, StructureTypeDef>;
  structure: StructureConstants;
  /** 因材料缺失（任务 3 未合入）而跳过的套件配方：套件 key → 缺的材料 */
  skippedRecipes: Record<string, string[]>;
}

const isPosNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
const isPosInt = (v: unknown): v is number => Number.isInteger(v) && (v as number) > 0;
const isNonNegInt = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;
const isRatio = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;

function checkHp(file: string, key: string, hp: unknown): void {
  const h = hp as { shield?: unknown; armor?: unknown; structure?: unknown } | undefined;
  if (!h || !isPosNum(h.shield) || !isPosNum(h.armor) || !isPosNum(h.structure)) throw new ConfigError(file, key, 'hp 必须有正数的 shield、armor、structure');
}

function checkTurret(key: string, t: TurretSpec | undefined): void {
  const f = CONSTANTS_FILE;
  if (!t) throw new ConfigError(f, key, '缺少炮台参数');
  checkHp(f, key, t.hp);
  for (const k of ['dps', 'optimalM', 'falloffM', 'tracking', 'signatureRes', 'lockS'] as const) {
    if (!isPosNum(t[k])) throw new ConfigError(f, `${key}.${k}`, '必须是正数');
  }
  if (!isPosInt(t.maxTargets)) throw new ConfigError(f, `${key}.maxTargets`, '必须是正整数');
}

/** 校验建筑常数。fuelItem 不在物品表里时不报错（燃料棒由任务 3 新增）。 */
function checkConstants(k: StructureConstants, ctx: StructureBuildContext): void {
  const f = CONSTANTS_FILE;
  if (!isPosInt(k.slotsPerPlanet) || !isPosInt(k.slotsPerMoon)) throw new ConfigError(f, 'slotsPerPlanet', '设施位数必须是正整数');
  if (!isPosNum(k.rangeM)) throw new ConfigError(f, 'rangeM', '必须是正数');
  if (!isRatio(k.deployHpRatio) || k.deployHpRatio === 0) throw new ConfigError(f, 'deployHpRatio', '必须在 (0, 1]');
  if (!ctx.skills[k.deploySkill]) throw new ConfigError(f, 'deploySkill', `技能 ${k.deploySkill} 不存在`);
  if (!isRatio(k.deploySkillReduction) || k.deploySkillReduction * 5 >= 1) throw new ConfigError(f, 'deploySkillReduction', '必须在 [0, 0.2)');
  if (!isRatio(k.unanchorTimeRatio) || k.unanchorTimeRatio === 0) throw new ConfigError(f, 'unanchorTimeRatio', '必须在 (0, 1]');
  if (!k.fuelItem || typeof k.fuelItem !== 'string') throw new ConfigError(f, 'fuelItem', '缺少燃料棒物品 key');
  const fuel = ctx.items[k.fuelItem];
  if (fuel && fuel.category !== 'material') throw new ConfigError(f, 'fuelItem', `燃料棒 ${k.fuelItem} 必须是 material`);
  if (!isPosNum(k.fuelTickS) || !isPosNum(k.selfDestructDays)) throw new ConfigError(f, 'fuelTickS', 'fuelTickS、selfDestructDays 必须是正数');
  checkTurret('turrets.heavy', k.turrets?.heavy);
  checkTurret('turrets.aa', k.turrets?.aa);
  if (!isPosNum(k.aggressionWindowS)) throw new ConfigError(f, 'aggressionWindowS', '必须是正数');
  if (!k.listening || !isPosInt(k.listening.jumps) || !isRatio(k.listening.sizeError)) throw new ConfigError(f, 'listening', 'jumps 正整数、sizeError 在 [0, 1]');
  if (!k.mining || !isPosNum(k.mining.m3PerHour) || !isPosNum(k.mining.storageM3)) throw new ConfigError(f, 'mining', 'm3PerHour、storageM3 必须是正数');
  const ps = k.playerStation;
  if (!ps) throw new ConfigError(f, 'playerStation', '缺少玩家空间站服务参数');
  if (!isRatio(ps.refineBase) || !isRatio(ps.refineBaseLarge) || ps.refineBaseLarge < ps.refineBase) throw new ConfigError(f, 'playerStation.refineBase', '产率在 [0, 1]，大型不低于中型');
  for (const g of ['engineering', 'engineeringLarge'] as const) {
    if (!ps[g] || !isRatio(ps[g].timeReduction) || !isRatio(ps[g].materialReduction)) throw new ConfigError(f, `playerStation.${g}`, 'timeReduction、materialReduction 在 [0, 1]');
  }
  if (!ps.ownerFeeMax || !(['engineering', 'refinery', 'marketTax', 'brokerFee'] as const).every((x) => isRatio(ps.ownerFeeMax[x])))
    throw new ConfigError(f, 'playerStation.ownerFeeMax', 'engineering、refinery、marketTax、brokerFee 比例在 [0, 1]');
  if (!ps.market || !isRatio(ps.market.salesTax) || !isRatio(ps.market.brokerFee)) throw new ConfigError(f, 'playerStation.market', 'salesTax、brokerFee 比例在 [0, 1]');
  if (!isRatio(ps.systemFee)) throw new ConfigError(f, 'playerStation.systemFee', '比例在 [0, 1]');
  for (const s of SIZES) if (!isPosNum(k.kitVolume?.[s])) throw new ConfigError(f, `kitVolume.${s}`, '套件体积必须是正数');
}

/** 校验一行建筑类型，返回数据包里的定义（price 先取目标价，有配方时由调用方覆盖）。 */
function checkType(row: StructureTypeRow, k: StructureConstants): StructureTypeDef {
  const f = TYPES_FILE;
  const key = row.key;
  if (!SIZES.includes(row.size)) throw new ConfigError(f, key, `size 只能是 S / M / L，不能是 ${row.size}`);
  if (!isPosNum(row.targetPrice)) throw new ConfigError(f, key, 'targetPrice 必须是正数');
  if (!isPosNum(row.deployTimeS)) throw new ConfigError(f, key, 'deployTimeS 必须是正数');
  if (!isPosNum(row.fuelPerHour)) throw new ConfigError(f, key, 'fuelPerHour 必须是正数');
  if (!Array.isArray(row.placements) || row.placements.some((p) => !PLACEMENTS.includes(p))) throw new ConfigError(f, key, 'placements 只能取 planet / moon / gate');
  checkHp(f, key, row.hp);
  if (!isRatio(row.resist)) throw new ConfigError(f, key, 'resist 必须在 [0, 1]');
  if (!row.turretSlots || !isNonNegInt(row.turretSlots.heavy) || !isNonNegInt(row.turretSlots.aa)) throw new ConfigError(f, key, 'turretSlots 必须是非负整数');
  if (!Array.isArray(row.functions) || row.functions.length === 0) throw new ConfigError(f, key, 'functions 不能为空');
  const later = row.later === true;
  for (const fn of row.functions) {
    if (!M5_FUNCTIONS.includes(fn) && !LATER_FUNCTIONS.includes(fn)) throw new ConfigError(f, key, `未知的功能 ${fn}`);
    if (!later && LATER_FUNCTIONS.includes(fn)) throw new ConfigError(f, key, `功能 ${fn} 属于后续版本，建筑必须标 later`);
  }
  // 超级船坞（M6）是势力核心的附加设施，没有自己的设施位
  const addOn = row.functions.includes('superShipyard');
  if (!later && !addOn && row.placements.length === 0) throw new ConfigError(f, key, 'M5 建筑至少要有一种安放位置');
  if (addOn && row.placements.length > 0) throw new ConfigError(f, key, '超级船坞是势力核心的附加设施，placements 必须为空');
  const hasOffice = row.functions.includes('office');
  if (row.officeLimit !== null && !isNonNegInt(row.officeLimit)) throw new ConfigError(f, key, 'officeLimit 必须是非负整数或 null（不限）');
  if (hasOffice !== (row.officeLimit !== 0)) throw new ConfigError(f, key, '有军团办公室功能时 officeLimit 不能为 0，没有时必须为 0');
  const isTurret = row.functions.includes('turret');
  if (isTurret !== (row.turret !== undefined)) throw new ConfigError(f, key, '有 turret 功能的建筑必须写 turret（heavy / aa），其他不能写');
  if (row.turret !== undefined) {
    if (row.turret !== 'heavy' && row.turret !== 'aa') throw new ConfigError(f, key, `turret 只能是 heavy / aa，不能是 ${row.turret}`);
    // 9.6：独立炮台血量同 9.3 的轨道炮台
    const spec = k.turrets[row.turret].hp;
    if (spec.shield !== row.hp.shield || spec.armor !== row.hp.armor || spec.structure !== row.hp.structure) {
      throw new ConfigError(f, key, `独立炮台血量必须与 constants.yaml 的 turrets.${row.turret}.hp 相同`);
    }
  }
  if (!row.kitItem || typeof row.kitItem !== 'string') throw new ConfigError(f, key, '缺少 kitItem');
  if (row.model !== undefined && (typeof row.model !== 'string' || !row.model)) throw new ConfigError(f, key, 'model 必须是非空字符串');
  const { targetPrice, later: _later, ...rest } = row;
  return { ...rest, price: targetPrice, ...(later ? { later: true } : {}) };
}

/**
 * 校验并组装建筑配置；把套件、套件蓝图追加进 ctx.items，套件配方追加进 ctx.recipes，套件蓝图名追加进 ctx.names。
 */
export function buildStructureConfig(raw: StructureConfigRaw, ctx: StructureBuildContext): StructureBuildResult {
  const k = raw.constants;
  checkConstants(k, ctx);

  // —— 建筑类型：key 与 STRUCTURE_TYPE_KEYS 一一对应，later 与 STRUCTURE_LATER_KEYS 一致 ——
  const structureTypes: Record<string, StructureTypeDef> = {};
  for (const row of raw.types) {
    if (!row?.key) throw new ConfigError(TYPES_FILE, '-', '缺少 key');
    if (structureTypes[row.key]) throw new ConfigError(TYPES_FILE, row.key, 'key 重复');
    if (!(STRUCTURE_TYPE_KEYS as readonly string[]).includes(row.key)) throw new ConfigError(TYPES_FILE, row.key, '不在 STRUCTURE_TYPE_KEYS 里');
    if ((row.later === true) !== (STRUCTURE_LATER_KEYS as readonly string[]).includes(row.key)) {
      throw new ConfigError(TYPES_FILE, row.key, 'later 标记必须与 STRUCTURE_LATER_KEYS 一致（拍板 6）');
    }
    structureTypes[row.key] = checkType(row, k);
    if (!ctx.names[row.key]) throw new ConfigError('names', row.key, '缺少中文名称');
  }
  for (const key of STRUCTURE_TYPE_KEYS) if (!structureTypes[key]) throw new ConfigError(TYPES_FILE, key, '缺少这种建筑类型');
  const kitOwner = new Map<string, string>();
  for (const t of Object.values(structureTypes)) {
    if (kitOwner.has(t.kitItem)) throw new ConfigError(TYPES_FILE, t.key, `kitItem ${t.kitItem} 与 ${kitOwner.get(t.kitItem)} 重复`);
    kitOwner.set(t.kitItem, t.key);
  }

  // 模型和建筑图标（四个势力各一份）
  if (ctx.assetDir) {
    for (const t of Object.values(structureTypes)) {
      if (!t.model) continue;
      for (const fk of FACTIONS) {
        const glb = `场景物体/${t.model}_${FACTION_NAME[fk]}.glb`;
        const png = `图标/建筑/${t.model}_${FACTION_NAME[fk]}.png`;
        if (!existsSync(join(ctx.assetDir, glb))) throw new ConfigError(TYPES_FILE, t.key, `找不到模型 ${glb}`);
        if (!existsSync(join(ctx.assetDir, png))) throw new ConfigError(TYPES_FILE, t.key, `找不到图标 ${png}`);
      }
    }
  }

  // —— 套件物品：M5 建筑一种一个，later 建筑没有 ——
  const kitRows: Record<string, StructureKitRow> = {};
  for (const row of raw.kits) {
    if (!row?.key) throw new ConfigError(KITS_FILE, '-', '缺少 key');
    if (kitRows[row.key]) throw new ConfigError(KITS_FILE, row.key, 'key 重复');
    if (ctx.items[row.key]) throw new ConfigError(KITS_FILE, row.key, '与已有物品 key 重复');
    if (row.category !== 'structureKit') throw new ConfigError(KITS_FILE, row.key, 'category 必须是 structureKit');
    const t = structureTypes[row.structureType];
    if (!t) throw new ConfigError(KITS_FILE, row.key, `structureType ${row.structureType} 不存在`);
    if (t.later) throw new ConfigError(KITS_FILE, row.key, `${row.structureType} 是后续版本的建筑，不能有套件`);
    if (t.kitItem !== row.key) throw new ConfigError(KITS_FILE, row.key, `与 ${t.key} 的 kitItem（${t.kitItem}）不一致`);
    if (!ctx.names[row.key]) throw new ConfigError('names', row.key, '缺少中文名称');
    kitRows[row.key] = row;
  }
  for (const t of Object.values(structureTypes)) {
    if (!t.later && !kitRows[t.kitItem]) throw new ConfigError(KITS_FILE, t.kitItem, `缺少 ${t.key} 的套件`);
    if (t.later && ctx.items[t.kitItem]) throw new ConfigError(TYPES_FILE, t.key, `后续版本建筑的 kitItem ${t.kitItem} 不能是已有物品`);
  }
  for (const row of Object.values(kitRows)) {
    const t = structureTypes[row.structureType];
    ctx.items[row.key] = {
      key: row.key,
      category: 'structureKit',
      volume: k.kitVolume[t.size],
      basePrice: t.price,
      stackable: true,
      icon: row.icon ?? ctx.names[row.key],
      npcTrade: 'none',
      tradable: true,
      structureType: t.key,
    };
    ctx.itemFile[row.key] = KITS_FILE;
  }

  // —— 套件配方：key = 套件 key；材料缺失（任务 3 未合入）时跳过 ——
  const skippedRecipes: Record<string, string[]> = {};
  const seen = new Set<string>();
  for (const r of raw.recipes) {
    const f = RECIPES_FILE;
    if (!r?.key) throw new ConfigError(f, '-', '缺少 key');
    if (seen.has(r.key)) throw new ConfigError(f, r.key, 'key 重复');
    seen.add(r.key);
    const kit = kitRows[r.key];
    if (!kit) throw new ConfigError(f, r.key, '不是建筑套件');
    if (r.product !== r.key) throw new ConfigError(f, r.key, `配方 key 必须与产品 key 相同（product = ${r.product}）`);
    if (ctx.recipes[r.key]) throw new ConfigError(f, r.key, '与已有配方重复');
    const t = structureTypes[kit.structureType];
    if (r.outputQuantity !== 1) throw new ConfigError(f, r.key, '每批产量必须是 1');
    if (r.timeS !== KIT_BUILD_TIME_S[t.size]) throw new ConfigError(f, r.key, `制造时间必须是 ${KIT_BUILD_TIME_S[t.size]} s（4.7）`);
    if ((r.facility === 'shipyard') !== (t.size === 'L')) throw new ConfigError(f, r.key, '大型建筑套件要船坞（facility: shipyard），其他不要');
    if (r.facility !== undefined && r.facility !== 'shipyard') throw new ConfigError(f, r.key, `facility 只能是 shipyard`);
    const req = r.requiredSkills ?? [];
    if (!req.some((s) => s.skill === STRUCTURE_SKILL && s.level >= 1)) throw new ConfigError(f, r.key, `必须要求技能 ${STRUCTURE_SKILL}`);
    for (const s of req) {
      if (!ctx.skills[s.skill]) throw new ConfigError(f, r.key, `技能 ${s.skill} 不存在`);
      if (!isPosInt(s.level) || s.level > 5) throw new ConfigError(f, r.key, `技能 ${s.skill} 的等级必须是 1～5`);
    }
    if (!r.inputs || !Object.keys(r.inputs).length) throw new ConfigError(f, r.key, '材料不能为空');
    for (const [input, qty] of Object.entries(r.inputs)) if (!isPosInt(qty)) throw new ConfigError(f, r.key, `材料 ${input} 的数量必须是正整数`);
    const missing = Object.keys(r.inputs).filter((m) => !ctx.items[m]);
    if (missing.length) {
      skippedRecipes[r.key] = missing;
      continue;
    }
    for (const input of Object.keys(r.inputs)) {
      const c = ctx.items[input].category;
      if (c === 'blueprint' || c === 'crate' || c === 'structureKit') throw new ConfigError(f, r.key, `材料 ${input} 不能是 ${c}`);
    }
    const price = kitPriceOf(r, (m) => ctx.items[m].basePrice);
    const dev = Math.abs(price - t.price) / t.price;
    if (dev > MAX_PRICE_DEVIATION) {
      throw new ConfigError(f, r.key, `配方算出的基准价 ${price} 与 4.9 造价 ${t.price} 偏差 ${(dev * 100).toFixed(1)}%，超过 5%`);
    }
    ctx.recipes[r.key] = { ...r, requiredSkills: req };
    ctx.items[r.key].basePrice = price;
    t.price = price;
  }
  for (const key of Object.keys(kitRows)) {
    if (!seen.has(key)) throw new ConfigError(RECIPES_FILE, key, '缺少套件配方，先运行 npx tsx tools/src/genKitRecipes.ts');
  }

  // —— 套件蓝图原件：有配方的套件一种（价格 = 套件基准价 × 5）——
  const mult = KIT_BLUEPRINT_MULT;
  for (const key of Object.keys(kitRows).sort()) {
    if (!ctx.recipes[key]) continue;
    const bp = `${key}${BLUEPRINT_SUFFIX}`;
    if (ctx.items[bp]) throw new ConfigError(KITS_FILE, bp, '蓝图 key 与已有物品重复');
    ctx.items[bp] = { key: bp, category: 'blueprint', volume: BLUEPRINT_VOLUME, basePrice: ctx.items[key].basePrice * mult, stackable: false, icon: '蓝图原件', blueprintOf: key, npcTrade: 'none', tradable: true };
    ctx.itemFile[bp] = RECIPES_FILE;
    ctx.names[bp] ??= `${ctx.names[key]}蓝图`;
  }

  return { structureTypes, structure: k, skippedRecipes };
}

/** 读取、校验并组装建筑配置（configBuilder 调用）。 */
export function readStructureConfig(configDir: string, ctx: StructureBuildContext): StructureBuildResult {
  return buildStructureConfig(loadStructureConfigRaw(configDir), ctx);
}
