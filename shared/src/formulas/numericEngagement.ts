import type { DamageType, DamageVector, ModuleType } from '../config/types';
import type { BattleAircraftFlight, BattleSubcraftState } from '../combatSystems/types';
import { add, cross, dist, len, norm, scale, sub, v3, type Vec3 } from '../math/vec3';
import type { MoveCmd } from '../protocol/messages';
import { integrate } from '../sim/steering';
import { aircraftSurvivors, craftLaunchPosition, SUBCRAFT_GROUP_SIZE, SUBCRAFT_MOTION, SUBCRAFT_UNIT_HP, SUBCRAFT_WEAPON } from './aircraft';
import type { BForce, BSide, BSquad, BState, LayerHp, ObservedWeaponLock } from './battle';
import { applyDamage, BASE_RESISTS, damageTotal, lockTime, missileDamageFactor, REMOTE_REPAIR_FRACTION_PER_SECOND, scaleDamage, turretHitChance } from './combat';
import type { PointDefenseSpec } from './deployables';
import { closingDistance } from './motion';
import { tickNumericCorrosion } from './numericCorrosion';
import type { NumericModule } from './numericTactics';
import { AMBUSH_APPROACH_RANGE, AMBUSH_REVEAL_RANGE, ENGAGE_RADIUS, ewarEffectScale, isOffensiveEwar } from './tacticalSystems';

interface MissileLauncher {
  slot?: number;
  count: number;
}

export interface NumericMissile {
  from: number;
  to: number;
  side: 0 | 1;
  targetSlot?: number;
  /** 实时观测的子舰目标；targetSlot 指母舰。 */
  observedSubcraftTarget?: { at: number; groupSlot: number };
  at: number;
  damage: DamageVector;
  speed: number;
  flightTime: number;
  count: number;
  /** 同一数值齐射中，每艘舰发出并仍在飞行的枚数。 */
  launchers?: MissileLauncher[];
  explosionRadius: number;
  explosionVelocity: number;
}

interface CraftGroup {
  position: Vec3;
  ready: number;
}

export interface PhaseTimers {
  blinkAt?: number;
  evadeAt?: number;
  evadeUntil?: number;
  evadeK?: number;
  noFireUntil?: number;
}

/** 数值中队的战场进度，时间为开战以来的模拟秒。 */
export interface NumericEngagement extends PhaseTimers {
  energy: number;
  ambush?: { target: number; revealedAt?: number; lockAt?: number; blockedUntil?: number };
  due: number[];
  activeUntil: number[];
  target?: number;
  lockedAt?: number;
  weaponLocks?: Record<string, number>;
  weaponTargets?: (string | null)[];
  braceReady?: number;
  braceUnsets?: number;
  siegeReady?: number;
  phaseAnchoredUntil?: number;
  trackingUntil?: number;
  rangeK?: number;
  webUntil?: number;
  webK?: number;
  paintUntil?: number;
  paintK?: number;
  jamUntil?: number;
  jamSourceId?: number;
  observedJams?: { source?: { squadId: number; slot: number }; until: number }[];
  linkUntil?: number;
  energyLockUntil?: number;
  disableUntil?: number;
  intrusionTarget?: number;
  intrusionReady?: number;
  /** 原编制源舰和目标均为单舰时的入侵槽位。 */
  intrusionSlot?: number;
  decay?: number;
  nextHatchAt?: number;
  resonanceUntil?: number;
  resonanceK?: number;
  subcraft?: CraftGroup & { velocity?: Vec3; returningToParent?: true };
  subcraftDuel?: SubcraftDuelProgress;
  fighters?: Record<string, CraftGroup>;
  uavs?: Record<string, CraftGroup & { due: number[] }>;
  remotePending?: { slot: number; target: number; amount: number; layer: 'a' | 'h'; at: number }[];
}

export interface NumericCombatant {
  squad: BSquad;
  parent?: BSquad;
  force: BForce;
  side: 0 | 1;
  count: number;
  crew: number;
  elite: number;
  links?: Record<string, number>;
  aim?: NumericCombatant;
  support?: NumericCombatant;
  assignments?: { target: NumericCombatant; ship: LayerHp; launchers: LayerHp[] }[];
}

export const ZERO_DAMAGE: DamageVector = { kin: 0, therm: 0, exp: 0, cor: 0 };
export const DAMAGE_TYPES: readonly DamageType[] = ['kin', 'therm', 'exp', 'cor'];
export const HP_LAYERS = ['s', 'a', 'h'] as const;
export const sumHp = (hp: LayerHp): number => hp.s + hp.a + hp.h;
export const linkFactor = (links: NumericCombatant['links'], attr: string): number => 1 + (links?.[attr] ?? 0) / 100;
const squadState = (unit: NumericCombatant): NumericEngagement => unit.squad.engagement ??= {
  energy: unit.squad.tactics?.attrs.energyMax ?? 0, due: [], activeUntil: [],
};
const position = (unit: NumericCombatant): Vec3 => unit.squad.position!;
const velocity = (unit: NumericCombatant): Vec3 => unit.squad.velocity ?? v3();
const shieldRepair = (unit: NumericCombatant): boolean => !!unit.squad.tactics?.modules.some((module) => module.family === 'shieldBooster' || module.family === 'shieldOvercharger');
const staticStructure = (unit: NumericCombatant): boolean => unit.squad.col === 'structure' && !unit.squad.deployment;
const cap = (unit: NumericCombatant): number => unit.squad.tactics?.attrs.energyMax ?? 0;
const deadOrLeaving = (unit: NumericCombatant): boolean => unit.count === 0 || unit.force.gone;
const concealed = (unit: NumericCombatant): boolean => {
  const ambush = unit.squad.engagement?.ambush;
  return ambush != null && ambush.revealedAt == null;
};
const canAct = (unit: NumericCombatant): boolean => !deadOrLeaving(unit) && unit.force.withdrawing == null && !concealed(unit);
const independentWeaponLock = (source: NumericCombatant, target: NumericCombatant): boolean =>
  source.squad.startCount === 1 && target.squad.startCount === 1 && source.count === 1 && target.count === 1;
const tracks = (unit: NumericCombatant, at: number): number => (unit.squad.engagement?.trackingUntil ?? 0) > at ? unit.squad.engagement?.rangeK ?? 1 : 1;
const braceOf = (unit: NumericCombatant, weapon: NumericModule, at: number): Record<string, number> | undefined =>
  (unit.squad.engagement?.braceReady ?? Infinity) <= at && weapon.family === 'turret' && weapon.damage?.kin
    ? unit.squad.tactics?.modules.find((module) => module.family === 'anchorBrace')?.params : undefined;
const signal = (unit: NumericCombatant, at: number): number => {
  const tactics = unit.squad.tactics;
  const runtime = unit.squad.engagement;
  const propulsion = tactics?.modules.findIndex((module) => module.family === 'afterburner') ?? -1;
  const boosting = propulsion >= 0 && (runtime?.activeUntil[propulsion] ?? 0) > at;
  const painter = (runtime?.paintUntil ?? 0) > at ? runtime?.paintK ?? 1 : 1;
  const base = (boosting ? tactics?.propulsion?.signature ?? tactics?.attrs.signature : tactics?.attrs.signature) ??
    (staticStructure(unit) ? 8_000 : unit.squad.deployment?.weaponSig ?? 100);
  return base * painter;
};

/** 一处确定新战斗的双方站位，实时落地使用同一坐标。 */
export function battleStartDistance(st: BState): number {
  if (st.startDistance != null) return st.startDistance;
  const ranges = st.sides.flatMap((side) => side.squads.filter((q) => q.ships.length > 0).map((q) => q.tactics?.startRange ?? 0));
  const average = ranges.length ? ranges.reduce((a, b) => a + b, 0) / ranges.length : 10_000;
  return Math.max(5_000, Math.min(40_000, average));
}

export function battleStartPosition(distance: number, side: number, index: number, count: number): Vec3 {
  return { x: (side === 0 ? -1 : 1) * distance / 2, y: 0, z: (index - (count - 1) / 2) * 3_000 };
}

function angularVelocity(source: NumericCombatant, target: NumericCombatant): number {
  const los = sub(position(target), position(source));
  const distance = len(los);
  return distance <= 1 ? 0 : len(cross(sub(velocity(target), velocity(source)), scale(los, 1 / distance))) / distance;
}

const targetGap = (source: NumericCombatant, target: NumericCombatant): number =>
  Math.max(0, dist(position(source), position(target)) - (staticStructure(target) ? target.squad.tactics?.radius ?? 0 : 0));

const formationRange = { line: 1, wedge: 0.85, sphere: 1.15, spread: 1 };
const formationSpread = { line: 1, wedge: 0.8, sphere: 1, spread: 1.8 };
const placement = (unit: NumericCombatant): boolean => !!unit.squad.tactics?.deployments.length;

function intent(unit: NumericCombatant, foe: NumericCombatant, at: number) {
  const q = unit.squad;
  const own = q.tactics;
  const theirs = foe.squad.tactics;
  const weapon = own?.mainWeapon;
  const hostile = theirs?.mainWeapon;
  const stance = unit.force.stance ?? 'balanced';
  const missileRange = weapon?.missile ? weapon.range : 0;
  const optimal = Math.max(1_000, weapon ? weapon.optimal ?? 0.6 * missileRange : 5_000);
  const falloff = weapon?.falloff ?? 0.2 * missileRange;
  const base = stance === 'aggressive' ? Math.max(800, optimal * 0.8) : stance === 'cautious' ? optimal + 0.5 * falloff : optimal;
  let range = q.npcAttackRange ?? base * formationRange[unit.force.formation ?? 'line'];
  const phaseClose = own?.route === 'xiangwei' && stance !== 'cautious' && weapon?.family === 'turret' && hostile?.family === 'turret'
    && (hostile.tracking ?? 0) < (weapon.tracking ?? 0) * 0.6
    ? Math.max(own.radius + (theirs?.radius ?? 0) + 800, optimal * 0.2) : undefined;
  if (phaseClose != null) range = Math.min(range, phaseClose);
  const drain = own?.route === 'qianwang' && ((hostile?.cost ?? 0) > 0 || theirs?.hatchLimit)
    ? own.modules.find((module) => module.family === 'energyNeutralizer') : undefined;
  const intrusion = own?.route === 'qianwang' && theirs?.route !== 'zhixie' && (theirs?.hatchLimit || placement(foe))
    ? own.modules.find((module) => module.family === 'intrusionLink') : undefined;
  const utilityRange = drain?.range ?? intrusion?.range;
  if (utilityRange != null) range = Math.min(range, utilityRange * 0.95);
  const swarm = own?.route === 'chongqun' && !!own.hatchLimit;
  const rangeK = tracks(unit, at) * linkFactor(unit.links, 'weaponRange');
  const firingRange = Math.min(missileRange * rangeK, own?.attrs.lockRange ?? Infinity);
  const swarmTurret = swarm && hostile?.family === 'turret' && !shieldRepair(foe);
  const hostileBrace = hostile && braceOf(foe, hostile, at);
  const hostileRangeK = tracks(foe, at) * linkFactor(foe.links, 'weaponRange') * (hostileBrace ? 1 + (hostileBrace.kinRange ?? 30) / 100 : 1);
  const swarmKites = swarmTurret && (!firingRange || hostile.range * hostileRangeK >= 0.9 * firingRange);
  const controlCarrier = own?.route === 'zhixie' && !!own.attrs.uavBay;
  const outranges = own?.route === 'tiebi' && weapon?.family === 'turret' && hostile?.family === 'turret'
    && optimal > 2.5 * Math.max(1, hostile.optimal ?? 0) && !theirs?.modules.some((module) => module.family === 'phaseBlink');
  const evadeMissiles = own?.route === 'xiangwei' && hostile?.family === 'missile';
  if (swarmKites) range = Math.max(range, 40_000, Math.min(55_000, ((hostile.optimal ?? 0) + 1.7 * (hostile.falloff ?? 0)) * hostileRangeK));
  else if (swarm && firingRange) range = Math.max(range, (swarmTurret ? 0.9 : 0.82) * firingRange);
  if (controlCarrier && firingRange) range = Math.max(range, firingRange * 0.9);
  if (weapon && !swarmKites && utilityRange == null) range = Math.min(range, weapon.range * rangeK * 0.95, own!.attrs.lockRange * 0.95);
  const d = targetGap(unit, foe);
  const threatened = controlCarrier && d < Math.max(25_000, hostile?.range ?? 0);
  const retreating = swarmKites || outranges || threatened;
  const needGap = retreating && d < range - 2_000;
  const weaponReach = weapon ? Math.min(weapon.range * rangeK, own!.attrs.lockRange) : Infinity;
  const outOfRange = !retreating && !controlCarrier && Number.isFinite(weaponReach) && d > Math.max(weaponReach, 52_000);
  const propulsionRange = utilityRange == null ? range * 2.5 : Math.min(range * 2.5, utilityRange * 0.98);
  return {
    range: Math.max(800, range), phaseClose, outranges, optimal,
    pilotRange: utilityRange == null && !swarm && !controlCarrier && phaseClose == null && (q.npcAttackRange == null || q.npcKey === 'npc_raider'),
    boost: needGap || evadeMissiles || outOfRange || d > propulsionRange,
    keepRange: staticStructure(foe) || swarmTurret || controlCarrier || outranges || evadeMissiles || utilityRange != null
      || q.npcBehavior === 'ranged' || q.npcBehavior === 'electronic' || q.npcBehavior === 'guard',
  };
}

function useModule(state: NumericEngagement, module: NumericModule, slot: number, at: number, cost = module.cost): boolean {
  if ((state.due[slot] ?? 0) > at || state.energy < cost || (state.disableUntil ?? 0) > at) return false;
  state.energy -= cost;
  state.due[slot] = at + module.cycleS;
  state.activeUntil[slot] = state.due[slot];
  return true;
}

function movement(unit: NumericCombatant, at: number, aim = unit.aim): { ship?: LayerHp; pos: Vec3; vel: Vec3 }[] {
  const q = unit.squad;
  const t = q.tactics;
  if (!t || q.deployment || !unit.count) return [];
  const rt = squadState(unit);
  const enemy = aim && !deadOrLeaving(aim) ? aim : undefined;
  const course = enemy && intent(unit, enemy, at);
  const gap = enemy ? targetGap(unit, enemy) : 0;
  const brace = t.modules.find((module) => module.family === 'anchorBrace');
  if (brace && course && enemy && canAct(unit)) {
    const delay = Math.max(1, (brace.params?.deployS ?? 15) + t.anchorDelayAdj);
    const hostile = enemy.squad.tactics;
    const enemyRt = enemy.squad.engagement;
    const propulsionSlot = hostile?.modules.findIndex((module) => module.family === 'afterburner') ?? -1;
    const booster = propulsionSlot >= 0 && (enemyRt?.activeUntil[propulsionSlot] ?? 0) > at ? hostile?.propulsion : undefined;
    const speed = (booster?.speed ?? hostile?.attrs.maxSpeed ?? 0) * (enemy.force.speedK ?? 1) * linkFactor(enemy.links, 'maxSpeed')
      * ((enemyRt?.webUntil ?? 0) > at ? enemyRt?.webK ?? 1 : 1);
    const tau = (booster?.tau ?? hostile?.tau ?? 1) * (enemy.force.alignK ?? 1) * linkFactor(enemy.links, 'alignTime');
    const stationary = delay * (rt.braceReady == null ? 2 : 1);
    const shortest = (rt.braceReady == null ? 0.9 : 0.65) * course.optimal
      + closingDistance(position(unit), position(enemy), velocity(enemy), speed, tau, stationary);
    const canBrace = !!t.mainWeapon && gap <= t.mainWeapon.range * tracks(unit, at)
      && (!course.outranges || gap >= shortest);
    if (canBrace && rt.braceReady == null) rt.braceReady = at + delay;
    if (!canBrace && rt.braceReady != null && rt.braceUnsets == null) rt.braceUnsets = at + delay;
    if ((rt.braceUnsets ?? Infinity) <= at) {
      rt.braceReady = undefined;
      rt.braceUnsets = undefined;
    }
  }
  const ships = q.ships.filter((ship) => !ship.evacuated);
  // at 是本步结束时刻；充能中整步保持现有坐标。
  const charging = t.modules.some((module, slot) => module.family === 'superweapon' && (rt.activeUntil[slot] ?? 0) > at - 1);
  if (rt.braceReady != null || rt.siegeReady != null || charging) return ships.map((ship) => ({ ship, pos: ship.position ?? position(unit), vel: v3() }));
  const ambush = concealed(unit);
  const propSlot = ambush ? -1 : t.modules.findIndex((module) => module.family === 'afterburner');
  if (propSlot >= 0 && (course?.boost || unit.force.withdrawing != null) && rt.energy > t.attrs.energyMax * 0.3) useModule(rt, t.modules[propSlot], propSlot, at);
  const boosted = propSlot >= 0 && (rt.activeUntil[propSlot] ?? 0) > at ? t.propulsion : undefined;
  const speed = (boosted?.speed ?? t.attrs.maxSpeed) * (unit.force.speedK ?? 1) * linkFactor(unit.links, 'maxSpeed')
    * ((rt.webUntil ?? 0) > at ? rt.webK ?? 1 : 1);
  let cmd: MoveCmd = { kind: 'stop' };
  let toward = enemy;
  if (enemy && unit.force.withdrawing != null) cmd = { kind: 'direction', dir: sub(position(unit), position(enemy)) };
  else if (ambush && enemy) cmd = { kind: 'keepRange', target: enemy.squad.id, range: AMBUSH_APPROACH_RANGE };
  else if (unit.support && unit.support !== unit) {
    toward = unit.support;
    const shortest = Math.min(8_000, ...t.modules.filter((module) => repairLayer(module) && remoteRepair(module)).map((module) => module.range * 0.8));
    cmd = { kind: 'keepRange', target: toward.squad.id, range: shortest };
  } else if (enemy && course) {
    cmd = course.keepRange ? { kind: 'keepRange', target: enemy.squad.id, range: course.range }
      : { kind: 'orbit', target: enemy.squad.id, radius: course.range };
  }
  const tau = (boosted?.tau ?? t.tau) * (unit.force.alignK ?? 1) * linkFactor(unit.links, 'alignTime');
  const movementFor = (ship: LayerHp, target?: LayerHp, foe = toward) => {
    let order = cmd;
    if (!ambush && !unit.support && course?.pilotRange) {
      const k = 1 + (ship.rangeError ?? 0) * formationSpread[unit.force.formation ?? 'line'];
      if (cmd.kind === 'orbit') order = { ...cmd, radius: cmd.radius * k };
      if (cmd.kind === 'keepRange') order = { ...cmd, range: cmd.range * k };
    }
    return { ship, ...integrate({
      pos: ship.position ?? position(unit), vel: ship.velocity ?? velocity(unit), radius: t.radius,
      maxSpeed: speed, speedFrac: 1, tau,
    }, order, foe ? { pos: target?.position ?? position(foe), vel: target?.velocity ?? velocity(foe), radius: foe.squad.tactics?.radius ?? 0 } : null, 1, 1) };
  };
  // 单舰已经选定子舰编组时，沿该编组的实际位置和速度移动。
  if (aim !== unit.aim || unit.support || unit.force.withdrawing != null || !unit.assignments?.length) return ships.map((ship) => movementFor(ship));
  const moves = unit.assignments.flatMap(({ target, ship, launchers }) => launchers.flatMap((launcher) =>
    launcher.h > 1e-6 && !launcher.evacuated ? [movementFor(launcher, ship.h > 1e-6 ? ship : undefined, target)] : []));
  return moves.length === ships.length ? moves : ships.map((ship) => movementFor(ship));
}

function targetScore(shooter: NumericCombatant, target: NumericCombatant): number {
  const q = target.squad;
  const gun = shooter.squad.tactics?.mainWeapon;
  const distance = targetGap(shooter, target);
  const range = (gun?.range ?? 20_000) * 0.6;
  const cls = { frigate: 1, destroyer: 2, cruiser: 3, battlecruiser: 4, battleship: 5, capital: 6, super: 7, drone: 1, structure: 5 }[q.col];
  const priority = shooter.force.priority === 'small' ? 8 - cls : shooter.force.priority === 'large' ? cls
    : q.tactics?.modules.some(remoteRepair) ? 3 : q.tactics?.ewar ? 2 : 1;
  const injured = q.ships.find((ship) => !ship.evacuated);
  const focus = 2 - (injured ? sumHp(injured) : 0) / Math.max(1, sumHp(q.max));
  const proximity = distance <= range ? 1 : distance <= range * 1.5 ? 0.5 : 0.1;
  const hit = gun?.family === 'turret' ? turretHitChance({
    distance: Math.min(distance, gun.optimal ?? 0), optimal: gun.optimal ?? 0, falloff: gun.falloff ?? 0,
    tracking: gun.tracking ?? 0, weaponSig: gun.weaponSig ?? 1,
    targetSig: q.tactics?.attrs.signature ?? 100, angularVelocity: angularVelocity(shooter, target),
  }) : 1;
  const infantry = placement(target) || !!q.tactics?.hatchLimit;
  const linked = shooter.squad.tactics?.route === 'qianwang' && q.tactics?.route !== 'zhixie' && infantry ? 2 : 1;
  return priority * focus * proximity * Math.max(0.05, hit) * linked * (q.deployment ? 0.25 : 1);
}

function numericJammed(rt: NumericEngagement, at: number): boolean {
  return (rt.jamUntil ?? 0) > at || !!rt.observedJams?.some((jam) => jam.until > at);
}

function canLockWhileJammed(unit: NumericCombatant, target: NumericCombatant, at: number, targetSlot?: number): boolean {
  const rt = squadState(unit);
  const jammed = (rt.jamUntil ?? 0) > at;
  if (jammed && rt.jamSourceId === target.squad.id) return true;
  if (!rt.observedJams?.length) return !jammed;
  const slot = targetSlot ?? unit.assignments?.find((assignment) => assignment.target === target)?.ship.battleSlot
    ?? (target.count === 1 ? target.squad.ships.find((hull) => !hull.evacuated)?.battleSlot : undefined);
  let blocked = jammed;
  for (const { source, until } of rt.observedJams) {
    if (until <= at) continue;
    if (source && source.squadId === target.squad.id && source.slot === slot) return true;
    blocked = true;
  }
  return !blocked;
}

function setTarget(unit: NumericCombatant, targets: NumericCombatant[], at: number): void {
  const rt = squadState(unit);
  if (rt.observedJams) {
    rt.observedJams = rt.observedJams.filter((jam) => jam.until > at);
    if (!rt.observedJams.length) delete rt.observedJams;
  }
  const ranked = targets.filter((other) => !deadOrLeaving(other) && !concealed(other)).map((other) => ({ other, score: targetScore(unit, other) }))
    .sort((a, b) => b.score - a.score);
  let target = ranked[0]?.other;
  unit.assignments = [];
  if (target && unit.squad.dps > 0) {
    const launchers = unit.squad.ships.filter((ship) => !ship.evacuated);
    let assigned = 0;
    const counts = new Map<NumericCombatant, number>();
    for (const { other } of ranked) {
      if (assigned >= launchers.length) break;
      const estimatedTenSeconds = unit.squad.dps * 10;
      for (const ship of other.squad.ships) {
        if (ship.evacuated) continue;
        // 和实时中队一样，在预计十秒输出超过 1.3 倍目标剩余 EHP 后检查下一个目标。
        const quota = Math.max(1, Math.ceil(1.3 * sumHp(ship) / Math.max(1, other.squad.resistK * estimatedTenSeconds)));
        const selected = launchers.slice(assigned, assigned + quota);
        unit.assignments.push({ target: other, ship, launchers: selected });
        counts.set(other, (counts.get(other) ?? 0) + selected.length);
        assigned += selected.length;
        if (assigned >= launchers.length) break;
      }
    }
    if (assigned < launchers.length) {
      const fallback = unit.assignments[0];
      if (fallback) fallback.launchers.push(...launchers.slice(assigned));
      else {
        const ship = target.squad.ships.find((ship) => !ship.evacuated);
        if (ship) unit.assignments.push({ target, ship, launchers });
      }
    }
    let most = 0;
    for (const [other, count] of counts) if (count > most) { target = other; most = count; }
  }
  unit.aim = target;
  unit.squad.lastTargetId = target?.squad.id;
  if (rt.target !== target?.squad.id) {
    rt.target = target?.squad.id;
    rt.lockedAt = undefined;
  }
  const previous = rt.weaponLocks;
  rt.weaponLocks = {};
  for (const { target: foe, ship } of unit.assignments) {
    const lockKey = `${foe.squad.id}:${ship.battleSlot}`;
    const started = previous?.[lockKey];
    if (started != null) rt.weaponLocks[lockKey] = started;
  }
  if (unit.squad.tactics?.shipClass === 'titan') {
    for (const [slot, module] of unit.squad.tactics.modules.entries()) {
      const key = rt.weaponTargets?.[slot];
      if (module.family === 'superweapon' && key && (rt.activeUntil[slot] ?? 0) >= at && previous?.[key] != null) {
        rt.weaponLocks[key] = previous[key];
      }
    }
  }
  if (target && rt.lockedAt == null && (!independentWeaponLock(unit, target) || (rt.evadeUntil ?? 0) <= at)
    && targetGap(unit, target) <= (unit.squad.tactics?.attrs.lockRange ?? Infinity)
    && canLockWhileJammed(unit, target, at)) {
    rt.lockedAt = lockCompletion(unit, target, at);
  }
}

function lockCompletion(unit: NumericCombatant, target: NumericCombatant, at: number): number | undefined {
  if (concealed(unit) || concealed(target)) return undefined;
  const t = unit.squad.tactics;
  const ambush = unit.squad.engagement?.ambush;
  const revealedAt = ambush?.revealedAt;
  let multiplier = 1;
  if (revealedAt != null) {
    const cloak = t?.modules.find((module) => module.family === 'coherentCloak');
    if (at < (ambush?.lockAt ?? revealedAt + (cloak?.params?.revealLockDelayS ?? 5))) return undefined;
    if (at < revealedAt + (t?.params.decloakWindowS ?? 0)) multiplier += (t?.params.decloakLockTimePct ?? 0) / 100;
  }
  return at + Math.ceil(lockTime(t?.attrs.lockTimeBase ?? 1, signal(target, at)) * multiplier);
}

function updateLock(unit: NumericCombatant, at: number): boolean {
  const target = unit.aim;
  if (!target || deadOrLeaving(target)) return false;
  const rt = squadState(unit);
  const inRange = targetGap(unit, target) <= (unit.squad.tactics?.attrs.lockRange ?? Infinity);
  const independent = independentWeaponLock(unit, target);
  if (!inRange || !canLockWhileJammed(unit, target, at)
    || !independent && (target.squad.engagement?.evadeUntil ?? 0) > at) {
    rt.lockedAt = undefined;
    return false;
  }
  if (rt.lockedAt == null && independent && (rt.evadeUntil ?? 0) > at) return false;
  rt.lockedAt ??= lockCompletion(unit, target, at);
  return rt.lockedAt != null && rt.lockedAt <= at;
}

function readyShots(st: BState, unit: NumericCombatant, at: number): boolean {
  return st.missiles?.some((missile) => missile.side !== unit.side && missile.to === unit.squad.id
    && missile.at >= at && missile.at <= at + 4) ?? false;
}

/** 锚定场从完成架设起覆盖炮台周围的配置半径。 */
export function numericPhaseAnchored(enemy: BSide, pos: Vec3 | undefined, at: number): boolean {
  if (!pos) return false;
  return enemy.squads.some((parent) => {
    const force = enemy.forces.find((item) => item.fleetId === parent.fleetId && item.ownerId === parent.ownerId);
    return parent.emplacements?.some((emplacement) => {
      const range = emplacement.deployment?.phaseAnchorRange ?? 0;
      return range > 0 && emplacement.ships.some((ship) => {
        const origin = ship.position ?? emplacement.position;
        return ship.h > 0 && !ship.evacuated && (!force?.gone || ship.deploymentExpiresAt != null)
          && (ship.deploymentExpiresAt ?? Infinity) > at && (ship.deployReadyAt ?? emplacement.deployReadyAt ?? 0) <= at
          && !!origin && dist(pos, origin) <= range;
      });
    });
  });
}

function phaseManeuver(st: BState, unit: NumericCombatant, at: number): void {
  const q = unit.squad;
  const t = q.tactics;
  const enemy = unit.aim;
  if (t?.route !== 'xiangwei' || !enemy || !canAct(unit)) return;
  const rt = squadState(unit);
  const blink = t.modules.find((module) => module.family === 'phaseBlink');
  const close = intent(unit, enemy, at);
  const gap = targetGap(unit, enemy);
  const incoming = readyShots(st, unit, at);
  const blinkRange = (blink?.params?.rangeKm ?? 0) * 1_000;
  const closing = close.phaseClose != null && gap - close.phaseClose >= 4_000;
  const chase = enemy.squad.tactics?.mainWeapon?.family === 'missile' && gap > blinkRange + close.optimal && rt.energy >= cap(unit) * 0.55;
  const cost = cap(unit) * (blink?.params?.capPct ?? 20) / 100;
  if (blink && gap > 1_000 && (rt.phaseAnchoredUntil ?? 0) <= at && (rt.blinkAt ?? 0) <= at
    && rt.energy >= cost && (closing || chase || incoming)) {
    const direction = norm(sub(position(enemy), position(unit)));
    const excess = gap - (close.phaseClose ?? close.optimal);
    const move = excess >= 4_000 ? scale(direction, Math.min(blinkRange, excess))
      : scale({ x: -direction.z, y: 0, z: direction.x }, Math.min(blinkRange, gap * 0.4));
    const origin = position(unit);
    const previousVelocity = velocity(unit);
    const ships = q.ships.filter((ship) => !ship.evacuated);
    const free = ships.filter((ship) => !numericPhaseAnchored(st.sides[1 - unit.side], ship.position ?? origin, at));
    if (free.length) {
      const slots = new Set(free.map((ship) => ship.battleSlot));
      const noFireS = blink.params?.noFireS ?? 2;
      if (free.length === ships.length) {
        q.position = add(origin, move);
        for (const ship of free) if (ship.position) ship.position = add(ship.position, move);
        rt.noFireUntil = at + noFireS;
      } else {
        let center = v3(), motion = v3();
        for (const ship of ships) {
          if (free.includes(ship)) {
            ship.position = add(ship.position ?? origin, move);
            ship.phaseNoFireUntil = at + noFireS;
          }
          center = add(center, ship.position ?? origin);
          motion = add(motion, ship.velocity ?? previousVelocity);
        }
        q.position = scale(center, 1 / ships.length);
        q.velocity = scale(motion, 1 / ships.length);
      }
      rt.energy -= cost * free.length / ships.length;
      rt.blinkAt = at + (blink.params?.cooldownS ?? 60) * t.phaseCooldown;
      st.missiles = st.missiles?.filter((missile) => missile.side === unit.side || missile.to !== q.id
        || (missile.targetSlot == null ? free.length < ships.length : !slots.has(missile.targetSlot)));
      return;
    }
  }
  const evade = t.modules.find((module) => module.family === 'phaseEvade');
  const innate = t.params.innatePhaseEvadeCooldownS;
  const hp = q.ships.find((ship) => !ship.evacuated);
  const ratio = hp ? sumHp(hp) / Math.max(1, sumHp(q.max)) : 1;
  const evadeCost = cap(unit) * (evade?.params?.capPct ?? 15) / 100;
  // An individual turret and lock can be identified when each original squad contains one ship.
  const hostile = enemy.squad.engagement;
  const incomingVolley = ratio < 0.7 && independentWeaponLock(enemy, unit) && hostile && canAct(enemy)
    && enemy.squad.tactics?.modules.some((module, slot) => module.family === 'turret' && (module.cycleTime ?? 0) >= 8
      && (hostile.due[slot] ?? Infinity) <= at + 1 && hostile.weaponTargets?.[slot]?.startsWith(`${q.id}:`));
  if ((evade || innate != null) && rt.energy >= evadeCost && (rt.evadeAt ?? 0) <= at
    && (incoming && (ratio < 0.5 || rt.energy > cap(unit) * 0.6 && ratio < 0.85)
      || evade && incomingVolley || innate != null && ratio < 0.65)) {
    rt.energy -= evadeCost;
    rt.evadeAt = at + (evade ? (evade.params?.cooldownS ?? 40) * t.phaseCooldown : innate!);
    rt.evadeUntil = at + (evade?.params?.durationS ?? 5);
    rt.evadeK = evade?.params?.damageMult ?? 0.4;
  }
}

function defense(unit: NumericCombatant, at: number): void {
  const q = unit.squad;
  const rt = squadState(unit);
  const t = q.tactics;
  if (!t || !unit.aim || !canAct(unit)) return;
  for (const [slot, module] of t.modules.entries()) {
    if (module.family === 'adaptiveHardener' || module.family === 'damageControl' || module.family === 'commandLink') {
      useModule(rt, module, slot, at, module.cost * (module.family === 'commandLink' ? t.commandLinkCost : 1));
    } else if (module.family === 'shieldOvercharger') {
      const p = module.params ?? {};
      const cost = cap(unit) * (p.capPct ?? 25) / 100;
      const affected = q.ships.filter((ship) => !ship.evacuated && ship.s < q.max.s * 0.5);
      if (!affected.length || !useModule(rt, module, slot, at, cost * affected.length / unit.count)) continue;
      for (const ship of affected) ship.overShield = q.max.s * (p.shieldPct ?? 30) / 100;
      rt.decay = q.max.s * (p.shieldPct ?? 30) / 100 * (p.decayPctPerS ?? 3) / 100;
      rt.due[slot] = at + (p.cooldownS ?? 30);
    }
  }
}

function electronic(unit: NumericCombatant, at: number, rand: () => number): void {
  const q = unit.squad;
  const t = q.tactics;
  const enemy = unit.aim;
  const target = enemy?.squad.tactics;
  if (!t) return;
  const locked = enemy && target && canAct(unit) && updateLock(unit, at);
  const gap = locked && enemy ? targetGap(unit, enemy) : Infinity;
  const pending = q.engagement;
  const pendingSlot = pending?.intrusionSlot;
  if (pending?.intrusionReady != null && pendingSlot != null) {
    const module = t.modules[pendingSlot];
    if (module?.family !== 'intrusionLink' || !locked || pending.intrusionTarget !== enemy?.squad.id || gap > module.range) {
      if (module?.family === 'intrusionLink') {
        pending.due[pendingSlot] = at + (module.params?.cooldownS ?? 30);
        pending.activeUntil[pendingSlot] = at;
      }
      pending.intrusionReady = undefined;
      pending.intrusionTarget = undefined;
      pending.intrusionSlot = undefined;
    }
  }
  if (!locked || !enemy || !target) return;
  const rt = squadState(unit);
  const hostile = squadState(enemy);
  for (const [slot, module] of t.modules.entries()) {
    if (gap > module.range) continue;
    const family = module.family;
    if (family !== 'energyNeutralizer' && family !== 'energyVampire' && family !== 'intrusionLink'
      && family !== 'trackingDisruptor' && family !== 'targetPainter' && family !== 'webifier'
      && family !== 'ecm' && family !== 'warpScrambler' && family !== 'resonanceGland') continue;
    const p = module.params ?? {};
    const duration = p.durationS ?? module.cycleS;
    const potency = t.ewarStrength * ewarEffectScale(target.shipClass, family);
    if (potency <= 0) continue;
    if (family === 'intrusionLink') {
      if (rt.intrusionReady != null && at >= rt.intrusionReady && (rt.intrusionSlot ?? slot) === slot) {
        if (rt.intrusionTarget === enemy.squad.id) {
          if (target.route !== 'zhixie' && (target.hatchLimit || placement(enemy))) hostile.linkUntil = at + (p.linkCutS ?? 20);
          else if (target.route === 'huidun') hostile.energyLockUntil = at + (p.energyLockS ?? 15);
          else hostile.disableUntil = at + (p.disableS ?? 15);
        }
        rt.intrusionReady = undefined;
        rt.intrusionTarget = undefined;
        rt.intrusionSlot = undefined;
      }
      if (rt.intrusionReady != null || !useModule(rt, module, slot, at)) continue;
      const delay = Math.max(8, Math.min(40, 20 * (target.attrs.scanStrength ?? 10) / Math.max(1, t.attrs.intrusionStrength ?? 10)));
      rt.intrusionReady = at + delay * (target.route === 'huoti' || target.route === 'zhixie' || potency < 1 ? 2 : 1);
      rt.intrusionTarget = enemy.squad.id;
      rt.intrusionSlot = independentWeaponLock(unit, enemy) ? slot : undefined;
      rt.due[slot] = rt.intrusionReady + (p.cooldownS ?? 45);
      continue;
    }
    if (!useModule(rt, module, slot, at)) continue;
    const power = potency * Math.min(1, unit.count / Math.max(1, enemy.count));
    if (family === 'energyNeutralizer') hostile.energy = Math.max(0, hostile.energy - (p.drain ?? 0) * power);
    else if (family === 'energyVampire' && hostile.energy / cap(enemy) > rt.energy / cap(unit)) {
      const transferred = Math.min(hostile.energy, (p.transfer ?? 0) * power);
      hostile.energy -= transferred;
      rt.energy = Math.min(cap(unit), rt.energy + transferred * enemy.count / unit.count);
    } else if (family === 'trackingDisruptor') {
      hostile.trackingUntil = at + duration;
      hostile.rangeK = Math.max(0.1, 1 + (p.weaponRange ?? 0) * power / 100);
    } else if (family === 'targetPainter') {
      hostile.paintUntil = at + duration;
      hostile.paintK = 1 + (p.signature ?? 0) * power / 100;
    } else if (family === 'webifier') {
      hostile.webUntil = at + duration;
      hostile.webK = Math.max(0.05, 1 + (p.maxSpeed ?? 0) * power / 100);
    } else if (family === 'ecm' && rand() < (p.jamStrength ?? 0) * power / ((p.jamStrength ?? 0) * power + Math.max(1, target.attrs.scanStrength ?? 10))) {
      hostile.lockedAt = undefined;
      hostile.weaponLocks = {};
      hostile.jamUntil = at + duration;
      hostile.jamSourceId = unit.squad.id;
      if (hostile.observedJams && q.startCount === 1) {
        const sourceSlot = q.ships.find((hull) => !hull.evacuated)?.battleSlot;
        hostile.observedJams = hostile.observedJams.filter(({ source }) => source?.squadId !== q.id || source.slot !== sourceSlot);
      }
    } else if (family === 'warpScrambler') hostile.phaseAnchoredUntil = at + duration;
    else if (family === 'resonanceGland') {
      rt.resonanceUntil = at + (p.durationS ?? 30);
      rt.resonanceK = 1 + (p.subcraftDamage ?? 20) / 100;
      rt.due[slot] = at + (p.cooldownS ?? 60);
    }
  }
}

const repairLayer = (module: NumericModule): 's' | 'a' | 'h' | null => {
  switch (module.family) {
    case 'shieldBooster': case 'remoteShield': return 's';
    case 'armorRepairer': case 'remoteArmor': return 'a';
    case 'remoteHull': return 'h';
    case 'drone': return !module.damage && module.params?.repair ? 'a' : null;
    default: return null;
  }
};
const remoteRepair = (module: NumericModule): boolean =>
  module.family === 'remoteShield' || module.family === 'remoteArmor' || module.family === 'remoteHull'
  || module.family === 'drone' && !module.damage && !!module.params?.repair;

function lowestShip(unit: NumericCombatant, layer?: 's' | 'a' | 'h'): LayerHp | undefined {
  let lowest: LayerHp | undefined;
  let hp = Infinity;
  for (const ship of unit.squad.ships) {
    if (ship.evacuated) continue;
    const value = layer ? ship[layer] : sumHp(ship);
    if (value < hp) { hp = value; lowest = ship; }
  }
  return lowest;
}

function repairTarget(source: NumericCombatant, allies: NumericCombatant[], module: NumericModule, layer: 's' | 'a' | 'h') {
  let target: NumericCombatant | undefined;
  let fraction = 1;
  for (const ally of allies) {
    if (deadOrLeaving(ally) || ally === source && source.count <= 1 || targetGap(source, ally) > module.range) continue;
    const ship = lowestShip(ally, layer);
    if (!ship) continue;
    const remaining = ship[layer] / Math.max(1, ally.squad.max[layer]);
    if (remaining < fraction) {
      fraction = remaining;
      target = ally;
    }
  }
  return target;
}

export type NumericHit = (source: NumericCombatant, target: NumericCombatant, damage: DamageVector, at: number, ship?: LayerHp, corrosion?: boolean) => void;
type Shot = { source: NumericCombatant; target: NumericCombatant; damage: DamageVector; ship?: LayerHp; corrosion?: boolean };

function shotDamage(unit: NumericCombatant, module: NumericModule, assignment: NonNullable<NumericCombatant['assignments']>[number],
  at: number, rand: () => number, targetSignature?: number): { damage: DamageVector; count: number; gap: number; missileLaunchers?: MissileLauncher[] } | undefined {
  const rangeK = tracks(unit, at) * linkFactor(unit.links, 'weaponRange');
  const brace = braceOf(unit, module, at);
  const reach = rangeK * (brace ? 1 + (brace.kinRange ?? 30) / 100 : 1);
  const { target, ship, launchers } = assignment;
  if (!module.damage) return undefined;
  const targetPosition = ship.position ?? position(target);
  const missileLaunchers: MissileLauncher[] | undefined = module.missile ? [] : undefined;
  let hits = 0, count = 0, distance = 0;
  for (const launcher of launchers) {
    if (launcher.evacuated || launcher.h <= 1e-6 || (launcher.phaseNoFireUntil ?? 0) > at) continue;
    const los = sub(targetPosition, launcher.position ?? position(unit));
    const gap = len(los);
    if (gap > module.range * reach) continue;
    count++;
    distance += gap;
    missileLaunchers?.push({ slot: launcher.battleSlot, count: 1 });
    if (module.family === 'turret') {
      const relative = sub(ship.velocity ?? velocity(target), launcher.velocity ?? velocity(unit));
      const chance = turretHitChance({
        distance: gap, optimal: (module.optimal ?? 0) * reach, falloff: (module.falloff ?? 0) * reach,
        tracking: module.tracking ?? 0, weaponSig: module.weaponSig ?? 1, targetSig: targetSignature ?? signal(target, at),
        angularVelocity: gap <= 1 ? 0 : len(cross(relative, scale(los, 1 / gap))) / gap,
      });
      if (unit.squad.ownerId == null && target.squad.ownerId == null) hits += chance;
      else if (rand() < chance) hits += 0.9 + rand() * 0.2;
    } else {
      hits++;
    }
  }
  if (!count) return undefined;
  const elite = unit.elite && sumHp(lowestShip(unit) ?? unit.squad.max) < sumHp(unit.squad.max) * 0.5 ? 1 + 0.15 * unit.elite : 1;
  const vector = scaleDamage(module.damage, hits * unit.crew * elite * unit.force.damageK * linkFactor(unit.links, 'weaponDamage'));
  if (brace) vector.kin *= 1 + (brace.kinDamage ?? 20) / 100;
  return { damage: vector, count, gap: distance / count, missileLaunchers };
}

function pushMissile(st: BState, unit: NumericCombatant, target: NumericCombatant, missile: NonNullable<ModuleType['missile']>,
  gap: number, damage: DamageVector, at: number, targetSlot?: number, count = 1, launchers?: MissileLauncher[]): void {
  (st.missiles ??= []).push({ from: unit.squad.id, to: target.squad.id, side: unit.side, at: at + Math.max(1, Math.ceil(gap / missile.speed)),
    damage, ...missile, targetSlot, count, ...(launchers ? { launchers } : {}) });
}

function canTargetSuperweapon(st: BState, target: NumericCombatant): boolean {
  return (st.allowFields ?? true) && (['capital', 'super', 'structure'] as const).some((cls) => target.squad.col === cls);
}

function finishChargedWeapons(st: BState, unit: NumericCombatant, enemies: NumericCombatant[], at: number, shots: Shot[]): void {
  const t = unit.squad.tactics;
  const rt = unit.squad.engagement;
  if (t?.shipClass !== 'titan' || !rt?.weaponTargets) return;
  for (const [slot, module] of t.modules.entries()) {
    if (module.family !== 'superweapon' || !(rt.activeUntil[slot] > 0) || rt.activeUntil[slot] > at) continue;
    const key = rt.weaponTargets[slot];
    rt.weaponTargets[slot] = null;
    rt.activeUntil[slot] = 0;
    rt.due[slot] = at + 1;
    if (!key || !canAct(unit) || (rt.noFireUntil ?? 0) > at || (rt.evadeUntil ?? 0) > at) continue;
    const [targetId, battleSlot] = key.split(':').map(Number);
    const target = enemies.find((foe) => foe.squad.id === targetId);
    const ship = target?.squad.ships.find((h) => h.battleSlot === battleSlot && !h.evacuated && h.h > 1e-6);
    if (!target || !ship || deadOrLeaving(target) || concealed(target) || !canTargetSuperweapon(st, target)
      || (rt.weaponLocks?.[key] ?? Infinity) > at || !canLockWhileJammed(unit, target, at, battleSlot)
      || targetGap(unit, target) > t.attrs.lockRange) continue;
    const p = module.params ?? {};
    shots.push({ source: unit, target, ship, damage: { ...ZERO_DAMAGE, [t.weaponDamageType ?? 'kin']: (p.alpha ?? 800_000) * unit.count } });
    rt.due[slot] = at + (p.cooldownS ?? 900);
  }
}

function fireWeapons(st: BState, unit: NumericCombatant, at: number, rand: () => number, shots: Shot[]): void {
  const q = unit.squad;
  const t = q.tactics;
  const target = unit.aim;
  if (!target || !canAct(unit)) return;
  if (q.deployment) {
    const owner = unit.parent?.engagement;
    if ((q.deployReadyAt ?? 0) > at || owner?.linkUntil && owner.linkUntil > at || staticStructure(target)) return;
    const gun = q.deployment;
    const hit = turretHitChance({ distance: targetGap(unit, target), optimal: gun.optimal, falloff: 0, tracking: gun.tracking,
      weaponSig: gun.weaponSig, targetSig: signal(target, at), angularVelocity: angularVelocity(unit, target) });
    if (hit > 0) shots.push({ source: unit, target, damage: { ...ZERO_DAMAGE, kin: q.dps * unit.count * hit } });
    return;
  }
  if (!t || !updateLock(unit, at)) return;
  const rt = squadState(unit);
  if ((rt.noFireUntil ?? 0) > at || (rt.evadeUntil ?? 0) > at) return;
  const gap = targetGap(unit, target);
  const assignments = unit.assignments ?? [];
  const locked = assignments.filter(({ target: foe, ship }) => {
    const key = `${foe.squad.id}:${ship.battleSlot}`;
    const locks = rt.weaponLocks ??= {};
    if (deadOrLeaving(foe) || ship.h <= 1e-6 || ship.evacuated || targetGap(unit, foe) > t.attrs.lockRange
      || !independentWeaponLock(unit, foe) && (foe.squad.engagement?.evadeUntil ?? 0) > at
      || !canLockWhileJammed(unit, foe, at, ship.battleSlot)) {
      delete locks[key];
      return false;
    }
    locks[key] ??= unit.count === 1 && foe === target ? rt.lockedAt! : at + Math.ceil(lockTime(t.attrs.lockTimeBase, signal(foe, at)));
    return locks[key] <= at;
  });
  const activeTargets = rt.weaponTargets ??= [];
  const leading = locked[0];
  const targetKey = leading ? `${leading.target.squad.id}:${leading.ship.battleSlot}` : null;
  for (const [slot, module] of t.modules.entries()) {
    if ((rt.due[slot] ?? 0) > at) continue;
    if (module.family === 'superweapon') {
      if (t.shipClass === 'titan' && leading && targetKey && canTargetSuperweapon(st, leading.target) && useModule(rt, module, slot, at)) {
        activeTargets[slot] = targetKey;
        rt.due[slot] = rt.activeUntil[slot] = at + (module.params?.chargeS ?? 30);
      }
      continue;
    }
    if (!module.damage || (module.family !== 'turret' && module.family !== 'missile' && module.family !== 'drone')) continue;
    if (module.family === 'drone' && !q.npcKey) continue;
    if (activeTargets[slot] != null && activeTargets[slot] !== targetKey) {
      // 已占用的模块等上一周期结束，再在下一步激活给新的锁定目标。
      activeTargets[slot] = null;
      continue;
    }
    if (module.params?.siegeOnly) {
      if (gap > module.range * tracks(unit, at)) { rt.siegeReady = undefined; continue; }
      rt.siegeReady ??= at + (t.siege?.setupS ?? 30);
      if (rt.siegeReady > at) continue;
    }
    if (t.route === 'huidun' && /^(beam_laser|lance_beam)/.test(module.key) && rt.energy < cap(unit) * 0.3) continue;
    if (rt.energy < module.cost || (rt.disableUntil ?? 0) > at) continue;
    let fired = 0;
    for (const assignment of locked) {
      const { target: foe, ship } = assignment;
      if (deadOrLeaving(foe) || ship.h <= 1e-6 || ship.evacuated) continue;
      const shot = shotDamage(unit, module, assignment, at, rand);
      if (!shot) continue;
      const { damage, count } = shot;
      fired += count;
      if (damageTotal(damage) <= 0) continue;
      if (module.missile) pushMissile(st, unit, foe, module.missile, shot.gap, damage, at, ship.battleSlot, count, shot.missileLaunchers);
      else shots.push({
        source: unit, target: foe, damage, ship,
        corrosion: !staticStructure(foe) && module.family === 'turret' && damage.cor > 0
          && (module.mechanics?.includes('corrosion') || !!module.params?.siegeOnly),
      });
    }
    if (fired > 0 && useModule(rt, module, slot, at, module.cost * fired / unit.count)) activeTargets[slot] = targetKey;
  }
}

function fly(craft: CraftGroup, target: NumericCombatant, speed: number, range: number): number {
  const delta = sub(position(target), craft.position);
  const gap = len(delta);
  const step = Math.max(0, Math.min(speed, gap - range));
  if (step > 0) craft.position = add(craft.position, scale(delta, step / gap));
  return gap - step;
}

function advanceSubcraftHatch(unit: NumericCombatant, at: number): void {
  const q = unit.squad;
  const t = q.tactics;
  if (!t?.hatchLimit || !canAct(unit) || (unit.force.supplyRepairMult ?? 1) < 0.8) return;
  const rt = squadState(unit);
  rt.nextHatchAt ??= at + 1 / t.hatchPerS;
  if (rt.nextHatchAt <= at) {
    q.hatched = Math.min(unit.count * t.hatchLimit, (q.hatched ?? 0) + unit.count);
    rt.nextHatchAt = at + 1 / t.hatchPerS;
  }
}

function updateOpeningAmbush(st: BState, groups: [NumericCombatant[], NumericCombatant[]], at: number): boolean {
  if (groups[0].length !== 1 || groups[1].length !== 1 || !independentWeaponLock(groups[0][0], groups[1][0])) {
    let revealed = false;
    for (const group of groups) for (const unit of group) {
      if (!concealed(unit)) continue;
      squadState(unit).ambush!.revealedAt = at;
      revealed = true;
    }
    return revealed;
  }
  const ships = [groups[0][0], groups[1][0]];
  if (at === 1 && st.sides.every((side) => !side.waves.length)) {
    // 单舰的冷开局可分辨两艘舰的用锁、视野和孵化顺序。
    const candidates = ships.filter((unit) => unit.squad.tactics?.canAmbush);
    if (candidates.length === 1) {
      const [unit] = candidates;
      const foe = ships[1 - unit.side];
      const cloak = unit.squad.tactics?.modules.find((module) => module.family === 'coherentCloak');
      const gap = targetGap(unit, foe);
      const rt = squadState(unit);
      const other = squadState(foe);
      const supported = ships.every(({ squad }) => squad.tactics && !squad.tactics.aircraft?.profiles.length
        && !squad.tactics.deployments.length);
      if (supported && cloak && (cloak.params?.speedPenalty ?? 0) === 0 && !foe.squad.tactics?.detection
        && canAct(unit) && canAct(foe) && gap > AMBUSH_REVEAL_RANGE && gap <= ENGAGE_RADIUS
        && rt.lockedAt == null && !Object.keys(rt.weaponLocks ?? {}).length && !rt.activeUntil.some((end) => end > 0)
        && (other.lockedAt ?? Infinity) > 0 && !Object.values(other.weaponLocks ?? {}).some((end) => end <= 0)) {
        rt.ambush = { target: foe.squad.id };
        // 已发现目标的先行舰可以正常排队孵化。
        if (foe.side < unit.side) advanceSubcraftHatch(foe, at - 1);
      }
    }
  }
  const unit = ships.find(concealed);
  if (!unit) return false;
  const foe = ships[1 - unit.side];
  const ambush = squadState(unit).ambush!;
  if (ambush.target !== foe.squad.id || targetGap(unit, foe) <= AMBUSH_REVEAL_RANGE) {
    ambush.revealedAt = at;
    return true;
  }
  if (foe.squad.engagement?.nextHatchAt != null) advanceSubcraftHatch(foe, at);
  return false;
}

interface SubcraftContact {
  slot: number;
  quantity: number;
  hp: LayerHp;
  position: Vec3;
  velocity: Vec3;
  bornAt: number;
  shotAt: number;
  lockStartedAt?: number;
  lockedAt?: number;
}

interface SubcraftDuelProgress {
  defenderId: number;
  groups: SubcraftContact[];
  nextSlot: number;
  hatchRemaining: number;
  hatchAt: number;
  assigned?: number;
}

interface SubcraftDuel { carrier: NumericCombatant; defender: NumericCombatant; progress: SubcraftDuelProgress }

function reachOf(unit: NumericCombatant, module: NumericModule, at: number): number {
  return module.range * tracks(unit, at) * linkFactor(unit.links, 'weaponRange');
}

function mainHullInGunRange(defender: NumericCombatant, carrier: NumericCombatant, at: number): boolean {
  const t = defender.squad.tactics!;
  const gap = targetGap(defender, carrier);
  return gap <= t.attrs.lockRange && t.modules.some((module) => module.family === 'turret' && gap <= reachOf(defender, module, at));
}

function subcraftDuel(st: BState, groups: [NumericCombatant[], NumericCombatant[]], at: number): SubcraftDuel | undefined {
  if (groups[0].length !== 1 || groups[1].length !== 1 || !independentWeaponLock(groups[0][0], groups[1][0])) return undefined;
  const pair = [groups[0][0], groups[1][0]];
  const carrier = pair.find(({ squad }) => squad.tactics?.hatchLimit);
  const defender = pair.find((unit) => unit !== carrier);
  if (!carrier || !defender) return undefined;
  const existing = carrier.squad.engagement?.subcraftDuel;
  if (existing) {
    if (existing.defenderId !== defender.squad.id) return undefined;
    const observed = carrier.squad.ships[0]?.observedSubcraft;
    if (observed?.at !== at - 1) return { carrier, defender, progress: existing };
    const progress = resumeObservedSubcraft(carrier, defender, at);
    if (!progress) return undefined;
    squadState(carrier).subcraftDuel = progress;
    return { carrier, defender, progress };
  }
  if (at !== 1 || carrier.squad.engagement || defender.squad.engagement || carrier.squad.hatched
    || carrier.squad.ships[0]?.observedSubcraft || st.sides.some((side) => side.waves.length)) return undefined;
  const own = carrier.squad.tactics!;
  const enemy = defender.squad.tactics;
  if (own.fighters.length || own.uavs.length || own.deployments.length || !enemy || enemy.hatchLimit || enemy.deployments.length
    || enemy.fighters.length || enemy.uavs.length || enemy.mainWeapon?.family !== 'turret'
    || !enemy.modules.some((module) => module.family === 'turret' && module.damage)
    || enemy.modules.some((module) => isOffensiveEwar(module.family)
      || ['missile', 'superweapon', 'anchorBrace', 'phaseBlink', 'phaseEvade', 'webifier', 'warpScrambler', 'warpDisruptor'].includes(module.family)
      || module.params?.siegeOnly || module.mechanics?.includes('corrosion'))) return undefined;
  if (mainHullInGunRange(defender, carrier, at)) return undefined;
  const progress = squadState(carrier).subcraftDuel = { defenderId: defender.squad.id, groups: [], nextSlot: 0, hatchRemaining: 0, hatchAt: 0 };
  return { carrier, defender, progress };
}

export function numericSubcraftSnapshot(q: BSquad, at: number): BattleSubcraftState | undefined {
  const rt = q.engagement;
  const progress = rt?.subcraftDuel;
  if (!progress || q.startCount !== 1) return undefined;
  const groups = progress.groups.filter(contactSurvivors).map((group): BattleSubcraftState['groups'][number] => {
    const newborn = group.bornAt === at;
    const linked = (rt.linkUntil ?? 0) <= at && !numericJammed(rt, at) && !!q.position && dist(group.position, q.position) <= 60_000;
    return { quantity: group.quantity, hp: { shield: group.hp.s, armor: group.hp.a, structure: group.hp.h },
      position: group.position, velocity: group.velocity, mode: newborn ? 'following' : linked ? 'attacking' : 'unlinked',
      order: newborn ? 'following' : 'attacking', cooldownS: Math.max(0, group.shotAt - at),
      targetSquadId: newborn ? undefined : progress.defenderId };
  });
  return { groups, ...(progress.hatchRemaining ? { hatching: { remaining: progress.hatchRemaining, nextInS: Math.max(0, progress.hatchAt - at) } } : {}) };
}

export function numericSubcraftLocks(carrier: BSquad, defender: BSquad, at: number): ObservedWeaponLock[] {
  const progress = carrier.engagement?.subcraftDuel;
  const targetSlot = carrier.ships[0]?.battleSlot;
  if (progress?.defenderId !== defender.id || targetSlot == null) return [];
  return progress.groups.filter(contactSurvivors).flatMap((group, targetSubcraftSlot) => {
    if (group.lockStartedAt == null || group.lockedAt == null) return [];
    const acquired = group.lockedAt <= at;
    const weapons = acquired ? defender.engagement?.weaponTargets?.flatMap((target, slot) =>
      target === 'subcraft:' + group.slot ? [{ slot, once: false }] : []) ?? [] : [];
    return [{ targetSquadId: carrier.id, targetSlot, targetSubcraftSlot, startedOffsetS: group.lockStartedAt - at,
      readyOffsetS: group.lockedAt - at, selected: acquired && progress.assigned === group.slot, weapons }];
  });
}

function resumeObservedSubcraft(carrier: NumericCombatant, defender: NumericCombatant, at: number): SubcraftDuelProgress | undefined {
  const hull = carrier.squad.ships[0];
  const observed = hull?.observedSubcraft;
  if (observed?.at !== at - 1 || observed.state.groups.some((group) => group.order === 'returning')) return undefined;
  const { state } = observed;
  const groups = state.groups.map((group, slot): SubcraftContact => ({ slot, quantity: group.quantity,
    hp: { s: group.hp.shield, a: group.hp.armor, h: group.hp.structure }, position: group.position, velocity: group.velocity,
    bornAt: group.order === 'following' ? observed.at : observed.at - 1, shotAt: observed.at + group.cooldownS }));
  const warm = defender.squad.ships[0]?.warmLocks;
  const contactLocks = warm?.at === observed.at ? warm.locks.filter((lock) =>
    lock.targetSquadId === carrier.squad.id && lock.targetSlot === hull.battleSlot) : [];
  const rt = squadState(defender);
  const weaponTargets = rt.weaponTargets ??= [];
  const chosen = contactLocks.find((lock) => lock.selected) ?? (contactLocks.length === 1 ? contactLocks[0] : undefined);
  for (const lock of contactLocks) {
    const group = lock.targetSubcraftSlot == null ? undefined : groups[lock.targetSubcraftSlot];
    if (group) {
      group.lockStartedAt = observed.at + lock.startedOffsetS;
      group.lockedAt = observed.at + lock.readyOffsetS;
    }
    for (const weapon of lock.weapons) weaponTargets[weapon.slot] = group ? 'subcraft:' + group.slot : carrier.squad.id + ':' + lock.targetSlot;
  }
  return { defenderId: defender.squad.id, groups, nextSlot: groups.length, assigned: chosen?.targetSubcraftSlot,
    hatchRemaining: state.hatching?.remaining ?? 0, hatchAt: observed.at + (state.hatching?.nextInS ?? 0) };
}

function consolidateSubcraft(unit: NumericCombatant, progress: SubcraftDuelProgress, at: number): void {
  const rt = squadState(unit);
  const observed = unit.squad.ships[0]?.observedSubcraft;
  if (observed?.at === at - 1) {
    rt.subcraft = observedSubcraftStart(unit.squad, at);
    rt.nextHatchAt = observed.state.hatching && observed.at + observed.state.hatching.nextInS;
    delete rt.subcraftDuel;
    return;
  }
  let count = 0, center = v3(), speed = v3(), ready = at;
  for (const group of progress.groups) {
    const living = contactSurvivors(group);
    if (!living) continue;
    count += living;
    center = add(center, scale(group.position, living));
    speed = add(speed, scale(group.velocity, living));
    ready = Math.max(ready, group.shotAt);
  }
  if (count) rt.subcraft = { position: scale(center, 1 / count), velocity: scale(speed, 1 / count), ready };
  unit.squad.hatched = count;
  if (progress.hatchRemaining) rt.nextHatchAt = progress.hatchAt;
  delete rt.subcraftDuel;
}

const contactSurvivors = (group: SubcraftContact) => aircraftSurvivors(group.quantity,
  { shield: group.hp.s, armor: group.hp.a, structure: group.hp.h }, SUBCRAFT_UNIT_HP);

function steerContacts(duel: SubcraftDuel, at: number, retarget: boolean): SubcraftContact | undefined {
  const { carrier, defender, progress } = duel;
  const enemy = defender.squad.tactics!;
  const gun = enemy.mainWeapon!;
  const limit = Math.min(reachOf(defender, gun, at), enemy.attrs.lockRange);
  let assigned = progress.groups.find((group) => group.slot === progress.assigned && contactSurvivors(group));
  if (retarget || progress.assigned != null && !assigned) {
    assigned = undefined;
    if (!mainHullInGunRange(defender, carrier, at)) {
      let best = 0;
      for (const group of progress.groups) {
        if (!contactSurvivors(group)) continue;
        const los = sub(group.position, position(defender));
        const gap = len(los);
        if (gap > limit) continue;
        const angular = gap <= 1 ? 0 : len(cross(sub(group.velocity, velocity(defender)), scale(los, 1 / gap))) / gap;
        const hit = turretHitChance({ distance: Math.min(gap, gun.optimal ?? 0), optimal: gun.optimal ?? 0,
          falloff: gun.falloff ?? 0, tracking: gun.tracking ?? 0, weaponSig: gun.weaponSig ?? 1,
          targetSig: SUBCRAFT_MOTION.radius * 2, angularVelocity: angular });
        const remaining = sumHp(group.hp) / (group.quantity * (SUBCRAFT_UNIT_HP.armor + SUBCRAFT_UNIT_HP.structure));
        const range = gun.range * 0.6;
        const proximity = gap <= range ? 1 : gap <= 1.5 * range ? 0.5 : 0.1;
        const score = (2 - remaining) * proximity * Math.max(0.05, hit);
        if (score > best) { assigned = group; best = score; }
      }
    }
    progress.assigned = assigned?.slot;
  }
  for (const group of progress.groups) {
    if (!contactSurvivors(group)) continue;
    if (dist(position(defender), group.position) > enemy.attrs.lockRange || numericJammed(squadState(defender), at - 1)) {
      delete group.lockStartedAt;
      delete group.lockedAt;
    } else if (group === assigned && group.lockedAt == null) {
      group.lockStartedAt = at - 1;
      group.lockedAt = group.lockStartedAt + lockTime(enemy.attrs.lockTimeBase, SUBCRAFT_MOTION.radius * 2);
    }
  }
  return assigned;
}

function contactTarget(unit: NumericCombatant, group: SubcraftContact): NumericCombatant {
  return { ...unit, squad: { ...unit.squad, col: 'drone', tactics: undefined, position: group.position, velocity: group.velocity } };
}

function moveSubcraft(duel: SubcraftDuel, at: number): void {
  const { carrier, defender, progress } = duel;
  const rt = squadState(carrier);
  for (const group of progress.groups) {
    if (!contactSurvivors(group) || at <= group.bornAt + 1) continue;
    const linked = canAct(carrier) && !deadOrLeaving(defender) && !concealed(defender)
      && (rt.linkUntil ?? 0) < at && !numericJammed(rt, at - 1) && dist(group.position, position(carrier)) <= 60_000;
    const target = linked ? defender : carrier;
    const course: MoveCmd = linked ? { kind: 'orbit', target: target.squad.id, radius: SUBCRAFT_WEAPON.reach * 0.8 }
      : { kind: 'keepRange', target: target.squad.id, range: 0 };
    const motion = integrate({ pos: group.position, vel: group.velocity, speedFrac: 1, ...SUBCRAFT_MOTION }, course,
      { pos: position(target), vel: velocity(target), radius: target.squad.tactics!.radius }, 1, 4);
    group.position = motion.pos;
    group.velocity = motion.vel;
  }
}

function fireAtSubcraft(duel: SubcraftDuel, group: SubcraftContact, at: number, rand: () => number): boolean {
  const { defender, carrier } = duel;
  const enemy = defender.squad.tactics!;
  const rt = squadState(defender);
  const hull = defender.squad.ships[0];
  if (!hull || !canAct(defender) || (group.lockedAt ?? Infinity) > at - 1 || numericJammed(rt, at)
    || (rt.noFireUntil ?? 0) > at || (rt.evadeUntil ?? 0) > at
    || mainHullInGunRange(defender, carrier, at) || dist(position(defender), group.position) > enemy.attrs.lockRange) return false;
  const activeTargets = rt.weaponTargets ??= [];
  const targetKey = 'subcraft:' + group.slot;
  const contact = { ...group.hp, position: group.position, velocity: group.velocity };
  for (const [slot, module] of enemy.modules.entries()) {
    if (group.hp.h <= 0) break;
    if (module.family !== 'turret' || (rt.due[slot] ?? 0) > at || rt.energy < module.cost || (rt.disableUntil ?? 0) > at) continue;
    if (enemy.route === 'huidun' && /^(beam_laser|lance_beam)/.test(module.key) && rt.energy < cap(defender) * 0.3) continue;
    if (activeTargets[slot] != null && activeTargets[slot] !== targetKey) { activeTargets[slot] = null; continue; }
    const shot = shotDamage(defender, module, { target: carrier, ship: contact, launchers: [hull] }, at, rand, SUBCRAFT_MOTION.radius * 2);
    if (!shot || !useModule(rt, module, slot, at)) continue;
    activeTargets[slot] = targetKey;
    if (damageTotal(shot.damage) <= 0) continue;
    const result = applyDamage({ shield: group.hp.s, armor: group.hp.a, structure: group.hp.h }, BASE_RESISTS, shot.damage);
    group.hp = { s: result.hp.shield, a: result.hp.armor, h: result.hp.structure };
    defender.squad.dealt += result.dealt;
  }
  return true;
}

function advanceSubcraftDuel(duel: SubcraftDuel, at: number, rand: () => number, shots: Shot[]): void {
  const { carrier, defender, progress } = duel;
  const q = carrier.squad;
  const t = q.tactics!;
  const rt = squadState(carrier);
  progress.groups = progress.groups.filter((group) => contactSurvivors(group));
  let count = progress.groups.reduce((sum, group) => sum + contactSurvivors(group), 0);
  if (!progress.hatchRemaining && count < t.hatchLimit && canAct(carrier) && canAct(defender) && (carrier.force.supplyRepairMult ?? 1) >= 0.8) {
    progress.hatchRemaining = t.hatchLimit - count;
    progress.hatchAt = at - 1 + 1 / t.hatchPerS;
  }
  if (progress.hatchRemaining && progress.hatchAt <= at) {
    let group = progress.groups.find((item) => item.quantity < SUBCRAFT_GROUP_SIZE);
    if (!group) {
      group = { slot: progress.nextSlot++, quantity: 0, hp: { s: 0, a: 0, h: 0 },
        position: craftLaunchPosition(position(carrier), t.radius, 0), velocity: v3(), bornAt: at, shotAt: at };
      progress.groups.push(group);
    }
    group.quantity++;
    group.hp.a += SUBCRAFT_UNIT_HP.armor;
    group.hp.h += SUBCRAFT_UNIT_HP.structure;
    count++;
    progress.hatchRemaining--;
    progress.hatchAt = at + 1 / t.hatchPerS;
  }
  q.hatched = count;
  if (!canAct(carrier) || deadOrLeaving(defender) || concealed(defender) || (rt.linkUntil ?? 0) > at || numericJammed(rt, at)) return;
  for (const group of progress.groups) {
    if (at < group.shotAt || at <= group.bornAt || dist(group.position, position(carrier)) > 60_000) continue;
    const los = sub(position(defender), group.position);
    const gap = len(los);
    if (gap > SUBCRAFT_WEAPON.reach) continue;
    group.shotAt = at + SUBCRAFT_WEAPON.cycle;
    const angular = gap <= 1 ? 0 : len(cross(sub(velocity(defender), group.velocity), scale(los, 1 / gap))) / gap;
    const chance = turretHitChance({ distance: gap, optimal: SUBCRAFT_WEAPON.reach, falloff: 0, tracking: SUBCRAFT_WEAPON.tracking,
      weaponSig: SUBCRAFT_WEAPON.weaponSig, targetSig: signal(defender, at), angularVelocity: angular });
    const applied = q.ownerId == null && defender.squad.ownerId == null ? chance : rand() < chance ? 0.9 + rand() * 0.2 : 0;
    const resonance = (rt.resonanceUntil ?? 0) > at ? rt.resonanceK ?? 1 : 1;
    if (applied > 0) shots.push({ source: carrier, target: defender,
      damage: { ...ZERO_DAMAGE, cor: SUBCRAFT_WEAPON.cycle * t.hatchDps * contactSurvivors(group) * resonance * applied } });
  }
}

function observedSubcraftStart(q: BSquad, at: number): NumericEngagement['subcraft'] {
  const observed = q.ships[0]?.observedSubcraft;
  if (observed?.at !== at - 1 || !q.hatched) return undefined;
  let count = 0, cooldown = 0, center = v3(), speed = v3();
  for (const group of observed.state.groups) {
    const living = aircraftSurvivors(group.quantity, group.hp, SUBCRAFT_UNIT_HP);
    if (!living) continue;
    if (group.order !== 'attacking') return undefined;
    count += living;
    center = add(center, scale(group.position, living));
    speed = add(speed, scale(group.velocity, living));
    cooldown = Math.max(cooldown, group.cooldownS);
  }
  if (count !== q.hatched) return undefined;
  return { position: scale(center, 1 / count), velocity: scale(speed, 1 / count), ready: observed.at + cooldown };
}

function fireCraft(st: BState, unit: NumericCombatant, at: number, rand: () => number, shots: Shot[]): void {
  const q = unit.squad;
  const t = q.tactics;
  if (!t || !canAct(unit)) return;
  const target = unit.aim;
  const rt = squadState(unit);
  const subcraftLinked = (rt.linkUntil ?? 0) <= at && !numericJammed(rt, at);
  if (q.startCount === 1 && unit.count === 1 && q.hatched) {
    const craft = rt.subcraft ??= observedSubcraftStart(q, at);
    if (craft && !subcraftLinked) {
      const motion = integrate({ pos: craft.position, vel: craft.velocity ?? v3(), speedFrac: 1, ...SUBCRAFT_MOTION },
        { kind: 'keepRange', target: q.id, range: 0 },
        { pos: position(unit), vel: velocity(unit), radius: t.radius }, 1, 4);
      craft.position = motion.pos;
      craft.velocity = motion.vel;
      craft.returningToParent = true;
    }
  }
  if (!target || staticStructure(target)) return;
  advanceSubcraftHatch(unit, at);
  if ((rt.linkUntil ?? 0) > at || deadOrLeaving(target)) return;
  const launch = () => ({ position: position(unit), ready: at });
  const gap = targetGap(unit, target);
  if (q.hatched && subcraftLinked && gap <= 60_000) {
    const craft: NonNullable<NumericEngagement['subcraft']> = rt.subcraft ??= launch();
    const targetRuntime = target.squad.engagement;
    const targetSpeed = len(velocity(target));
    const anchored = targetSpeed === 0 && (targetRuntime?.braceReady != null || targetRuntime?.siegeReady != null);
    let distance: number;
    let angularVelocity: number;
    const recoveringDistance = craft.returningToParent === true;
    if (anchored || recoveringDistance) {
      // 围绕固定目标或结束返航时，沿用已有航迹和实时载机的细分步进。
      const targetPosition = position(target);
      const targetVelocity = anchored ? v3() : velocity(target);
      const motion = integrate({ pos: craft.position, vel: craft.velocity ?? v3(), speedFrac: 1, ...SUBCRAFT_MOTION },
        { kind: 'orbit', target: target.squad.id, radius: 800 },
        { pos: targetPosition, vel: targetVelocity, radius: target.squad.tactics?.radius ?? 0 }, 1, 4);
      craft.position = motion.pos;
      craft.velocity = motion.vel;
      const los = sub(targetPosition, motion.pos);
      distance = len(los);
      angularVelocity = distance <= 1 ? 0 : len(cross(sub(motion.vel, targetVelocity), norm(los))) / distance;
      if (distance <= 1_000 && recoveringDistance) delete craft.returningToParent;
    } else {
      if (craft.velocity) delete craft.velocity;
      distance = fly(craft, target, SUBCRAFT_MOTION.maxSpeed, 800);
      angularVelocity = targetSpeed / 800;
    }
    if (distance <= 1_000 && craft.ready <= at) {
      craft.ready = at + 2;
      const hit = turretHitChance({ distance: anchored || recoveringDistance ? distance : 800, optimal: 1_000, falloff: 0, tracking: 0.6, weaponSig: 20,
        targetSig: signal(target, at), angularVelocity });
      const factor = (rt.resonanceUntil ?? 0) > at ? rt.resonanceK ?? 1 : 1;
      const count = Math.min(q.hatched, unit.count * t.hatchLimit);
      let effectiveCount = count * hit;
      // 原编制各只有一舰时，才能按实时口径判定该母舰的子舰编组。
      const countedFromOneHull = unit.count === 1 && q.startCount === 1 && target.count === 1 && target.squad.startCount === 1;
      if (anchored && countedFromOneHull && (q.ownerId != null || target.squad.ownerId != null)) {
        effectiveCount = 0;
        for (let start = 0; start < count; start += SUBCRAFT_GROUP_SIZE) {
          if (rand() < hit) effectiveCount += Math.min(count - start, SUBCRAFT_GROUP_SIZE) * (0.9 + rand() * 0.2);
        }
      }
      if (effectiveCount > 0) shots.push({ source: unit, target, damage: { ...ZERO_DAMAGE, cor: 2 * t.hatchDps * effectiveCount * factor } });
    }
  }
  if (!t.fighters.length && !t.uavs.length) return;
  const fighters = new Map<string, number>();
  const uavs = new Map<string, number>();
  let positionedUavs: Map<string, { flight: BattleAircraftFlight; position: Vec3; quantity: number }[]> | undefined;
  for (const ship of q.ships) {
    if (ship.evacuated) continue;
    for (const flight of ship.aircraft?.flights ?? []) {
      if (flight.order !== 'attacking' || flight.mode === 'unlinked') continue;
      const counts = flight.kind === 'fighter' ? fighters : uavs;
      const quantity = aircraftSurvivors(flight.quantity, flight.hp, flight.unitHp);
      counts.set(flight.typeKey, (counts.get(flight.typeKey) ?? 0) + quantity);
      if (flight.kind === 'uav' && flight.position && quantity > 0) {
        positionedUavs ??= new Map();
        const known = positionedUavs.get(flight.typeKey) ?? [];
        known.push({ flight, position: flight.position, quantity });
        positionedUavs.set(flight.typeKey, known);
      }
    }
  }
  if (fighters.size && gap <= 250_000) for (const profile of t.fighters) {
    const count = fighters.get(profile.typeKey) ?? 0;
    if (!count) continue;
    const wings = rt.fighters ??= {};
    const craft = wings[profile.typeKey] ??= launch();
    const distance = fly(craft, target, profile.speed, 0.9 * profile.range);
    if (distance > profile.range || craft.ready > at) continue;
    craft.ready = at + profile.cycleS;
    const hit = turretHitChance({
      distance, optimal: profile.range, falloff: 0, tracking: profile.tracking, targetSig: signal(target, at),
      weaponSig: profile.signature, angularVelocity: len(velocity(target)) / Math.max(1, distance),
    });
    if (hit > 0) shots.push({ source: unit, target, damage: scaleDamage(profile.damage, count * hit) });
  }
  if (uavs.size && gap <= 60_000) for (const profile of t.uavs) {
    const count = uavs.get(profile.typeKey) ?? 0;
    if (!count) continue;
    const wings = rt.uavs ??= {};
    const positioned = positionedUavs?.get(profile.typeKey);
    const observed = positioned?.reduce((sum, member) => sum + member.quantity, 0) === count ? positioned : undefined;
    const craft = wings[profile.typeKey] ??= {
      position: observed ? scale(observed.reduce((sum, member) => add(sum, scale(member.position, member.quantity)), v3()), 1 / count) : position(unit),
      ready: at,
      due: [],
    };
    const previous = craft.position;
    const reach = Math.max(0, ...profile.weapons.map((module) => module.range)) * 0.6;
    const craftGap = fly(craft, target, profile.speed, Math.max(1_000, reach));
    // 整组均有实测坐标时沿用各机的相对站位。有新出动且无坐标的成员时恢复原有汇总推进。
    if (observed) {
      const displacement = sub(craft.position, previous);
      for (const member of observed) {
        member.flight.position = add(member.position, displacement);
        member.flight.targetSquadId = target.squad.id;
      }
    } else if (positioned) for (const member of positioned) delete member.flight.position;
    for (const [slot, module] of profile.weapons.entries()) {
      if (!module.damage || !module.missile || craftGap > module.range || (craft.due[slot] ?? 0) > at) continue;
      craft.due[slot] = at + module.cycleS;
      pushMissile(st, unit, target, module.missile, craftGap, scaleDamage(module.damage, count), at, undefined, count);
    }
  }
}

function repair(units: NumericCombatant[], at: number): void {
  const received = new Map<LayerHp, Partial<LayerHp>>();
  for (const unit of units) {
    const q = unit.squad;
    const t = q.tactics;
    if (!t || !canAct(unit)) continue;
    const rt = squadState(unit);
    const repairK = unit.force.repairK ?? 1;
    const accept = (target: NumericCombatant, layer: 's' | 'a' | 'h', raw: number, remote: boolean) => {
      const ship = lowestShip(target, layer);
      if (!ship) return;
      const max = target.squad.max[layer];
      let amount = Math.min(raw, max - ship[layer]);
      if (remote) {
        const budget = received.get(ship) ?? {};
        amount = Math.min(amount, max * REMOTE_REPAIR_FRACTION_PER_SECOND - (budget[layer] ?? 0));
        budget[layer] = (budget[layer] ?? 0) + Math.max(0, amount);
        received.set(ship, budget);
      }
      if (amount <= 0) return;
      ship[layer] += amount;
      q.repaired = (q.repaired ?? 0) + amount;
    };
    const pending = rt.remotePending;
    if (pending?.length) {
      rt.remotePending = pending.filter((cast) => {
        if (cast.at > at) return true;
        const target = units.find(({ squad }) => squad.id === cast.target);
        if (target && !deadOrLeaving(target) && targetGap(unit, target) <= t.modules[cast.slot].range) accept(target, cast.layer, cast.amount, true);
        return false;
      });
    }
    for (const [slot, module] of t.modules.entries()) {
      if ((rt.due[slot] ?? 0) > at) continue;
      const layer = repairLayer(module);
      if (!layer) continue;
      const p = module.params ?? {};
      const amount = (p.shieldRepair ?? p.armorRepair ?? p.hullRepair ?? p.structureRepair ?? p.repair ?? 0) * repairK;
      if (amount <= 0) continue;
      if (remoteRepair(module)) {
        const target = repairTarget(unit, units, module, layer);
        if (!target || !useModule(rt, module, slot, at)) continue;
        const distance = targetGap(unit, target);
        const rangeK = p.optimal != null && distance > p.optimal ? Math.max(0, 1 - (distance - p.optimal) / Math.max(1, 2 * (p.falloff ?? 0))) : 1;
        const offered = amount * (unit.count - Number(target === unit)) * rangeK;
        if ((module.family === 'remoteArmor' || module.family === 'remoteHull') && layer !== 's') {
          (rt.remotePending ??= []).push({ slot, target: target.squad.id, layer, amount: offered, at: rt.due[slot] });
        } else accept(target, layer, offered, true);
      } else {
        const threshold = (rt.activeUntil[slot] ?? 0) >= at ? 1 : 0.7;
        const wounded = q.ships.filter((ship) => !ship.evacuated && ship[layer] < threshold * q.max[layer]);
        if (!wounded.length || !useModule(rt, module, slot, at, module.cost * wounded.length / unit.count)) continue;
        for (const ship of wounded) {
          const applied = Math.min(amount, q.max[layer] - ship[layer]);
          ship[layer] += applied;
          q.repaired = (q.repaired ?? 0) + applied;
        }
      }
    }
  }
}

function stopMissiles(missile: NumericMissile, source: NumericCombatant, cells: number): number {
  const before = missile.count;
  let stopped = 0;
  if (missile.launchers) {
    for (const launcher of missile.launchers) {
      if (stopped >= cells) break;
      if (!source.squad.ships.some((ship) => !ship.evacuated && ship.h > 0
        && (launcher.slot == null || ship.battleSlot === launcher.slot))) continue;
      const count = Math.min(cells - stopped, launcher.count);
      launcher.count -= count;
      stopped += count;
    }
    if (stopped) missile.launchers = missile.launchers.filter((launcher) => launcher.count > 0);
  } else {
    stopped = Math.min(cells, before);
  }
  if (stopped) {
    missile.count -= stopped;
    missile.damage = scaleDamage(missile.damage, missile.count / before);
  }
  return stopped;
}

function pointDefenseUavDamage(flights: BattleAircraftFlight[], origin: Vec3, spec: PointDefenseSpec, damage: DamageVector): void {
  for (let i = flights.length - 1; i >= 0; i--) {
    const flight = flights[i];
    if (flight.kind !== 'uav' || flight.mode !== 'attacking' || flight.order !== 'attacking' || !flight.position || flight.pointDefenseSignature == null
      || flight.pointDefenseSignature > spec.maxSignature || dist(flight.position, origin) > spec.radius) continue;
    const result = applyDamage(flight.hp, BASE_RESISTS, damage);
    flight.hp = result.hp;
    // 被击毁的无人舰从飞行记录移除，回收和后续交接都没有这架库存。
    if (result.destroyed) flights.splice(i, 1);
  }
}

function pointDefenseAreaDamage(source: NumericCombatant, enemies: NumericCombatant[], origin: Vec3,
  spec: PointDefenseSpec, at: number, hit: NumericHit): void {
  if (!(spec.damage > 0)) return;
  const damage = { ...ZERO_DAMAGE, kin: spec.damage };
  for (const target of enemies) {
    if (!target.squad.tactics || deadOrLeaving(target)
      || (source.squad.ownerId != null && source.squad.ownerId === target.squad.ownerId)) continue;
    const hulls = target.squad.ships;
    const singlePosition = hulls.length === 1 ? target.squad.position : undefined;
    const hullsInSignature = signal(target, at) <= spec.maxSignature;
    // 传入实舰槽位，击毁后也不会把剩余伤害分摊给圈外同中队舰。
    for (const ship of hullsInSignature ? [...hulls] : hulls) {
      if (ship.evacuated || ship.h <= 0) continue;
      if (ship.aircraft) pointDefenseUavDamage(ship.aircraft.flights, origin, spec, damage);
      const position = ship.position ?? singlePosition;
      if (hullsInSignature && position && dist(position, origin) <= spec.radius) {
        hit(source, target, damage, at, ship);
      }
    }
  }
}

function pointDefense(st: BState, groups: [NumericCombatant[], NumericCombatant[]], units: NumericCombatant[], at: number, hit: NumericHit): void {
  let bySide: Map<number, NumericCombatant>[] | undefined;
  let spent = false;
  for (const unit of units) {
    const q = unit.squad;
    const spec = q.deployment?.interception;
    if (!spec) continue;
    for (const tower of q.ships) {
      const origin = tower.position ?? q.position;
      if (tower.deploymentExpiresAt == null && (deadOrLeaving(unit) || (unit.parent?.engagement?.linkUntil ?? 0) > at)) continue;
      if (!origin || tower.evacuated || tower.h <= 0 || (tower.deployReadyAt ?? q.deployReadyAt ?? 0) > at
        || (tower.pointDefenseAt ?? 0) > at) continue;
      tower.pointDefenseAt = at + spec.cycleS;
      if (st.missiles?.length) {
        bySide ??= groups.map((group) => new Map(group.map((combatant) => [combatant.squad.id, combatant])));
        let cells = spec.limit;
        // 实时点防御判断受保护舰的位置，已到达的导弹在本次脉冲前结算。
        for (const missile of st.missiles) {
          if (!cells) break;
          if (missile.side === unit.side || missile.count <= 0 || missile.at <= at) continue;
          const source = bySide[missile.side].get(missile.from);
          const target = bySide[unit.side].get(missile.to);
          if (!source || !target || deadOrLeaving(source) || deadOrLeaving(target) || staticStructure(target)) continue;
          const destination = target.squad.ships.find((ship) => !ship.evacuated && ship.h > 0
            && (missile.targetSlot == null || ship.battleSlot === missile.targetSlot));
          const position = destination && (destination.position ?? target.squad.position);
          if (!position || destination === tower || dist(position, origin) > spec.radius) continue;
          const intercepted = stopMissiles(missile, source, cells);
          cells -= intercepted;
          spent ||= intercepted > 0;
        }
      }
      pointDefenseAreaDamage(unit, groups[1 - unit.side], origin, spec, at, hit);
    }
  }
  if (spent) st.missiles = st.missiles?.filter((missile) => missile.count > 0);
}

/** 以 1 个模拟秒为步长，按电子战、齐射、受击、维修的次序推进同一轮。 */
export function advanceEngagement(st: BState, groups: [NumericCombatant[], NumericCombatant[]], at: number,
  rand: () => number, hit: NumericHit, retarget: boolean, deployOpening?: () => NumericCombatant[]): void {
  const units = [...groups[0], ...groups[1]];
  const revealed = updateOpeningAmbush(st, groups, at);
  const duel = subcraftDuel(st, groups, at);
  for (const unit of units) {
    const progress = unit.squad.engagement?.subcraftDuel;
    if (progress && duel?.carrier !== unit) consolidateSubcraft(unit, progress, at);
    const q = unit.squad;
    if (q.deployment && q.ships.some((ship) => (ship.deploymentExpiresAt ?? Infinity) <= at)) {
      const remaining = q.ships.filter((ship) => (ship.deploymentExpiresAt ?? Infinity) > at);
      unit.count = Math.max(0, unit.count - (q.ships.length - remaining.length));
      q.ships = remaining;
    }
    if (deadOrLeaving(unit)) continue;
    const rt = squadState(unit);
    const t = q.tactics;
    if (t) {
      if ((rt.energyLockUntil ?? 0) <= at) rt.energy = Math.min(t.attrs.energyMax, rt.energy + t.attrs.energyRegen);
      for (const ship of q.ships) {
        if (ship.evacuated) continue;
        ship.s = Math.min(q.max.s, ship.s + q.max.s / t.attrs.shieldRechargeTime);
        if (ship.overShield) ship.overShield = Math.max(0, ship.overShield - (rt.decay ?? 0));
        if ((ship.traumaUntil ?? 0) <= at) {
          ship.a = Math.min(q.max.a, ship.a + q.max.a * t.armorPerS);
          ship.h = Math.min(q.max.h, ship.h + q.max.h * t.structurePerS);
        }
      }
    }
    if (retarget || revealed) {
      setTarget(unit, groups[1 - unit.side], at);
      const utility = t?.modules.find(remoteRepair);
      unit.support = utility && repairTarget(unit, groups[unit.side], utility, repairLayer(utility)!);
    }
  }
  if (retarget && deployOpening) units.push(...deployOpening());
  for (const unit of units) phaseManeuver(st, unit, at);
  const contact = duel && steerContacts(duel, at, retarget);
  const next = units.map((unit) => movement(unit, at, contact && unit === duel?.defender ? contactTarget(duel.carrier, contact) : unit.aim));
  if (duel) moveSubcraft(duel, at);
  for (const [i, moves] of next.entries()) {
    if (!moves.length) continue;
    let pos = v3(), vel = v3();
    for (const move of moves) {
      if (move.ship) {
        move.ship.position = move.pos;
        move.ship.velocity = move.vel;
      }
      pos = add(pos, move.pos);
      vel = add(vel, move.vel);
    }
    units[i].squad.position = scale(pos, 1 / moves.length);
    units[i].squad.velocity = scale(vel, 1 / moves.length);
  }
  for (const unit of units) electronic(unit, at, rand);
  for (const unit of units) defense(unit, at);
  const shots: Shot[] = [];
  for (const unit of units) {
    if (unit.squad.tactics?.shipClass === 'titan') finishChargedWeapons(st, unit, groups[1 - unit.side], at, shots);
    if (duel?.defender === unit && contact && fireAtSubcraft(duel, contact, at, rand)) continue;
    fireWeapons(st, unit, at, rand, shots);
  }
  for (const shot of shots) hit(shot.source, shot.target, shot.damage, at, shot.ship, shot.corrosion);
  for (const group of groups) repair(group, at);
  shots.length = 0;
  const arriving = st.missiles;
  if (arriving?.length) {
    const stillFlying: NumericMissile[] = [];
    for (const missile of arriving) {
      if (missile.at > at) { stillFlying.push(missile); continue; }
      const source = groups[missile.side].find((unit) => unit.squad.id === missile.from);
      const target = groups[1 - missile.side].find((unit) => unit.squad.id === missile.to);
      if (!source || !target || deadOrLeaving(target)) continue;
      const ship = missile.targetSlot == null ? undefined : target.squad.ships.find((ship) => ship.battleSlot === missile.targetSlot);
      if (missile.targetSlot != null && !ship) continue;
      const factor = missileDamageFactor(signal(target, at), len(ship?.velocity ?? velocity(target)), missile.explosionRadius, missile.explosionVelocity);
      if (factor > 0) shots.push({ source, target, damage: scaleDamage(missile.damage, factor), ship });
    }
    st.missiles = stillFlying;
  }
  for (const shot of shots) hit(shot.source, shot.target, shot.damage, at, shot.ship);
  tickNumericCorrosion(st, at, (effect, damage) => {
    const source = groups[effect.side].find((unit) => unit.squad.id === effect.from);
    const target = groups[1 - effect.side].find((unit) => unit.squad.id === effect.to);
    const ship = target?.squad.ships.find((ship) => !ship.evacuated && ship.battleSlot === effect.targetSlot);
    if (!source || !target || deadOrLeaving(target) || !ship) return false;
    hit(source, target, damage, effect.at, ship);
    return ship.h > 1e-6;
  });
  pointDefense(st, groups, units, at, hit);
  shots.length = 0;
  for (const unit of units) {
    if (duel?.carrier === unit) advanceSubcraftDuel(duel, at, rand, shots);
    else fireCraft(st, unit, at, rand, shots);
  }
  for (const shot of shots) hit(shot.source, shot.target, shot.damage, at, shot.ship);
}
