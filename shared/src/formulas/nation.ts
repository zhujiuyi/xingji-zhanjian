import type { NationConfig } from '../config/types';
import type { FoundingRoleTier, NationPost } from '../nation/types';
import { rankForCumulative } from './faction';

/**
 * 玩家势力（建国换算、职务、金库额度、仓库兑换、捐献分账、维持费）的公式（M6 任务 5；服务器和客户端共用，只写一份）。
 * 规格：《势力爵位与领地系统》6.1～6.3、6.6；《宇宙结构与社交设计》9.2；《经济与产业设计》9.4、9.7；M6 计划工程决定 4～7。
 * 贡献、游戏币一律整数；比例写小数。
 */

/** 军团预设职位 key（config/corp roles）：副军团长 deputy、成员 member、新成员 recruit */
const PRESET_DEPUTY = 'deputy';
const PRESET_MEMBER = 'member';
const PRESET_RECRUIT = 'recruit';

/**
 * 建国时的军团职位档（9.2）：持有“副军团长”预设职位 → deputy；持有“成员”“新成员”以外任一职位 → officer；
 * 只有“成员” → member；只有“新成员”或没有职位 → newMember。presets = 成员持有的各职位的预设 key（自建职位为 null）。
 */
export function foundingRoleTier(presets: readonly (string | null)[]): FoundingRoleTier {
  if (presets.includes(PRESET_DEPUTY)) return 'deputy';
  if (presets.some((p) => p !== PRESET_MEMBER && p !== PRESET_RECRUIT)) return 'officer';
  if (presets.includes(PRESET_MEMBER)) return 'member';
  return 'newMember';
}

/**
 * 建国换算的爵位（9.2、工程决定 4）：累计贡献（= 历史转入原军团贡献池的总量）按门槛表换算，再与职位保底取高；
 * 领袖视为最高爵位（9.7，配置 leaderRank）。
 */
export function foundingRank(cfg: Pick<NationConfig, 'floorRanks' | 'leaderRank'>, thresholds: readonly number[], poolInflow: number, tier: FoundingRoleTier | 'leader'): number {
  const byPool = rankForCumulative(thresholds, Math.max(0, poolInflow));
  if (tier === 'leader') return Math.max(byPool, cfg.leaderRank);
  return Math.max(byPool, cfg.floorRanks[tier]);
}

/** 能否担任职务（9.2 的最低爵位） */
export function postEligible(cfg: Pick<NationConfig, 'postMinRank'>, post: NationPost, rank: number): boolean {
  return rank >= cfg.postMinRank[post];
}

/** 名称长度校验（按字符数；去掉首尾空白后） */
export function nameLengthOk(name: string, range: { min: number; max: number }): boolean {
  const n = [...name.trim()].length;
  return n >= range.min && n <= range.max;
}

/** UTC 日序号（金库职务每日额度按它重置） */
export function utcDayOf(t: number): number {
  return Math.floor(t / 86_400_000);
}

/** 金库职务今天还能取多少（额度 − 当天已取；跨天重置）。额度为 null 表示没有额度（不能取） */
export function treasuryRemaining(limit: number | null, withdrawnDay: number | null, withdrawn: number, today: number): number {
  if (limit == null) return 0;
  const used = withdrawnDay === today ? withdrawn : 0;
  return Math.max(0, limit - used);
}

/**
 * 兑换参考价（可用贡献点，9.7）= 基准价 ÷ coinsPerPoint（7,000，与捐献同汇率），向上取整、至少 1 点。
 * 领袖标价须在参考价 × [ratio.min, ratio.max]（100%～300%）之间（游戏币部分另加，不计入区间）。
 */
export function exchangeRefPrice(cfg: Pick<NationConfig, 'exchange'>, basePrice: number): number {
  return Math.max(1, Math.ceil(Math.max(0, basePrice) / cfg.exchange.coinsPerPoint));
}
export function exchangePriceRange(cfg: Pick<NationConfig, 'exchange'>, basePrice: number): { min: number; max: number } {
  const ref = exchangeRefPrice(cfg, basePrice);
  return { min: Math.ceil(ref * cfg.exchange.ratio.min), max: Math.floor(ref * cfg.exchange.ratio.max) };
}

/** 捐献游戏币的分账（9.7）：进金库 = round(coins × share)，其余回收 S16 */
export function donationCoinSplit(coins: number, share: number): { treasury: number; sink: number } {
  const treasury = Math.round(coins * share);
  return { treasury, sink: coins - treasury };
}

/** 领地维持费 S11（9.4、工程决定 7）：每天 = 星球数 × perPlanet × (1 + growth × (星球数 − 1))，四舍五入到整币 */
export function nationUpkeepPerDay(cfg: Pick<NationConfig, 'upkeep'>, planets: number): number {
  if (planets <= 0) return 0;
  return Math.round(planets * cfg.upkeep.perPlanet * (1 + cfg.upkeep.growth * (planets - 1)));
}

/** 默认爵位名称（领袖没改过时）：沿用建国前效忠的 NPC 势力的叫法；没有时用玄穹叫法 */
export function defaultNationRankNames(rankNames: Record<string, string[]>, origin: string | null): string[] {
  const src = (origin && rankNames[origin]) || rankNames.xuanqiong || [];
  return Array.from({ length: 8 }, (_, i) => src[i] ?? `第 ${i} 级`);
}
