import type { ConfigPack, SiegeConfig, SiteWaveEntry, TurretSpec } from '../config/types';
import type { PlanetDef } from '../world/starMap';
import { alive, applyToSquad, combatPower, ROUND_S, type BSide, type BSquad, type BState, type HullClassCol } from './battle';
import { hullCombatOf } from './military';
import { turretTargetScore } from './structure';

/**
 * 星球攻占的共享公式（M6 任务 7；《舰船装配与战斗设计》9.1～9.5、7.3 第 7 步、10.3；M6 计划工程决定 8、9）。
 * 实时模拟（server/src/space/siegeSim.ts）和数值结算（server/src/battle/planetDefense.ts）共用这里的折算口径：
 *
 * - 行星护盾：防御开发表的“护盾 EHP”是抗性折算后的值，护盾层的原始血量 = EHP × (1 − 抗性 20%)；发生器另有装甲 / 结构。
 *   护盾、发生器、炮台、占领装置的四类抗性都取 siege.shield.resist（20%）。
 * - 星球炮台的命中：两种结算都用期望值——每轮（数值）或每 5 s（实时）伤害 = DPS × 时长 × 命中系数[炮台][目标舰级] × 距离系数。
 *   命中系数按 7.4 的“标准交战”口径给出（防空炮台按 7.4 末尾的点防御规则：护卫舰 0.8、无人机 1.0、更大的 0）；
 *   重型轨道炮台“专打大船”，对旗舰级以上高、对战列舰以下很低——这一行是按 10.3 平衡基准
 *   “30 艘战列舰 20～30 min 打掉 6 级护盾（含炮台还击）”标定的暂定值。M7 战列舰按主动防御装配结算后，
 *   对战列舰的系数从 0.10 调到 0.15。加入有承受上限的远程维修后校准为 0.17，两种模式仍共享该值。
 * - 数值结算里星球防御是守方的一个“静态中队”（1 个单位）：血量层 s = 护盾，a = 发生器（装甲 + 结构），h = 炮台合计
 *   （没有活着的炮台时 a = 发生器装甲、h = 发生器结构）。所以护盾在线时炮台和发生器不受伤（9.2、9.3），护盾归零后先打发生器、再打炮台。
 *   静态中队自身 DPS 记 0（不走 resolveRound 的输出），炮台还击由 planetDefenseFire 按上面的命中系数单独结算。
 * - 战力值（9.5 推进比较、实力评分）：√(EHP × powerPerEhp × DPS × powerPerDps) ÷ 10；舰船按标准装配的 EHP、DPS 同口径。
 */

export type PlanetTurretKind = 'heavy' | 'aa';
export interface Hp3 {
  shield: number;
  armor: number;
  structure: number;
}

/** 一门星球炮台的持久状态 */
export interface SiegeTurretState {
  kind: PlanetTurretKind;
  hp: Hp3;
  destroyed: boolean;
  /** 被毁后重建完成的时刻（发生器同样 24 h） */
  rebuildAt: number | null;
}

/** 一颗星球轨道防御的持久状态（planet_defense 行；护盾为原始血量） */
export interface PlanetDefenseState {
  shield: number;
  genArmor: number;
  genStructure: number;
  genDestroyedAt: number | null;
  rebuildAt: number | null;
  turrets: SiegeTurretState[];
  lastDamagedAt: number | null;
  /** 回充、重建结算到的时刻 */
  settledAt: number;
  /** 行星护盾被手动关闭（M6 任务 11，“建筑操作”开关）：关闭时不挡占领装置、不保护炮台，回充照常 */
  shieldOff?: boolean;
}

/** 按防御开发等级和星球系数算出的满值 */
export interface PlanetDefenseMax {
  /** 护盾原始血量（0 = 没有护盾发生器） */
  shield: number;
  genArmor: number;
  genStructure: number;
  turrets: PlanetTurretKind[];
}

/** 防御数值（planetDev.defenseStats 的子集） */
export interface DefenseStatsLike {
  shieldEhp: number;
  heavyTurrets: number;
  aaTurrets: number;
  captureTimeS: number;
}

const turretSpec = (cfg: SiegeConfig, kind: PlanetTurretKind): TurretSpec => cfg.turrets[kind];
const sum3 = (h: Hp3): number => h.shield + h.armor + h.structure;

/** 满值：护盾原始血量 = EHP × (1 − 抗性)；没有护盾（0 级、无主星球）时也没有发生器 */
export function defenseMaxOf(stats: Pick<DefenseStatsLike, 'shieldEhp' | 'heavyTurrets' | 'aaTurrets'>, cfg: SiegeConfig): PlanetDefenseMax {
  const shield = Math.max(0, Math.round(stats.shieldEhp * (1 - cfg.shield.resist)));
  const turrets: PlanetTurretKind[] = [...Array<PlanetTurretKind>(Math.max(0, stats.heavyTurrets)).fill('heavy'), ...Array<PlanetTurretKind>(Math.max(0, stats.aaTurrets)).fill('aa')];
  return { shield, genArmor: shield > 0 ? cfg.shield.generator.armor : 0, genStructure: shield > 0 ? cfg.shield.generator.structure : 0, turrets };
}

/** 有没有任何轨道防御（护盾或炮台） */
export const hasDefense = (max: PlanetDefenseMax): boolean => max.shield > 0 || max.turrets.length > 0;

/** 满血的防御状态 */
export function freshDefense(max: PlanetDefenseMax, cfg: SiegeConfig, now: number): PlanetDefenseState {
  return {
    shield: max.shield,
    genArmor: max.genArmor,
    genStructure: max.genStructure,
    genDestroyedAt: null,
    rebuildAt: null,
    turrets: max.turrets.map((kind) => ({ kind, hp: { ...turretSpec(cfg, kind).hp }, destroyed: false, rebuildAt: null })),
    lastDamagedAt: null,
    settledAt: now,
  };
}

/** 发生器是否在线（有护盾层；被毁后到重建前为否） */
export const generatorUp = (s: PlanetDefenseState, max: PlanetDefenseMax): boolean => max.shield > 0 && s.genDestroyedAt == null;
/** 护盾是否在线（发生器在线且护盾层 > 0）：在线时炮台、发生器免伤，不能部署占领装置 */
export const shieldUp = (s: PlanetDefenseState, max: PlanetDefenseMax): boolean => generatorUp(s, max) && s.shield > 0.5;

/**
 * 推进到 now（闭式、幂等）：
 * - 等级变化：炮台数量按满值增减（新增的满血，多出的拆掉），血量不超过上限；
 * - 重建（9.2）：发生器 / 炮台被毁 rebuildS 后重建为满血；最近 rechargeDelayS 内受过伤（战斗中）时顺延；
 * - 回充（9.2）：发生器在线、rechargeDelayS 没受伤后每分钟回充上限的 rechargePerMin；护盾回满时发生器和活着的炮台一并修满（暂定：规格没写装甲结构怎么恢复）。
 */
export function settleDefense(s0: PlanetDefenseState | null, max: PlanetDefenseMax, cfg: SiegeConfig, now: number): PlanetDefenseState {
  if (!s0) return freshDefense(max, cfg, now);
  const s: PlanetDefenseState = { ...s0, turrets: s0.turrets.map((t) => ({ ...t, hp: { ...t.hp } })) };
  const delayMs = cfg.shield.rechargeDelayS * 1000;
  const quietSince = s.lastDamagedAt == null ? -Infinity : s.lastDamagedAt + delayMs;
  // 炮台数量随等级
  s.turrets = max.turrets.map((kind, i) => {
    const t = s.turrets[i];
    const spec = turretSpec(cfg, kind);
    if (!t || t.kind !== kind) return { kind, hp: { ...spec.hp }, destroyed: false, rebuildAt: null };
    return { ...t, hp: { shield: Math.min(t.hp.shield, spec.hp.shield), armor: Math.min(t.hp.armor, spec.hp.armor), structure: Math.min(t.hp.structure, spec.hp.structure) } };
  });
  if (max.shield <= 0) {
    s.shield = 0;
    s.genArmor = 0;
    s.genStructure = 0;
    s.genDestroyedAt = null;
    s.rebuildAt = null;
  } else if (s.genDestroyedAt == null && s.genArmor + s.genStructure <= 0 && s.shield <= 0) {
    // 从无护盾升到有护盾：新发生器满血
    s.shield = max.shield;
    s.genArmor = max.genArmor;
    s.genStructure = max.genStructure;
  }
  // 重建（不在战斗中）
  const rebuildDue = (at: number | null) => at != null && Math.max(at, quietSince) <= now;
  if (max.shield > 0 && s.genDestroyedAt != null && rebuildDue(s.rebuildAt)) {
    s.genDestroyedAt = null;
    s.rebuildAt = null;
    s.shield = max.shield;
    s.genArmor = max.genArmor;
    s.genStructure = max.genStructure;
  }
  for (const t of s.turrets) {
    if (t.destroyed && rebuildDue(t.rebuildAt)) {
      t.destroyed = false;
      t.rebuildAt = null;
      t.hp = { ...turretSpec(cfg, t.kind).hp };
    }
  }
  // 回充
  if (generatorUp(s, max) && s.shield < max.shield) {
    const from = Math.max(s.settledAt, quietSince);
    if (now > from) s.shield = Math.min(max.shield, s.shield + (max.shield * cfg.shield.rechargePerMin * (now - from)) / 60_000);
  }
  s.shield = Math.min(s.shield, max.shield);
  s.genArmor = Math.min(s.genArmor, max.genArmor);
  s.genStructure = Math.min(s.genStructure, max.genStructure);
  // 脱战且护盾回满：发生器和炮台修满
  if (now >= quietSince && (max.shield <= 0 || s.shield >= max.shield)) {
    if (s.genDestroyedAt == null) {
      s.genArmor = max.genArmor;
      s.genStructure = max.genStructure;
    }
    for (const t of s.turrets) if (!t.destroyed) t.hp = { ...turretSpec(cfg, t.kind).hp };
  }
  s.settledAt = now;
  return s;
}

/** 某一方的战力值（√(EHP × powerPerEhp × DPS × powerPerDps) ÷ 10） */
export const siegePower = (cfg: Pick<SiegeConfig, 'powerPerEhp' | 'powerPerDps'>, ehp: number, dps: number): number => combatPower(ehp * cfg.powerPerEhp, dps * cfg.powerPerDps);

/** 星球防御当前的战力值（活着的炮台、发生器与护盾；抗性折算 EHP） */
export function defensePower(s: PlanetDefenseState, max: PlanetDefenseMax, cfg: SiegeConfig): number {
  const k = 1 / (1 - cfg.shield.resist);
  let hp = generatorUp(s, max) ? s.shield + s.genArmor + s.genStructure : 0;
  let dps = 0;
  for (const t of s.turrets) {
    if (t.destroyed) continue;
    hp += sum3(t.hp);
    dps += turretSpec(cfg, t.kind).dps;
  }
  return siegePower(cfg, hp * k, dps);
}

/** 满血防御的战力值（实力评分、AI 打分用） */
export const fullDefensePower = (stats: Pick<DefenseStatsLike, 'shieldEhp' | 'heavyTurrets' | 'aaTurrets'>, cfg: SiegeConfig): number => {
  const max = defenseMaxOf(stats, cfg);
  return defensePower(freshDefense(max, cfg, 0), max, cfg);
};

/** 舰船的战力值（标准装配、按血量比例），与星球防御同口径 */
export function shipPower(pack: ConfigPack, cfg: SiegeConfig, typeKey: string, count = 1, hpFrac = 1): number {
  const h = hullCombatOf(pack, typeKey);
  if (!h || count <= 0) return 0;
  return siegePower(cfg, h.ehp, h.dps) * count * Math.max(0, Math.min(1, hpFrac));
}

// ———————————————— 炮台命中 ————————————————

/** 星球炮台对各舰级的命中系数（见文件头；两种结算共用） */
export const PLANET_TURRET_HIT: Record<PlanetTurretKind, Record<HullClassCol, number>> = {
  heavy: { frigate: 0.01, destroyer: 0.02, cruiser: 0.04, battlecruiser: 0.07, battleship: 0.17, capital: 0.5, super: 0.7, drone: 0, structure: 1 },
  aa: { frigate: 0.8, destroyer: 0, cruiser: 0, battlecruiser: 0, battleship: 0, capital: 0, super: 0, drone: 1, structure: 0 },
};

/** 距离系数（同 turretHitChance 的射程部分）：最佳射程内 1，衰减区线性降到 0 */
export function rangeFactor(spec: Pick<TurretSpec, 'optimalM' | 'falloffM'>, distance: number): number {
  if (distance <= spec.optimalM) return 1;
  if (distance <= spec.optimalM + 2 * spec.falloffM) return Math.max(0, 1 - (0.5 * (distance - spec.optimalM)) / spec.falloffM);
  return 0;
}

/** 实时：一门炮台一次开火（周期 cycleS）打一个目标的伤害（期望值） */
export function planetTurretShot(cfg: SiegeConfig, kind: PlanetTurretKind, col: HullClassCol, distance: number, cycleS: number, targets: number): number {
  const spec = turretSpec(cfg, kind);
  return ((spec.dps * cycleS) / Math.max(1, targets)) * PLANET_TURRET_HIT[kind][col] * rangeFactor(spec, distance);
}

// ———————————————— 数值结算的静态中队 ————————————————

/** 静态中队的型号键与编号（id = −(1e12 + 星球编号)，不与 NPC 中队的负数编号冲突） */
export const PLANET_SQUAD_TYPE = 'planet_defense';
export const planetSquadId = (planetId: number): number => -(1e12 + planetId);
export const isPlanetSquad = (q: Pick<BSquad, 'typeKey'>): boolean => q.typeKey === PLANET_SQUAD_TYPE;

/** 静态中队带的元数据（随战斗状态一起存库） */
export interface PlanetSquadMeta {
  planetId: number;
  /** h 层是炮台（true）还是发生器结构（false） */
  turretsInH: boolean;
  /** 建中队时的状态（读回时据此把各层损失分摊到发生器、炮台） */
  base: PlanetDefenseState;
  maxShield: number;
}
export type PlanetSquad = BSquad & { siege: PlanetSquadMeta };

/** 由防御状态组一个静态中队；没有任何可打的防御时返回 null */
export function buildPlanetSquad(planetId: number, s: PlanetDefenseState, max: PlanetDefenseMax, cfg: SiegeConfig): PlanetSquad | null {
  const gen = generatorUp(s, max) && s.genArmor + s.genStructure > 0;
  const turretHp = s.turrets.filter((t) => !t.destroyed).reduce((n, t) => n + sum3(t.hp), 0);
  if (!gen && turretHp <= 0) return null;
  const layers =
    turretHp > 0
      ? { s: gen ? s.shield : 0, a: gen ? s.genArmor + s.genStructure : 0, h: turretHp }
      : { s: s.shield, a: s.genArmor, h: s.genStructure };
  return {
    id: planetSquadId(planetId),
    fleetId: null,
    ownerId: null,
    typeKey: PLANET_SQUAD_TYPE,
    col: 'structure',
    family: 'none',
    dps: 0,
    max: { ...layers },
    resistK: 1 - cfg.shield.resist,
    power: Math.max(1, defensePower(s, max, cfg)),
    ships: [{ ...layers }],
    startCount: 1,
    bounty: 0,
    dealt: 0,
    taken: 0,
    siege: { planetId, turretsInH: turretHp > 0, base: s, maxShield: max.shield },
  };
}

/** 从静态中队读回防御状态（各层损失分摊：发生器先装甲后结构，炮台按顺序先护盾后装甲再结构） */
export function readPlanetSquad(sq: PlanetSquad, cfg: SiegeConfig, now: number): PlanetDefenseState {
  const base = sq.siege.base;
  const s: PlanetDefenseState = { ...base, turrets: base.turrets.map((t) => ({ ...t, hp: { ...t.hp } })) };
  const cur = sq.ships[0] ?? { s: 0, a: 0, h: 0 };
  const changed = Math.abs(cur.s - sq.max.s) + Math.abs(cur.a - sq.max.a) + Math.abs(cur.h - sq.max.h) > 1e-6;
  if (!changed) return s;
  s.lastDamagedAt = now;
  const killGen = () => {
    if (s.genDestroyedAt != null || sq.siege.maxShield <= 0) return;
    s.genDestroyedAt = now;
    s.rebuildAt = now + cfg.shield.rebuildS * 1000;
    s.shield = 0;
    s.genArmor = 0;
    s.genStructure = 0;
  };
  if (sq.siege.turretsInH) {
    s.shield = Math.max(0, cur.s);
    const genRem = Math.max(0, cur.a);
    if (sq.max.a > 0) {
      s.genStructure = Math.min(genRem, base.genStructure);
      s.genArmor = Math.max(0, genRem - s.genStructure);
      if (genRem <= 1e-6) killGen();
    }
    let lost = Math.max(0, sq.max.h - Math.max(0, cur.h));
    for (const t of s.turrets) {
      if (t.destroyed || lost <= 0) continue;
      for (const k of ['shield', 'armor', 'structure'] as const) {
        const d = Math.min(t.hp[k], lost);
        t.hp[k] -= d;
        lost -= d;
      }
      if (sum3(t.hp) <= 1e-6) {
        t.destroyed = true;
        t.rebuildAt = now + cfg.shield.rebuildS * 1000;
        t.hp = { shield: 0, armor: 0, structure: 0 };
      }
    }
  } else {
    s.shield = Math.max(0, cur.s);
    s.genArmor = Math.max(0, cur.a);
    s.genStructure = Math.max(0, cur.h);
    if (s.genArmor + s.genStructure <= 1e-6) killGen();
  }
  return s;
}

const forceOfSq = (side: BSide, q: BSquad) => side.forces.find((f) => f.fleetId === q.fleetId && f.ownerId === q.ownerId);
const activeSq = (side: BSide, q: BSquad) => alive(q) > 0 && !forceOfSq(side, q)?.gone;

/**
 * 静态中队的炮台还击（7.3 第 7 步，每轮在 resolveRound 之前调用）：按活着的炮台 × 命中系数 × 目标抗性系数 × 首轮 0.5 × 10 s，
 * 重型“先打大船”（按战力加权）、防空“先打小船”（按战力倒数加权），只分给命中系数 > 0 的目标；撤离中的舰队受到的伤害 ×0.5。
 * 返回本轮打出的总伤害。
 */
export function planetDefenseFire(st: BState, sideIdx: 0 | 1, sq: PlanetSquad, cfg: SiegeConfig): number {
  if (st.ended || alive(sq) === 0) return 0;
  const foeIdx = (1 - sideIdx) as 0 | 1;
  const foe = st.sides[foeIdx];
  const targets = foe.squads.filter((q) => activeSq(foe, q));
  if (!targets.length) return 0;
  // 读回当前炮台状态（本轮之前受到的损失）
  const live = readPlanetSquad(sq, cfg, 0).turrets.filter((t) => !t.destroyed);
  const first = st.round === 0 ? 0.5 : 1;
  let total = 0;
  for (const kind of ['heavy', 'aa'] as const) {
    const n = live.filter((t) => t.kind === kind).length;
    if (!n) continue;
    const spec = turretSpec(cfg, kind);
    const dps = n * spec.dps;
    const cands = targets.filter((t) => PLANET_TURRET_HIT[kind][t.col] > 0).map((squad) => {
      const max = Math.max(1, squad.max.s + squad.max.a + squad.max.h);
      const health = squad.ships.reduce((least, ship) => ship.evacuated ? least : Math.min(least, (ship.s + ship.a + ship.h) / max), 1);
      return { squad, score: turretTargetScore(kind, squad.tactics?.signature ?? squad.power, health, PLANET_TURRET_HIT[kind][squad.col]) };
    }).sort((a, b) => b.score - a.score || a.squad.id - b.squad.id).slice(0, n * spec.maxTargets);
    if (!cands.length) continue;
    const wsum = cands.reduce((sum, item) => sum + item.score, 0) || 1;
    cands.forEach(({ squad: t, score }) => {
      const f = forceOfSq(foe, t);
      const dmg = dps * PLANET_TURRET_HIT[kind][t.col] * t.resistK * first * ROUND_S * (score / wsum) * (f?.withdrawing != null ? 0.5 : 1);
      if (dmg <= 0) return;
      sq.dealt += dmg;
      total += dmg;
      const firstLoss = !st.kills.some((x) => x.side === foeIdx);
      const killed = applyToSquad(t, dmg);
      for (let i = 0; i < killed; i++) st.kills.push({ round: st.round + 1, side: foeIdx, typeKey: t.typeKey, squadId: t.id, byOwner: null, bounty: t.bounty });
      if (killed && firstLoss) st.events.push({ round: st.round + 1, text: `${foe.label}首舰损失` });
    });
  }
  return total;
}

// ———————————————— 攻占进度（9.5） ————————————————

/** 占领时长（s）：防御开发表（含核心区 +1 h、首都 +2 h）；无主星球按 0 级 */
export const captureDurationS = (stats: Pick<DefenseStatsLike, 'captureTimeS'>): number => Math.max(1, Math.round(stats.captureTimeS));

/** 推进 dtS 秒 */
export const advanceCapture = (progress: number, dtS: number, durationS: number): number => Math.min(1, progress + dtS / Math.max(1, durationS));

/** 装置被毁后的衰减：每小时降总进度的 decayPerHour（10 个百分点，暂定按绝对值；规格“每小时衰减 10%”） */
export const decayCapture = (progress: number, dtS: number, decayPerHour: number): number => Math.max(0, progress - (decayPerHour * dtS) / 3600);

/** 按当前速度预计完成时刻 */
export const captureEtaAt = (progress: number, durationS: number, now: number): number => now + Math.ceil((1 - progress) * durationS) * 1000;

/** 每满 5% 发一次 captureProgress 事件（节流） */
export const captureStep5 = (progress: number): number => Math.floor(progress * 20 + 1e-9);

// ———————————————— 原住守卫（工程决定 9） ————————————————

export type GuardClass = 'normal' | 'rich' | 'relic';

/** 守卫档：遗迹星球 = 遗迹；任一方向潜力 5 星 = 富饶（规格没定义“富饶”，暂定）；其余普通 */
export function guardClassOf(p: Pick<PlanetDef, 'type' | 'potentials'>): GuardClass {
  if (p.type === 'relic') return 'relic';
  return Math.max(p.potentials.pop, p.potentials.ind, p.potentials.res, p.potentials.def) >= 5 ? 'rich' : 'normal';
}

/**
 * 守卫波次：复用探索战斗点（combat_t<档>）的守卫波次 + 首领一波；没有对应档（遗迹 = 团队空间档）时按 relicBase 用低一档的波次、数量 × countMult。
 */
export function guardWavesOf(pack: ConfigPack, cfg: SiegeConfig, cls: GuardClass): SiteWaveEntry[][] {
  let tier = cfg.guards.tier[cls];
  let mult = 1;
  const find = (t: number) => Object.values(pack.explorationSites).find((x) => x.kind === 'combat' && x.tier === t && x.guards?.length);
  let tpl = find(tier);
  if (!tpl && cfg.guards.relicBase) {
    tier = cfg.guards.relicBase.tier;
    mult = cfg.guards.relicBase.countMult;
    tpl = find(tier);
  }
  if (!tpl) return [];
  const waves = tpl.guards!.map((w) => w.map((e) => ({ npc: e.npc, count: Math.max(1, Math.round(e.count * mult)) })));
  if (tpl.boss) waves.push([{ npc: tpl.boss.npc, count: Math.max(1, Math.round(mult)) }]);
  return waves;
}

/** 守卫是否在场：从未清除，或清除已超过 7 天窗口 */
export const guardsPresent = (clearedAt: number | null, cfg: SiegeConfig, now: number): boolean => clearedAt == null || now >= clearedAt + cfg.guards.windowDays * 86_400_000;

/** 开疆拓土的贡献（PvE 5.5：普通 5,000、富饶 10,000、遗迹 20,000），按参与度分 */
export function splitByWeight(total: number, weights: Record<string, number>): Record<string, number> {
  const entries = Object.entries(weights).filter(([, w]) => w > 0);
  const sum = entries.reduce((n, [, w]) => n + w, 0);
  const out: Record<string, number> = {};
  if (sum <= 0 || total <= 0) return out;
  let given = 0;
  entries.sort((a, b) => b[1] - a[1] || Number(a[0]) - Number(b[0]));
  for (const [k, w] of entries) {
    const n = Math.floor((total * w) / sum);
    out[k] = n;
    given += n;
  }
  // 取整余数给参与度最高的
  if (entries.length && given < total) out[entries[0][0]] += total - given;
  return out;
}
