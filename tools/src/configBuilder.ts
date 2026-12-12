import { createHash } from 'node:crypto';
import { generatedIcon, generatedModel } from './assets/foundry/inventory';
import { readBoosters } from './config/boosters';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parse } from 'yaml';
import type {
  ConfigPack,
  EconomyConstants,
  Fitting,
  ItemCategory,
  ItemType,
  MilitaryConfig,
  ModuleType,
  NpcMarketEntry,
  NpcType,
  RecipeDef,
  ShipClassKey,
  ShipType,
  SiteTemplate,
  StationType,
} from '@xj/shared/config/types';
import { HARVEST_ONLY_FAMILIES, moduleSizeAllowed, weaponHardpoint } from '@xj/shared/formulas/fitting';
import { baseOreKey, depositKind } from '@xj/shared/resource/config';
import { buildResourceTemplates } from '@xj/shared/resource/templates';
import type { StarMap } from '@xj/shared/world/starMap';
import { computeMapVersion } from './mapgen/generate';
import { loadMapGenParams } from './mapgen/params';
import { validateStarMap } from './mapgen/validate';
import { deriveBasePrices, MAX_PRICE_DEVIATION } from './recipes';
import { applyM4Equipment } from './config/ships';
import { readSkillConfig } from './config/skills';
import { readStructureConfig } from './config/structures';
import { readM4Content } from './config/content';
import { readTerritoryContent } from './config/territory';
import { buildColonyConfig, fuelRodRecipe, loadColonyRaw } from './config/colony';
import { readNpcWorldConfig } from './config/npcWorld';
import { buildWarRecipes, readNationWarConfig, readWarRecipes } from './config/nationWar';
import { validateThreats } from './config/threat';
import { readAnomalyConfig } from './config/anomaly';
import { readWorldEventConfig } from './config/worldEvents';
import { readRaidConfig } from './config/raid';
import { readReactionConfig, readResourceCatalog } from './config/resources';
import { readRelicConfig } from './config/relic';
import { readWreckConfig } from './config/wreck';
import { readSecurityConfig } from './config/security';
import { readRealtimeConfig } from './config/realtime';
import { readCloneConfig, readInsuranceConfig } from './config/medical';
import { readFusionConfig } from './config/fusion';
import { readItemDescriptions } from './config/itemInfo';

/** 物品体积（《经济与产业设计》7.1）：小 / 中型模块 5 / 10 m³，通用模块规格没写，取 5 m³；打包舰船按舰级。 */
export const MODULE_VOLUME = { S: 5, M: 10, U: 5, L: 25, XL: 1_000, XXL: 10_000 } as const;
/** 打包舰船体积（7.1）：工业舰、采矿驳船 20,000 m³（M2 工程决定 6）。 */
export const PACKAGED_SHIP_VOLUME: Record<ShipClassKey, number> = {
  frigate: 2_500,
  destroyer: 5_000,
  cruiser: 10_000,
  industrial: 20_000,
  mining: 20_000,
  // M4 任务 4（7.1）：战巡 15,000、战列 50,000、运输舰 20,000；货舰、旗舰级不能打包，只能开走——体积取一个装不进任何货舱的值
  battlecruiser: 15_000,
  battleship: 50_000,
  transport: 20_000,
  freighter: 1_000_000,
  carrier: 1_300_000,
  dreadnought: 1_300_000,
  miningCapital: 1_300_000,
  supercarrier: 10_000_000,
  titan: 10_000_000,
  capsule: 500,
};
/** 蓝图原件体积（M2 工程决定 4）。 */
export const BLUEPRINT_VOLUME = 0.01;
/** 密封货箱的物品 key（任务 8 运输委托）。 */
export const COURIER_CRATE_KEY = 'courier_crate';
/** 蓝图原件 key = 产品 key + 此后缀。 */
export const BLUEPRINT_SUFFIX = '_bpo';

/**
 * 物品图标所在的 `素材/图标/` 子目录。与 `shared/src/config/pack.ts` 的 ITEM_ICON_DIR 保持一致
 * （那边会导入生成的 JSON，构建工具不能依赖它，测试里比对两份相同）。
 */
export const ITEM_ICON_DIR: Record<ItemCategory, string> = {
  ship: '舰船',
  module: '装备',
  ore: '物品',
  mineral: '物品',
  material: '物品',
  blueprint: '物品',
  crate: '物品',
  skillbook: '物品',
  implant: '物品',
  planetary: '物品',
  structureKit: '建筑', // 套件用建筑图标（素材/图标/建筑/<模型>_<势力中文名>.png）
};

export interface BuildOptions {
  /** 素材目录：给出时校验空间站、舰船模型，物品图标和矿种贴图存在 */
  assetDir?: string;
  /**
   * 忽略 config/recipe/generated.yaml（只给 `npm run gen:recipes` 用）：没有配方的产品暂以目标价作基准价，
   * 不做偏差校验。
   */
  ignoreGenerated?: boolean;
}

/** 配置校验错误：带出错的文件和 key，方便定位。 */
export class ConfigError extends Error {
  constructor(
    public readonly file: string,
    public readonly key: string,
    message: string,
  ) {
    super(`[${file}] ${key}: ${message}`);
  }
}

interface Row<T> {
  file: string;
  row: T;
}

/** YAML 里的舰船、模块：标准型产品写 targetPrice（目标价），没有配方的写 basePrice（M2 工程决定 5）。 */
type ShipRow = Omit<ShipType, 'basePrice'> & { basePrice?: number; targetPrice?: number };
type ModuleRow = Omit<ModuleType, 'basePrice'> & { basePrice?: number; targetPrice?: number };
/** config/itemType 下的原料行（矿石、矿物、可购材料）。 */
interface RawItemRow {
  key: string;
  category: ItemCategory;
  volume: number;
  basePrice: number;
  refine?: ItemType['refine'];
  /** 图标文件名，缺省 = 中文名 */
  icon?: string;
  /** 私有任务货物需要在货舱与机库之间保持同一编号。 */
  stackable?: boolean;
  /** 能否上市场和合同（任务货箱、部署套件为 false，M4 任务 12） */
  tradable?: boolean;
}

/** 读取一个表文件夹下所有 .yaml，每个文件是一个数组。 */
function readTable<T>(configDir: string, table: string, skip: (file: string) => boolean = () => false): Row<T>[] {
  const dir = join(configDir, table);
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.yaml'));
  } catch {
    return [];
  }
  const rows: Row<T>[] = [];
  for (const f of files.sort()) {
    const path = join(dir, f);
    if (!statSync(path).isFile() || skip(f)) continue;
    const data = parse(readFileSync(path, 'utf8')) as T[] | null;
    if (!data) continue;
    if (!Array.isArray(data)) throw new ConfigError(`${table}/${f}`, '-', '文件内容必须是数组');
    for (const row of data) rows.push({ file: `${table}/${f}`, row });
  }
  return rows;
}

function index<T extends { key: string }>(rows: Row<T>[]): Record<string, T> {
  const out: Record<string, T> = {};
  for (const { file, row } of rows) {
    if (!row.key) throw new ConfigError(file, '-', '缺少 key');
    if (out[row.key]) throw new ConfigError(file, row.key, 'key 重复');
    out[row.key] = row;
  }
  return out;
}

function fileOf<T extends { key: string }>(rows: Row<T>[], key: string): string {
  return rows.find((r) => r.row.key === key)?.file ?? '?';
}

const isPosNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
const isPosInt = (v: unknown): v is number => Number.isInteger(v) && (v as number) > 0;

/**
 * 模块装备图标名：按中文名，分尺寸的名字把尺寸前缀挪到后面（“小型速射炮” → `速射炮_小型`，《技术方案》3.10）。
 */
export function moduleIconName(name: string): string {
  const sized = /^(小型|中型|大型|轻型|标准|重型|旗舰)(.+)$/.exec(name);
  return sized ? `${sized[2]}_${sized[1]}` : name;
}

/** 读取舰船、模块的目标基准价（targetPrice）：产品 key → 目标价。 */
export function readTargets(configDir: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const { row } of [...readTable<ShipRow>(configDir, 'shipType'), ...readTable<ModuleRow>(configDir, 'moduleType')]) {
    if (row.targetPrice !== undefined) out[row.key] = row.targetPrice;
  }
  return out;
}

/** 经济常数的字段清单（与 EconomyConstants 一一对应；类型保证不漏不多）。 */
const ECONOMY_KEYS: { [G in keyof EconomyConstants]: Record<keyof EconomyConstants[G], true> } = {
  market: {
    salesTaxBase: true,
    salesTaxPerLevel: true,
    salesTaxMin: true,
    brokerFeeBase: true,
    brokerFeePerLevel: true,
    brokerFeeMinRate: true,
    brokerFeeMinCoins: true,
    relistFeeRate: true,
    relistFeeMinCoins: true,
    modifyCooldownS: true,
    orderDurationsDays: true,
    orderLimitBase: true,
    orderLimitPerLevel: true,
  },
  industry: { facilityFeeRate: true, timeSkillPerLevel: true, teStep: true, linesBase: true, remoteJumpsByLevel: true, maxRuns: true },
  refine: { stationYield: true, skillPerLevel: true, feeRate: true },
  contract: { publicFeeBase: true, publicFeeRate: true, privateFee: true, durationsDays: true, limitBase: true, limitPerLevel: true, courierDeadlineDays: true },
  npcFreight: { maxVolume: true, feePerVolumeHop: true, cargoValueRate: true, transitSecondsPerHop: true },
  piracy: { lowChance: true, nullChance: true, minActivity: true, maxActivity: true, largeValue: true, largeMultiplier: true,
    veryLargeValue: true, veryLargeMultiplier: true, blockadeMultiplier: true, ambushSeconds: true },
  auction: { minIncrement: true, extendWindowS: true, extendS: true, downtimeGraceS: true },
  bounty: { minAmount: true, feeRate: true, payoutRate: true, damageWindowS: true },
  npc: { sellTiers: true, buyTiers: true, tierShares: true, replenishS: true, materialSellMult: true, blueprintMult: true },
  repair: { rate: true, armorWeight: true, structureWeight: true, minCoins: true },
};

/** 只含数字的值（数字、数字数组、嵌套对象）。 */
function isNumericTree(v: unknown): boolean {
  if (typeof v === 'number') return Number.isFinite(v);
  if (Array.isArray(v)) return v.length > 0 && v.every(isNumericTree);
  if (v && typeof v === 'object') return Object.values(v).length > 0 && Object.values(v).every(isNumericTree);
  return false;
}

/** 读取并校验 config/military/constants.yaml（M3 军队配置）。 */
function readMilitary(configDir: string, ships: Record<string, ShipType>): MilitaryConfig {
  const file = 'military/constants.yaml';
  const path = join(configDir, file);
  if (!existsSync(path)) throw new ConfigError(file, '-', '找不到军队配置文件');
  const m = (parse(readFileSync(path, 'utf8')) ?? {}) as MilitaryConfig;
  const pos = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v > 0;
  if (!m.limits || !pos(m.limits.ships) || !pos(m.limits.strength)) throw new ConfigError(file, 'limits', '规模上限必须是正数');
  if (!pos(m.rentPerStrength)) throw new ConfigError(file, 'rentPerStrength', '每兵力点日租必须是正数');
  if (!pos(m.wagePerLevel)) throw new ConfigError(file, 'wagePerLevel', '日薪必须是正数');
  if (!Array.isArray(m.hireable) || m.hireable.length === 0) throw new ConfigError(file, 'hireable', '至少要有一种可雇佣舰型');
  for (const k of m.hireable) if (!ships[k]) throw new ConfigError(file, `hireable.${k}`, '引用的舰船不存在');
  if (!Array.isArray(m.xpToLevel) || m.xpToLevel.length !== 9) throw new ConfigError(file, 'xpToLevel', '要有 9 个数（升 2～10 级）');
  for (let i = 1; i < 9; i++) if (!(m.xpToLevel[i] > m.xpToLevel[i - 1])) throw new ConfigError(file, 'xpToLevel', '必须递增');
  for (const [k, t] of Object.entries(m.traits ?? {})) {
    if (!t.name || !Array.isArray(t.modifiers) || t.modifiers.length === 0) throw new ConfigError(file, `traits.${k}`, '缺少名称或修正器');
    if (!['attack', 'defense', 'mobility', 'logistics'].includes(t.lean)) throw new ConfigError(file, `traits.${k}.lean`, '倾向项必须是 attack / defense / mobility / logistics');
    for (const md of t.modifiers) if (!md.stat || (md.op !== 'add' && md.op !== 'mul') || typeof md.value !== 'number') throw new ConfigError(file, `traits.${k}`, '修正器格式错误');
  }
  if (!pos(m.poolPerStation)) throw new ConfigError(file, 'poolPerStation', '必须是正整数');
  for (const f of ['xuanqiong', 'yaoguang', 'nomos', 'oseria']) {
    const n = m.commanderNames?.[f];
    if (!n || !n.family?.length || !n.given?.length) throw new ConfigError(file, `commanderNames.${f}`, '缺少姓或名');
  }
  for (const k of ['volley', 'shieldPool', 'ewSuppress', 'emergencyWarp']) {
    if (!pos(m.tacticCooldown?.[k])) throw new ConfigError(file, `tacticCooldown.${k}`, '缺少冷却时间');
  }
  return m;
}

/** 读取并校验 config/economy/constants.yaml。 */
function readEconomy(configDir: string): EconomyConstants {
  const file = 'economy/constants.yaml';
  const path = join(configDir, file);
  if (!existsSync(path)) throw new ConfigError(file, '-', '找不到经济常数文件');
  const data = (parse(readFileSync(path, 'utf8')) ?? {}) as Record<string, Record<string, unknown>>;
  for (const g of Object.keys(data)) {
    if (!(g in ECONOMY_KEYS)) throw new ConfigError(file, g, '未知的分组');
  }
  for (const [g, fields] of Object.entries(ECONOMY_KEYS) as [string, Record<string, true>][]) {
    const group = data[g];
    if (!group || typeof group !== 'object') throw new ConfigError(file, g, '缺少分组');
    for (const k of Object.keys(group)) if (!(k in fields)) throw new ConfigError(file, `${g}.${k}`, '未知的字段');
    for (const k of Object.keys(fields)) {
      if (!(k in group)) throw new ConfigError(file, `${g}.${k}`, '缺少字段');
      if (!isNumericTree(group[k])) throw new ConfigError(file, `${g}.${k}`, '必须是数字、数字数组或数字对象');
    }
  }
  const k = data as unknown as EconomyConstants;
  const freight = k.npcFreight;
  if (!(freight.maxVolume > 0 && freight.feePerVolumeHop >= 0 && freight.cargoValueRate >= 0 && freight.transitSecondsPerHop > 0)) {
    throw new ConfigError(file, 'npcFreight', '货运费用、容量或时间参数无效');
  }
  const n = k.npc;
  if (n.sellTiers.length !== n.tierShares.length || n.buyTiers.length !== n.tierShares.length) {
    throw new ConfigError(file, 'npc', 'sellTiers、buyTiers 与 tierShares 档数必须相同');
  }
  if (Math.abs(n.tierShares.reduce((s, x) => s + x, 0) - 1) > 1e-9) throw new ConfigError(file, 'npc.tierShares', '各档比例之和必须为 1');
  return k;
}

/** 读取并校验配置目录，生成配置数据包（《数据与协议规格》3.1）。 */
export function buildConfigPack(configDir: string, opts: BuildOptions = {}): ConfigPack {
  return buildConfigAndMap(configDir, opts).pack;
}

/**
 * 读取星图 config/starMap/universe.json，跑 6.3 校验（工程决定 4、5）。
 * 版本按内容重新计算（手工改过 universe.json 也会得到新版本）。
 */
export function buildStarMap(configDir: string): StarMap {
  const dir = join(configDir, 'starMap');
  const file = join(dir, 'universe.json');
  if (!existsSync(file)) throw new ConfigError('starMap/universe.json', '-', '找不到星图，先运行 npm run gen:map');
  const map = JSON.parse(readFileSync(file, 'utf8')) as StarMap;
  const errors = validateStarMap(map, loadMapGenParams(dir));
  if (errors.length) {
    const more = errors.length > 10 ? `……共 ${errors.length} 项` : '';
    throw new ConfigError('starMap/universe.json', '6.3 校验', errors.slice(0, 10).join('；') + more);
  }
  map.version = computeMapVersion(map);
  return map;
}

/** 配置数据包 + 星图数据包（星图单独输出，版本并入配置版本哈希）。 */
export function buildConfigAndMap(configDir: string, opts: BuildOptions = {}): { pack: ConfigPack; starMap: StarMap } {
  const shipRows = readTable<ShipRow>(configDir, 'shipType');
  const moduleRows = readTable<ModuleRow>(configDir, 'moduleType');
  const fittingRows = readTable<Fitting>(configDir, 'fitting');
  const npcRows = readTable<NpcType>(configDir, 'npcType');
  const siteRows = readTable<SiteTemplate>(configDir, 'siteTemplate');
  const stationRows = readTable<StationType>(configDir, 'stationType');
  // structureKits.yaml 是建筑套件（M5 任务 4，tools/src/config/structures.ts 读取），不是原料
  const itemRows = readTable<RawItemRow>(configDir, 'itemType', (f) => f === 'structureKits.yaml');
  const recipeRows = readTable<RecipeDef>(configDir, 'recipe', (f) => !!opts.ignoreGenerated && f === 'generated.yaml');
  const npcMarketRows = readTable<NpcMarketEntry>(configDir, 'npcMarket');
  const names = (parse(readFileSync(join(configDir, 'names.zh.yaml'), 'utf8')) ?? {}) as Record<string, string>;
  // config/names/*.yaml：分文件的中文名（M4 任务 4 起；与 names.zh.yaml 合并，key 不能重复）
  const namesDir = join(configDir, 'names');
  if (existsSync(namesDir)) {
    for (const f of readdirSync(namesDir).filter((x) => x.endsWith('.yaml')).sort()) {
      const extra = (parse(readFileSync(join(namesDir, f), 'utf8')) ?? {}) as Record<string, string>;
      for (const [k, v] of Object.entries(extra)) {
        if (names[k] !== undefined) throw new ConfigError(`names/${f}`, k, '中文名 key 重复');
        names[k] = v;
      }
    }
  }

  const shipTable = index(shipRows);
  const moduleTable = index(moduleRows);
  const fittings = index(fittingRows);
  const npcs = index(npcRows);
  const sites = index(siteRows);
  const stations = index(stationRows);
  const economy = readEconomy(configDir);

  // 舰船、模块：targetPrice 与 basePrice 二选一；目标价单独记下，数据包里只留 basePrice
  const targets: Record<string, number> = {};
  const productFile: Record<string, string> = {};
  const ships: Record<string, ShipType> = {};
  const modules: Record<string, ModuleType> = {};
  const splitPrice = <R extends ShipRow | ModuleRow>(file: string, row: R): Omit<R, 'targetPrice' | 'basePrice'> & { basePrice: number } => {
    const { targetPrice, basePrice, ...rest } = row;
    if ((targetPrice === undefined) === (basePrice === undefined)) {
      throw new ConfigError(file, row.key, 'targetPrice（有配方的产品）和 basePrice（无配方）必须且只能写一个');
    }
    const price = targetPrice ?? basePrice!;
    if (!isPosNum(price)) throw new ConfigError(file, row.key, '价格必须是正数');
    productFile[row.key] = file;
    if (targetPrice !== undefined) targets[row.key] = targetPrice;
    // 有目标价的产品先以目标价占位，配方算出基准价后覆盖
    return { ...rest, basePrice: price };
  };
  for (const s of Object.values(shipTable)) ships[s.key] = splitPrice(fileOf(shipRows, s.key), s) as ShipType;
  for (const m of Object.values(moduleTable)) modules[m.key] = splitPrice(fileOf(moduleRows, m.key), m) as ModuleType;
  for (const k of Object.keys(ships)) {
    if (modules[k]) throw new ConfigError(productFile[k], k, '舰船和模块 key 重复');
  }

  // 模块自身校验
  for (const m of Object.values(modules)) {
    const file = productFile[m.key];
    if (m.family === 'miner') {
      if (!m.harvest || !isPosNum(m.harvest.m3) || !isPosNum(m.harvest.range)) throw new ConfigError(file, m.key, '采集器必须有 harvest { m3, range }');
      if (m.slotType !== 'weapon') throw new ConfigError(file, m.key, '采集器必须装在武器槽');
    }
  }

  // 舰体有总武器槽和两类独立安装位。保留所有现有正式装配所需的安装位。
  const hardpointMinimum = new Map<string, { turret: number; missile: number }>();
  for (const fit of Object.values(fittings)) {
    const used = { turret: 0, missile: 0 };
    for (const key of fit.modules) {
      const family = modules[key] && weaponHardpoint(modules[key]);
      if (family) used[family]++;
    }
    const previous = hardpointMinimum.get(fit.shipType);
    hardpointMinimum.set(fit.shipType, {
      turret: Math.max(previous?.turret ?? 0, used.turret),
      missile: Math.max(previous?.missile ?? 0, used.missile),
    });
  }
  for (const ship of Object.values(ships)) {
    const weaponSlots = ship.slots.weapon;
    const minimum = hardpointMinimum.get(ship.key) ?? { turret: 0, missile: 0 };
    const versatile = !ship.harvestOnly && !ship.roles?.includes('hauler');
    const alternate = versatile ? Math.ceil(weaponSlots * (ship.route ? 1 / 3 : 2 / 3)) : 0;
    ship.hardpoints ??= { turret: Math.max(alternate, minimum.turret), missile: Math.max(alternate, minimum.missile) };
    for (const family of ['turret', 'missile'] as const) {
      const limit = ship.hardpoints[family];
      if (!Number.isInteger(limit) || limit < minimum[family] || limit > weaponSlots) {
        throw new ConfigError(productFile[ship.key], ship.key, `${family} 安装位须为 ${minimum[family]}～${weaponSlots} 的整数`);
      }
    }
  }

  // 引用校验
  for (const fit of Object.values(fittings)) {
    const file = fileOf(fittingRows, fit.key);
    const ship = ships[fit.shipType];
    if (!ship) throw new ConfigError(file, fit.key, `引用了不存在的 shipType “${fit.shipType}”`);
    const count: Record<'weapon' | 'active' | 'passive', number> = { weapon: 0, active: 0, passive: 0 };
    let propulsion = 0;
    let cpu = 0;
    let power = 0;
    for (const m of fit.modules) {
      const mod = modules[m];
      if (!mod) throw new ConfigError(file, fit.key, `引用了不存在的 moduleType “${m}”`);
      // 改装件写在 rigs、舱位物品写在 bays（M4 任务 4，tools/src/config/ships.ts 校验）
      if (mod.slotType === 'rig' || mod.slotType === 'bay') throw new ConfigError(file, fit.key, `${m} 不能写在 modules 里（改装件写 rigs，舱位物品写 bays）`);
      count[mod.slotType]++;
      // 通用尺寸（U）任何舰级都能装（M2 工程决定 6）；M4 舰体可额外允许尺寸（moduleSizes）
      if (!moduleSizeAllowed(ship, mod)) {
        throw new ConfigError(file, fit.key, `模块 ${m} 的尺寸 ${mod.size} 不适合 ${ship.class}`);
      }
      if (ship.harvestOnly && mod.slotType === 'weapon' && !HARVEST_ONLY_FAMILIES.includes(mod.family)) {
        throw new ConfigError(file, fit.key, `采集船 ${ship.key} 的武器槽只能装采集器，不能装 ${m}`);
      }
      if (mod.limitGroup === 'propulsion' && ++propulsion > 1) throw new ConfigError(file, fit.key, '推进器限装 1 个');
      cpu += mod.cpu;
      power += mod.power;
    }
    for (const slot of ['weapon', 'active', 'passive'] as const) {
      if (count[slot] > ship.slots[slot]) {
        throw new ConfigError(file, fit.key, `${slot} 槽装了 ${count[slot]} 个，舰船只有 ${ship.slots[slot]} 个`);
      }
    }
    if (cpu > ship.attributes.cpu) throw new ConfigError(file, fit.key, `CPU ${cpu} 超过上限 ${ship.attributes.cpu}`);
    if (power > ship.attributes.power) throw new ConfigError(file, fit.key, `能源 ${power} 超过上限 ${ship.attributes.power}`);
  }
  // 模型文件校验
  if (opts.assetDir) {
    for (const st of Object.values(stations)) {
      if (!generatedModel('场景物体', st.model) && !existsSync(join(opts.assetDir, '场景物体', `${st.model}.glb`))) {
        throw new ConfigError(fileOf(stationRows, st.key), st.key, `找不到模型 场景物体/${st.model}.glb`);
      }
    }
    for (const s of Object.values(ships)) {
      for (const model of new Set([s.model, ...Object.values(s.skins ?? {})])) {
        if (!generatedModel('舰船', model) && !existsSync(join(opts.assetDir, '舰船', `${model}.glb`))) {
          throw new ConfigError(productFile[s.key], s.key, `找不到模型 舰船/${model}.glb`);
        }
      }
    }
  }

  // —— 物品类型 ——
  const items: Record<string, ItemType> = {};
  const itemFile: Record<string, string> = {};
  // ① 原料（矿石、矿物、可购材料）：基准价手配
  const rawItems = index(itemRows);
  for (const r of Object.values(rawItems)) {
    const file = fileOf(itemRows, r.key);
    if (ships[r.key] || modules[r.key]) throw new ConfigError(file, r.key, '与舰船或模块 key 重复');
    // planetary：行星原料与产品（M5 任务 3，config/itemType/planetary.yaml；等级由 tools/src/config/colony.ts 写入）
    if (!['ore', 'mineral', 'material', 'planetary'].includes(r.category)) throw new ConfigError(file, r.key, `itemType 只能是 ore / mineral / material / planetary，不能是 ${r.category}`);
    if (!isPosNum(r.volume)) throw new ConfigError(file, r.key, '体积必须是正数');
    if (!isPosNum(r.basePrice)) throw new ConfigError(file, r.key, '基准价必须是正数');
    if (r.stackable !== undefined && typeof r.stackable !== 'boolean') throw new ConfigError(file, r.key, 'stackable 必须是布尔值');
    if (r.category === 'ore' && !r.refine) throw new ConfigError(file, r.key, '矿石必须有精炼表 refine');
    if (r.category !== 'ore' && r.refine && (r.category !== 'material' || r.refine.fixedRatio !== true)) {
      throw new ConfigError(file, r.key, '精炼只接受矿石或规定固定转换比例的材料');
    }
    items[r.key] = {
      key: r.key,
      category: r.category,
      volume: r.volume,
      basePrice: r.basePrice,
      stackable: r.stackable ?? true,
      icon: r.icon ?? names[r.key] ?? r.key,
      ...(r.refine ? { refine: r.refine } : {}),
      npcTrade: 'none',
      tradable: r.tradable ?? true,
    };
    itemFile[r.key] = file;
  }
  for (const r of Object.values(rawItems)) {
    if (!r.refine) continue;
    const file = itemFile[r.key];
    if (!isPosInt(r.refine.batch)) throw new ConfigError(file, r.key, '精炼批量必须是正整数');
    if (!r.refine.outputs || !Object.keys(r.refine.outputs).length) throw new ConfigError(file, r.key, '精炼产出不能为空');
    for (const [out, qty] of Object.entries(r.refine.outputs)) {
      if (items[out]?.category !== 'mineral') throw new ConfigError(file, r.key, `精炼产出 “${out}” 不是矿物`);
      if (!isPosInt(qty)) throw new ConfigError(file, r.key, `精炼产出 ${out} 的数量必须是正整数`);
    }
  }
  // ② 舰船、模块（基准价稍后由配方覆盖）
  for (const s of Object.values(ships)) {
    items[s.key] = { key: s.key, category: 'ship', volume: PACKAGED_SHIP_VOLUME[s.class], basePrice: s.basePrice, stackable: true, icon: s.model, npcTrade: 'none', tradable: !s.bound };
    itemFile[s.key] = productFile[s.key];
  }
  for (const m of Object.values(modules)) {
    items[m.key] = { key: m.key, category: 'module', volume: MODULE_VOLUME[m.size], basePrice: m.basePrice, stackable: true, icon: moduleIconName(names[m.key] ?? m.key), npcTrade: 'none', tradable: true };
    itemFile[m.key] = productFile[m.key];
  }
  const resources = readResourceCatalog(configDir, { items, names }, opts.assetDir);
  const resourceCatalog = resources.catalog;
  for (const key of Object.keys(resources.items)) itemFile[key] = 'resource/catalog.yaml';
  Object.assign(items, resources.items);
  Object.assign(names, resources.names);

  // —— 配方：generated.yaml 先读，fixed.yaml 同 key 覆盖（工程决定 5）——
  const recipes: Record<string, RecipeDef> = {};
  const recipeFile: Record<string, string> = {};
  const seen = new Set<string>();
  const ordered = [...recipeRows].sort((a, b) => Number(basename(a.file) === 'fixed.yaml') - Number(basename(b.file) === 'fixed.yaml'));
  for (const { file, row } of ordered) {
    if (!row.key) throw new ConfigError(file, '-', '缺少 key');
    const id = `${file}#${row.key}`;
    if (seen.has(id)) throw new ConfigError(file, row.key, 'key 重复');
    seen.add(id);
    recipes[row.key] = row;
    recipeFile[row.key] = file;
  }
  for (const r of Object.values(recipes)) {
    const file = recipeFile[r.key];
    if (r.product !== r.key) throw new ConfigError(file, r.key, `配方 key 必须与产品 key 相同（product = ${r.product}）`);
    if (!ships[r.product] && !modules[r.product]) throw new ConfigError(file, r.key, `产品 “${r.product}” 不是舰船或模块`);
    if (targets[r.product] === undefined) throw new ConfigError(file, r.key, `产品 ${r.product} 没有 targetPrice，不能有配方`);
    if (!isPosInt(r.outputQuantity)) throw new ConfigError(file, r.key, '每批产量必须是正整数');
    if (!isPosNum(r.timeS)) throw new ConfigError(file, r.key, '生产时间必须是正数');
    if (!r.inputs || !Object.keys(r.inputs).length) throw new ConfigError(file, r.key, '材料不能为空');
    for (const [input, qty] of Object.entries(r.inputs)) {
      const it = items[input];
      if (!it) throw new ConfigError(file, r.key, `材料引用了不存在的物品 “${input}”`);
      if (!isPosInt(qty)) throw new ConfigError(file, r.key, `材料 ${input} 的数量必须是正整数`);
    }
  }
  // 有目标价的产品必须有配方（gen:recipes 时例外）
  if (!opts.ignoreGenerated) {
    for (const k of Object.keys(targets)) {
      if (!recipes[k]) throw new ConfigError(productFile[k], k, '有 targetPrice 但没有配方，先运行 npm run gen:recipes');
    }
  }

  // —— 基准价：按配方拓扑推导，与目标价偏差 > 5% 构建失败（《数据与协议规格》3.1）——
  let prices: Record<string, number>;
  try {
    prices = deriveBasePrices({ items, recipes });
  } catch (e) {
    throw new ConfigError('recipe', '-', (e as Error).message);
  }
  for (const k of Object.keys(recipes)) {
    const price = prices[k];
    const target = targets[k];
    const dev = Math.abs(price - target) / target;
    if (dev > MAX_PRICE_DEVIATION) {
      throw new ConfigError(recipeFile[k], k, `配方算出的基准价 ${price} 与目标价 ${target} 偏差 ${(dev * 100).toFixed(1)}%，超过 5%`);
    }
    items[k].basePrice = price;
    if (ships[k]) ships[k].basePrice = price;
    else modules[k].basePrice = price;
  }

  // ③ 蓝图原件：每个可制造产品（写了 targetPrice，正常构建时必有配方）一种（工程决定 4；售价倍数见 4.2）
  for (const p of Object.keys(targets).sort()) {
    const key = `${p}${BLUEPRINT_SUFFIX}`;
    if (items[key]) throw new ConfigError(productFile[p], key, '蓝图 key 与已有物品重复');
    const mult = ships[p] ? economy.npc.blueprintMult.ship : economy.npc.blueprintMult.module;
    items[key] = { key, category: 'blueprint', volume: BLUEPRINT_VOLUME, basePrice: items[p].basePrice * mult, stackable: false, icon: '蓝图原件', blueprintOf: p, npcTrade: 'none', tradable: true };
    itemFile[key] = recipeFile[p] ?? productFile[p];
    names[key] ??= `${names[p] ?? p}蓝图`;
  }
  // ④ 密封货箱：体积随货物变化（由合同模块按货物总体积计算），不可堆叠、不可交易
  if (items[COURIER_CRATE_KEY]) throw new ConfigError('itemType', COURIER_CRATE_KEY, '与派生的密封货箱 key 重复');
  items[COURIER_CRATE_KEY] = { key: COURIER_CRATE_KEY, category: 'crate', volume: 0, basePrice: 0, stackable: false, icon: names[COURIER_CRATE_KEY] ?? '密封货箱', npcTrade: 'none', tradable: false };
  itemFile[COURIER_CRATE_KEY] = 'names.zh.yaml';
  // ⑤ 技能、技能书（每个技能一本，作为物品追加）、训练点常数（M4 任务 2，tools/src/config/skills.ts）
  const { skills, skillBooks, training } = readSkillConfig(configDir, { ships, items, itemFile, names });
  // ⑥ 舰船与装备补齐的 M4 字段、标准装配的改装件和舱位、专属物品、植入体（M4 任务 4，tools/src/config/ships.ts）
  applyM4Equipment(configDir, { ships, modules, fittings, items, itemFile, productFile, fittingFile: (k) => fileOf(fittingRows, k), names, skills });
  const fusion = opts.ignoreGenerated ? undefined : readFusionConfig(configDir, { ships, modules, fittings, items, itemFile, recipes, names, economy });
  // ⑦ 建筑类型与常数、建筑套件、套件配方和套件蓝图（M5 任务 4，tools/src/config/structures.ts）
  const { structureTypes, structure } = readStructureConfig(configDir, { items, itemFile, recipes, names, skills, assetDir: opts.assetDir });
  // ⑧ 战争物品（占领装置、标准弹药箱）的配方和配方蓝图（M6 任务 2，tools/src/config/nationWar.ts；NPC 商人表引用蓝图，所以放在它前面）
  readWarRecipes(configDir, { items, itemFile, recipes, names, skills, economy });
  const chemistry = readReactionConfig(configDir, { items, names, skills }, opts.assetDir);
  const reactions = chemistry.reactions;
  for (const key of Object.keys(chemistry.items)) itemFile[key] = 'resource/reactions.yaml';
  Object.assign(items, chemistry.items);
  Object.assign(names, chemistry.names);
  const colonyRaw = loadColonyRaw(configDir);
  buildWarRecipes([fuelRodRecipe(colonyRaw.fuelRod, items)], { items, itemFile, recipes, names, skills, economy }, 'colony/fuelRod.yaml');
  validateThreats({ npcs, fittings, ships, modules, items, economy }, (key) => fileOf(npcRows, key), opts.assetDir);
  const anomaly = readAnomalyConfig(configDir, { npcs, sites, training }, (key) => fileOf(siteRows, key));
  const worldEvent = readWorldEventConfig(configDir, { npcs, items }, opts.assetDir);
  const raid = readRaidConfig(configDir, { npcs, items, ships });
  const wreck = readWreckConfig(configDir, { items }, opts.assetDir);
  const security = readSecurityConfig(configDir);
  const realtime = readRealtimeConfig(configDir);
  const insurance = readInsuranceConfig(configDir);
  const clones = readCloneConfig(configDir, { ships });

  // —— NPC 商人表（工程决定 15）：经营方向由类别决定（矿石只收购，其余可买可卖；蓝图只挂卖档由任务 7 处理）——
  const npcMarket: Record<string, NpcMarketEntry> = {};
  for (const { file, row } of npcMarketRows) {
    const it = items[row.typeKey];
    if (!row.typeKey) throw new ConfigError(file, '-', '缺少 typeKey');
    if (npcMarket[row.typeKey]) throw new ConfigError(file, row.typeKey, 'typeKey 重复');
    if (!it) throw new ConfigError(file, row.typeKey, '引用了不存在的物品');
    if (!it.tradable) throw new ConfigError(file, row.typeKey, '不可交易的物品不能由 NPC 经营');
    if (!isPosInt(row.quantity)) throw new ConfigError(file, row.typeKey, '目标挂单量 quantity 必须是正整数');
    if (!isPosNum(row.rho) || row.rho > 1) throw new ConfigError(file, row.typeKey, '回补比例 rho 必须在 (0, 1]');
    if (row.hubs !== undefined && row.hubs !== 'all' && row.hubs !== 'core') throw new ConfigError(file, row.typeKey, `hubs 只能是 all / core，不能是 ${row.hubs}`);
    if (row.buyOnly !== undefined && typeof row.buyOnly !== 'boolean') throw new ConfigError(file, row.typeKey, 'buyOnly 必须是布尔值');
    npcMarket[row.typeKey] = { typeKey: row.typeKey, quantity: row.quantity, rho: row.rho, ...(row.hubs === 'core' ? { hubs: 'core' as const } : {}), ...(row.buyOnly ? { buyOnly: true } : {}) };
    it.npcTrade = it.category === 'ore' || row.buyOnly ? 'buyOnly' : 'buySell';
  }

  // 显示名校验：每个 key 都要有中文名
  const allKeys = [ships, modules, fittings, npcs, sites, stations, items].flatMap((t) => Object.keys(t));
  for (const k of allKeys) {
    if (!names[k]) throw new ConfigError('names.zh.yaml', k, '缺少中文名称');
  }
  // 图标和矿种贴图校验
  if (opts.assetDir) {
    for (const it of Object.values(items)) {
      const rel = `图标/${ITEM_ICON_DIR[it.category]}/${it.icon}.png`;
      if (!generatedIcon(ITEM_ICON_DIR[it.category], it.icon) && !existsSync(join(opts.assetDir, rel))) {
        throw new ConfigError(itemFile[it.key] ?? '?', it.key, `找不到图标 ${rel}`);
      }
    }
    for (const it of Object.values(items)) {
      if (it.category !== 'ore' || depositKind(resourceCatalog, it.key) === 'ice') continue;
      const rel = `贴图/矿种_${names[baseOreKey(resourceCatalog, it.key)]}.png`;
      if (!existsSync(join(opts.assetDir, rel))) throw new ConfigError(itemFile[it.key], it.key, `找不到矿种贴图 ${rel}`);
    }
  }

  // 星图：校验并引用空间站类型
  const starMap = buildStarMap(configDir);
  for (const st of Object.values(starMap.stations)) {
    if (!stations[st.stationType]) {
      throw new ConfigError('starMap/universe.json', String(st.id), `空间站引用了不存在的 stationType “${st.stationType}”`);
    }
  }
  if (opts.assetDir) {
    const tex = (name: string): boolean => existsSync(join(opts.assetDir!, '贴图', `${name}.png`));
    for (const sys of Object.values(starMap.systems)) {
      if (!tex(sys.skybox)) throw new ConfigError('starMap/universe.json', String(sys.id), `找不到贴图 贴图/${sys.skybox}.png`);
    }
    for (const p of Object.values(starMap.planets)) {
      if (!tex(p.visual)) throw new ConfigError('starMap/universe.json', String(p.id), `找不到贴图 贴图/${p.visual}.png`);
    }
  }
  const mapVersion = starMap.version;
  const military = readMilitary(configDir, ships);
  // M4 配置由任务 2（技能、技能书、训练点常数）和任务 3（任务、代理人、商店、势力常数、故事线、探索、军团）换成真实读取和校验
  // 任务、代理人、势力常数、商店、故事线、教程链、探索、信号、军团（M4 任务 3，tools/src/config/content.ts）
  const { missionTemplates, missionConstants, agentRules, factionShop, faction, storylines, explorationSites, signals, corp, tutorial, npcMessages } = readM4Content(configDir, {
    items,
    ships,
    npcs,
    skills,
    skillBooks,
    starMap,
  });
  Object.assign(explorationSites, buildResourceTemplates(explorationSites));
  // M5 配置由任务 2（领地、开发、防御、贵族）、任务 3（行星配方、殖民地）、任务 4（建筑类型与常数）换成真实读取和校验
  const { territory, planetDev, defenseDev, nobles } = readTerritoryContent(configDir, { items, skills, starMap });
  // 行星加工配方、殖民地常数，给行星产品写 planetaryTier（M5 任务 3，tools/src/config/colony.ts）
  const { planetaryRecipes, colony } = buildColonyConfig(colonyRaw, { items, npcMarket, skills });
  // M6 配置由任务 2（玩家势力、战争、攻占、补给、指挥官命运、通知，M6a）、任务 3（NPC 军队、战略 AI、经济大类，M6b）换成真实读取和校验
  // 玩家势力、战争、攻占、补给、指挥官命运、通知（M6 任务 2，tools/src/config/nationWar.ts）
  const { nation, war, siege, supply, commanderFate, notify } = readNationWarConfig(configDir, { items, ships, recipes, npcMarket, structureTypes, structure, defenseDev, planetDev, explorationSites });
  // NPC 军队、战略 AI、NPC 经济大类（M6 任务 3，tools/src/config/npcWorld.ts）
  const { npcArmy, strategyAi, npcEconomy } = readNpcWorldConfig(configDir, { ships, modules, items });
  const relic = opts.ignoreGenerated ? undefined : readRelicConfig(configDir, { ships, modules, items, recipes, skills });
  const itemDescriptions = readItemDescriptions(configDir, items);
  const body = {
    boosters: readBoosters(configDir),
    ships,
    modules,
    fittings,
    npcs,
    sites,
    anomaly,
    worldEvent,
    raid,
    resourceCatalog,
    reactions,
    ...(relic ? { relic } : {}),
    wreck,
    security,
    realtime,
    insurance,
    clones,
    items,
    stations,
    names,
    mapVersion,
    recipes,
    economy,
    npcMarket,
    military,
    skills,
    skillBooks,
    training,
    missionTemplates,
    missionConstants,
    agentRules,
    factionShop,
    faction,
    storylines,
    explorationSites,
    signals,
    corp,
    tutorial,
    npcMessages,
    territory,
    planetDev,
    defenseDev,
    nobles,
    planetaryRecipes,
    colony,
    structureTypes,
    structure,
    nation,
    war,
    ...(fusion ? { fusion } : {}),
    siege,
    supply,
    commanderFate,
    notify,
    npcArmy,
    strategyAi,
    npcEconomy,
    ...(itemDescriptions ? { itemDescriptions } : {}),
  };
  const version = createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 8);
  return { pack: { version, ...body }, starMap };
}
