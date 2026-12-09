import type { NumRange, WarConfig } from '../config/types';
import type { StarMap } from '../world/starMap';
import type { TreatyTerm, WarScoreReason } from '../war/types';

/**
 * 外交与战争的公式（M6 任务 9，工程决定 12）。服务器和客户端共用，只写一份。
 * 规格：《势力爵位与领地系统》8.2、8.5、8.7、8.8；《宇宙结构与社交设计》5.2；《经济与产业设计》9.8（F08、S14、S15）。
 *
 * - 战争分数（8.5）：攻占普通星球 10、星系首府 30、星域首府 100；击毁敌方舰船每 1,000 战力值 1 分；打退一支讨伐舰队 20；
 *   失去同样的目标则对方得同样的分（同一套口径给得分方加分，双方对称）。
 * - 厌战度（8.5，NPC 一方，0～100）：国力每损失 1% +2、每失去一颗星球 +3、战争每持续 7 天 +5、连续 7 天没有交战 −10。
 * - 和谈（8.5）：玩家领先且厌战度 ≥ 40 接受；厌战度 ≥ 70 即使玩家落后也接受；NPC 领先时由 NPC 开条件
 *   （工程决定 12：同一标准，优先要赔款，赔款付不起再要星球）。
 * - 和约条款（8.5）：领先方每 10 分可要 1 颗普通星球，首府 × 3；或赔款每分 10 万。
 */

export const DAY_MS = 86_400_000;
export const WEEK_MS = 7 * DAY_MS;

/** 每天可从本势力的物资交付任务获得多少贡献（成长探索与 PvE 5.8）。 */
export function materialDeliveryContributionCap(rank: number): number {
  return 1_000 * (rank + 1);
}

// ———————————————— 战争分数 ————————————————

/** 星球在攻占计分里的档：普通星球 / 星系首府 / 星域首府（星域首府星系的首府星球） */
export type CaptureTier = 'planet' | 'systemCapital' | 'regionCapital';

export function captureTierOf(map: StarMap, planetId: number): CaptureTier {
  const p = map.planets[planetId];
  const sys = p ? map.systems[p.systemId] : undefined;
  if (!sys || sys.capitalPlanetId !== planetId) return 'planet';
  return map.regions[sys.regionId]?.capitalSystemId === sys.id ? 'regionCapital' : 'systemCapital';
}

/** 攻占一颗星球的战争分数（8.5） */
export function captureScore(cfg: WarConfig, tier: CaptureTier): number {
  return tier === 'regionCapital' ? cfg.score.regionCapital : tier === 'systemCapital' ? cfg.score.systemCapital : cfg.score.planet;
}

/** 击毁敌方舰船的战争分数：每 killPerPower 战力值 1 分（可为小数） */
export function killScore(cfg: WarConfig, lostPower: number): number {
  return lostPower > 0 ? lostPower / cfg.score.killPerPower : 0;
}

/** 计分原因对应的分数（攻占按档；击毁另算；打退讨伐固定 20） */
export function scoreOf(cfg: WarConfig, reason: WarScoreReason): number {
  switch (reason) {
    case 'planet':
      return cfg.score.planet;
    case 'systemCapital':
      return cfg.score.systemCapital;
    case 'regionCapital':
      return cfg.score.regionCapital;
    case 'punitiveRepelled':
      return cfg.score.punitiveRepelled;
    default:
      return 0;
  }
}

// ———————————————— 厌战度 ————————————————

export function clampWeariness(cfg: WarConfig, v: number): number {
  return Math.min(cfg.weariness.max, Math.max(0, v));
}

/** 国力损失带来的厌战度：损失 lostPower ÷ 国力 × 100（%）× 每 1% 的增量 */
export function wearinessFromPowerLoss(cfg: WarConfig, lostPower: number, nationalPower: number): number {
  if (!(lostPower > 0) || !(nationalPower > 0)) return 0;
  return ((lostPower / nationalPower) * 100) * cfg.weariness.perPowerLossPct;
}

/** 失去 n 颗星球带来的厌战度 */
export function wearinessFromPlanets(cfg: WarConfig, n: number): number {
  return Math.max(0, n) * cfg.weariness.perPlanetLost;
}

const weeksSince = (anchor: number, t: number) => (t > anchor ? Math.floor((t - anchor) / WEEK_MS) : 0);

/**
 * 按时间累计的厌战度变化（结算从 settledAt 到 now）：
 * - 战争每持续满 7 天（从开战算）+perWeek；
 * - 连续 7 天没有交战（从 max(开战, 最近一次交战) 算起每满 7 天）+quietWeek（带符号，−10）。
 * 交战发生前先结算到当时，再把最近交战时刻改成当时，计数自然从 0 重新开始。返回变化量（未截断）。
 */
export function wearinessAccrual(cfg: WarConfig, w: { startsAt: number; lastCombatAt: number | null; settledAt: number; now: number }): number {
  if (w.now <= w.settledAt) return 0;
  const from = Math.max(w.settledAt, w.startsAt);
  const weeks = weeksSince(w.startsAt, w.now) - weeksSince(w.startsAt, from);
  const anchor = Math.max(w.startsAt, w.lastCombatAt ?? w.startsAt);
  const quiet = weeksSince(anchor, w.now) - weeksSince(anchor, Math.max(from, anchor));
  return weeks * cfg.weariness.perWeek + quiet * cfg.weariness.quietWeek;
}

// ———————————————— 讨伐难度与奖励递减 ————————————————

/** 讨伐难度系数（8.3、8.5、8.8）：初始区间；玩家每攻占 stepPlanets 颗上下限各 +step，封顶 cap；全面战争另加 fullWarBonus */
export function difficultyOf(cfg: WarConfig, planetsTaken: number, fullWar: boolean): NumRange {
  const steps = Math.floor(Math.max(0, planetsTaken) / cfg.difficulty.stepPlanets);
  const bonus = fullWar ? cfg.difficulty.fullWarBonus : 0;
  const r = (x: number) => Math.round(x * 1000) / 1000;
  return {
    min: r(Math.min(cfg.difficulty.cap.min, cfg.difficulty.initial.min + steps * cfg.difficulty.step) + bonus),
    max: r(Math.min(cfg.difficulty.cap.max, cfg.difficulty.initial.max + steps * cfg.difficulty.step) + bonus),
  };
}

/** 同一场战争第 n 支（从 1 起）被打退的讨伐舰队的奖励倍数：decay^(n − 1)，下限 floor（工程决定 18） */
export function punitiveRewardMult(cfg: WarConfig, n: number): number {
  return Math.max(cfg.punitive.rewardFloor, Math.pow(cfg.punitive.rewardDecay, Math.max(0, n - 1)));
}

// ———————————————— 和谈与和约 ————————————————

/** NPC 对和谈的判定：accept 接受提议的条款；counter NPC 领先（或持平）且厌战度够，由 NPC 开条件；reject 拒绝 */
export type NpcPeaceDecision = 'accept' | 'counter' | 'reject';

/**
 * 8.5：玩家方领先且厌战度 ≥ acceptWhenLeading → 接受；玩家不领先时厌战度 ≥ acceptAlways → 接受，条件由 NPC 开（counter）；
 * 其余拒绝。playerLead = 玩家分数 − NPC 分数。
 */
export function npcPeaceDecision(cfg: WarConfig, playerLead: number, weariness: number): NpcPeaceDecision {
  if (playerLead > 0) return weariness >= cfg.peace.acceptWhenLeading ? 'accept' : 'reject';
  return weariness >= cfg.peace.acceptAlways ? 'counter' : 'reject';
}

/** 割让一颗星球折合的战争分数：普通 10，首府（星系或星域首府星球）× 3 */
export function cedeCost(cfg: WarConfig, capital: boolean): number {
  return cfg.treaty.pointsPerPlanet * (capital ? cfg.treaty.capitalMult : 1);
}

/** 赔款折合的战争分数（每分 10 万） */
export function reparationCost(cfg: WarConfig, amount: number): number {
  return Math.max(0, amount) / cfg.treaty.reparationPerPoint;
}

/** 一组条款里 receiver 方向 giver 方要的东西折合的分数（只算 giver 割让 / 支付的部分） */
export function demandCost(cfg: WarConfig, terms: readonly TreatyTerm[], giver: string, isCapital: (planetId: number) => boolean): number {
  let n = 0;
  for (const t of terms) {
    if (t.kind === 'cedePlanet' && t.from === giver) n += cedeCost(cfg, isCapital(t.planetId));
    if (t.kind === 'reparation' && t.payer === giver) n += reparationCost(cfg, t.amount);
  }
  return n;
}

/**
 * NPC 领先时由 NPC 开的条件（工程决定 12）：领先 lead 分，先按赔款要（每分 10 万，按付得起的整分），剩下的分数按星球要
 * （候选按“普通星球优先、编号小优先”，每颗按 cedeCost 折算，只要整颗、不超过剩余分数）。返回赔款金额和要割让的星球。
 */
export function npcLeadingTerms(
  cfg: WarConfig,
  lead: number,
  payerBalance: number,
  planets: readonly { id: number; capital: boolean }[],
): { reparation: number; planetIds: number[] } {
  const points = Math.max(0, Math.floor(lead));
  const affordable = Math.floor(Math.max(0, payerBalance) / cfg.treaty.reparationPerPoint);
  const paidPoints = Math.min(points, affordable);
  let rest = points - paidPoints;
  const planetIds: number[] = [];
  const cands = [...planets].sort((a, b) => Number(a.capital) - Number(b.capital) || a.id - b.id);
  for (const p of cands) {
    const c = cedeCost(cfg, p.capital);
    if (c <= rest) {
      planetIds.push(p.id);
      rest -= c;
    }
  }
  return { reparation: paidPoints * cfg.treaty.reparationPerPoint, planetIds };
}

/** 停战天数：对 NPC 固定 truceDays.npc；玩家之间按协商值截到 7～30（缺省取下限） */
export function truceDaysOf(cfg: WarConfig, kind: 'npc' | 'nation', asked: number | null | undefined): number {
  if (kind === 'npc') return cfg.truceDays.npc;
  const v = asked == null || !Number.isFinite(asked) ? cfg.truceDays.nation.min : Math.round(asked);
  return Math.min(cfg.truceDays.nation.max, Math.max(cfg.truceDays.nation.min, v));
}

// ———————————————— 招安 ————————————————

/** 招安条件（8.5 细则）：玩家势力实力评分 ≥ NPC 国力 × 30%，或战争分数领先 ≥ 100 */
export function amnestyEligible(cfg: WarConfig, o: { strength: number; npcPower: number; scoreLead: number }): boolean {
  if (o.scoreLead >= cfg.amnesty.scoreLead) return true;
  return o.npcPower > 0 && o.strength >= o.npcPower * cfg.amnesty.strengthRatio;
}

/** 招安后领袖的爵位下限：侯爵（6），持有星域为公爵（7） */
export function amnestyLeaderRankFloor(cfg: WarConfig, holdsRegion: boolean): number {
  return holdsRegion ? cfg.amnesty.regionLeaderRank : cfg.amnesty.leaderRank;
}
