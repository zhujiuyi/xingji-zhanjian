import type { ConfigPack, DamageVector, NpcBehavior } from '../config/types';
import type { Formation, Stance } from '../military/types';
import { add, len, type Vec3 } from '../math/vec3';
import { advanceBattleAircraft } from './aircraft';
import { CREW_OFFENSE, crewGradeOf, pilotPerformance, samplePilotRangeError, trainedCrew } from './crew';
import { MAX_DEPLOYMENTS_PER_ENGAGEMENT, type BattleDroneStock, type DroneStock } from '../combatSystems/types';
import { commandEffect, strongestLinks } from './commandLinks';
import { BASE_RESISTS, damageTotal, effectiveHp } from './combat';
import { deploymentPriority, phaseEvasionDamageMultiplier } from './deployables';
import { M0_SKILL_LEVEL } from './fitting';
import { hullCombatOf, REPAIR_HORIZON_S } from './military';
import { resistanceAfterArmorEtch, startNumericCorrosion, type NumericCorrosionHull, type NumericCorrosionState } from './numericCorrosion';
import { advanceEngagement, battleStartDistance, battleStartPosition, DAMAGE_TYPES, HP_LAYERS, linkFactor, numericPhaseAnchored,
  type NumericCombatant, type NumericEngagement, type NumericHit, type NumericMissile } from './numericEngagement';
import { numericTactics, type NumericDeployment, type NumericTactics } from './numericTactics';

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

export interface ObservedWeaponLock {
  targetSquadId: number;
  targetSlot: number;
  /** 锁定子舰时，上面的槽位是母舰，此处记录该母舰的子舰编组顺序。 */
  targetSubcraftSlot?: number;
  startedOffsetS: number;
  readyOffsetS: number;
  selected: boolean;
  weapons: { slot: number; once: boolean }[];
}

export interface LayerHp extends NumericCorrosionHull {
  /** Live lock state is authoritative only before another numeric round runs. */
  warmLocks?: { at: number; locks: ObservedWeaponLock[] };
  observedPhase?: import('./numericEngagement').PhaseTimers;
  observedSubcraft?: { at: number; state: import('../combatSystems/types').BattleSubcraftState };
  crewService?:number;
  aircraft?:import('../combatSystems/types').BattleAircraftState;
  drones?: BattleDroneStock;
  s: number;
  a: number;
  h: number;
  /** 数值结算中各所有者对这艘船造成的实际伤害，留给残骸归属。 */
  wreckDamage?: Record<string, number>;
  /** 撤离成功的舰船保留血量用于舰队存盘，场上不再参与战斗。 */
  evacuated?: boolean;
  prism?: Partial<Record<keyof DamageVector, { amount: number; at: number }>>;
  traumaUntil?: number;
  battleSlot?: number;
  position?: Vec3;
  velocity?: Vec3;
  rangeError?: number;
  phaseNoFireUntil?: number;
  /** 已交接部署件按类型保存宿主的剩余库存。 */
  deploymentStock?: Record<string, number>;
  /** 实时架设产生的独立部署件沿用其宿主槽位和实际架设时间。 */
  deploymentOwnerSlot?: number;
  deployReadyAt?: number;
  pointDefenseAt?: number;
  deploymentExpiresAt?: number;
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
  npcBehavior?: NpcBehavior;
  npcAttackRange?: number;
  eliteCrew?: boolean;
  /** 本轮选定的目标，交接时用于恢复锁定。 */
  lastTargetId?: number;
  /** 与实时战场锚点的相对位置，单位米。 */
  position?: Vec3;
  velocity?: Vec3;
  engagement?: NumericEngagement;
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
  /** 舰船使用实装战术能力；星球和部署件由其专用信息处理。 */
  tactics?: NumericTactics;
  /** 孵化作战单位的等效数量，随母舰数量和孵化速度更新。 */
  hatched?: number;
  hasEvacuated?: boolean;
  /** 部署件为可被打掉的独立目标，不记入宿主舰队的舰体损失。 */
  emplacements?: BSquad[];
  deployment?: NumericDeployment;
  deployReadyAt?: number;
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
  speedK?: number;
  alignK?: number;
  supplyRepairMult?: number;
  /** 血量倍率（指挥官防御；写回数据库时除掉） */
  hpK: number;
  resist: number;
  /** 撤退阈值（已损失战力比例）；≥ 1 = 死守 */
  retreatAt: number;
  priority: 'large' | 'small' | 'logistics';
  stance?: Stance;
  formation?: Formation;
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

export interface BState extends NumericCorrosionState {
  round: number;
  startDistance?: number;
  firstDamageAt?: number;
  finishedAt?: number;
  missiles?: NumericMissile[];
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

export function buildEmplacement(parent: BSquad, item: NumericDeployment, slot: number, count: number, at: number): BSquad {
  const max = { s: item.shield, a: item.armor, h: item.structure };
  const owners = item.interception ? parent.ships.filter((ship) => !ship.evacuated) : [];
  return {
    id: parent.id * 100 - slot - 1, fleetId: parent.fleetId, ownerId: parent.ownerId, typeKey: item.typeKey,
    col: 'structure', family: 'turretM', dps: item.dps, max, resistK: 0.75, power: combatPower(totalHp(max) / 0.75, item.dps),
    ships: Array.from({ length: count }, (_, battleSlot) => {
      const owner = owners[battleSlot];
      return owner ? { ...max, battleSlot, position: owner.position ?? parent.position, deploymentOwnerSlot: owner.battleSlot }
        : { ...max, battleSlot };
    }),
    startCount: count, bounty: 0, dealt: 0, taken: 0, deployment: item,
    position: parent.position, deployReadyAt: at + item.deployS,
  };
}

function placeEmplacements(side: BSide, group: NumericCombatant[], at: number, selectAgainstTarget: boolean, opponents: readonly NumericCombatant[]): NumericCombatant[] {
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
  const placements: NumericCombatant[] = [];
  for (const unit of group) {
    const parent = unit.squad;
    const stock = parent.tactics?.deployments;
    const target = unit.aim;
    if (!stock?.length || parent.emplacements?.length || !active(side, parent) || unit.force.withdrawing != null
      || (parent.velocity && len(parent.velocity) >= 20)) continue;
    const preferredSlot = (enemy: NumericCombatant): number => {
      const threat = { route: enemy.squad.tactics?.route, hatchLimit: enemy.squad.tactics?.hatchLimit ?? 0 };
      const priority = (item: NumericDeployment) => deploymentPriority(item.typeKey, !!item.pointDefense, threat);
      let slot = 0;
      for (let i = 1; i < stock.length; i++) if (priority(stock[i]) > priority(stock[slot])) slot = i;
      return slot;
    };
    const needsTarget = stock.length > 1 && opponents.some((enemy) =>
      enemy.count > 0 && !enemy.force.gone && preferredSlot(enemy) !== 0);
    if (selectAgainstTarget !== needsTarget || needsTarget && (!target?.count || target.force.gone)) continue;
    const slot = needsTarget ? preferredSlot(target!) : 0;
    const item = stock[slot];
    const keys = keysOf(parent);
    const occupied = Math.max(0, ...keys.map((key) => deployed.get(key) ?? 0));
    // 首件消耗每艘参与布防舰一件。中队后续走位不补发其它库存。
    const count = Math.min(combatants(parent), MAX_DEPLOYMENTS_PER_ENGAGEMENT - occupied);
    if (count <= 0) continue;
    const squad = buildEmplacement(parent, item, slot, count, at);
    (parent.emplacements ??= []).push(squad);
    placements.push({ squad, parent, side: unit.side, force: unit.force, count, crew: 1, elite: 0, aim: target, links: unit.links });
    for (const key of keys) deployed.set(key, (deployed.get(key) ?? 0) + count);
  }
  return placements;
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

/** 根据原始伤害构成、实际受击层与当前防御状态逐层扣除血量。 */
const applyEngagementHit = (st: BState, round = st.round): NumericHit => (source, target, vector, at, targetShip, corrosion) => {
  const q = target.squad;
  const tactics = q.tactics;
  const runtime = q.engagement;
  const defense = tactics?.defenses;
  const mask = defense?.slots.reduce((bits, slot, i) => bits | (Number((runtime?.activeUntil[slot] ?? 0) > at) << i), 0) ?? 0;
  const resists = defense?.resists[mask] ?? tactics?.resists ?? BASE_RESISTS;
  const braced = (runtime?.braceReady ?? Infinity) <= at;
  const brace = braced ? tactics?.modules.find((module) => module.family === 'anchorBrace')?.params?.armorResist ?? 10 : 0;
  const sieged = (runtime?.siegeReady ?? Infinity) <= at;
  const siegeArmor = sieged ? tactics?.siege?.armorResist ?? 0 : 0;
  const groupEvasion = (runtime?.evadeUntil ?? 0) > at ? runtime?.evadeK ?? 1 : 1;
  const withdrawalK = target.force.withdrawing == null ? 1 : 0.5;
  let appliedK: number | undefined;
  let fraction = 1;
  let dealt = 0;
  while (fraction > 1e-8 && target.count > 0) {
    let index = targetShip ? q.ships.indexOf(targetShip) : -1;
    let leastHp = Infinity;
    if (!targetShip) for (const [i, ship] of q.ships.entries()) {
      if (ship.evacuated) continue;
      const hp = totalHp(ship);
      if (hp < leastHp) { leastHp = hp; index = i; }
    }
    if (index < 0) break;
    const ship = q.ships[index];
    const observedPhase = ship.observedPhase;
    const evasion = (observedPhase?.evadeUntil ?? 0) > at ? Math.min(groupEvasion, observedPhase?.evadeK ?? 1) : groupEvasion;
    const anchored = evasion < 1 && numericPhaseAnchored(st.sides[1 - target.side], ship.position ?? q.position, at);
    const damageK = withdrawalK * phaseEvasionDamageMultiplier(evasion, anchored);
    if (damageK <= 0) break;
    if (appliedK !== damageK) {
      fraction = appliedK == null ? fraction * damageK : fraction / appliedK * damageK;
      appliedK = damageK;
    }
    const packet = corrosion && ship.battleSlot != null
      ? startNumericCorrosion(st, ship, {
        from: source.squad.id, to: q.id, side: source.side, sourceOwnerId: source.squad.ownerId, targetSlot: ship.battleSlot,
      }, vector, at)
      : vector;
    let actual = 0;
    let hitShield = false;
    for (const id of HP_LAYERS) {
      const shieldExtra = id === 's' ? ship.overShield ?? 0 : 0;
      if (ship[id] + shieldExtra <= 0) continue;
      const layer = id === 's' ? 'shield' : id === 'a' ? 'armor' : 'structure';
      const hpK = linkFactor(target.links, layer + 'Hp');
      const resistAdd = Math.min(0.9, target.force.resist) + (target.links?.[layer + 'ResistAll'] ?? 0) / 100;
      let effective = 0;
      for (const type of DAMAGE_TYPES) {
        const prism = id === 's' ? ship.prism?.[type] : undefined;
        const prismAdd = prism ? Math.max(0, prism.amount - Math.max(0, at - prism.at - 9) * (tactics?.params.prismStepPct ?? 2) / 100) : 0;
        const vulnerabilityAfterBrace = (1 - resists[layer][type] - resistAdd) * (1 - (id === 'a' ? brace : 0) / 100);
        const resistance = Math.min(0.8, Math.max(0, 1 - vulnerabilityAfterBrace + prismAdd + (id === 'a' ? siegeArmor : 0) / 100));
        const vulnerability = tactics || q.deployment
          ? 1 - (id === 'a' ? resistanceAfterArmorEtch(ship, resistance, at) : resistance)
          : q.resistK * (1 - Math.min(0.9, target.force.resist));
        effective += packet[type] * vulnerability;
      }
      if (effective <= 0) break;
      const absorbed = Math.min(shieldExtra, fraction * effective / hpK);
      if (absorbed) ship.overShield = shieldExtra - absorbed;
      const delta = Math.min(ship[id], fraction * effective / hpK - absorbed);
      ship[id] = Math.max(0, ship[id] - delta);
      actual += absorbed + delta;
      hitShield ||= id === 's' && absorbed + delta > 0;
      fraction = Math.max(0, fraction - (absorbed + delta) * hpK / effective);
      if (fraction <= 1e-8) break;
    }
    if (actual <= 0) break;
    dealt += actual;
    if (hitShield && tactics?.route === 'huidun') {
      const prism = ship.prism ??= {};
      for (const type of DAMAGE_TYPES) if (vector[type] > 0) {
        const previous = prism[type];
        const retained = previous ? Math.max(0, previous.amount - Math.max(0, at - previous.at - 9) * (tactics.params.prismStepPct ?? 2) / 100) : 0;
        prism[type] = { amount: Math.min((tactics.params.prismMaxPct ?? 20) / 100, retained + (tactics.params.prismStepPct ?? 2) / 100), at };
      }
    }
    if (tactics?.route === 'huoti' && actual >= q.max.a * (tactics.params.traumaThresholdPct ?? 8) / 100) {
      ship.traumaUntil = at + (tactics.params.traumaPauseS ?? 6);
    }
    if (!q.deployment) {
      const owners = ship.wreckDamage ??= {};
      const key = String(source.squad.ownerId ?? 0);
      owners[key] = (owners[key] ?? 0) + actual;
    }
    if (ship.h > 1e-6) break;
    q.ships.splice(index, 1);
    target.count--;
    if (!q.deployment) {
      if (!st.kills.some((kill) => kill.side === target.side)) st.events.push({ round, text: `${st.sides[target.side].label}首舰损失` });
      st.kills.push({
        round, side: target.side, typeKey: q.typeKey, squadId: q.id, byOwner: source.squad.ownerId, bounty: q.bounty,
        wreck: { ownerId: wreckOwner(ship.wreckDamage ?? {}), fleetId: q.fleetId, victimOwnerId: q.ownerId, ...(q.npcKey ? { npcKey: q.npcKey } : {}) },
      });
    }
    if (targetShip) break;
  }
  if (dealt <= 0) return;
  st.firstDamageAt ??= at;
  source.squad.dealt += dealt;
  q.taken += dealt;
  if (!q.deployment) recordCharacterBattleDamage(st, target.side, source.squad.ownerId, dealt);
  if (q.fleetId == null && !q.deployment && source.squad.ownerId != null) {
    const owner = source.squad.ownerId;
    st.damageByOwner[owner] = (st.damageByOwner[owner] ?? 0) + dealt;
  }
};

/** 轨道炮台通过同一逐层伤害入口结算，并在接下来的一轮推进前记账。 */
export function applyBattleDamage(st: BState, side: 0 | 1, from: BSquad, to: BSquad, damage: DamageVector, at: number): number {
  const targetSide = (1 - side) as 0 | 1;
  const source: NumericCombatant = { squad: from, force: forceOf(st.sides[side], from), side, count: combatants(from), crew: 1, elite: 0 };
  const target: NumericCombatant = { squad: to, force: forceOf(st.sides[targetSide], to), side: targetSide, count: combatants(to), crew: 1, elite: 0 };
  const before = to.taken;
  applyEngagementHit(st, st.round + 1)(source, target, damage, at);
  return to.taken - before;
}

export function battleCrewGrade(squad: BSquad, ship: LayerHp) {
  return ship.crewService == null ? squad.eliteCrew ? 'elite' : 'regular' : crewGradeOf(ship.crewService);
}

function engagementSquads(st: BState, start: number, rand: () => number, battleId?: number): [NumericCombatant[], NumericCombatant[]] {
  const gap = st.startDistance ??= battleStartDistance(st);
  const units = (si: 0 | 1): NumericCombatant[] => {
    const side = st.sides[si];
    const links = fleetLinks(side);
    side.squads.forEach((squad, index) => { squad.position ??= battleStartPosition(gap, si, index, side.squads.length); });
    return side.squads.flatMap((q) => {
      const force = forceOf(side, q);
      const collect = (squad: BSquad, parent?: BSquad): NumericCombatant => {
        squad.position ??= q.position;
        const unit: NumericCombatant = {
          squad, parent, force, side: si, count: force.gone ? 0 : combatants(squad), crew: 0, elite: 0,
          links: squad.fleetId == null ? squad.commandBonuses : links.get(squad.fleetId),
        };
        for (const [index, ship] of squad.ships.entries()) {
          if (ship.evacuated) continue;
          ship.battleSlot ??= index;
          if (squad.startCount > 1 && squad.tactics && !ship.position) {
            const angle = 2 * Math.PI * ship.battleSlot / squad.startCount;
            const radius = 600 * (ship.battleSlot + 1);
            ship.position = add(squad.position!, { x: radius * Math.cos(angle), y: 0, z: radius * Math.sin(angle) });
          }
          const grade = battleCrewGrade(squad, ship);
          const pilotKey = battleId == null ? undefined : { battleId, squadId: squad.id };
          if (squad.tactics) ship.rangeError ??= samplePilotRangeError(rand, grade, pilotKey, ship.battleSlot);
          unit.crew += CREW_OFFENSE[grade] * (squad.tactics ? pilotPerformance(grade, pilotKey, ship.battleSlot) : 1);
          if (grade === 'elite') unit.elite++;
        }
        if (unit.count) {
          unit.crew /= unit.count;
          unit.elite /= unit.count;
        }
        return unit;
      };
      if (active(side, q) && force.withdrawing == null) for (const ship of q.ships) {
        if (!ship.evacuated && ship.crewService != null) ship.crewService = trainedCrew(ship.crewService, ROUND_S);
        if (!ship.evacuated && q.tactics?.aircraft) ship.aircraft = advanceBattleAircraft(ship.aircraft, q.tactics.aircraft, ROUND_S);
      }
      return [collect(q), ...(q.emplacements ?? []).map((squad) => collect(squad, q))];
    });
  };
  const groups = [units(0), units(1)] as const;
  const opening = (si: 0 | 1): NumericCombatant[] => {
    const group = groups[si];
    if (!groups[1 - si].some((unit) => unit.count > 0)) return group;
    // 备货优先级无需辨别敌方时，沿用中队的开场部署顺序。
    const placed = new Map(placeEmplacements(st.sides[si], group, start, false, groups[1 - si]).map((unit) => [unit.parent, unit]));
    return group.flatMap((unit) => {
      const deployment = placed.get(unit.squad);
      return deployment ? [unit, deployment] : [unit];
    });
  };
  return [opening(0), opening(1)];
}

export function resolveRound(st: BState, rand: () => number, battleId?: number): boolean {
  if (st.ended) return true;
  // 子舰实况只在同轮交接使用，数值推进使用汇总编组。
  if (st.missiles?.some((missile) => missile.observedSubcraftTarget)) {
    st.missiles = st.missiles.filter((missile) => !missile.observedSubcraftTarget);
  }
  const start = st.round * ROUND_S;
  st.round++;
  const groups = engagementSquads(st, start, rand, battleId);
  const hit = applyEngagementHit(st);
  const deploy = () => {
    const ready = st.sides.map((side, i) => placeEmplacements(side, groups[i], start, true, groups[1 - i]));
    groups[0].push(...ready[0]);
    groups[1].push(...ready[1]);
    return ready.flat();
  };
  let at = start;
  for (; at < start + ROUND_S; at++) {
    advanceEngagement(st, groups, at + 1, rand, hit, at === start, deploy);
    if (groups.some((group) => !group.some((unit) => unit.count > 0 && !unit.squad.deployment))) break;
  }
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
    st.finishedAt = Math.min(at + 1, st.round * ROUND_S);
    st.ended = { winner: live[0] ? 'a' : live[1] ? 'b' : 'draw' };
    return true;
  }
  return false;
}

/** 回放使用战场坐标；本轮刚加入的中队先显示在初始位置。 */
export function frameOf(st: BState): BState['replay'][number] {
  const gap = battleStartDistance(st);
  const squads: BState['replay'][number]['squads'] = [];
  st.sides.forEach((side, si) => {
    const list = side.squads.filter((q) => q.startCount > 0);
    list.forEach((q, k) => {
      const full = totalHp(q.max) * Math.max(1, alive(q));
      const hp = full > 0 ? q.ships.reduce((s, h) => s + totalHp(h), 0) / full : 0;
      const pos = q.position ?? battleStartPosition(gap, si, k, list.length);
      squads.push({ side: si === 0 ? 'a' : 'b', typeKey: q.typeKey, x: pos.x, y: pos.z, hp, count: alive(q) });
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
  o: { id: number; fleetId: number | null; ownerId: number | null; typeKey: string; npcKey?: string; count: number; hpK?: number; pool?: { shield?: number; armor?: number; hull?: number }; bounty?: number; crewService?: readonly number[]; droneStock?: readonly (DroneStock | null)[] | null },
): BSquad | null {
  const hull = hullCombatOf(pack, o.typeKey);
  const ship = pack.ships[o.typeKey];
  if (!hull || !ship || o.count <= 0) return null;
  const npc = o.npcKey ? pack.npcs[o.npcKey] : undefined;
  const fitting = npc?.fitting ?? hull.fitting;
  const skill = npc?.crewGrade === 'recruit' ? 2 : M0_SKILL_LEVEL;
  const tactics = { ...numericTactics(pack, ship, fitting, skill) };
  const k = o.hpK ?? 1;
  const pool = o.pool ?? {};
  const max = { s: tactics.attrs.shieldHp * k, a: tactics.attrs.armorHp * k, h: tactics.attrs.structureHp * k };
  const command = strongestLinks(tactics.modules.filter((module) => module.family === 'commandLink').map((module) => ({ module, multiplier: commandEffect(ship, skill, []) })));
  // 战力展示仍使用装配口径，战斗中的维修由模块逐次结算。
  const tankHp = tactics.activeEffectiveHp ?? effectiveHp({ shield: tactics.attrs.shieldHp, armor: tactics.attrs.armorHp, structure: tactics.attrs.structureHp }, tactics.resists);
  const ehp = tankHp + hull.repairPerS * REPAIR_HORIZON_S;
  const craftDps = tactics.fighterDps + tactics.uavDps;
  const superDps = tactics.modules.reduce((total, module) => module.family === 'superweapon'
    ? total + (module.params?.alpha ?? 800_000) / ((module.params?.cooldownS ?? 900) + (module.params?.chargeS ?? 30)) : total, 0);
  const dps = tactics.modules.reduce((total, module) => module.damage ? total + damageTotal(module.damage) / module.cycleS : total, 0);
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
    ...(npc ? { npcKey: npc.key, npcBehavior: npc.behavior, npcAttackRange: npc.tactics?.attackRangeM ?? (npc.key === 'npc_raider' ? 1_000 : undefined) } : {}),
    ...(npc?.crewGrade === 'elite' ? { eliteCrew: true } : {}),
    col: hullCol(ship.class),
    family: weaponFamilyOf(tactics.mainWeapon?.family ?? hull.weaponFamily, tactics.mainWeapon?.size ?? hull.weaponSize),
    dps,
    ...(command.length ? { commandBonuses: Object.fromEntries(command.map((m) => [m.attr,m.value])) } : {}),
    max,
    resistK: tankHp > 0 ? (tactics.attrs.shieldHp + tactics.attrs.armorHp + tactics.attrs.structureHp) / tankHp : 1,
    power: combatPower(ehp, dps + craftDps + superDps),
    ships: Array.from({ length: o.count }, (_, i) => {
      const reserve = o.droneStock?.[i];
      return { ...per, crewService: o.crewService?.[i], ...(reserve ? { drones: { reserve, airborne: {} } } : {}) };
    }),
    startCount: o.count,
    bounty: o.bounty ?? 0,
    dealt: 0,
    taken: 0,
    tactics,
  };
}
