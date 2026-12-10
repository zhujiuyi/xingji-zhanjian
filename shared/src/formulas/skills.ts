import type { ConfigPack, FactionKey, Modifier, SkillDef, TrainingConstants } from '../config/types';
import type { SkillQueueEntry } from '../skills/types';
import { implantEffects, implantShipModifiers } from './implants';

/**
 * 技能与训练点公式（M4 任务 5；《成长、探索与 PvE 设计》1.2、1.6～1.10）。服务器和客户端技能窗口（任务 15）共用，只写这一份。
 * 训练点一律整数；时间一律毫秒。
 */

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;
export const WEEK_MS = 7 * DAY_MS;
/** 每日维护时刻 UTC 05:00（M2 工程决定 24），周重置在每周一每日维护时（1.7） */
export const MAINTENANCE_HOUR_UTC = 5;
/** 1970-01-05 是周一；周一 05:00 UTC 作为周的起点 */
const WEEK_ORIGIN = 4 * DAY_MS + MAINTENANCE_HOUR_UTC * HOUR_MS;

/** 第 L 级所需训练点 P(L) = levelBase × D × levelMult^(L−1)（1.2）。L 为 1～5。 */
export function levelPoints(t: Pick<TrainingConstants, 'levelBase' | 'levelMult'>, difficulty: number, level: number): number {
  if (level < 1) return 0;
  return Math.round(t.levelBase * difficulty * t.levelMult ** (level - 1));
}

/** 练到第 L 级的累计训练点（1～L 级之和；L = 0 为 0）。 */
export function cumulativePoints(t: Pick<TrainingConstants, 'levelBase' | 'levelMult'>, difficulty: number, level: number): number {
  let s = 0;
  for (let l = 1; l <= level; l++) s += levelPoints(t, difficulty, l);
  return s;
}

/** 累计训练点对应的已完成等级（0～5）。 */
export function levelForPoints(t: Pick<TrainingConstants, 'levelBase' | 'levelMult'>, difficulty: number, points: number, maxLevel = 5): number {
  let l = 0;
  while (l < maxLevel && points >= cumulativePoints(t, difficulty, l + 1)) l++;
  return l;
}

/** 新手加速是否适用（1.10）：创建后 days 天内、D ≤ maxDifficulty 且目标等级 ≤ maxLevel。 */
export function newbieBoostApplies(t: Pick<TrainingConstants, 'newbieBoost'>, difficulty: number, targetLevel: number): boolean {
  const b = t.newbieBoost;
  return difficulty <= b.maxDifficulty && targetLevel <= b.maxLevel;
}

/** 新手加速期截止时刻（UTC 毫秒）。 */
export function newbieBoostUntil(t: Pick<TrainingConstants, 'newbieBoost'>, createdAt: number): number {
  return createdAt + t.newbieBoost.days * DAY_MS;
}

/**
 * 现实时间训练速度（点 / 小时，1.2）：V = realtimePerHour × (1 + 学识植入体加成%) × 新手加速系数。
 * implantPct 是百分数（3 = +3%）；boosted = 本段时间是否在新手加速里。
 */
export function trainingSpeedPerHour(t: Pick<TrainingConstants, 'realtimePerHour' | 'newbieBoost'>, implantPct: number, boosted: boolean): number {
  return (t.realtimePerHour * (100 + implantPct) * (boosted ? t.newbieBoost.mult : 1)) / 100;
}

/** 按速度练完 points 点要多少毫秒（向上取整）。 */
export function msForPoints(points: number, perHour: number): number {
  if (points <= 0) return 0;
  return Math.ceil((points * HOUR_MS) / perHour);
}

/** ms 毫秒按速度能得多少整点。 */
export function pointsForMs(ms: number, perHour: number): number {
  if (ms <= 0) return 0;
  return Math.floor((ms * perHour) / HOUR_MS);
}

/** 闲置时间点上限（1.6：最多存 idleCapHours 小时的量，按基础速度）。 */
export function idleCapOf(t: Pick<TrainingConstants, 'idleCapHours' | 'realtimePerHour'>): number {
  return t.idleCapHours * t.realtimePerHour;
}

/** 本周游玩积累上限（1.7；落后玩家放宽 ×earnCapMult，1.10）。 */
export function weeklyEarnCapOf(t: Pick<TrainingConstants, 'weeklyEarnCap' | 'catchup'>, catchup: boolean): number {
  return Math.floor(t.weeklyEarnCap * (catchup ? t.catchup.earnCapMult : 1));
}

/**
 * 速训花费（1.8）：本周已买 bought 点，再买 points 点的游戏币。阶梯价按“本周已购到 upTo 为止用 price”；
 * 落后玩家单价 ×priceMult（1.10），合计向上取整到整币。超出最后一档的部分不可买（调用方先按周上限截断）。
 */
export function purchaseCost(t: Pick<TrainingConstants, 'purchase' | 'catchup'>, bought: number, points: number, catchup = false): number {
  let cost = 0;
  let from = bought;
  let left = points;
  let prevUpTo = 0;
  for (const tier of t.purchase.tiers) {
    if (left <= 0) break;
    if (from < tier.upTo) {
      const n = Math.min(left, tier.upTo - Math.max(from, prevUpTo));
      cost += n * tier.price;
      from += n;
      left -= n;
    }
    prevUpTo = tier.upTo;
  }
  if (left > 0) throw new Error(`速训超出阶梯范围：已购 ${bought}，再买 ${points}`);
  return Math.ceil(cost * (catchup ? t.catchup.priceMult : 1));
}

/** 时刻 at 所在训练周的起点（每周一 UTC 05:00，即周一每日维护时，1.7）。 */
export function trainingWeekStart(at: number): number {
  return Math.floor((at - WEEK_ORIGIN) / WEEK_MS) * WEEK_MS + WEEK_ORIGIN;
}

/** 时刻 at 所在维护日的起点（UTC 05:00；用于来源的单项每日上限）。 */
export function trainingDayStart(at: number): number {
  const off = MAINTENANCE_HOUR_UTC * HOUR_MS;
  return Math.floor((at - off) / DAY_MS) * DAY_MS + off;
}

/** 后来者起步点（1.10）= 开服天数 × perServerDay，封顶 cap。 */
export function starterPointsFor(t: Pick<TrainingConstants, 'starter'>, serverDays: number): number {
  return Math.min(t.starter.cap, Math.max(0, Math.floor(serverDays)) * t.starter.perServerDay);
}

/** 起步池只能注入 D ≤ maxDifficulty 且目标等级 ≤ maxLevel 的技能（1.10）。 */
export function starterPoolAllows(t: Pick<TrainingConstants, 'starter'>, difficulty: number, targetLevel: number): boolean {
  return difficulty <= t.starter.maxDifficulty && targetLevel <= t.starter.maxLevel;
}

// ———————————————— 技能效果（任务 8 及客户端按它读） ————————————————

/**
 * 某效果的合计 = Σ value × 等级（《技能与配方全表》第 1 章“实际效果 = value × 技能等级”）。
 * when 不传：只算没有 when 的效果；传了：只算 when 完全相同的效果（“全部 + 某类另加”的组合由调用方按规格分别取）。
 * op 不区分（同一 stat 的 op 在配置里固定，构建时校验）。
 */
export function skillEffectValue(skills: Record<string, SkillDef>, levels: Record<string, number>, stat: string, when?: string): number {
  let sum = 0;
  for (const [key, lv] of Object.entries(levels)) {
    if (!lv) continue;
    const def = skills[key];
    if (!def) continue;
    for (const e of def.effects) if (e.stat === stat && (e.when ?? undefined) === when) sum += e.value * lv;
  }
  return sum;
}

/** 一项效果的逐技能明细（需要按技能各成一项相乘的，例如探测强度 3.2）。 */
export interface SkillEffectTerm {
  skill: string;
  level: number;
  op: 'add' | 'pct';
  /** value × 等级 */
  value: number;
  when?: string;
}

/** 列出某 stat 的全部生效项（when 不过滤；等级 0 的不列）。 */
export function skillEffectTerms(skills: Record<string, SkillDef>, levels: Record<string, number>, stat: string): SkillEffectTerm[] {
  const out: SkillEffectTerm[] = [];
  for (const [key, lv] of Object.entries(levels)) {
    if (!lv) continue;
    const def = skills[key];
    if (!def) continue;
    for (const e of def.effects) {
      if (e.stat !== stat) continue;
      out.push({ skill: key, level: lv, op: e.op, value: e.value * lv, ...(e.when !== undefined ? { when: e.when } : {}) });
    }
  }
  return out;
}

/**
 * 全部效果合计表：键为 `stat` 或 `stat|when`（例如 `market.orderLimit`、`ship.pilot|cruiser`、`weapon.damage|kinetic`），
 * 值为 Σ value × 等级。舰船属性（如 `maxSpeed`、`weaponDamage:S`）同样在表里。
 */
export function skillEffectTable(skills: Record<string, SkillDef>, levels: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, lv] of Object.entries(levels)) {
    if (!lv) continue;
    const def = skills[key];
    if (!def) continue;
    for (const e of def.effects) {
      const k = e.when !== undefined ? `${e.stat}|${e.when}` : e.stat;
      out[k] = (out[k] ?? 0) + e.value * lv;
    }
  }
  return out;
}

// ———————————————— 队列校验（1.6） ————————————————

export type QueueProblem =
  | { reason: 'tooLong'; max: number }
  | { reason: 'unknownSkill'; index: number; skill: string }
  | { reason: 'notInjected'; index: number; skill: string }
  | { reason: 'badLevel'; index: number; skill: string; expected: number }
  | { reason: 'prerequisite'; index: number; skill: string; need: { skill: string; level: number } }
  | { reason: 'faction'; index: number; skill: string; faction: FactionKey };

/**
 * 校验一份完整的队列（SkillQueueEdit 整表替换）：
 * - 最多 max 项；技能存在且已注入（技能表里有这一行）；
 * - 同一技能逐级排：每项目标等级 = 当前等级（含排在前面的同技能项）+ 1，且 ≤ 5；
 * - 前置技能已达到，或已排在本项之前（1.6）；
 * - 势力路线技能只有效忠该势力时能训练（1.3 ⑨）。
 * 通过返回 null。
 */
export function checkSkillQueue(
  skills: Record<string, SkillDef>,
  levels: Record<string, number>,
  entries: SkillQueueEntry[],
  opts: { max: number; loyalty: FactionKey | null; maxLevel?: number },
): QueueProblem | null {
  if (entries.length > opts.max) return { reason: 'tooLong', max: opts.max };
  const maxLevel = opts.maxLevel ?? 5;
  const lv: Record<string, number> = { ...levels };
  for (const [index, e] of entries.entries()) {
    const def = skills[e.skillKey];
    if (!def) return { reason: 'unknownSkill', index, skill: e.skillKey };
    if (!(e.skillKey in levels)) return { reason: 'notInjected', index, skill: e.skillKey };
    const expected = (lv[e.skillKey] ?? 0) + 1;
    if (e.targetLevel !== expected || expected > maxLevel) return { reason: 'badLevel', index, skill: e.skillKey, expected };
    if (def.faction && def.faction !== opts.loyalty) return { reason: 'faction', index, skill: e.skillKey, faction: def.faction };
    for (const need of def.prerequisites) {
      if ((lv[need.skill] ?? 0) < need.level) return { reason: 'prerequisite', index, skill: e.skillKey, need };
    }
    lv[e.skillKey] = expected;
  }
  return null;
}

// —— 舰船属性的技能上下文（M4 任务 8） ——

/** 技能效果里能直接对上舰船属性的 stat（其余战斗类效果在任务 4d 接入） */
const SHIP_ATTR_STATS: Record<string, string> = {
  'command.linkBonus': 'commandLinkEffect',
  shieldHp: 'shieldHp',
  armorHp: 'armorHp',
  structureHp: 'structureHp',
  cpu: 'cpu',
  power: 'power',
  maxSpeed: 'maxSpeed',
  warpSpeed: 'warpSpeed',
  lockRange: 'lockRange',
  cargo: 'cargo',
  'targeting.locks': 'maxLocks',
  'cloak.speedPenalty': 'cloakSpeedPenalty',
  'ewar.strength': 'ewarStrength',
  'fighter.damage': 'fighterDamage',
  'drone.damage': 'droneDamage',
  'drone.hp': 'droneHp',
  'weapon.heat': 'weaponHeat',
};

export interface ShipSkillContext {
  /** 舰体加成按这个等级计算（该舰的驾驶技能等级） */
  bonusLevel: number;
  /** 技能给舰船属性的修正器 */
  mods: Modifier[];
  levels?: Readonly<Record<string, number>>;
}

/**
 * 驾驶某舰型时的技能上下文：舰体加成等级 = 该舰第一项驾驶要求的技能等级（没有驾驶要求时取 ship.pilot 对应本舰级的技能）；
 * 修正器 = 技能效果里对上舰船属性、且没有 when 或 when 等于本舰级的那些（value × 等级）。
 */
export function shipSkillContext(pack: Pick<ConfigPack, 'ships' | 'skills'> & Partial<Pick<ConfigPack,'items'>>, levels: Record<string, number>, shipKey: string, installed: readonly string[] = []): ShipSkillContext {
  const ship = pack.ships[shipKey];
  if (!ship) return { bonusLevel: 0, mods: [] };
  let pilot = ship.requiredSkills?.[0]?.skill;
  if (!pilot) pilot = Object.values(pack.skills).find((d) => d.effects.some((e) => e.stat === 'ship.pilot' && e.when === ship.class))?.key;
  const bonusLevel = pilot ? (levels[pilot] ?? 0) : 0;
  const mods: Modifier[] = pack.items ? implantShipModifiers(implantEffects(pack.items,installed)) : [];
  for (const [key, lv] of Object.entries(levels)) {
    if (!lv) continue;
    for (const e of pack.skills[key]?.effects ?? []) {
      const attr = SHIP_ATTR_STATS[e.stat];
      if (!attr || (e.when && e.when !== ship.class)) continue;
      mods.push({ attr, op: e.op, value: e.value * lv });
    }
  }
  return { bonusLevel, mods, levels };
}
