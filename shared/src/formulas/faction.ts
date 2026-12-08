import type { FactionConstants, HireTier } from '../config/types';
import { coinsOf, PRICE_SCALE } from './economy';

/**
 * 效忠、贡献、爵位、捐献、声望、按爵位雇佣的公式（M4 任务 6）。服务器和客户端（势力窗口）共用，只写一份。
 * 规格：《势力爵位与领地系统》3.1～3.5、第 5 章、2.3；《成长、探索与 PvE 设计》5.1、5.5、5.6、5.9；《经济与产业设计》9.3、9.8、4.8。
 */

/** 一天、一周的毫秒数。 */
export const DAY_MS = 86_400_000;
export const WEEK_MS = 7 * DAY_MS;
/** 周重置时刻：每周一每日维护（UTC 05:00，M2 工程决定 24；《成长、探索与 PvE 设计》1.6“每周一每日维护后”）。 */
export const WEEK_RESET_HOUR_UTC = 5;

/**
 * 专属舰、路线专属装备被收回时的补偿比例：基准价 × 50%（《经济与产业设计》4.8“收回补偿”，暂定；收入代码 F06）。
 * 配置里还没有这个字段，先放这里（只写一份）。
 */
export const RECLAIM_COMPENSATION_RATIO = 0.5;

/** 时刻 t 所在周的开始（周一 UTC 05:00）。1970-01-05 是周一。 */
export function weekStartOf(t: number, hourUtc = WEEK_RESET_HOUR_UTC): number {
  const shifted = t - hourUtc * 3_600_000;
  const day = Math.floor(shifted / DAY_MS);
  const monday = day - ((((day - 4) % 7) + 7) % 7);
  return monday * DAY_MS + hourUtc * 3_600_000;
}

/** 累计贡献对应的爵位级 0～7（门槛表下标 = 爵位级，5.6）。 */
export function rankForCumulative(thresholds: readonly number[], cumulative: number): number {
  let r = 0;
  for (let i = 1; i < thresholds.length; i++) if (cumulative >= thresholds[i]) r = i;
  return r;
}

/** 下一级的门槛（已是最高级为 null）。 */
export function nextRankOf(thresholds: readonly number[], rank: number): { rank: number; threshold: number } | null {
  if (rank < 0) return null;
  const n = rank + 1;
  return n < thresholds.length ? { rank: n, threshold: thresholds[n] } : null;
}

/** 爵位名称（按势力叫法；自由人为“自由人”）。 */
export function rankNameOf(cfg: FactionConstants, faction: string | null, rank: number): string {
  if (faction == null || rank < 0) return '自由人';
  const names = (cfg.rankNames as Record<string, string[]>)[faction];
  return names?.[rank] ?? `第 ${rank} 级`;
}

/** 捐献周上限 = weeklyCapPerRank × (爵位级 + 1)，最多 weeklyCapMax（5.5、9.3）。自由人为 0。 */
export function donationWeekCap(cfg: FactionConstants, rank: number): number {
  if (rank < 0) return 0;
  return Math.min(cfg.donation.weeklyCapPerRank * (rank + 1), cfg.donation.weeklyCapMax);
}

/**
 * 一件物品的捐献估价单价（0.01 币）= min(参考价, 基准价)（9.3：防止刷高价格骗贡献）。
 * referencePrice 是 0.01 币单位（PriceHistory.referencePrice），basePrice 是整币。
 */
export function donationUnitPrice(referencePrice: number, basePrice: number): number {
  return Math.max(0, Math.min(referencePrice, Math.round(basePrice * PRICE_SCALE)));
}

/** 一堆物品的估价（整币，四舍五入）。 */
export function donationValue(referencePrice: number, basePrice: number, quantity: number): number {
  return coinsOf(donationUnitPrice(referencePrice, basePrice), quantity);
}

/** 估价折算贡献：每 coinsPerPoint 币 1 点（向下取整），再按本周剩余额度截断。 */
export function donationPoints(cfg: FactionConstants, valuation: number, weekUsed: number, weekCap: number): number {
  const raw = Math.floor(valuation / cfg.donation.coinsPerPoint);
  return Math.max(0, Math.min(raw, weekCap - weekUsed));
}

/** 部门声望的“级”（0～max，向下取整；每级奖励 +rewardPerLevel，5.1）。 */
export function deptLevelOf(value: number, max: number): number {
  return Math.max(0, Math.min(max, Math.floor(value + 1e-9)));
}

/** 部门声望对该部门任务奖励的倍数：1 + 每级比例 × 级（5.1：每级 +2%）。 */
export function deptRewardMult(cfg: FactionConstants, value: number): number {
  return 1 + cfg.deptStanding.rewardPerLevel * deptLevelOf(value, cfg.deptStanding.max);
}

/** 部门声望增减后的值（0～max 截断，保留 4 位小数避免浮点累积误差）。 */
export function clampDeptStanding(cfg: FactionConstants, value: number): number {
  return round4(Math.max(0, Math.min(cfg.deptStanding.max, value)));
}

/** 势力声望增减后的值（min～max 截断；floorZero = 效忠期间对本势力不低于 0，5.9）。 */
export function clampFactionStanding(cfg: FactionConstants, value: number, floorZero = false): number {
  const lo = floorZero ? Math.max(0, cfg.factionStanding.min) : cfg.factionStanding.min;
  return round4(Math.max(lo, Math.min(cfg.factionStanding.max, value)));
}

const round4 = (v: number) => Math.round(v * 10_000) / 10_000;

/** 转投 / 退籍 / 重新效忠的冷却截止（上次变动 + 30 天；从没变过为 null）。 */
export function rejoinCooldownUntil(cfg: FactionConstants, changedAt: number | null): number | null {
  return changedAt == null ? null : changedAt + cfg.rejoinCooldownDays * DAY_MS;
}

/** 当前爵位能用的最高雇佣档（勋士护卫、子爵中队、伯爵舰队、公爵大型舰队）；不够勋士为 null。 */
export function hireTierOf(cfg: FactionConstants, rank: number): HireTier | null {
  let best: HireTier | null = null;
  for (const t of cfg.hireTiers) if (rank >= t.minRank && (!best || t.minRank >= best.minRank)) best = t;
  return best;
}

/** 按爵位的雇佣规模上限（替换 M3 的“伯爵档”临时上限，M4 工程决定 3）。 */
export interface HireLimit {
  /** 所用的档；平民、公民、自由人按护卫档 × commonerHireRatio（reduced = true） */
  tier: HireTier['key'];
  reduced: boolean;
  strength: number;
  ships: number;
}

/**
 * 雇佣上限：兵力点上限取所在档的 strengthCap；平民、公民（及自由人）= 护卫档 × commonerHireRatio（向下取整，至少 1）。
 * 艘数上限：配置只给兵力点，艘数按 M3 的参照比例（伯爵档 60 艘 / 200 兵力点）缩放，但不低于 min(兵力点, 60)
 * ——小档里每艘至少 1 兵力点，艘数自然受兵力点约束。ref = 配置 military.limits（M3 的伯爵档参照）。
 */
export function hireLimitOf(cfg: FactionConstants, rank: number, ref: { ships: number; strength: number }): HireLimit {
  const tier = hireTierOf(cfg, rank);
  let strength: number;
  let key: HireTier['key'];
  let reduced = false;
  if (tier) {
    strength = tier.strengthCap;
    key = tier.key;
  } else {
    const lowest = [...cfg.hireTiers].sort((a, b) => a.minRank - b.minRank)[0];
    strength = Math.max(1, Math.floor((lowest?.strengthCap ?? 0) * cfg.commonerHireRatio));
    key = lowest?.key ?? 'escort';
    reduced = true;
  }
  const scaled = ref.strength > 0 ? Math.round((ref.ships * strength) / ref.strength) : strength;
  const ships = Math.max(Math.min(strength, ref.ships), scaled);
  return { tier: key, reduced, strength, ships };
}

/** 专属舰、路线专属装备收回的补偿（整币，向下取整）。 */
export function reclaimCompensation(basePrice: number, quantity: number): number {
  return Math.floor(basePrice * RECLAIM_COMPENSATION_RATIO * quantity);
}
