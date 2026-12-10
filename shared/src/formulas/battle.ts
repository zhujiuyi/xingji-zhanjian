import type { ConfigPack } from '../config/types';
import { advanceBattleAircraft,battleAircraftDps } from './aircraft';
import { CREW_OFFENSE, crewGradeOf, trainedCrew } from './crew';
import { MAX_DEPLOYMENTS_PER_ENGAGEMENT } from '../combatSystems/types';
import { commandEffect, strongestLinks } from './commandLinks';
import { REMOTE_REPAIR_FRACTION_PER_SECOND, turretHitChance } from './combat';
import { M0_SKILL_LEVEL } from './fitting';
import { hullCombatOf, REPAIR_HORIZON_S } from './military';
import { numericTactics, type NumericDeployment, type NumericTactics } from './numericTactics';
import { numericEwarMultiplier, routeCounterMultiplier } from './tacticalSystems';

/**
 * 数值结算（《舰船装配与战斗设计》第 7 章）。每轮同时计算双方输出，再扣除各中队血量及处理撤退。
 */

/** 每轮秒数（7.1） */
export const ROUND_S = 10;
/** 撤退方的撤离期（7.3 第 6 步：2 轮） */
export const WITHDRAW_ROUNDS = 2;

export type HullClassCol = 'frigate' | 'destroyer' | 'cruiser' | 'battlecruiser' | 'battleship' | 'capital' | 'super' | 'drone' | 'structure';
export type WeaponFamilyRow = 'turretS' | 'turretM' | 'turretL' | 'turretX' | 'missileS' | 'missileM' | 'missileL' | 'missileX' | 'drone' | 'subcraft' | 'fighter' | 'none';

const COLS: HullClassCol[] = ['frigate', 'destroyer', 'cruiser', 'battlecruiser', 'battleship', 'capital', 'super', 'drone', 'structure'];
/** 命中系数表（7.4，初始值） */
const HIT: Record<WeaponFamilyRow, number[]> = {
  turretS: [0.75, 0.8, 0.85, 0.9, 0.9, 0.9, 0.9, 0.45, 1],
  turretM: [0.35, 0.55, 0.8, 0.85, 0.9, 0.9, 0.9, 0.15, 1],
  turretL: [0.1, 0.25, 0.55, 0.75, 0.85, 0.9, 0.9, 0.03, 1],
  turretX: [0.01, 0.03, 0.1, 0.2, 0.35, 0.85, 0.9, 0, 1],
  missileS: [0.8, 0.9, 1, 1, 1, 1, 1, 0.5, 1],
  missileM: [0.4, 0.6, 0.9, 1, 1, 1, 1, 0.2, 1],
  missileL: [0.15, 0.3, 0.6, 0.85, 1, 1, 1, 0.05, 1],
  missileX: [0.02, 0.05, 0.15, 0.3, 0.5, 0.9, 1, 0, 1],
  drone: [0.7, 0.8, 0.85, 0.9, 0.9, 0.9, 0.9, 0.5, 1],
  subcraft: [0.85, 0.9, 0.95, 1, 1, 1, 1, 0.7, 1],
  fighter: [0.4, 0.55, 0.8, 0.9, 0.95, 1, 1, 0.3, 1],
  none: [0, 0, 0, 0, 0, 0, 0, 0, 0],
};

/** 舰级 → 命中表的列（民用舰按护卫计） */
export function hullCol(shipClass: string): HullClassCol {
  if ((COLS as string[]).includes(shipClass)) return shipClass as HullClassCol;
  if (shipClass === 'carrier' || shipClass === 'dreadnought') return 'capital';
  if (shipClass === 'supercarrier' || shipClass === 'titan') return 'super';
  return 'frigate';
}

export function hitCoef(family: WeaponFamilyRow, target: HullClassCol): number {
  return HIT[family][COLS.indexOf(target)];
}

/** 武器族：炮塔 / 导弹 × 尺寸（S 小、M 中、L 大）。 */
export function weaponFamilyOf(family: string | null, size: string | null): WeaponFamilyRow {
  if (family === 'turret') return size === 'M' ? 'turretM' : size === 'L' ? 'turretL' : 'turretS';
  if (family === 'missile') return size === 'M' ? 'missileM' : size === 'L' ? 'missileL' : 'missileS';
  return 'none';
}

/** 战力值（2.6）：√(EHP × 有效输出) / 10 */
export function combatPower(ehp: number, dps: number): number {
  return Math.sqrt(Math.max(0, ehp) * Math.max(0, dps)) / 10;
}

export interface LayerHp {
  crewService?:number;
  aircraft?:import('../combatSystems/types').BattleAircraftState;
  s: number;
  a: number;
  h: number;
  /** 数值结算中各所有者对这艘船造成的实际伤害，留给残骸归属。 */
  wreckDamage?: Record<string, number>;
  /** 撤离成功的舰船保留血量用于舰队存盘，场上不再参与战斗。 */
  evacuated?: boolean;
}

/** 结算里的一个中队。 */
export interface BSquad {
  /** 当前中队标准装配可提供的指挥链路；旧战报没有该字段。 */
  commandBonuses?: Record<string, number>;
  /** 玩家中队 = squadron.id；NPC 中队为负数 */
  id: number;
  fleetId: number | null;
  ownerId: number | null;
  typeKey: string;
  npcKey?: string;
  eliteCrew?: boolean;
  /** 上一轮输出权重最高的目标，交接时用于恢复锁定。 */
  lastTargetId?: number;
  repaired?: number;
  col: HullClassCol;
  family: WeaponFamilyRow;
  /** 单舰面板 DPS */
  dps: number;
  /** 单舰满血（已乘指挥官防御加成） */
  max: LayerHp;
  /** 单舰 原始血量 / EHP（抗性折算，7.3 第 1 步） */
  resistK: number;
  /** 单舰战力值（满血） */
  power: number;
  /** 每艘的当前血量（打死的移除） */
  ships: LayerHp[];
  startCount: number;
  /** NPC 每艘的赏金 */
  bounty: number;
  dealt: number;
  taken: number;
  /** M7b 前已保存的战斗可缺省；新中队按装配启用这些能力。 */
  tactics?: NumericTactics;
  /** 孵化作战单位的等效数量，随母舰数量和孵化速度更新。 */
  hatched?: number;
  hasEvacuated?: boolean;
  /** 部署件为可被打掉的独立目标，不记入宿主舰队的舰体损失。 */
  emplacements?: BSquad[];
  deployment?: NumericDeployment;
}

/** 结算里的一支舰队（玩家舰队）或 NPC 部队。 */
export interface BForce {
  /** 玩家舰队编号；NPC 部队为 null */
  fleetId: number | null;
  ownerId: number | null;
  commanderId: number | null;
  /** 指挥修正 */
  damageK: number;
  repairK?: number;
  supplyRepairMult?: number;
  /** 血量倍率（指挥官防御；写回数据库时除掉） */
  hpK: number;
  resist: number;
  /** 撤退阈值（已损失战力比例）；≥ 1 = 死守 */
  retreatAt: number;
  priority: 'large' | 'small' | 'logistics';
  startPower: number;
  /** 撤离期剩余轮数；null = 没在撤退 */
  withdrawing: number | null;
  /** 已撤离（离开战场） */
  gone: boolean;
  /** 撤离后已写回数据库、交还战略层 */
  released?: boolean;
  /** 撤离时被拦下的舰船只有本轮战斗机会。 */
  trapped?: boolean;
}

export interface BSide {
  marker?: Record<string, unknown>;
  label: string;
  forces: BForce[];
  squads: BSquad[];
  /** NPC 后续波次（前一波全灭后加入，7.3 第 7 步的“增援”） */
  waves: BSquad[][];
}

export interface BEvent {
  round: number;
  text: string;
}

export interface BattleKill {
  round: number;
  side: 0 | 1;
  typeKey: string;
  squadId: number;
  byOwner: number | null;
  bounty: number;
  wreckId?: number;
  wreck?: { ownerId: number | null; fleetId: number | null; victimOwnerId: number | null; npcKey?: string };
  /** 实时落地时由实际击毁位置生成残骸。 */
  realtime?: boolean;
}

export interface BState {
  round: number;
  sides: [BSide, BSide];
  events: BEvent[];
  /** 击毁记录：哪一方哪个中队的哪个型号被谁（所有者）打掉 */
  kills: BattleKill[];
  /** 每轮一帧（7.5 回放） */
  replay: { t: number; squads: { side: 'a' | 'b'; typeKey: string; x: number; y: number; hp: number; count: number }[] }[];
  /** 对 NPC 造成的伤害（按所有者，分赏金用） */
  damageByOwner: Record<string, number>;
  /** 战场每一方实际承受的伤害，按出手的玩家角色累计。 */
  characterDamageTaken?: [Record<string, number>, Record<string, number>];
  /** 高安星系禁用区域抑制场，远程和短程抑制器仍按装备折算。 */
  allowFields?: boolean;
  ended: null | { winner: 'a' | 'b' | 'draw' };
}

const totalHp = (h: LayerHp) => h.s + h.a + h.h;

export function recordCharacterBattleDamage(st: BState, targetSide: 0 | 1, ownerId: number | null | undefined, amount: number): void {
  if (ownerId == null || ownerId <= 0 || !Number.isFinite(amount) || amount <= 0) return;
  const damage = (st.characterDamageTaken ??= [{}, {}])[targetSide];
  damage[ownerId] = (damage[ownerId] ?? 0) + amount;
}

/** 中队当前存活数 */
export const alive = (q: BSquad) => q.ships.length;

function combatants(q: BSquad): number {
  return q.hasEvacuated ? q.ships.reduce((count, ship) => count + Number(!ship.evacuated), 0) : alive(q);
}

/** 中队当前战力值（按血量比例） */
export function squadPower(q: BSquad): number {
  const full = totalHp(q.max);
  if (full <= 0) return 0;
  return q.ships.reduce((s, h) => s + (q.power * totalHp(h)) / full, 0);
}

export function forcePower(side: BSide, f: BForce): number {
  return side.squads.filter((q) => q.fleetId === f.fleetId && q.ownerId === f.ownerId).reduce((s, q) => s + squadPower(q), 0);
}

const forceOf = (side: BSide, q: BSquad) => side.forces.find((f) => f.fleetId === q.fleetId && f.ownerId === q.ownerId)!;
const active = (side: BSide, q: BSquad) => combatants(q) > 0 && !forceOf(side, q).gone;

function combatSquads(side: BSide): BSquad[] {
  return side.squads.flatMap((q) => q.emplacements ? [q, ...q.emplacements] : [q]);
}

function placeEmplacements(side: BSide, round: number): void {
  const deployed = new Map<string, number>();
  const keysOf = (parent: BSquad): string[] => [
    ...(parent.fleetId != null ? [`fleet:${parent.fleetId}`] : []),
    ...(parent.ownerId != null && parent.ownerId > 0 ? [`player:${parent.ownerId}`] : []),
  ];
  for (const parent of side.squads) {
    if (!parent.emplacements?.length) continue;
    const count = parent.emplacements.reduce((n, squad) => n + combatants(squad), 0);
    for (const key of keysOf(parent)) deployed.set(key, (deployed.get(key) ?? 0) + count);
  }
  for (const parent of side.squads) {
    const deployments = parent.tactics?.deployments;
    if (!deployments?.length || !active(side, parent) || forceOf(side, parent).withdrawing != null) continue;
    for (const [i, item] of deployments.entries()) {
      if (round * ROUND_S < item.deployS || parent.emplacements?.some((unit) => unit.typeKey === item.typeKey)) continue;
      const keys = keysOf(parent);
      const occupied = Math.max(0, ...keys.map((key) => deployed.get(key) ?? 0));
      const count = Math.min(combatants(parent) * item.count, MAX_DEPLOYMENTS_PER_ENGAGEMENT - occupied);
      if (count <= 0) continue;
      const max = { s: item.shield, a: item.armor, h: item.structure };
      const squad: BSquad = { id: parent.id * 100 - i - 1, fleetId: parent.fleetId, ownerId: parent.ownerId, typeKey: item.typeKey,
        col: 'structure', family: 'turretM', dps: item.dps, max, resistK: 0.75, power: combatPower(totalHp(max) / 0.75, item.dps),
        ships: Array.from({ length: count }, () => ({ ...max })), startCount: count, bounty: 0, dealt: 0, taken: 0, deployment: item };
      (parent.emplacements ??= []).push(squad);
      for (const key of keys) deployed.set(key, (deployed.get(key) ?? 0) + count);
    }
  }
}

function tacticalPower(side: BSide): { total: number; ewar: number; detection: boolean } {
  let total = 0;
  let ewar = 0;
  let detection = false;
  for (const squad of side.squads) {
    if (!active(side, squad) || forceOf(side, squad).withdrawing != null) continue;
    const full = totalHp(squad.max);
    const power = full > 0 ? squad.ships.reduce((sum, ship) => sum + (ship.evacuated ? 0 : squad.power * totalHp(ship) / full), 0) : 0;
    total += power;
    if (squad.tactics?.ewar) ewar += power * (squad.tactics.route === 'qianwang' ? 2 : 1);
    if (squad.tactics?.detection) detection = true;
  }
  return { total, ewar, detection };
}

function roundDamagePerSecond(q: BSquad, target: BSquad, round: number,
  force: { count: number; crewStrength: number; fighter: number; uav: number },
  links?: Record<string,number>, enemyLinks?: Record<string,number>): number {
  const tactics = q.tactics;
  // 实时舰载单位和部署炮台只攻击舰船，部署件也以舰船实体参战。
  const staticStructure = target.col === 'structure' && !target.deployment;
  if (q.deployment && staticStructure) return 0;
  if (q.deployment && target.tactics) {
    const gun = q.deployment;
    // 部署炮台固定不动，目标机动时的角速度按标准横移速度折算（5.4、7.4）。
    const distance = target.tactics.approachRange;
    const hit = turretHitChance({ distance, optimal: gun.optimal, falloff: 0, tracking: gun.tracking,
      weaponSig: gun.weaponSig, targetSig: target.tactics.signature, angularVelocity: target.tactics.maxSpeed * 0.5 / distance });
    return force.count * q.dps * hit;
  }
  const opponent = target.tactics;
  // 双方选择不同交战距离时，接敌和重新接敌会占用本轮的一部分时间（6.1、6.4）。
  // 以双方距离差的一半和可用相对速度估算，不再把不同射程的所有中队都视为整轮在最佳射程。
  const repositionS = tactics && opponent ? Math.abs(tactics.approachRange * linkFactor(links,'weaponRange') - opponent.approachRange * linkFactor(enemyLinks,'weaponRange'))
    / Math.max(1, tactics.maxSpeed * linkFactor(links,'maxSpeed') + opponent.maxSpeed * linkFactor(enemyLinks,'maxSpeed')) / 2 : 0;
  const window = ROUND_S / (ROUND_S + repositionS);
  const setupDps = tactics?.siege && round * ROUND_S <= tactics.siege.setupS ? tactics.siege.dps : 0;
  // 每次瞬移会清掉在途导弹。按飞行时间占瞬移周期的比例折算损失。
  const inFlight = tactics?.missileSpeed ? tactics.approachRange / tactics.missileSpeed : 0;
  const afterBlink = opponent?.phaseBlinkIntervalS ? Math.max(0, 1 - inFlight / opponent.phaseBlinkIntervalS) : 1;
  // 数值血量已按平均抗性折算。棱镜仍有盾时补上腐蚀抗性的差值，从第二轮起按持续命中估计。
  const prism = round > 1 && (tactics?.corrosiveShare || q.hatched) && opponent?.prismCorrosionReduction
    && target.ships.find((ship) => !ship.evacuated)?.s
    ? opponent.prismCorrosionReduction : 0;
  let energyWindow = 1;
  if (tactics?.weaponEnergy && opponent?.neutralizers) {
    const encounterRange = Math.min(tactics.approachRange, opponent.approachRange);
    const drain = opponent.neutralizers.reduce((total, module) => total + (encounterRange <= module.range ? module.drainPerS : 0), 0);
    if (drain > 0) {
      // 把初始能量池分摊到交战时长，能量瓦解只影响需要供能的舰体武器。
      const { capacity, regeneration, draw, poweredShare } = tactics.weaponEnergy;
      const available = capacity / (round * ROUND_S) + regeneration - drain * (q.col === 'capital' ? 0.5 : 1);
      energyWindow -= poweredShare * (1 - Math.max(0, Math.min(1, available / draw)));
    }
  }
  const direct = force.crewStrength * Math.max(0, q.dps - setupDps) * hitCoef(q.family, target.col) * window * afterBlink
    * (tactics?.anchor && round > 1 ? 1.15 : 1) * (1 - prism * (tactics?.corrosiveShare ?? 0)) * energyWindow;
  if (!tactics || staticStructure) return direct;
  return direct
    + (q.hatched ?? 0) * tactics.hatchDps * hitCoef('subcraft', target.col) * (1 - prism)
    + force.fighter * hitCoef('fighter',target.col) + force.uav * hitCoef('missileS',target.col);
}

interface WreckAttribution {
  ownerId: number | null;
  onKill(owner: number | null): void;
  onDamage?(amount: number): void;
}

function wreckOwner(damage: Record<string, number>): number | null {
  const attackers = Object.entries(damage).map(([id, dealt]) => ({ id: Number(id), dealt }));
  attackers.sort((a, b) => Number(b.id > 0) - Number(a.id > 0) || b.dealt - a.dealt || a.id - b.id);
  return attackers[0]?.id || null;
}

/** 把伤害打给中队：先打血量最低的那艘，打死后溢出给下一艘（7.3 第 3 步）。返回打掉的艘数。 */
export function applyToSquad(q: BSquad, dmg: number, attribution?: WreckAttribution, links?: Record<string,number>): number {
  q.taken += dmg;
  q.ships.sort((x, y) => Number(!!x.evacuated) - Number(!!y.evacuated) || totalHp(x) - totalHp(y));
  let killed = 0;
  let left = dmg;
  while (left > 0 && q.ships.length) {
    const s = q.ships[0];
    if (s.evacuated) break;
    const before = left;
    const hpBefore = totalHp(s);
    for (const k of ['s', 'a', 'h'] as const) {
      const layer = k === 's' ? 'shield' : k === 'a' ? 'armor' : null;
      const factor = links && layer ? linkFactor(links,layer+'Hp') / (1 - (links[layer+'ResistAll'] ?? 0) / 100) : 1;
      const d = Math.min(s[k] * factor, left);
      s[k] = Math.max(0, s[k] - d / factor);
      left -= d;
      if (left <= 0) break;
    }
    if (attribution && left < before) {
      const hits = (s.wreckDamage ??= {});
      const key = String(attribution.ownerId ?? 0);
      hits[key] = (hits[key] ?? 0) + before - left;
      attribution.onDamage?.(hpBefore - totalHp(s));
    }
    if (s.h <= 1e-6) {
      q.ships.shift();
      killed++;
      attribution?.onKill(wreckOwner(s.wreckDamage ?? {}));
    } else break;
  }
  return killed;
}

function tackleCapacity(side: BSide, allowFields: boolean): number {
  let capacity = 0;
  for (const squad of side.squads) {
    if (!squad.tactics || !active(side, squad) || forceOf(side, squad).withdrawing != null) continue;
    capacity += combatants(squad) * (squad.tactics.tackle + (allowFields ? 5 * squad.tactics.fields : 0));
  }
  return capacity;
}

function finishWithdrawal(side: BSide, force: BForce, capacity: number, rand: () => number): { captured: number; capacity: number } {
  const leaving = side.squads.filter((squad) => forceOf(side, squad) === force).flatMap((squad) =>
    squad.ships.filter((ship) => !ship.evacuated).map((ship) => ({ squad, ship, fraction: totalHp(ship) / totalHp(squad.max) })));
  leaving.sort((a, b) => a.fraction - b.fraction || a.squad.id - b.squad.id);
  let captured = 0;
  for (const { squad, ship } of leaving) {
    if (capacity > 0) {
      capacity--;
      if (squad.tactics?.route !== 'xiangwei' || rand() >= 0.5) { captured++; continue; }
    }
    ship.evacuated = true;
    squad.hasEvacuated = true;
  }
  force.withdrawing = null;
  force.gone = captured === 0;
  force.trapped = captured > 0;
  return { captured, capacity };
}

/**
 * 结算一轮（7.3）。rand() 返回 [0,1)。修改 st 并返回本轮是否结束。
 * 输出_ij = 存活数 × 单舰 DPS × 命中系数 × 抗性系数_j × 指挥修正 × 首轮系数(0.5) × 随机(0.95～1.05) × 10 s，
 * 按优先目标分给敌方各中队；撤离中的舰队不输出，受到的伤害 ×0.5。
 */
const linkFactor = (links: Record<string,number> | undefined, attr: string) => 1 + (links?.[attr] ?? 0) / 100;

function fleetLinks(side: BSide): Map<number, Record<string,number>> {
  const byFleet = new Map<number,Record<string,number>>();
  for (const q of side.squads) {
    if (q.fleetId == null || !q.commandBonuses || !active(side,q) || forceOf(side,q).withdrawing != null) continue;
    const best = byFleet.get(q.fleetId) ?? {};
    for (const [attr,value] of Object.entries(q.commandBonuses)) if (Math.abs(value) > Math.abs(best[attr] ?? 0)) best[attr] = value;
    byFleet.set(q.fleetId,best);
  }
  return byFleet;
}

function repairRound(side: BSide): void {
  const available = side.squads.filter((squad) => active(side, squad) && forceOf(side, squad).withdrawing == null);
  const budgets = { s: 0, a: 0, h: 0 };
  const pulses = { s: 0, a: 0, h: 0 };
  const castsBySquad = new Map<BSquad, LayerHp>();
  for (const squad of available) {
    const factor = (forceOf(side, squad).repairK ?? 1) * ROUND_S * 0.8;
    const rates = squad.tactics?.remoteRepairPerS;
    if (!rates || !(rates.s || rates.a || rates.h)) continue;
    const cast = { s: rates.s * factor, a: rates.a * factor, h: rates.h * factor };
    const count = combatants(squad);
    castsBySquad.set(squad, cast);
    budgets.s += cast.s * count;
    budgets.a += cast.a * count;
    budgets.h += cast.h * count;
    const frequency = squad.tactics?.remoteRepairPulsesPerS;
    pulses.s = Math.max(pulses.s, frequency?.s ?? (rates.s > 0 ? 1 : 0));
    pulses.a = Math.max(pulses.a, frequency?.a ?? (rates.a > 0 ? 1 : 0));
    pulses.h = Math.max(pulses.h, frequency?.h ?? (rates.h > 0 ? 1 : 0));
  }
  for (const layer of ['s', 'a', 'h'] as const) {
    const remaining = budgets[layer];
    if (remaining <= 0) continue;
    let target: { squad: BSquad; ship: BSquad['ships'][number]; max: number; available: number } | undefined;
    let lowest = 1;
    for (const squad of available) {
      const max = squad.max[layer];
      if (max <= 0) continue;
      // 远程维修不能给自己施放，同中队的其他舰船仍能提供支援。
      const fromTeammates = remaining - (castsBySquad.get(squad)?.[layer] ?? 0);
      if (fromTeammates <= 0) continue;
      for (const ship of squad.ships) {
        if (ship.evacuated || ship[layer] / max >= lowest) continue;
        lowest = ship[layer] / max;
        target = { squad, ship, max, available: fromTeammates };
      }
    }
    if (!target) continue;
    const { ship, max } = target;
    // 同一中队集中受援，只有落地维修的模拟秒会占用 4% 额度；同秒叠加的维修量不能转存。
    const amount = Math.min(target.available, max - ship[layer], max * REMOTE_REPAIR_FRACTION_PER_SECOND * ROUND_S * pulses[layer]);
    ship[layer] += amount;
    target.squad.repaired = (target.squad.repaired ?? 0) + amount;
  }
}

export function resolveRound(st: BState, rand: () => number): boolean {
  if (st.ended) return true;
  st.round++;
  for(const side of st.sides)for(const q of side.squads){
    if(!q.tactics?.aircraft)continue;
    for(const carrier of q.ships)if(!carrier.evacuated)carrier.aircraft=advanceBattleAircraft(carrier.aircraft,q.tactics.aircraft,ROUND_S);
  }
  for (const side of st.sides) placeEmplacements(side, st.round);
  const powers = st.sides.map(tacticalPower);
  const groups = st.sides.map(combatSquads);
  const links = st.sides.map(fleetLinks);
  const finishWeight = new Map(groups.flat().map((squad) => {
    const max = Math.max(1, totalHp(squad.max));
    const hp = squad.ships.reduce((least, ship) => ship.evacuated ? least : Math.min(least, totalHp(ship)), max);
    return [squad, 2 - hp / max];
  }));
  // 先算双方输出（同时结算），再统一扣血
  const incoming = new Map<BSquad, { dmg: number; from: BSquad; side: 0 | 1 }[]>();
  for (const si of [0, 1] as const) {
    const me = st.sides[si];
    const foe = st.sides[1 - si];
    const targets = groups[1 - si].filter((q) => active(foe, q));
    if (!targets.length) continue;
    const ownPower = powers[si];
    const opposing = powers[1 - si];
    const ewar = numericEwarMultiplier(opposing.ewar, ownPower.total);
    for (const q of groups[si]) {
      if (!active(me, q)) continue;
      const f = forceOf(me, q);
      if (f.withdrawing != null) continue;
      const tactics = q.tactics;
      const force = {count:0,crewStrength:0,fighter:0,uav:0};
      let eliteShips = 0;
      for (const ship of q.ships) {
        if (ship.evacuated) continue;
        force.count++;
        if (ship.crewService != null) {
          ship.crewService = trainedCrew(ship.crewService, ROUND_S);
          const grade = crewGradeOf(ship.crewService);
          force.crewStrength += CREW_OFFENSE[grade];
          if (grade === 'elite') eliteShips++;
        } else {
          force.crewStrength++;
          if (q.eliteCrew) eliteShips++;
        }
        const air = ship.aircraft && battleAircraftDps(ship.aircraft);
        force.fighter += air ? air.fighter : tactics?.fighterDps ?? 0;
        force.uav += air ? air.uav : tactics?.uavDps ?? 0;
      }
      const route = tactics?.route;
      const first = st.round === 1 && route !== 'zhixie' ? 0.5 : 1;
      const ambush = tactics?.canAmbush && st.round <= 2 && !opposing.detection ? 1.3 : 1;
      if (tactics?.hatchLimit) q.hatched = Math.min(combatants(q) * tactics.hatchLimit,
        (q.hatched ?? 0) + ((f.supplyRepairMult ?? 1) >= 0.8 ? combatants(q) * tactics.hatchPerS * ROUND_S : 0));
      const weights = targets.map((t) => {
        const strength = t.power || 1;
        // 定点部署件留在展开点，进入交战距离的机动舰船通常更近（6.5）。
        const placement = t.deployment && f.priority !== 'logistics' ? 0.1 : 1;
        // “先打大船”把火力集中到高战力中队，减少各中队同时受损却很少损失整舰的偏差。
        const priority = f.priority === 'small' ? 1 / strength : f.priority === 'large' ? strength ** 2.25 : strength;
        return combatants(t) * priority * placement * (finishWeight.get(t) ?? 1);
      });
      const wsum = weights.reduce((a, b) => a + b, 0) || 1;
      if (q.dps > 0) {
        const strongest = weights.reduce((best, weight, index) => weight > weights[best] ? index : best, 0);
        q.lastTargetId = targets[strongest]?.id;
      }
      const base = f.damageK * first * ambush * ewar * (0.95 + rand() * 0.1) * ROUND_S;
      // 精英船员在低血量时短促超载，数值回合每三轮模拟一次热量允许的齐射。
      const eliteOverload = eliteShips && st.round % 3 === 0
        && q.ships.reduce((sum, ship) => sum + (ship.evacuated ? 0 : totalHp(ship)), 0) < totalHp(q.max) * force.count * 0.5
        ? 1 + 0.15 * eliteShips / Math.max(1, force.count) : 1;
      const superweapon = tactics?.superweapon;
      const charged = superweapon ? st.round - Math.ceil(superweapon.chargeS / ROUND_S) : -1;
      const superTarget = superweapon && (st.allowFields ?? true) && charged >= 0
        && charged % Math.ceil((superweapon.cooldownS + superweapon.chargeS) / ROUND_S) === 0
        ? targets.filter((t) => t.col === 'capital' || t.col === 'super' || t.col === 'structure').sort((a, b) => b.power - a.power)[0]
        : undefined;
      targets.forEach((t, k) => {
        const counter = routeCounterMultiplier(route, t.tactics?.route);
        const defense = t.tactics?.route === 'huidun' ? 0.9 : t.tactics?.route === 'xiangwei' ? 0.85 : 1;
        const mine = q.fleetId == null ? q.commandBonuses : links[si].get(q.fleetId);
        const theirs = t.fleetId == null ? t.commandBonuses : links[1-si].get(t.fleetId);
        const ordinary = base * eliteOverload * linkFactor(mine,'weaponDamage') * roundDamagePerSecond(q, t, st.round, force, mine, theirs) * counter * defense * (weights[k] / wsum);
        const alpha = t === superTarget && superweapon ? combatants(q) * superweapon.damage : 0;
        const dmg = (ordinary + alpha) * t.resistK;
        if (dmg <= 0) return;
        const list = incoming.get(t) ?? [];
        list.push({ dmg, from: q, side: si });
        incoming.set(t, list);
      });
    }
  }
  for (const [t, list] of incoming) {
    const sideIdx = groups[0].includes(t) ? 0 : 1;
    const side = st.sides[sideIdx];
    const f = forceOf(side, t);
    for (const hit of list) {
      const dmg = hit.dmg * (1 - Math.min(0.9, f.resist)) * (f.withdrawing != null ? 0.5 : 1);
      hit.from.dealt += dmg;
      if (t.fleetId == null && !t.deployment && hit.from.ownerId != null) st.damageByOwner[hit.from.ownerId] = (st.damageByOwner[hit.from.ownerId] ?? 0) + dmg;
      const firstLoss = !st.kills.some((k) => k.side === sideIdx);
      if (t.deployment) { applyToSquad(t, dmg); continue; }
      const command = t.fleetId == null ? t.commandBonuses : links[sideIdx].get(t.fleetId);
      const siegeArmor = t.tactics?.siege && st.round * ROUND_S > t.tactics.siege.setupS ? t.tactics.siege.armorResist : 0;
      const defenseLinks = siegeArmor ? { ...command, armorResistAll: (command?.armorResistAll ?? 0) + siegeArmor } : command;
      const killed = applyToSquad(t, dmg, {
        ownerId: hit.from.ownerId,
        onDamage: (amount) => recordCharacterBattleDamage(st, sideIdx, hit.from.ownerId, amount),
        onKill: (ownerId) => st.kills.push({
          round: st.round, side: sideIdx as 0 | 1, typeKey: t.typeKey, squadId: t.id, byOwner: hit.from.ownerId, bounty: t.bounty,
          wreck: { ownerId, fleetId: t.fleetId, victimOwnerId: t.ownerId, ...(t.npcKey ? { npcKey: t.npcKey } : {}) },
        }),
      }, defenseLinks);
      if (killed && firstLoss) st.events.push({ round: st.round, text: `${side.label}首舰损失` });
    }
  }
  for (const side of st.sides) for (const squad of side.squads) {
    const tactics = squad.tactics;
    if (tactics?.route !== 'huoti' || !active(side, squad)) continue;
    const trauma = (incoming.get(squad) ?? []).some(({ from }) => from.col === 'capital' || from.col === 'super' || from.tactics?.anchor);
    if (trauma) continue;
    for (const ship of squad.ships) {
      if (ship.evacuated) continue;
      ship.a = Math.min(squad.max.a, ship.a + squad.max.a * tactics.armorPerS * ROUND_S);
      ship.h = Math.min(squad.max.h, ship.h + squad.max.h * tactics.structurePerS * ROUND_S);
    }
  }
  for (const side of st.sides) repairRound(side);
  // 撤离期推进、撤退判定（6.7：已损失战力 ≥ 撤退条件）
  const tackles = st.sides.map((side) => tackleCapacity(side, st.allowFields ?? true));
  for (const [index, side] of st.sides.entries()) {
    let enemyTackle = tackles[1 - index];
    for (const f of side.forces) {
      if (f.gone) continue;
      if (f.withdrawing != null) {
        f.withdrawing--;
        if (f.withdrawing <= 0) {
          const result = finishWithdrawal(side, f, enemyTackle, rand);
          enemyTackle = result.capacity;
          const message = result.captured > 0 ? `撤离时 ${result.captured} 艘被跃迁抑制` : '撤离战场';
          st.events.push({ round: st.round, text: `${side.label}${f.fleetId != null ? `舰队 #${f.fleetId}` : ''}${message}` });
        }
        continue;
      }
      if (f.trapped || f.fleetId == null || f.retreatAt >= 1 || f.startPower <= 0) continue;
      const lost = 1 - forcePower(side, f) / f.startPower;
      if (lost >= f.retreatAt && forcePower(side, f) > 0) {
        f.withdrawing = WITHDRAW_ROUNDS;
        st.events.push({ round: st.round, text: `${side.label}舰队 #${f.fleetId} 损失 ${Math.round(lost * 100)}%，触发撤退` });
      }
    }
    // NPC 下一波
    if (side.waves.length && !side.squads.some((q) => alive(q) > 0 && q.fleetId == null)) {
      side.squads.push(...side.waves.shift()!);
      st.events.push({ round: st.round, text: `${side.label}增援到达` });
    }
  }
  st.replay.push(frameOf(st));
  const live = st.sides.map((side, index) => side.squads.some((q) => active(side, q)
    && (forceOf(side, q).withdrawing == null || tackles[1 - index] > 0)) || side.waves.length > 0);
  if (!live[0] || !live[1]) {
    st.ended = { winner: live[0] ? 'a' : live[1] ? 'b' : 'draw' };
    return true;
  }
  return false;
}

/** 回放帧：双方中队在抽象 2D 平面上排开，随轮数相向靠近。 */
export function frameOf(st: BState): BState['replay'][number] {
  const gap = Math.max(4_000, 30_000 - st.round * 3_000);
  const squads: BState['replay'][number]['squads'] = [];
  st.sides.forEach((side, si) => {
    const list = side.squads.filter((q) => q.startCount > 0);
    list.forEach((q, k) => {
      const full = totalHp(q.max) * Math.max(1, alive(q));
      const hp = full > 0 ? q.ships.reduce((s, h) => s + totalHp(h), 0) / full : 0;
      squads.push({ side: si === 0 ? 'a' : 'b', typeKey: q.typeKey, x: (si === 0 ? -1 : 1) * gap, y: (k - (list.length - 1) / 2) * 4_000, hp, count: alive(q) });
    });
  });
  return { t: st.round * ROUND_S, squads };
}

/**
 * 组一个结算中队：舰型按标准装配、技能 3 级取数值；pool 为中队合计血量（空 = 满血）；血量都乘 hpK（指挥官防御）。
 * 舰型或装配不存在时返回 null。
 */
export function buildSquad(
  pack: ConfigPack,
  o: { id: number; fleetId: number | null; ownerId: number | null; typeKey: string; npcKey?: string; count: number; hpK?: number; pool?: { shield?: number; armor?: number; hull?: number }; bounty?: number; crewService?: readonly number[] },
): BSquad | null {
  const hull = hullCombatOf(pack, o.typeKey);
  const ship = pack.ships[o.typeKey];
  if (!hull || !ship || o.count <= 0) return null;
  const k = o.hpK ?? 1;
  const pool = o.pool ?? {};
  const max = { s: hull.shield * k, a: hull.armor * k, h: hull.hull * k };
  const tactics = numericTactics(pack, ship, hull.fitting, M0_SKILL_LEVEL);
  const command = strongestLinks(pack.fittings[hull.fitting].modules.map((key) => pack.modules[key])
    .filter((m) => m?.family === 'commandLink').map((module) => ({module, multiplier:commandEffect(ship,M0_SKILL_LEVEL,[])})));
  // 保留自修折成 EHP 的既有口径，远程维修另按存活舰和承受上限折算。
  const ehp = tactics.activeEffectiveHp == null ? hull.ehp : tactics.activeEffectiveHp + hull.repairPerS * REPAIR_HORIZON_S;
  const craftDps = tactics.fighterDps + tactics.uavDps;
  const superDps = tactics.superweapon ? tactics.superweapon.damage / (tactics.superweapon.cooldownS + tactics.superweapon.chargeS) : 0;
  const per = {
    s: pool.shield != null ? (pool.shield / o.count) * k : max.s,
    a: pool.armor != null ? (pool.armor / o.count) * k : max.a,
    h: pool.hull != null ? (pool.hull / o.count) * k : max.h,
  };
  return {
    id: o.id,
    fleetId: o.fleetId,
    ownerId: o.ownerId,
    typeKey: o.typeKey,
    ...(o.npcKey ? { npcKey: o.npcKey } : {}),
    ...(o.npcKey && pack.npcs[o.npcKey]?.crewGrade === 'elite' ? { eliteCrew: true } : {}),
    col: hullCol(ship.class),
    family: weaponFamilyOf(hull.weaponFamily, hull.weaponSize),
    dps: hull.dps,
    ...(command.length ? { commandBonuses: Object.fromEntries(command.map((m) => [m.attr,m.value])) } : {}),
    max,
    resistK: ehp > 0 ? (hull.shield + hull.armor + hull.hull) / ehp : 1,
    power: combatPower(ehp, hull.dps + craftDps + superDps),
    ships: Array.from({ length: o.count }, (_, i) => ({ ...per, crewService: o.crewService?.[i] })),
    startCount: o.count,
    bounty: o.bounty ?? 0,
    dealt: 0,
    taken: 0,
    tactics,
  };
}
