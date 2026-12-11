import type { DamageVector, MissileSpec } from '@xj/shared/config/types';
import {
  applyDamage,
  missileDamageFactor,
  scaleDamage,
  turretHitChance,
  type Layer,
} from '@xj/shared/formulas/combat';
import { fittedDamage } from '@xj/shared/formulas/fitting';
import { scaleRepairParams } from '@xj/shared/formulas/military';
import type { InsuredShipLossCause } from '@xj/shared/insurance/types';
import { cross, dist, len, norm, sub } from '@xj/shared/math/vec3';
import type { ModuleRuntime, PendingMissile, ShipEntity, StructureEntity } from './entity';
import { commandDamageMultiplier, isRemoteRepair, isStructureWeapon, liveModuleRange, liveModuleType, moduleAt, maxRangeOf, needsTarget, refreshFitted, TARGETED_UTILITY } from './modules';
import { cloaked, detectCloaked } from './cloak';
import { craftCanAttack, craftOwnerShip, craftRecovering, isTacticalCraft, phaseAnchored, stepCraft } from './craft';
import { applyElectronicCycle, combatSignature, shipBonusMultiplier, shortScrambled } from './ewar';
import { emitField } from './interdiction';
import { energyLocked, moduleDisabled, noteRouteHit, prismAndOvercharge, routeBlocksWeapon, routeEnergyCost, startCorrosion, stepCorrosion } from './routeMechanics';
import type { ModuleType } from '@xj/shared/config/types';
import type { StarSystem } from './starSystem';
import { isLocked, structureTarget } from './targeting';
import { harvestCycle } from './mining';
import { noteWreckDamage, wreckDeath } from '../wreck/loss';
import { noteFactionCombat, npcFleetFaction } from '../faction/standingCombat';
import { advanceWreckModule, isWreckModule } from '../wreck/sim';
import { coolRacks, finishOverloadedCycle, moduleBurned, overloadMultiplier } from './heat';
import { remoteRepair } from './repairs';
import { dischargeSuperweapon, hullWeaponDamage, siegeDeployed, siegeEwarScale, superweaponTarget } from './siegeWeapons';
import { ewarEffectScale } from '@xj/shared/formulas/tacticalSystems';

/** 超载的武器伤害加成（《舰船装配与战斗设计》5.8），齐射用 */
export const VOLLEY_DAMAGE = 1.15;
const volleyMultiplier = (ship: ShipEntity, at: number): number => (ship.buffs?.damageUntil ?? 0) > at ? Math.min(VOLLEY_DAMAGE, 1.30 / commandDamageMultiplier(ship)) : 1;

export interface CombatContext {
  missiles: PendingMissile[];
  pendingDeaths?: Map<number, PendingShipDeath>;
}

interface PendingShipDeath {
  ship: ShipEntity;
  killer: ShipEntity | null;
  cause?: InsuredShipLossCause;
  missileOwnerId?: number;
}

/** 模块生效顺序：电子战 → 防御 → 武器 → 维修（2.1 第 ⑤ 步）。M0 只有推进和武器。 */
const ORDER: Record<string, number> = {
  ecm: 0, sensorDampener: 0, trackingDisruptor: 0, targetPainter: 0, warpScrambler: 0, warpDisruptor: 0, webifier: 0,
  energyNeutralizer: 0, energyVampire: 0,
  afterburner: 1, shieldExtender: 1, armorPlate: 1, adaptiveHardener: 1, damageControl: 1,
  turret: 2, missile: 2,
};

/** 角速度 = 相对速度垂直于视线的分量 / 距离（5.4）。 */
export function angularVelocity(a: ShipEntity, b: ShipEntity): number {
  const los = sub(b.pos, a.pos);
  const d = len(los);
  if (d < 1) return 0;
  const rel = sub(b.vel, a.vel);
  const perp = len(cross(rel, norm(los)));
  return perp / d;
}

function launchMissiles(sys: StarSystem, source: ShipEntity, target: ShipEntity | StructureEntity,
  spec: MissileSpec, damage: DamageVector, count = 1): void {
  const arriveAt = sys.time + Math.max(1, Math.ceil(dist(source.pos, target.pos) / spec.speed));
  sys.combat.missiles.push({ src: source.id, ownerId: source.owner, dst: target.id, arriveAt, count, spec, damage });
  sys.events.push({ kind: 'missileVolley', src: source.id, dst: target.id, count, arriveAt });
}

/** 推进战斗一步：回充、模块周期、导弹到达、伤害、击毁（2.1 第 ⑤⑥⑦ 步）。 */
export function combatStep(sys: StarSystem, dt: number): void {
  const deaths = new Map<number, PendingShipDeath>();
  sys.combat.pendingDeaths = deaths;
  try {
    advanceCombat(sys, dt);
  } finally {
    delete sys.combat.pendingDeaths;
    for (const { ship, killer, cause, missileOwnerId } of deaths.values()) destroyShip(sys, ship, killer, cause, missileOwnerId);
  }
}

function advanceCombat(sys: StarSystem, dt: number): void {
  const damaged = new Set<number>();

  for (const ship of sys.ships()) {
    coolRacks(ship, dt);
    const a = ship.fitted.attrs;
    if (!energyLocked(ship, sys.time)) ship.energy = Math.min(a.energyMax, ship.energy + a.energyRegen * dt);
    if (ship.hp.shield < ship.hpMax.shield) {
      const boost = ship.isPlayerShip && ship.owner != null ? sys.boosterFactor(ship.owner,'shieldRegen') : 1;
      ship.hp.shield = Math.min(ship.hpMax.shield, ship.hp.shield + (ship.hpMax.shield / a.shieldRechargeTime) * dt * boost);
    }
  }

  const due: { ship: ShipEntity; m: ModuleRuntime }[] = [];
  for (const ship of sys.ships()) {
    for (const m of ship.modules) if (m.active && m.nextCycleAt <= sys.time) due.push({ ship, m });
  }
  due.sort((x, y) => (ORDER[x.m.type.family] ?? 9) - (ORDER[y.m.type.family] ?? 9));

  for (const { ship, m } of due) {
    if (!ship.destroyed && m.active) for (const burned of finishOverloadedCycle(ship, m)) stop(ship, burned);
  }
  for (const { ship, m } of due) {
    if (ship.destroyed || !m.active) continue;
    runCycle(sys, ship, m, damaged);
  }

  // 导弹到达
  const still: PendingMissile[] = [];
  for (const p of sys.combat.missiles) {
    if (p.arriveAt > sys.time) {
      still.push(p);
      continue;
    }
    const parent = craftOwnerShip(sys, p.src);
    const controller = parent && parent.owner === p.ownerId ? sys.ship(parent.id) : undefined;
    const src = controller ?? sys.ship(p.src);
    // 打建筑的导弹（M5）：建筑静止，只按信号半径算伤害系数
    const st = structureTarget(sys, p.dst);
    if (st) {
      const factor = missileDamageFactor(st.signature, 0, p.spec.explosionRadius, p.spec.explosionVelocity);
      const dealt = dealStructureDamage(sys, src ?? null, p.src, st, scaleDamage(p.damage, factor * p.count), damaged, p.ownerId);
      sys.events.push({ kind: 'missileHit', src: p.src, dst: p.dst, dmg: Math.round(dealt) });
      continue;
    }
    const dst = sys.ship(p.dst);
    if (!dst || dst.warp) continue; // 目标已消失或跃迁离开：落空
    const factor = missileDamageFactor(combatSignature(dst, sys.time), len(dst.vel), p.spec.explosionRadius, p.spec.explosionVelocity);
    const dmg = scaleDamage(p.damage, factor * p.count);
    const dealt = dealDamage(sys, src ?? null, p.src, dst, dmg, damaged, p.ownerId);
    sys.events.push({ kind: 'missileHit', src: p.src, dst: p.dst, dmg: Math.round(dealt) });
  }
  sys.combat.missiles = still;

  stepCorrosion(sys, (source, target, amount) => {
    dealDamage(sys, sys.ship(source.id) ?? null, source.id, target, { kin: 0, therm: 0, exp: 0, cor: amount }, damaged, source.owner);
  });

  stepCraft(sys, (source, target, damage, salvo) => {
    if (salvo) {
      launchMissiles(sys, source, target, salvo.spec, damage, salvo.count);
      return;
    }
    const parent = craftOwnerShip(sys, source.id);
    const credited = parent && sys.ship(parent.id) ? parent : source;
    const dealt = dealDamage(sys, credited, source.id, target, damage, damaged);
    sys.events.push({ kind: 'fire', src: source.id, dst: target.id, weapon: source.typeKey, hit: dealt > 0, dmg: Math.round(dealt) });
  }, craftCanAttack);

  for (const id of damaged) {
    const s = sys.ship(id);
    if (s) sys.events.push({ kind: 'hp', id, hp: { ...s.hp } });
    // 玩家建筑（M5）
    const st = s ? undefined : structureTarget(sys, id);
    if (st) sys.events.push({ kind: 'hp', id, hp: { ...st.hp } });
  }
}

function stop(ship: ShipEntity, m: ModuleRuntime): void {
  const wasProp = !needsTarget(m.type);
  m.active = false;
  m.stopping = false;
  m.overloaded = false;
  m.pendingRemoteRepair = undefined;
  m.targetId = null;
  if (wasProp) refreshFitted(ship);
}

function runCycle(sys: StarSystem, ship: ShipEntity, m: ModuleRuntime, damaged: Set<number>): void {
  const superweapon = m.type.family === 'superweapon';
  if (moduleBurned(m) || moduleDisabled(ship, m.slot, sys.time) || cloaked(ship)
    || (m.type.damage || superweapon) && routeBlocksWeapon(ship, sys.time) || m.type.params?.siegeOnly && !siegeDeployed(ship, sys.time)) {
    stop(ship, m);
    return;
  }
  if (superweapon) return finishSuperweapon(sys, ship, m, damaged);
  // 采矿器（M2）：循环结束时出矿，见 mining.ts
  if (m.type.family === 'miner') return harvestCycle(sys, ship, m);
  if (isWreckModule(m.type)) {
    const cycle = advanceWreckModule(sys, ship, m, sys.wreck(m.targetId));
    if (cycle) sys.wreckCycles.push(cycle);
    return;
  }
  // 上一轮已结束：待停止或只激活一轮的，现在停
  const pending = m.pendingRemoteRepair;
  if (pending) {
    m.pendingRemoteRepair = undefined;
    const target = structureTarget(sys, m.targetId) ?? sys.ship(m.targetId);
    if (target && (target.kind === 'structure' || !target.warp && !cloaked(target)) && isLocked(sys, ship, target.id)) {
      const distance = Math.max(0, dist(ship.pos, target.pos) - (target.kind === 'structure' ? target.radius : 0));
      const k = rangeFactor(liveModuleType(sys, ship, m.type), distance);
      if (remoteRepair(sys, ship, target, pending.layer, pending.amount * k) > 0) damaged.add(target.id);
    }
  }
  const firstCycle = m.cycleStart === m.nextCycleAt;
  if (!firstCycle && (m.stopping || m.once)) {
    stop(ship, m);
    return;
  }
  const wasOverloaded = m.overloaded ?? false;
  m.overloaded = m.overloadRequested ?? false;
  const t = liveModuleType(sys, ship, m.type);
  let target: ShipEntity | undefined;
  if (needsTarget(t)) {
    // 目标是玩家建筑（M5）
    const st = structureTarget(sys, m.targetId);
    if (st) return structureCycle(sys, ship, m, st, damaged);
    target = sys.ship(m.targetId);
    if (!target || cloaked(target) || !isLocked(sys, ship, target.id) || dist(ship.pos, target.pos) > liveModuleRange(sys, ship, m.type) * overloadMultiplier(m, 'electronic')) {
      stop(ship, m);
      return;
    }
  }
  const cost = routeEnergyCost(ship, t);
  if (ship.energy < cost) {
    stop(ship, m);
    return;
  }
  ship.energy -= cost;
  m.cycleStart = sys.time;
  m.nextCycleAt = sys.time + (t.cycleTime ?? 1);
  if ((firstCycle || wasOverloaded !== m.overloaded) && !needsTarget(t)) refreshFitted(ship);

  // 辅助模块（M4 任务 4d）：自身维修、能量注入、远程维修、能量战、电子干扰、跃迁扰断、无人机
  if (applyUtility(sys, ship, m, t, target, damaged)) return;
  if (!target) return;
  // 齐射（5.12）：武器进入超载 10 s，伤害 +15%（5.8），不产生热量
  const mult = Math.max(volleyMultiplier(ship, sys.time), overloadMultiplier(m, 'weapon')) * (ship.pilotPerformance ?? 1);
  if (t.family === 'turret') {
    const d = dist(ship.pos, target.pos);
    const p = turretHitChance({
      distance: d,
      optimal: t.optimal!,
      falloff: t.falloff!,
      tracking: t.tracking! * ship.fitted.weaponTrackingMult[t.size],
      weaponSig: t.weaponSig!,
      targetSig: combatSignature(target, sys.time),
      angularVelocity: angularVelocity(ship, target),
    });
    // 开火方或目标是玩家势力（玩家和玩家的 NPC）时必须掷骰；NPC 打 NPC 用期望值（5.4 性能优化）
    const involvesPlayer = ship.owner != null || target.owner != null;
    let k: number;
    let hit: boolean;
    if (involvesPlayer) {
      hit = sys.rng() < p;
      k = hit ? 0.9 + sys.rng() * 0.2 : 0;
    } else {
      hit = p > 0;
      k = p;
    }
    let dealt = 0;
    if (k > 0) {
      const vector = t.params?.siegeOnly ? hullWeaponDamage(ship, t.damage!) : t.damage!;
      const damage = scaleDamage(fittedDamage(ship.fitted, t, vector), mult * k);
      const immediate = t.mechanics?.includes('corrosion') || t.params?.siegeOnly && vector.cor > 0 ? startCorrosion(sys, ship, target, damage) : damage;
      dealt = dealDamage(sys, ship, ship.id, target, immediate, damaged);
    }
    sys.events.push({ kind: 'fire', src: ship.id, dst: target.id, weapon: t.key, hit, dmg: Math.round(dealt) });
  } else if (t.family === 'missile') {
    launchMissiles(sys, ship, target, t.missile!, scaleDamage(fittedDamage(ship.fitted, t, t.damage!), mult));
  }
}

function finishSuperweapon(sys: StarSystem, ship: ShipEntity, module: ModuleRuntime, damaged: Set<number>): void {
  const targetId = module.targetId;
  stop(ship, module);
  if (targetId == null || !isLocked(sys, ship, targetId)) return;
  const target = structureTarget(sys, targetId) ?? sys.ship(targetId);
  if (!target || !superweaponTarget(sys, target) || target.kind === 'ship' && (cloaked(target) || target.warp)) return;
  dischargeSuperweapon(sys, module);
  const vector = hullWeaponDamage(ship, { kin: module.type.params?.alpha ?? 800_000, therm: 0, exp: 0, cor: 0 });
  const amount = target.kind === 'structure'
    ? dealStructureDamage(sys, ship, ship.id, target, vector, damaged)
    : dealDamage(sys, ship, ship.id, target, vector, damaged);
  if (ship.owner != null) ship.combatTimerUntil = sys.time + 60;
  sys.events.push({ kind: 'fire', src: ship.id, dst: target.id, weapon: module.type.key, hit: true, dmg: Math.round(amount) });
}

/**
 * 打建筑的一个周期（M5）：炮塔按命中率掷骰（建筑静止，角速度只看本舰速度），导弹按飞行时间到达，
 * 带伤害的无人机直接结算。距离按到建筑外壳。伤害由 StructureSim.damage 结算（抗性 25%）。
 */
function structureCycle(sys: StarSystem, ship: ShipEntity, m: ModuleRuntime, st: StructureEntity, damaged: Set<number>): void {
  const t = liveModuleType(sys, ship, m.type);
  const d = Math.max(0, dist(ship.pos, st.pos) - st.radius);
  const support = isRemoteRepair(t);
  if ((support ? !sys.siege.canRepairDevice(st, ship) : !isStructureWeapon(t)) || !isLocked(sys, ship, st.id) || d > maxRangeOf(t)) {
    stop(ship, m);
    return;
  }
  const cost = routeEnergyCost(ship, t);
  if (ship.energy < cost) {
    stop(ship, m);
    return;
  }
  ship.energy -= cost;
  m.cycleStart = sys.time;
  m.nextCycleAt = sys.time + (t.cycleTime ?? 1);
  if (support) {
    const p = scaleRepairParams(t.params ?? {}, (ship.supplyRepairMult ?? 1) * Math.min(1.30, ship.fleetCommand?.repair ?? 1) * overloadMultiplier(m, 'repair'));
    if (t.family === 'remoteShield') {
      if (remoteRepair(sys, ship, st, 'shield', (p.shieldRepair ?? 0) * rangeFactor(t, d)) > 0) damaged.add(st.id);
    } else m.pendingRemoteRepair = t.family === 'remoteArmor' ? { layer: 'armor', amount: p.armorRepair ?? 0 }
      : { layer: 'structure', amount: p.hullRepair ?? p.structureRepair ?? 0 };
    return;
  }
  if (ship.owner != null) ship.combatTimerUntil = sys.time + 60;
  const mult = Math.max(volleyMultiplier(ship, sys.time), overloadMultiplier(m, 'weapon')) * (ship.pilotPerformance ?? 1);
  if (t.family === 'turret') {
    const los = sub(st.pos, ship.pos);
    const dl = len(los);
    const ang = dl < 1 ? 0 : len(cross(ship.vel, norm(los))) / dl;
    const p = turretHitChance({
      distance: d,
      optimal: t.optimal!,
      falloff: t.falloff!,
      tracking: t.tracking! * ship.fitted.weaponTrackingMult[t.size],
      weaponSig: t.weaponSig!,
      targetSig: st.signature,
      angularVelocity: ang,
    });
    const hit = sys.rng() < p;
    const k = hit ? 0.9 + sys.rng() * 0.2 : 0;
    const vector = t.params?.siegeOnly ? hullWeaponDamage(ship, t.damage!) : t.damage!;
    const dealt = k > 0 ? dealStructureDamage(sys, ship, ship.id, st, scaleDamage(fittedDamage(ship.fitted, t, vector), mult * k), damaged) : 0;
    sys.events.push({ kind: 'fire', src: ship.id, dst: st.id, weapon: t.key, hit, dmg: Math.round(dealt) });
  } else if (t.family === 'missile') {
    launchMissiles(sys, ship, st, t.missile!, scaleDamage(fittedDamage(ship.fitted, t, t.damage!), mult));
  } else if (t.damage) {
    dealStructureDamage(sys, ship, ship.id, st, fittedDamage(ship.fitted, t, t.damage), damaged);
  }
}

function dealStructureDamage(sys: StarSystem, source: ShipEntity | null, sourceId: number, target: StructureEntity,
  damage: DamageVector, damaged: Set<number>, ownerId?: number | null): number {
  const amount = sys.structures.damage(sys, source, sourceId, target, damage, damaged, ownerId);
  if (source?.battleTotals) source.battleTotals.dealt += amount;
  return amount;
}

/** 悬赏的伤害统计窗口：最近 15 分钟（星系时间 s，M2 工程决定 22）。 */
export const DAMAGE_WINDOW_S = 15 * 60;

/** 记一笔玩家伤害（只记玩家座舰造成的；NPC、僚舰不算），并丢弃超过 15 分钟的记录。 */
export function recordDamage(dst: ShipEntity, src: ShipEntity | null, dealt: number, now: number): void {
  for (const [k, v] of dst.damageBy) if (now - v.at > DAMAGE_WINDOW_S) dst.damageBy.delete(k);
  if (!src || src.owner == null || dealt <= 0 || (!src.isPlayerShip && !dst.explorationBoss)) return;
  const r = dst.damageBy.get(src.owner);
  if (r) {
    r.damage += dealt;
    r.at = now;
  } else dst.damageBy.set(src.owner, { damage: dealt, at: now });
}

/** 最近 15 分钟内对这艘船造成过伤害的玩家角色（按伤害降序）。 */
export function attackersOf(ship: ShipEntity, now: number): { charId: number; damage: number }[] {
  return [...ship.damageBy]
    .filter(([, v]) => now - v.at <= DAMAGE_WINDOW_S)
    .map(([charId, v]) => ({ charId, damage: v.damage }))
    .sort((a, b) => b.damage - a.damage || a.charId - b.charId);
}

/** 结算一次伤害；击毁时生成事件、发赏金并移除实体。返回实际扣除的血量。 */
export function dealDamage(
  sys: StarSystem,
  src: ShipEntity | null,
  srcId: number,
  dst: ShipEntity,
  dmg: DamageVector,
  damaged: Set<number>,
  missileOwnerId?: number | null,
  lossCause?: InsuredShipLossCause,
): number {
  if (sys.combat.pendingDeaths?.has(dst.id) || dst.securityOfficer || craftRecovering(sys, dst.id)
    || (dst.protection?.kind === 'ejection' && dst.protection.until > sys.time)) return 0;
  const guard = prismAndOvercharge(sys, dst, dmg, phaseAnchored(sys, dst));
  const r = applyDamage(dst.hp, guard.resists, guard.damage);
  if (dst.damageFloor != null) {
    const maxDamage = Math.max(0, dst.hp.shield + dst.hp.armor + dst.hp.structure - dst.damageFloor);
    if (r.dealt > 0 && r.dealt + 1e-9 >= maxDamage) dst.damageFloorReached = true;
    if (r.dealt > maxDamage) {
      let excess = r.dealt - maxDamage;
      for (const layer of ['structure', 'armor', 'shield'] as const) {
        const restore = Math.min(excess, dst.hp[layer] - r.hp[layer]);
        r.hp[layer] += restore;
        excess -= restore;
      }
      r.dealt = maxDamage;
      r.destroyed = false;
    }
  }
  const attacker = src?.owner ?? missileOwnerId;
  if (dst.battleTotals && attacker != null && attacker > 0 && r.dealt > 0) {
    const damage = (dst.battleTotals.characterDamage ??= {});
    damage[attacker] = (damage[attacker] ?? 0) + r.dealt;
  }
  r.dealt += guard.overShieldDamage;
  if (src?.battleTotals) src.battleTotals.dealt += r.dealt;
  if (dst.battleTotals) dst.battleTotals.taken += r.dealt;
  noteRouteHit(sys, dst, guard.damage, r.dealt, guard.hitShield);
  dst.hp = r.hp;
  dst.lastCombatAt = sys.time;
  if (src) src.lastCombatAt = sys.time;
  dst.lastDamagedBy = srcId;
  recordDamage(dst, src, r.dealt, sys.time);
  if (r.dealt > 0 && !dst.isPlayerShip) {
    noteFactionCombat(sys, attacker, dst.npcFaction ?? npcFleetFaction(dst.owner), r.destroyed ? 1 : 0);
  }
  noteWreckDamage(dst, attacker, r.dealt, sys.time, DAMAGE_WINDOW_S);
  sys.threats.noteDamage(sys, dst, srcId, r.dealt, missileOwnerId);
  // 玩家之间的攻击记录（M5：建筑炮台“攻击过本军团成员”）
  if (src?.owner != null && dst.owner != null && src.owner !== dst.owner && r.dealt > 0) sys.structures.noteAggression(src.owner, dst.owner, sys.time);
  damaged.add(dst.id);
  if (r.destroyed) {
    // 本步到期的武器先完成，击毁最后结算，互射同秒命中不由舰船生成次序决定。
    const deaths = sys.combat.pendingDeaths;
    if (deaths) deaths.set(dst.id, { ship: dst, killer: src, cause: lossCause, missileOwnerId: missileOwnerId ?? undefined });
    else destroyShip(sys, dst, src, lossCause, missileOwnerId ?? undefined);
  }
  return r.dealt;
}

/** 记录舰船击毁的位置与残骸归属，由宿主在模拟步后结算。 */
export function destroyShip(sys: StarSystem, ship: ShipEntity, killer: ShipEntity | null, lossCause?: InsuredShipLossCause, missileOwnerId?: number): void {
  if (ship.destroyed || ship.securityOfficer || (ship.protection?.kind === 'ejection' && ship.protection.until > sys.time)) return;
  ship.destroyed = true;
  sys.events.push({ kind: 'explode', id: ship.id });
  if (isTacticalCraft(sys, ship.id)) { sys.removeEntity(ship.id); return; }
  const wreck = wreckDeath(sys, ship, killer, DAMAGE_WINDOW_S);
  if (ship.battleTotals) {
    const main = [...(ship.wreckDamage ?? [])].sort((a, b) => b[1].damage - a[1].damage)[0];
    ship.battleTotals.attackerOwnerId = main?.[0] ?? killer?.owner ?? missileOwnerId ?? null;
  }
  if (ship.threat) sys.threats.recordKill(sys, ship, killer, wreck);
  else sys.kills.push({ shipId: ship.id, attackers: attackersOf(ship, sys.time), wreck, lossCause, finisherOwner: killer?.owner ?? missileOwnerId,
    combatTimerUntil: ship.combatTimerUntil, battleTotals: ship.battleTotals });
  if (!ship.threat && ship.bounty > 0 && killer?.owner != null) {
    const owner = killer.owner;
    sys.wallets.set(owner, (sys.wallets.get(owner) ?? 0) + ship.bounty);
    const playerShip = sys.ships().find((s) => s.owner === owner && s.isPlayerShip);
    sys.events.push({ kind: 'bounty', shipId: playerShip?.id ?? killer.id, amount: ship.bounty });
  }
  sys.removeEntity(ship.id);
}

export { moduleAt };

/** 距离衰减：最佳射程内 1，衰减区线性降到 0（最佳 + 2 × 衰减） */
function rangeFactor(t: ModuleType, d: number): number {
  const p = t.params ?? {};
  if (p.optimal == null) return 1;
  if (d <= p.optimal) return 1;
  return Math.max(0, 1 - (d - p.optimal) / Math.max(1, 2 * (p.falloff ?? 0)));
}

/**
 * 辅助模块一个周期的效果（M4 任务 4d；参数在 ModuleType.params）。处理了返回 true（不再走武器逻辑）。
 */
function applyUtility(sys: StarSystem, ship: ShipEntity, module: ModuleRuntime, t: ModuleType, target: ShipEntity | undefined, damaged: Set<number>): boolean {
  // M6 任务 8：补给不足时自身 / 远程维修量按倍率下降（5.13）
  const p = scaleRepairParams(t.params ?? {}, (ship.supplyRepairMult ?? 1) * Math.min(1.30, ship.fleetCommand?.repair ?? 1) * overloadMultiplier(module, 'repair'));
  const cap = (n: number, max: number) => Math.min(max, n);
  switch (t.family) {
    case 'shieldBooster':
      if (ship.battleTotals) ship.battleTotals.repaired += Math.max(0, Math.min(p.shieldRepair ?? 0, ship.hpMax.shield - ship.hp.shield));
      ship.hp.shield = cap(ship.hp.shield + (p.shieldRepair ?? 0), ship.hpMax.shield);
      damaged.add(ship.id);
      return true;
    case 'armorRepairer':
      if (ship.battleTotals) ship.battleTotals.repaired += Math.max(0, Math.min(p.armorRepair ?? 0, ship.hpMax.armor - ship.hp.armor));
      ship.hp.armor = cap(ship.hp.armor + (p.armorRepair ?? 0), ship.hpMax.armor);
      damaged.add(ship.id);
      return true;
    case 'capBooster':
      if (ship.isPlayerShip && ship.owner != null) sys.capBoosterCycles.push({ ship, module, energy: p.energy ?? 0 });
      else ship.energy = cap(ship.energy + (p.energy ?? 0), ship.fitted.attrs.energyMax);
      return true;
    case 'scanPulse':
      detectCloaked(sys, ship, p.radius ?? 20_000, ship.fitted.attrs.scanStrength ?? 10, p.revealS ?? 10);
      return true;
    case 'interdictionField':
      emitField(sys, ship, t);
      return true;
  }
  if (!target) return (TARGETED_UTILITY as readonly string[]).includes(t.family);
  if (applyElectronicCycle(sys, ship, module, target)) {
    if (shortScrambled(target, sys.time)) {
      const propulsion = target.modules.find((candidate) => candidate.active && candidate.type.family === 'microwarpdrive');
      if (propulsion) stop(target, propulsion);
    }
    return true;
  }
  const electronic = overloadMultiplier(module, 'electronic');
  const k = rangeFactor(t, dist(ship.pos, target.pos) / electronic);
  const repair = (layer: Layer, amount: number) => {
    if (remoteRepair(sys, ship, target, layer, amount) > 0) damaged.add(target.id);
  };
  switch (t.family) {
    case 'remoteShield':
      repair('shield', (p.shieldRepair ?? 0) * k);
      return true;
    case 'remoteArmor':
      module.pendingRemoteRepair = { layer: 'armor', amount: p.armorRepair ?? 0 };
      return true;
    case 'remoteHull':
      module.pendingRemoteRepair = { layer: 'structure', amount: p.hullRepair ?? p.structureRepair ?? 0 };
      return true;
    case 'remoteEnergy':
      target.energy = cap(target.energy + (p.energy ?? 0) * k, target.fitted.attrs.energyMax);
      return true;
    case 'energyNeutralizer': {
      const strength = shipBonusMultiplier(ship, 'ewarStrength') * ewarEffectScale(target.shipType.class, t.family);
      target.energy = Math.max(0, target.energy - (p.drain ?? 0) * k * electronic * strength * siegeEwarScale(target, sys.time));
      return true;
    }
    case 'energyVampire': {
      if (target.energy / Math.max(1, target.fitted.attrs.energyMax) <= ship.energy / Math.max(1, ship.fitted.attrs.energyMax)) return true;
      const strength = shipBonusMultiplier(ship, 'ewarStrength') * ewarEffectScale(target.shipType.class, t.family);
      const take = Math.min(target.energy, (p.transfer ?? 0) * k * electronic * strength * siegeEwarScale(target, sys.time));
      target.energy -= take;
      ship.energy = cap(ship.energy + take, ship.fitted.attrs.energyMax);
      return true;
    }
    case 'drone':
      if (t.damage) dealDamage(sys, ship, ship.id, target, fittedDamage(ship.fitted, t, t.damage), damaged);
      else if (p.repair) repair('armor', p.repair);
      return true;
  }
  return false;
}
