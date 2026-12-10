import type { ConfigPack, EconomyConstants, ItemType, RecipeDef } from '../config/types';

/**
 * 精炼与制造公式（M2 任务 5；《经济与产业设计》3.1、4.2、4.6、4.7，M2 工程决定 19、20）。
 * 服务器和客户端共用，只写一份。经济类技能 M2 统一按 3 级（工程决定 1），等级由调用方传入。
 * 金额（设施费）四舍五入到整币；时间向上取整到秒。
 */

/** 消除浮点误差用的容差（比例、时间都远大于它）。 */
const EPS = 1e-9;

/** 产业常数的默认值（与 config/economy/constants.yaml 一致；只在调用方没传配置时兜底）。 */
export const DEFAULT_INDUSTRY: EconomyConstants['industry'] = {
  facilityFeeRate: 0.03,
  timeSkillPerLevel: 0.04,
  teStep: 0.02,
  linesBase: 1,
  remoteJumpsByLevel: [0, 0, 5, 10, 20, -1],
  maxRuns: {
    ship: {
      frigate: 20,
      destroyer: 20,
      cruiser: 10,
      industrial: 10,
      mining: 10,
      // M4 任务 4（4.7 拷贝最大次数）
      battlecruiser: 5,
      battleship: 3,
      transport: 10,
      freighter: 1,
      carrier: 1,
      dreadnought: 1,
      supercarrier: 1,
      titan: 1,
      miningCapital: 1,
      capsule: 1,
    },
    module: 100,
  },
};

// —— 精炼 ——

/**
 * 精炼产率 = NPC 空间站基础产率 ×（1 + 精炼学每级加成 × 等级）。3 级 = 60% × 1.09 = 0.654。
 * 结果保留 6 位小数，避免 0.6540000000000001 之类的浮点尾数影响取整。
 */
export function refineYield(k: Pick<EconomyConstants, 'refine'>, skillLevel: number): number {
  const r = k.refine.stationYield * (1 + k.refine.skillPerLevel * skillLevel);
  return Math.round(r * 1e6) / 1e6;
}

/**
 * 一种矿石 units 单位的精炼结果（3.1）：以 refine.batch 单位为一批，不足一批的留下（leftover）；
 * 每种矿物产出 = ⌊精炼表 × 批数 × 产率⌋（按这种矿石的总产出取整，工程决定 20）。产出为 0 的矿物不列出。
 * 不是矿石（没有精炼表）时批数为 0、全部留下。
 */
export function refineOutputs(
  ore: Pick<ItemType, 'refine'>,
  units: number,
  rate: number,
): { batches: number; leftover: number; outputs: Record<string, number> } {
  const table = ore.refine;
  if (!table || table.batch <= 0 || units <= 0) return { batches: 0, leftover: Math.max(0, units), outputs: {} };
  const batches = Math.floor(units / table.batch);
  const outputs: Record<string, number> = {};
  if (batches > 0) {
    for (const [mineral, per] of Object.entries(table.outputs)) {
      const n = Math.floor(per * batches * (table.fixedRatio ? 1 : rate) + EPS);
      if (n > 0) outputs[mineral] = n;
    }
  }
  return { batches, leftover: units - batches * table.batch, outputs };
}

/** 多份产出按矿物合计。 */
export function sumOutputs(list: Record<string, number>[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const o of list) for (const [k, n] of Object.entries(o)) out[k] = (out[k] ?? 0) + n;
  return out;
}

/** 精炼设施费（3.1，NPC 站回收 S03）= 产出矿物基准价合计 × 2%，四舍五入到整币。 */
export function refineFee(outputs: Record<string, number>, pack: Pick<ConfigPack, 'items'>, k: Pick<EconomyConstants, 'refine'>): number {
  let value = 0;
  for (const [key, n] of Object.entries(outputs)) value += (pack.items[key]?.basePrice ?? 0) * n;
  return Math.round(value * k.refine.feeRate + EPS);
}

// —— 制造 ——

/**
 * 一次作业实际扣的材料（4.2，工程决定 19）：每种 = ⌈配方数 × 批数 ×（1 − 材料效率%）⌉，且至少 = 批数。
 * me 为材料效率等级（0～10，每级 −1%）。按整单取整，避免多批时每批各取整多扣。用整数运算，没有浮点误差。
 */
export function jobMaterials(recipe: Pick<RecipeDef, 'inputs'>, runs: number, me: number): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, per] of Object.entries(recipe.inputs)) {
    const hundredths = per * runs * (100 - me);
    out[key] = Math.max(runs, Math.ceil(hundredths / 100));
  }
  return out;
}

/**
 * 玩家空间站工程中心的材料节省（4.6、4.9；M5 任务 12）：每种 = ⌈配方数 × 批数 ×（1 − ME%）×（1 − 节省%）⌉，且至少 = 批数。
 * reduction 为小数（中型 0.01、大型 0.02），按百分点取整后用整数运算，没有浮点误差。服务器开工和客户端预览共用。
 */
export function engineeredMaterials(recipe: Pick<RecipeDef, 'inputs'>, runs: number, me: number, reduction: number): Record<string, number> {
  const red = Math.round(reduction * 100);
  const out: Record<string, number> = {};
  for (const [key, per] of Object.entries(recipe.inputs)) out[key] = Math.max(runs, Math.ceil((per * runs * (100 - me) * (100 - red)) / 10_000));
  return out;
}

/** 工程中心和星球的时间减免分别相乘，最后向上取整到秒。 */
export function engineeredTimeS(baseTimeS: number, reduction: number, planetReduction: number): number {
  return Math.max(1, Math.ceil(baseTimeS * (1 - reduction) * (1 - planetReduction) - 1e-6));
}

/**
 * 作业时间（秒，4.2、4.6）= 单次时间 × 批数 ×（1 − 时间效率每级 2% × TE）×（1 − 制造学每级 4% × 等级），向上取整。
 * 制造学 3 级 = ×0.88。
 */
export function jobTimeS(
  recipe: Pick<RecipeDef, 'timeS'>,
  runs: number,
  te: number,
  skillLevel: number,
  k: Pick<EconomyConstants, 'industry'> = { industry: DEFAULT_INDUSTRY },
): number {
  const i = k.industry;
  const t = recipe.timeS * runs * (1 - i.teStep * te) * (1 - i.timeSkillPerLevel * skillLevel);
  return Math.max(1, Math.ceil(t - 1e-6));
}

/** 制造设施费（4.6，S03）= 产品基准价 × 批数 × 3%，四舍五入到整币。 */
export function facilityFee(productBasePrice: number, runs: number, k: Pick<EconomyConstants, 'industry'>): number {
  return Math.round(productBasePrice * runs * k.industry.facilityFeeRate + EPS);
}

/** 制造线数（4.6）= 1 + 制造学等级（3 级 = 4 条）。 */
export function manufacturingLines(skillLevel: number, k: Pick<EconomyConstants, 'industry'> = { industry: DEFAULT_INDUSTRY }): number {
  return k.industry.linesBase + skillLevel;
}

/**
 * 单次作业的批数上限（4.7“拷贝最大次数”）：舰船按舰级，模块统一；建筑套件（M5 任务 12）每次 1 批。传入副本余量时同时受其限制。
 */
export function maxRunsOf(pack: Pick<ConfigPack, 'ships' | 'modules' | 'economy'> & Partial<Pick<ConfigPack, 'items' | 'recipes'>>, productKey: string, copyRunsLeft: number | null = null): number {
  const m = pack.economy.industry.maxRuns;
  const ship = pack.ships[productKey];
  let cap = 0;
  if (ship) cap = m.ship[ship.class] ?? 0;
  else if (pack.modules[productKey]) cap = m.module;
  else if (pack.items?.[productKey]?.category === 'structureKit') cap = 1;
  else if (productKey === 'fuel_rod' && pack.recipes?.[productKey]) cap = 500;
  else cap = pack.recipes?.[productKey]?.maxRuns ?? 0;
  return copyRunsLeft == null ? cap : Math.min(cap, copyRunsLeft);
}

/**
 * 远程开工是否允许（4.6「远程管理」）：0 级只能在所在空间站；1 级本星系（0 跳）；2～4 级 5 / 10 / 20 跳；5 级全星域。
 * where：角色是否正停靠在开工站、从角色当前星系到开工站星系的跳数、是否同一星域。
 */
export function canStartRemotely(
  k: Pick<EconomyConstants, 'industry'>,
  skillLevel: number,
  where: { dockedAtStation: boolean; jumps: number; sameRegion: boolean },
): boolean {
  const table = k.industry.remoteJumpsByLevel;
  const lv = Math.max(0, Math.min(table.length - 1, Math.floor(skillLevel)));
  if (lv === 0) return where.dockedAtStation;
  const max = table[lv];
  if (max < 0) return where.sameRegion;
  return where.dockedAtStation || where.jumps <= max;
}

/** 远程开工的最大跳数（−1 = 全星域；0 级为 0 且只能在所在空间站）。 */
export function remoteJumps(k: Pick<EconomyConstants, 'industry'>, skillLevel: number): number {
  const table = k.industry.remoteJumpsByLevel;
  return table[Math.max(0, Math.min(table.length - 1, Math.floor(skillLevel)))];
}
