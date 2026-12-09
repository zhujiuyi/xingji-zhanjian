import type { ConfigPack, RecipeDef } from '@xj/shared/config/types';
import type { BlueprintView, IndustryStartPayload } from '@xj/shared/econ/types';
import { facilityFee, maxRunsOf } from '@xj/shared/formulas/industry';
import type { ErrorCode } from '@xj/shared/protocol/errors';
import { industryErrorText, playerStationFee, type BlueprintOption, type MaterialRow, type PlayerStationIndustry } from './industryState';

/**
 * 工业窗口“研究”“发明”页签的纯逻辑（M4 任务 11；《经济与产业设计》4.3、4.4）。
 * 口径与服务器 `server/src/industry/science.ts` 一致（那里的系数没有放进 shared，这里照抄并注明出处）；
 * 服务器回应为准，这里只做预览：研究、复制、发明的时间、材料、设施费、成功率和产出。
 */

export type ScienceActivity = Exclude<NonNullable<IndustryStartPayload['activity']>, 'manufacture'>;

export const SCIENCE_NAME: Record<ScienceActivity, string> = {
  researchME: '研究材料效率',
  researchTE: '研究时间效率',
  copy: '复制',
  invention: '发明',
};

/** 研究单级时间系数（4.3，下标 = 当前等级 = 目标等级 − 1；同 science.ts ME_COEF / TE_COEF） */
export const ME_COEF = [0.5, 0.8, 1.2, 1.7, 2.3, 3.0, 3.8, 4.7, 5.7, 7.0];
export const TE_COEF = [0.4, 0.6, 1.0, 1.4, 1.8, 2.4, 3.0, 3.8, 4.6, 5.6];
export const RESEARCH_MAX_LEVEL = 10;

/** 推演芯片（4.4；同 science.ts DECRYPTORS）：成功率倍数、产出次数增减、材料效率增减 */
export const DECRYPTORS: Record<string, { chance: number; runs: number; me: number }> = {
  decryptor_stable: { chance: 1.2, runs: -1, me: 0 },
  decryptor_lean: { chance: 0.9, runs: 0, me: 2 },
  decryptor_mass: { chance: 0.8, runs: 3, me: -1 },
};

type Pack = Pick<ConfigPack, 'items' | 'ships' | 'modules' | 'economy' | 'recipes' | 'names'>;
type Levels = Record<string, number>;

const nameOf = (pack: Pick<ConfigPack, 'names'>, key: string): string => pack.names[key] ?? key;
const gradeOf = (pack: Pick<ConfigPack, 'ships' | 'modules'>, key: string) => pack.modules[key]?.grade ?? pack.ships[key]?.grade ?? 'std';

/** 发明目标：标准型 → 改进型（upgradeOf 指向它、grade = imp）；改进型 → 先进型（adv）；要有配方和蓝图 */
export function inventionTargetOf(pack: Pick<ConfigPack, 'items' | 'ships' | 'modules' | 'recipes'>, product: string): string | null {
  const grade = gradeOf(pack, product);
  const want = grade === 'imp' ? 'adv' : grade === 'std' ? 'imp' : null;
  if (!want) return null;
  const all = [...Object.values(pack.modules), ...Object.values(pack.ships)] as { key: string; upgradeOf?: string; grade?: string }[];
  const t = all.find((x) => x.upgradeOf === product && x.grade === want && pack.recipes[x.key])?.key ?? null;
  if (!t) return null;
  return Object.values(pack.items).some((i) => i.category === 'blueprint' && i.blueprintOf === t) ? t : null;
}

/** 研究速度系数：「研究学」每级 −5% */
export const researchSpeed = (levels: Levels): number => 1 - 0.05 * (levels.research ?? 0);

/** 研究一级的时间（秒）：单次生产时间 × 级别系数 ×（1 − 5% × 研究学），最少 60 秒 */
export function researchTimeS(recipe: Pick<RecipeDef, 'timeS'>, which: 'me' | 'te', curLevel: number, levels: Levels): number {
  const coef = (which === 'me' ? ME_COEF : TE_COEF)[Math.max(0, Math.min(RESEARCH_MAX_LEVEL - 1, curLevel))];
  return Math.max(60, Math.round(recipe.timeS * coef * researchSpeed(levels)));
}

/** 复制时间（秒）：单次生产时间 × 0.3 × 次数 ×（1 − 5% × 研究学），最少 60 秒 */
export function copyTimeS(recipe: Pick<RecipeDef, 'timeS'>, runs: number, levels: Levels): number {
  return Math.max(60, Math.round(recipe.timeS * 0.3 * runs * researchSpeed(levels)));
}

/** 发明时间（秒）：单次生产时间 × 1.5，最少 1 小时 */
export const inventionTimeS = (recipe: Pick<RecipeDef, 'timeS'>): number => Math.max(3600, Math.round(recipe.timeS * 1.5));

const SHIP_CLASS_K: Record<string, number> = { frigate: 1, destroyer: 2, cruiser: 3, battlecruiser: 5, battleship: 8 };

/** 发明材料：模块 研究数据 10 + 精密仪器 1；舰船 舰级系数 × 20 + 精密仪器 2～10；选了推演芯片另加 1 个 */
export function inventionMaterials(pack: Pick<ConfigPack, 'ships'>, product: string, decryptor: string | null): Record<string, number> {
  const ship = pack.ships[product];
  const k = ship ? (SHIP_CLASS_K[ship.class] ?? 10) : 0;
  const m: Record<string, number> = ship ? { research_data: k * 20, precision_instrument: Math.min(10, Math.max(2, k)) } : { research_data: 10, precision_instrument: 1 };
  if (decryptor) m[decryptor] = 1;
  return m;
}

/**
 * 发明成功率（4.4）：基础 模块 35% / 舰船 25% / 先进型 18%；× 技能系数（1 + 2% × 发明学 + 2% × 最高的工程学）× 芯片倍数；
 * 星球科研开发的绝对加成只在玩家空间站有，这里传 bonus（不知道为 0）。上限 100%。
 * product 是输入拷贝的产品（标准型或改进型）。
 */
export function inventionChance(pack: Pick<ConfigPack, 'ships' | 'modules'>, product: string, levels: Levels, decryptor: string | null, bonus = 0): number {
  const d = decryptor ? DECRYPTORS[decryptor] : undefined;
  const isShip = !!pack.ships[product];
  const advanced = gradeOf(pack, product) === 'imp';
  const eng = Math.max(levels.hull_engineering ?? 0, levels.weapon_engineering ?? 0, levels.propulsion_engineering ?? 0, levels.electronics_engineering ?? 0);
  const skillK = 1 + 0.02 * (levels.invention ?? 0) + 0.02 * eng;
  return Math.min(1, (advanced ? 0.18 : isShip ? 0.25 : 0.35) * skillK * (d?.chance ?? 1) + bonus);
}

/** 发明成功的产出拷贝：次数（模块 10、护卫和驱逐 3、更大 1；先进型减半）± 芯片，材料效率 2 ± 芯片，时间效率 4 */
export function inventionOutput(pack: Pick<ConfigPack, 'ships' | 'modules'>, product: string, decryptor: string | null): { runs: number; me: number; te: number } {
  const d = decryptor ? DECRYPTORS[decryptor] : undefined;
  const cls = pack.ships[product]?.class;
  let runs = pack.ships[product] ? (cls === 'frigate' || cls === 'destroyer' ? 3 : 1) : 10;
  if (gradeOf(pack, product) === 'imp') runs = Math.max(1, Math.floor(runs / 2));
  return { runs: Math.max(1, runs + (d?.runs ?? 0)), me: Math.max(0, 2 + (d?.me ?? 0)), te: 4 };
}

/**
 * 这份蓝图能不能做这种科研（null = 可以）：研究、复制要原件；研究到 10 级为止；发明要拷贝且有发明目标。
 * 站点范围、作业中等通用原因已经在 `blueprintOptions` 的 disabled 里。
 */
export function scienceDisabled(pack: Pack, bp: Pick<BlueprintView, 'product' | 'isOriginal' | 'me' | 'te'>, activity: ScienceActivity): string | null {
  if (!pack.recipes[bp.product]) return '这个产品没有配方';
  if (activity === 'invention') {
    if (bp.isOriginal) return '发明要用拷贝';
    return inventionTargetOf(pack, bp.product) ? null : '没有可发明的型号';
  }
  if (!bp.isOriginal) return activity === 'copy' ? '拷贝不能再复制' : '拷贝不能研究';
  if (activity === 'researchME' && bp.me >= RESEARCH_MAX_LEVEL) return '材料效率已到 10 级';
  if (activity === 'researchTE' && bp.te >= RESEARCH_MAX_LEVEL) return '时间效率已到 10 级';
  return null;
}

/**
 * 科研页的蓝图列表：在 `blueprintOptions` 的结果上只保留适用的蓝图（研究页列原件，发明页列拷贝），
 * 再按这种科研的条件补不可用原因；可用的排在前面。
 */
export function scienceOptions(pack: Pack, opts: readonly BlueprintOption[], activity: ScienceActivity): BlueprintOption[] {
  const wantOriginal = activity !== 'invention';
  return opts
    .filter((o) => o.bp.isOriginal === wantOriginal)
    .map((o) => {
      // 制造口径的“不能制造”不适用于科研，其余原因（作业中、远程范围、没有工业服务）保留
      const base = o.disabled === '这个产品不能制造' || o.disabled === '需要在有船坞的玩家空间站开工' ? null : o.disabled;
      return { ...o, disabled: base ?? scienceDisabled(pack, o.bp, activity) };
    })
    .sort((a, b) => Number(!!a.disabled) - Number(!!b.disabled));
}

export interface SciencePreview {
  activity: ScienceActivity;
  /** 复制的次数（研究、发明为 1） */
  runs: number;
  /** 复制次数上限 */
  maxRuns: number;
  timeS: number;
  fee: number;
  rows: MaterialRow[];
  missingKinds: number;
  /** 研究：目标等级 */
  targetLevel: number | null;
  /** 发明：目标产品、成功率、成功产出 */
  invention: { target: string; targetName: string; chance: number; output: { runs: number; me: number; te: number } } | null;
  blocked: string | null;
}

/**
 * 科研预览。stock 为蓝图所在空间站机库的库存（读不到为 null，交给服务器核对）；
 * ps 为蓝图所在的玩家空间站（工程中心时间节省、业主费；星球科研开发加成不计入）。
 */
export function sciencePreview(
  pack: Pack,
  opt: Pick<BlueprintOption, 'bp' | 'disabled'>,
  activity: ScienceActivity,
  runs: number,
  levels: Levels,
  stock: Record<string, number> | null,
  wallet: number,
  decryptor: string | null = null,
  ps: PlayerStationIndustry | null = null,
): SciencePreview | null {
  const recipe = pack.recipes[opt.bp.product];
  if (!recipe) return null;
  const maxRuns = activity === 'copy' ? maxRunsOf(pack, opt.bp.product) : 1;
  const r = activity === 'copy' ? Math.max(1, Math.min(maxRuns, Math.floor(runs) || 1)) : 1;
  let timeS =
    activity === 'researchME' ? researchTimeS(recipe, 'me', opt.bp.me, levels) : activity === 'researchTE' ? researchTimeS(recipe, 'te', opt.bp.te, levels) : activity === 'copy' ? copyTimeS(recipe, r, levels) : inventionTimeS(recipe);
  const station = ps && ps.stationId === opt.bp.stationId ? ps : null;
  if (station) timeS = Math.max(1, Math.ceil(timeS * (1 - station.timeReduction) - 1e-6));
  const basePrice = pack.items[opt.bp.product]?.basePrice ?? 0;
  const fee = station ? playerStationFee(basePrice, 1, station).total : facilityFee(basePrice, 1, pack.economy);
  const mats = activity === 'invention' ? inventionMaterials(pack, opt.bp.product, decryptor) : {};
  const rows = Object.entries(mats).map(([key, need]): MaterialRow => {
    const have = stock ? (stock[key] ?? 0) : null;
    return { key, name: nameOf(pack, key), need, have, missing: have == null ? 0 : Math.max(0, need - have) };
  });
  const missingKinds = rows.filter((x) => x.missing > 0).length;
  let invention: SciencePreview['invention'] = null;
  if (activity === 'invention') {
    const target = inventionTargetOf(pack, opt.bp.product);
    if (target) invention = { target, targetName: nameOf(pack, target), chance: inventionChance(pack, opt.bp.product, levels, decryptor), output: inventionOutput(pack, opt.bp.product, decryptor) };
  }
  const targetLevel = activity === 'researchME' ? opt.bp.me + 1 : activity === 'researchTE' ? opt.bp.te + 1 : null;
  let blocked: string | null = opt.disabled ?? scienceDisabled(pack, opt.bp, activity);
  if (!blocked && missingKinds > 0) blocked = `缺 ${missingKinds} 种材料`;
  if (!blocked && fee > wallet) blocked = '余额不足';
  return { activity, runs: r, maxRuns, timeS, fee, rows, missingKinds, targetLevel, invention, blocked };
}

/** 开工请求的负载（研究、发明的批数固定 1） */
export function sciencePayload(bpItemId: number, activity: ScienceActivity, runs: number, decryptor: string | null): IndustryStartPayload {
  const p: IndustryStartPayload = { blueprintItemId: bpItemId, runs: activity === 'copy' ? runs : 1, activity };
  if (activity === 'invention' && decryptor) p.decryptor = decryptor;
  return p;
}

/** 科研失败的中文提示：先处理科研特有的原因，其余交给工业通用提示 */
export function scienceErrorText(pack: Pick<ConfigPack, 'names'>, code: ErrorCode | undefined, params: Record<string, unknown> = {}): string {
  if (code === 'INVALID_INPUT') {
    const reason = params.reason;
    if (reason === 'copyCannotResearch') return '拷贝不能研究，要用原件';
    if (reason === 'maxLevel') return '已经研究到 10 级';
    if (reason === 'copyOfCopy') return '拷贝不能再复制，要用原件';
    if (reason === 'needCopy') return '发明要用拷贝，不能用原件';
    if (reason === 'noInventionTarget') return '这个型号没有可发明的改进型';
    if (params.field === 'decryptor') return '推演芯片不对';
    if (params.field === 'activity') return '服务器不认这种作业';
  }
  return industryErrorText(pack, code, params);
}

/** 机库里有的推演芯片（key → 数量） */
export function decryptorsInStock(stock: Record<string, number> | null): { key: string; qty: number | null }[] {
  return Object.keys(DECRYPTORS).map((key) => ({ key, qty: stock ? (stock[key] ?? 0) : null }));
}
