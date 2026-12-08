import type { ConfigPack, FactionKey, ModuleFamily, ModuleSize, ModuleType, RecipeDef, ShipClassKey, ShipType } from '@xj/shared/config/types';

/**
 * 配方生成与基准价推导（《技能与配方全表》2.1、2.2；《经济与产业设计》第 0 章、1.9、4.1、4.7；M2 工程决定 5、6；M4 任务 4）。
 * 生成结果写入 config/recipe/generated.yaml 后即为权威数据，此处只在 `npm run gen:recipes` 时运行。
 */

/** 工序溢价：制成品基准价 = 输入基准价之和 × 1.10（取整）。 */
export const PROCESS_PREMIUM = 1.1;
/** 生成后基准价与目标价的允许偏差（2.1 步骤 4；《数据与协议规格》3.1）。 */
export const MAX_PRICE_DEVIATION = 0.05;

/** 配比类别（2.2）。M2 用到前 6 行，M4 任务 4 追加其余。 */
export type RecipeCategory =
  | 'shipStandard'
  | 'shipCivil'
  | 'moduleWeapon'
  | 'moduleDefense'
  | 'modulePropulsion'
  | 'moduleHarvest'
  | 'shipBattleship'
  | 'shipCapital'
  | 'shipSuper'
  | 'moduleWeaponEnergy'
  | 'moduleElectronic'
  | 'moduleEngineering'
  | 'moduleDrone'
  | 'rigArmor'
  | 'rigShield'
  | 'rigWeapon'
  | 'rigMobility'
  | 'rigElectronic'
  | 'rigEngineering'
  | 'improved'
  | 'advanced'
  | 'ancient';

const BATTLESHIP = { grey_iron: 0.22, red_copper: 0.18, silicon_crystal: 0.18, cobalt_silver: 0.16, iridium_tungsten: 0.14, glow_titanium: 0.12 };
/** 标准型旗舰级 = 战列舰配比 × 80% + 能源核心 10%、超导线圈 5%、精密仪器 5%。 */
const CAPITAL: Record<string, number> = { ...scale(BATTLESHIP, 0.8), energy_core: 0.1, superconducting_coil: 0.05, precision_instrument: 0.05 };
/** 超级旗舰：同旗舰级，再把辉钛和幽钯各提高 5 个百分点（从灰铁扣）。 */
const SUPER = { ...CAPITAL, grey_iron: CAPITAL.grey_iron - 0.1, glow_titanium: CAPITAL.glow_titanium + 0.05, shade_palladium: 0.05 };
const WEAPON = { red_copper: 0.25, silicon_crystal: 0.25, cobalt_silver: 0.2, iridium_tungsten: 0.2, circuit_board: 0.1 };
const ELECTRONIC = { silicon_crystal: 0.4, red_copper: 0.2, circuit_board: 0.25, shade_palladium: 0.15 };
/** 改装件：打捞物 60%（按类别）+ 硅晶 20% + 钴银 20%。 */
const rig = (salvage: string): Record<string, number> => ({ [salvage]: 0.6, silicon_crystal: 0.2, cobalt_silver: 0.2 });

function scale(r: Record<string, number>, k: number): Record<string, number> {
  return Object.fromEntries(Object.entries(r).map(([m, v]) => [m, v * k]));
}
function blend(a: Record<string, number>, ka: number, b: Record<string, number>, kb: number): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [m, v] of Object.entries(a)) out[m] = (out[m] ?? 0) + v * ka;
  for (const [m, v] of Object.entries(b)) out[m] = (out[m] ?? 0) + v * kb;
  return out;
}

/** 2.2 配比表（按价值占比）。改进型、先进型、远古科技型是“材料部分”的配比（另加低一级成品 1 件）。 */
export const RECIPE_RATIOS: Record<RecipeCategory, Record<string, number>> = {
  shipStandard: { grey_iron: 0.27, red_copper: 0.2, silicon_crystal: 0.2, cobalt_silver: 0.16, iridium_tungsten: 0.11, glow_titanium: 0.06 },
  shipCivil: { grey_iron: 0.4, red_copper: 0.25, silicon_crystal: 0.15, cobalt_silver: 0.15, alloy_component: 0.05 },
  moduleWeapon: WEAPON,
  moduleDefense: { grey_iron: 0.35, cobalt_silver: 0.25, iridium_tungsten: 0.25, ceramic_matrix: 0.15 },
  modulePropulsion: { cobalt_silver: 0.3, red_copper: 0.25, propellant: 0.25, magnetic_fluid: 0.2 },
  moduleHarvest: { grey_iron: 0.4, cobalt_silver: 0.3, silicon_crystal: 0.3 },
  shipBattleship: BATTLESHIP,
  shipCapital: CAPITAL,
  shipSuper: SUPER,
  /** 能量武器把铱钨换成幽钯 */
  moduleWeaponEnergy: { red_copper: 0.25, silicon_crystal: 0.25, cobalt_silver: 0.2, shade_palladium: 0.2, circuit_board: 0.1 },
  moduleElectronic: ELECTRONIC,
  moduleEngineering: { cobalt_silver: 0.25, silicon_crystal: 0.25, superconducting_coil: 0.25, precision_instrument: 0.25 },
  /** 无人机：同电子模块配比，再加 20% 武器模块配比 */
  moduleDrone: blend(ELECTRONIC, 0.8, WEAPON, 0.2),
  rigArmor: rig('salvage_armor_shard'),
  rigShield: rig('salvage_shield_emitter'),
  rigWeapon: rig('salvage_fire_control'),
  rigMobility: rig('salvage_thruster_remnant'),
  rigElectronic: rig('salvage_fused_circuit'),
  rigEngineering: rig('salvage_ablated_cable'),
  /** 改进型：标准型成品 1 件 + 中间材料 60% + 精密仪器 20% + 高价矿物（辉钛、幽钯）20%（4.1） */
  improved: { carbon_fiber: 0.18, ceramic_matrix: 0.16, conductive_gel: 0.14, dense_tungsten: 0.12, precision_instrument: 0.2, glow_titanium: 0.12, shade_palladium: 0.08 },
  /** 先进型：改进型成品 1 件 + 先进材料 70% + 精密仪器 30% */
  advanced: { phase_lattice: 0.3, superconducting_matrix: 0.2, selfheal_armor: 0.2, precision_instrument: 0.3 },
  /** 远古科技型：先进材料 40% + 虚晶谐振体 30% + 织星者合金碎片 20% + 遗迹零件 10%（不消耗成品） */
  ancient: { phase_lattice: 0.15, superconducting_matrix: 0.15, selfheal_armor: 0.1, void_resonator: 0.3, weaver_alloy_shard: 0.2, relic_parts: 0.1 },
};

const MODULE_FAMILY_CATEGORY: Record<ModuleFamily, RecipeCategory> = {
  turret: 'moduleWeapon',
  missile: 'moduleWeapon',
  shieldExtender: 'moduleDefense',
  armorPlate: 'moduleDefense',
  afterburner: 'modulePropulsion',
  miner: 'moduleHarvest',
  hullReinforcer: 'moduleDefense',
  resistCoating: 'moduleDefense',
  shieldBooster: 'moduleDefense',
  armorRepairer: 'moduleDefense',
  adaptiveHardener: 'moduleDefense',
  damageControl: 'moduleDefense',
  microwarpdrive: 'modulePropulsion',
  inertialStabilizer: 'modulePropulsion',
  ecm: 'moduleElectronic',
  energyNeutralizer: 'moduleElectronic',
  energyVampire: 'moduleElectronic',
  sensorDampener: 'moduleElectronic',
  trackingDisruptor: 'moduleElectronic',
  targetPainter: 'moduleElectronic',
  webifier: 'moduleElectronic',
  warpScrambler: 'moduleElectronic',
  warpDisruptor: 'moduleElectronic',
  interdictionField: 'moduleElectronic',
  sensorBooster: 'moduleElectronic',
  trackingComputer: 'moduleElectronic',
  eccm: 'moduleElectronic',
  warpStabilizer: 'moduleElectronic',
  remoteShield: 'moduleEngineering',
  remoteArmor: 'moduleEngineering',
  remoteHull: 'moduleEngineering',
  remoteEnergy: 'moduleEngineering',
  capBooster: 'moduleEngineering',
  commandLink: 'moduleEngineering',
  cloak: 'moduleElectronic',
  scanPulse: 'moduleElectronic',
  tractorBeam: 'moduleEngineering',
  salvager: 'moduleEngineering',
  jumpDrive: 'moduleEngineering',
  jumpBeacon: 'moduleEngineering',
  damageAmp: 'moduleWeapon',
  miningUpgrade: 'moduleHarvest',
  probeLauncher: 'moduleElectronic',
  onboardScanner: 'moduleElectronic',
  cargoScanner: 'moduleElectronic',
  shipScanner: 'moduleElectronic',
  hackingModule: 'moduleElectronic',
  relicAnalyzer: 'moduleElectronic',
  rig: 'rigArmor',
  drone: 'moduleDrone',
  fighter: 'moduleDrone',
  deployable: 'moduleEngineering',
  superweapon: 'moduleWeapon',
  anchorBrace: 'moduleDefense',
  shieldOvercharger: 'moduleDefense',
  phaseBlink: 'modulePropulsion',
  phaseEvade: 'modulePropulsion',
  devourer: 'moduleEngineering',
  resonanceGland: 'moduleEngineering',
  coherentCloak: 'moduleElectronic',
  intrusionLink: 'moduleElectronic',
};
/** 改装件 key `rig_<类别>_…` → 配比类别 */
const RIG_GROUP: Record<string, RecipeCategory> = { armor: 'rigArmor', shield: 'rigShield', weapon: 'rigWeapon', mobility: 'rigMobility', electronic: 'rigElectronic', engineering: 'rigEngineering' };

/** 4.7 标准型单次生产时间（s）；通用模块规格没写，取 30 分钟（工程决定 6）。M4：旗舰尺寸模块 6 小时、超级尺寸 24 小时（暂定）。 */
export const SHIP_BUILD_TIME_S: Record<ShipClassKey, number> = {
  frigate: 3_600,
  destroyer: 7_200,
  cruiser: 18_000,
  industrial: 14_400,
  mining: 28_800,
  battlecruiser: 36_000,
  battleship: 72_000,
  transport: 43_200,
  freighter: 259_200,
  carrier: 604_800,
  dreadnought: 604_800,
  miningCapital: 604_800,
  supercarrier: 1_814_400,
  titan: 1_814_400,
  capsule: 600,
};
export const MODULE_BUILD_TIME_S: Record<ModuleSize, number> = { S: 1_200, M: 3_600, U: 1_800, L: 7_200, XL: 21_600, XXL: 86_400 };
/** 改进型时间 ×2，先进型 ×3，远古科技型 ×4（4.7）。 */
const GRADE_TIME: Record<string, number> = { imp: 2, adv: 3, anc: 4 };

/** 产品的配比类别：工业舰、采矿舰、运输舰、货舰和采集船（harvestOnly）按民用舰；战列、旗舰级、超级旗舰各一行；模块按 family。 */
export function recipeCategory(pack: Pick<ConfigPack, 'ships' | 'modules'>, productKey: string): RecipeCategory {
  const ship = pack.ships[productKey];
  if (ship) {
    if (ship.grade === 'imp') return 'improved';
    if (ship.grade === 'adv') return 'advanced';
    if (ship.class === 'industrial' || ship.class === 'mining' || ship.class === 'transport' || ship.class === 'freighter' || ship.harvestOnly) return 'shipCivil';
    if (ship.class === 'battleship') return 'shipBattleship';
    if (ship.class === 'carrier' || ship.class === 'dreadnought' || ship.class === 'miningCapital') return 'shipCapital';
    if (ship.class === 'supercarrier' || ship.class === 'titan') return 'shipSuper';
    return 'shipStandard';
  }
  const mod = pack.modules[productKey];
  if (mod) {
    if (mod.grade === 'imp') return 'improved';
    if (mod.grade === 'adv') return 'advanced';
    if (mod.grade === 'anc') return 'ancient';
    if (mod.family === 'rig') return RIG_GROUP[productKey.split('_')[1]] ?? 'rigArmor';
    if (mod.family === 'turret' && mod.damage && mod.damage.therm > 0) return 'moduleWeaponEnergy';
    return MODULE_FAMILY_CATEGORY[mod.family];
  }
  throw new Error(`${productKey} 不是舰船或模块，无法生成配方`);
}

/** 单次生产时间（s）：舰船按舰级、模块按尺寸（改装件 1 小时、无人机 30 分钟），改进型 ×2、先进型 ×3、远古科技型 ×4。 */
export function buildTimeS(pack: Pick<ConfigPack, 'ships' | 'modules'>, productKey: string): number {
  const ship = pack.ships[productKey];
  if (ship) return SHIP_BUILD_TIME_S[ship.class] * (GRADE_TIME[ship.grade ?? ''] ?? 1);
  const mod = pack.modules[productKey];
  if (mod) {
    const base = mod.family === 'rig' ? 3_600 : mod.family === 'drone' ? 1_800 : MODULE_BUILD_TIME_S[mod.size];
    return base * (GRADE_TIME[mod.grade ?? ''] ?? 1);
  }
  throw new Error(`${productKey} 不是舰船或模块`);
}

/** 势力特产加工品（1.9）与顺邻势力（顺时针：玄穹 → 曜光 → 诺摩斯 → 奥瑟里亚 → 玄穹）。 */
const SPECIALTY: Record<FactionKey, string> = { xuanqiong: 'xuantie_ingot', yaoguang: 'huineng_grain', nomos: 'woven_silicon_wafer', oseria: 'active_spore' };
const NEXT: Record<FactionKey, FactionKey> = { xuanqiong: 'yaoguang', yaoguang: 'nomos', nomos: 'oseria', oseria: 'xuanqiong' };
/** 专属舰配方的其他偏重（1.9）：从用量最大的基础材料里挪 5 个百分点。 */
const BIAS: Record<FactionKey, Record<string, number>> = {
  xuanqiong: { iridium_tungsten: 0.02, dense_tungsten: 0.03 },
  yaoguang: { silicon_crystal: 0.01, shade_palladium: 0.02, conductive_gel: 0.02 },
  oseria: { biomass: 0.01, polymer: 0.02, bio_medium: 0.02 },
  nomos: { glow_titanium: 0.01, circuit_board: 0.02, magnetic_fluid: 0.02 },
};

/**
 * 势力专属舰和路线专属装备的配比（2.2“势力专属舰”）：先按对应等级生成，再把 30% 的预算换成本势力特产、6% 换成顺邻势力特产，
 * 并按特产偏重微调（BIAS）。
 */
export function factionRatios(base: Record<string, number>, faction: FactionKey): Record<string, number> {
  const out = scale(base, 0.64);
  out[SPECIALTY[faction]] = (out[SPECIALTY[faction]] ?? 0) + 0.3;
  out[SPECIALTY[NEXT[faction]]] = (out[SPECIALTY[NEXT[faction]]] ?? 0) + 0.06;
  const [big] = Object.entries(scale(base, 0.64)).sort((a, b) => b[1] - a[1])[0];
  let moved = 0;
  for (const [m, v] of Object.entries(BIAS[faction])) {
    out[m] = (out[m] ?? 0) + v;
    moved += v;
  }
  out[big] -= moved;
  return out;
}

/** 产品配方的材料配比，以及要消耗的低一级成品（改进型、先进型）。 */
export function recipeRatios(pack: Pick<ConfigPack, 'ships' | 'modules'>, productKey: string): { ratios: Record<string, number>; consumes?: string } {
  const cat = recipeCategory(pack, productKey);
  const p: ShipType | ModuleType | undefined = pack.ships[productKey] ?? pack.modules[productKey];
  const consumes = cat === 'improved' || cat === 'advanced' ? p?.upgradeOf : undefined;
  let ratios = RECIPE_RATIOS[cat];
  if (p?.faction && cat !== 'improved' && cat !== 'advanced' && cat !== 'ancient') ratios = factionRatios(ratios, p.faction);
  return { ratios, ...(consumes ? { consumes } : {}) };
}

/** 四舍五入到 n 位有效数字。 */
export function roundSig(x: number, digits = 2): number {
  if (x === 0) return 0;
  const mag = Math.floor(Math.log10(Math.abs(x))) - digits + 1;
  const f = 10 ** mag;
  return Math.round(x / f) * f;
}

/** 材料数量：两位有效数字后取整，至少 1 个。 */
const materialQty = (x: number): number => Math.max(1, Math.round(roundSig(x)));

const priceOf = (pack: Pick<ConfigPack, 'items'>, key: string): number => {
  const it = pack.items[key];
  if (!it) throw new Error(`配方材料 ${key} 不在物品表里`);
  return it.basePrice;
};

/**
 * 按 2.1 步骤 1～4 生成配方：材料预算 = 目标价 ÷ 1.10（改进型、先进型先扣掉要消耗的低一级成品），按 2.2 配比拆给各材料，
 * 数量 = 预算 ÷ 材料基准价、四舍五入到两位有效数字（取整、至少 1）；重算基准价偏差 > 5% 时调整用量最大的那种材料。
 * targets：产品 key → 目标基准价。材料基准价取 `pack.items`（矿物、可购材料手配；成品先以目标价占位）。
 */
export function generateRecipes(pack: Pick<ConfigPack, 'ships' | 'modules' | 'items'>, targets: Record<string, number>): RecipeDef[] {
  const out: RecipeDef[] = [];
  for (const product of Object.keys(targets).sort()) {
    const target = targets[product];
    const { ratios, consumes } = recipeRatios(pack, product);
    const fixed = consumes ? priceOf(pack, consumes) : 0;
    const budget = target / PROCESS_PREMIUM - fixed;
    if (budget <= 0) throw new Error(`${product} 的目标价 ${target} 不够消耗 ${consumes}（${fixed}）`);
    const inputs: Record<string, number> = {};
    if (consumes) inputs[consumes] = 1;
    // 小件产品里单价高的材料按比例算不到半个时去掉，份额按比例分给其余材料（否则“至少 1 个”会让基准价远超目标价）
    let shares = Object.entries(ratios).filter(([, v]) => v > 0);
    for (;;) {
      const total = shares.reduce((n, [, v]) => n + v, 0);
      const tooSmall = shares.filter(([m, v]) => (budget * (v / total)) / priceOf(pack, m) < 0.5);
      if (!tooSmall.length || tooSmall.length === shares.length) break;
      const drop = tooSmall.sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1))[0][0];
      shares = shares.filter(([m]) => m !== drop);
    }
    const total = shares.reduce((n, [, v]) => n + v, 0);
    for (const [mat, share] of shares) inputs[mat] = materialQty((budget * (share / total)) / priceOf(pack, mat));
    const value = (): number => Object.entries(inputs).reduce((s, [k, q]) => s + q * priceOf(pack, k), 0);
    const derived = Math.round(value() * PROCESS_PREMIUM);
    if (Math.abs(derived - target) / target > MAX_PRICE_DEVIATION) {
      const [big] = Object.entries(inputs)
        .filter(([k]) => k !== consumes)
        .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0];
      const p = priceOf(pack, big);
      const others = value() - inputs[big] * p;
      inputs[big] = Math.max(1, Math.round((target / PROCESS_PREMIUM - others) / p));
    }
    out.push({ key: product, product, inputs, outputQuantity: 1, timeS: buildTimeS(pack, product) });
  }
  return out;
}

/**
 * 按依赖拓扑序推导基准价：不是任何配方产品的物品（原料）取 `items[k].basePrice`（手配）；
 * 制成品每件 = Σ（输入数量 × 输入基准价）× 1.10 ÷ 每批产量，取整。返回全部物品的基准价。
 * 配方引用不存在的物品或有循环依赖时抛错。
 */
export function deriveBasePrices(pack: Pick<ConfigPack, 'items' | 'recipes'>): Record<string, number> {
  const byProduct = new Map<string, RecipeDef>();
  for (const r of Object.values(pack.recipes)) byProduct.set(r.product, r);
  const prices: Record<string, number> = {};
  const visiting = new Set<string>();
  const resolve = (key: string): number => {
    if (key in prices) return prices[key];
    const recipe = byProduct.get(key);
    if (!recipe) {
      const it = pack.items[key];
      if (!it) throw new Error(`物品 ${key} 不存在`);
      return (prices[key] = it.basePrice);
    }
    if (visiting.has(key)) throw new Error(`配方循环依赖：${[...visiting, key].join(' → ')}`);
    visiting.add(key);
    let sum = 0;
    for (const [input, qty] of Object.entries(recipe.inputs)) sum += qty * resolve(input);
    visiting.delete(key);
    return (prices[key] = Math.round((sum * PROCESS_PREMIUM) / recipe.outputQuantity));
  };
  for (const key of new Set([...Object.keys(pack.items), ...byProduct.keys()])) resolve(key);
  return prices;
}
