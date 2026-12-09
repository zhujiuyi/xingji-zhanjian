import type { AiActionKey, AiPersonality, StrategyAiConfig } from '../config/types';

/**
 * 战略 AI 的纯公式（M6 任务 18；《战略 AI 与开服状态》1.3、1.4，《势力爵位与领地系统》2.5、8.3）。服务器和测试共用。
 */

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/** 性格系数：两个性格标签相乘（1.3） */
export function personalityMult(cfg: StrategyAiConfig, personalities: readonly AiPersonality[], action: AiActionKey): number {
  return personalities.reduce((m, p) => m * (cfg.personalities[p]?.[action] ?? 1), 1);
}

/** 分数 = 紧迫度 × 价值 × 性格系数 × 派系系数 × 议会系数（拍板 5：议会恒为 1） */
export function actionScore(cfg: StrategyAiConfig, leader: { personalities: readonly AiPersonality[]; faction: string }, action: AiActionKey, urgency: number, value: number): number {
  return urgency * value * personalityMult(cfg, leader.personalities, action) * (cfg.factions[leader.faction]?.[action] ?? 1);
}

/** 星球价值（1.3）：基础，星系首府 × 3，首都 × 5 */
export function planetValue(cfg: StrategyAiConfig, p: { systemCapital: boolean; capital: boolean }): number {
  return cfg.planetValue.base * (p.capital ? cfg.planetValue.capitalMult : p.systemCapital ? cfg.planetValue.systemCapitalMult : 1);
}

/** 收复失地的紧迫度：失去的天数（每天 +1，最多 8） */
export function recoverUrgency(cfg: StrategyAiConfig, lostMs: number): number {
  return Math.min(cfg.urgency.recoverMax, Math.max(1, Math.floor(lostMs / DAY_MS) * cfg.urgency.recoverPerDay));
}

/**
 * 下一支讨伐舰队的出发时刻（8.3）：第一支在开战后 24 小时内（startsAt + rand × 24 h），之后每 3～5 天一支，全面战争每 2 天。
 * rand ∈ [0, 1)（按势力 + 战争 + 第几支做种子）。
 */
export function nextPunitiveAt(p: { startsAt: number; lastAt: number | null; fullWar: boolean }, rand: number): number {
  if (p.lastAt == null) return p.startsAt + Math.floor(rand * 24 * HOUR_MS);
  if (p.fullWar) return p.lastAt + 2 * DAY_MS;
  return p.lastAt + Math.round((3 + rand * 2) * DAY_MS);
}

/** 讨伐规模（8.3、8.4）：玩家势力 7 天平均实力评分 × 难度系数（在难度区间里按 rand 取值） */
export function punitiveScale(avgStrength: number, difficulty: { min: number; max: number }, rand: number): number {
  return Math.round(avgStrength * (difficulty.min + (difficulty.max - difficulty.min) * rand));
}

/** 实力评分（8.4）：NPC 军队总战力 + 星球防御战力平均 + 成员近 7 天参战座舰战力 + 每颗星球 100 + 四个方向开发等级合计 × 10 */
export function polityStrength(p: { army: number; defenseAvg: number; members: number; planets: number; devTotal: number }): number {
  return Math.round(p.army + p.defenseAvg + p.members + p.planets * 100 + p.devTotal * 10);
}

/** 一场战斗里一方的参战情况（取自战报：所有者编号和开战时的中队构成） */
export interface BattleSideParticipation {
  ownerIds: number[];
  squads: { typeKey: string; count: number }[];
}

/**
 * 成员近 7 天参战座舰的平均总战力值（8.4，工程决定 28）：
 * 每场战斗里，含本势力成员的一方，按开战时中队构成算战力值（powerOf(舰型) × 数量），
 * 一方有多个所有者时按成员所有者的占比折算（战报不分所有者记中队）；成员在双方都有时两边相加。
 * 对有成员参战的战斗取平均；没有参战记 0。
 */
export function memberBattlePower(battles: BattleSideParticipation[][], members: ReadonlySet<number>, powerOf: (typeKey: string) => number): number {
  let total = 0;
  let n = 0;
  for (const sides of battles) {
    let p = 0;
    let joined = false;
    for (const side of sides) {
      const owners = [...new Set(side.ownerIds)];
      const mine = owners.filter((id) => members.has(id)).length;
      if (!mine) continue;
      joined = true;
      const power = side.squads.reduce((a, s) => a + powerOf(s.typeKey) * s.count, 0);
      p += (power * mine) / owners.length;
    }
    if (!joined) continue;
    total += p;
    n++;
  }
  return n ? total / n : 0;
}

/** 种子随机：势力 + 轮次（+ 附加编号）→ [0, 1) */
export function seededRand(...parts: (string | number)[]): number {
  let h = 2166136261;
  for (const ch of parts.join('|')) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 16777619);
  }
  h ^= h >>> 13;
  h = Math.imul(h, 0x5bd1e995);
  h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}
