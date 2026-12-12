import { baseOf, canInstall } from '@xj/shared/tech/spec';
import { implantedModule } from '@xj/shared/formulas/implants';
import type { BattleAircraftState, BattleDroneStock, BattleSubcraftState, DroneStock } from '@xj/shared/combatSystems/types';
import type { ActiveCraft, CraftCommand, CraftKind, CraftMode, CraftStatus } from '@xj/shared/combatSystems/types';
import { MAX_DEPLOYMENTS_PER_ENGAGEMENT } from '@xj/shared/combatSystems/types';
import { factionModuleIcon } from '@xj/shared/config/pack';
import type { ConfigPack, DamageVector, MissileSpec, ModuleType, ShipType } from '@xj/shared/config/types';
import { craftLaunchPosition, CRAFT_STEERING_TAU, isBattleUav, npcAircraftBays, SUBCRAFT_GROUP_SIZE as HATCH_GROUP, SUBCRAFT_MOTION, SUBCRAFT_UNIT_HP, SUBCRAFT_WEAPON } from '@xj/shared/formulas/aircraft';
import { BASE_RESISTS, scaleDamage, turretHitChance } from '@xj/shared/formulas/combat';
import { computeShipAttributes } from '@xj/shared/formulas/fitting';
import { DEPLOYMENT_ABANDON_S, deploymentPriority, PHASE_ANCHOR_KEY, pointDefenseSpec, type PointDefenseSpec } from '@xj/shared/formulas/deployables';
import { WARP_MIN_DISTANCE } from '@xj/shared/formulas/motion';
import { add, cross, dist, len, norm, sub, type Vec3 } from '@xj/shared/math/vec3';
import type { Fail } from '@xj/shared/protocol/errors';
import { cloaked } from './cloak';
import { applyJam, combatSignature, jammed, shipBonusMultiplier } from './ewar';
import type { ShipEntity } from './entity';
import { craftLinkBroken, resonanceMultiplier, snapshotCorrosionEtch } from './routeMechanics';
import { remoteRepair } from './repairs';
import type { StarSystem } from './starSystem';

const LINK_RANGE = 60_000;
const MAX_CRAFT_ENTITIES = 300;
const SUBCRAFT: CraftSpec = {
  kind: 'subcraft', typeKey: 'subcraft', name: '虫群子舰', visual: '无人机_轻型_奥瑟里亚', sizeM: SUBCRAFT_MOTION.radius * 2, speed: SUBCRAFT_MOTION.maxSpeed,
  ...SUBCRAFT_UNIT_HP, ...SUBCRAFT_WEAPON, band: 0,
  damage: { kin: 0, therm: 0, exp: 0, cor: 24 }, deployS: 0,
};

interface CraftSpec {
  kind: CraftKind;
  typeKey: string;
  name: string;
  visual: string;
  sizeM: number;
  speed: number;
  shield: number;
  armor: number;
  structure: number;
  band: number;
  cycle: number;
  reach: number;
  tracking: number;
  weaponSig: number;
  damage?: DamageVector;
  missiles?: { spec: MissileSpec; damage: DamageVector; count: number }[];
  repair?: number;
  jam?: number;
  deployS: number;
  pointDefense?: PointDefenseSpec;
  phaseAnchor?: boolean;
  forwardRegen?: number;
}

interface Craft {
  pendingSquadTarget?:number;
  ship: ShipEntity;
  parent: ShipEntity;
  spec: CraftSpec;
  quantity: number;
  mode: CraftMode;
  ordered: 'following' | 'returning' | 'attacking';
  targetId: number | null;
  nextCycleAt: number;
  armedAt: number;
  berserkUntil: number | null;
  abandonAt: number | null;
  recover?: CraftHooks;
  recoveryPending?: boolean;
  recoverAt?: number;
}

/**
 * 载机与舱内物品的对账钩子。玩家载机的物品发射后放在持久的“已发射”位置，
 * 收回、损失、孵化消耗和星系卸载都经这里写库，重启后由开服任务把剩余物品还给舰主。
 */
export interface CraftHooks {
  /** 收回存活的 quantity 件；lost = 这组已损失的件数。返回 Promise 时等结果，失败则留在场上。 */
  recover(typeKey: string, quantity: number, lost: number): void | Promise<boolean>;
  /** 整组损失（被击毁、遗弃、狂暴结束、无人接管）。 */
  lost?(typeKey: string, quantity: number): void;
  /** 孵化出一只子舰（扣掉不可回收的那部分生物质）。 */
  hatched?(): void;
  /** 星系卸载：存活的还给舰主，已损失的销毁，未孵化的原料全额退回。 */
  release?(surviving: number, lost: number, unhatched: number): void;
}

interface CraftWorld {
  entities: Map<number, Craft>;
  aggression: WeakMap<ShipEntity, boolean>;
  hatching: Map<ShipEntity, { remaining: number; at: number; recover?: CraftHooks }>;
}

const worlds = new WeakMap<StarSystem, CraftWorld>();
const attackPermissions = new WeakMap<ShipEntity, WeakSet<ShipEntity>>();
const npcBays = new WeakMap<ShipEntity, Map<string, number>>();

function world(sys: StarSystem): CraftWorld {
  const current = worlds.get(sys);
  if (current) return current;
  const created: CraftWorld = { entities: new Map(), aggression: new WeakMap(), hatching: new Map() };
  worlds.set(sys, created);
  return created;
}

export const isTacticalCraft = (sys: StarSystem, id: number): boolean => worlds.get(sys)?.entities.has(id) ?? false;
export const craftOwnerShip = (sys: StarSystem, id: number): ShipEntity | undefined => worlds.get(sys)?.entities.get(id)?.parent;
export const craftRecovering = (sys: StarSystem, id: number): boolean => worlds.get(sys)?.entities.get(id)?.recoveryPending === true;

export function battleSubcraftIds(sys: StarSystem): Map<number, number[]> {
  const groups = new Map<number, number[]>();
  for (const unit of worlds.get(sys)?.entities.values() ?? []) {
    if (unit.spec.kind !== 'subcraft' || unit.ship.destroyed) continue;
    const ids = groups.get(unit.parent.id) ?? [];
    ids.push(unit.ship.id);
    groups.set(unit.parent.id, ids);
  }
  return groups;
}

export function detachBattleCraft(sys: StarSystem, parentIds: readonly number[], onlyTimedDeployments = false): void {
  const state = worlds.get(sys);
  if (!state) return;
  const owners = new Set(parentIds);
  if (!onlyTimedDeployments) for (const parent of state.hatching.keys()) if (owners.has(parent.id)) state.hatching.delete(parent);
  for (const [id, craft] of state.entities) if (owners.has(craft.parent.id)
    && (!onlyTimedDeployments || craft.spec.phaseAnchor || craft.spec.pointDefense)) {
    sys.removeEntity(id);
    state.entities.delete(id);
  }
}

/** 星系卸载前：把场上载机和未孵化的原料交给钩子结算，清空本星系的载机状态。 */
export function releaseCraft(sys: StarSystem): void {
  const state = worlds.get(sys);
  if (!state) return;
  for (const unit of state.entities.values()) {
    if (unit.ship.destroyed) unit.recover?.lost?.(unit.spec.typeKey, unit.quantity);
    else {
      const alive = surviving(unit);
      unit.recover?.release?.(alive, unit.quantity - alive, 0);
    }
  }
  for (const hatch of state.hatching.values()) hatch.recover?.release?.(0, 0, hatch.remaining);
  worlds.delete(sys);
}

export function readyForwardDocks(sys: StarSystem): { ship: ShipEntity; parent: ShipEntity }[] {
  return [...(worlds.get(sys)?.entities.values() ?? [])].flatMap((unit) =>
    unit.spec.forwardRegen && unit.parent.isPlayerShip && unit.parent.owner != null && unit.armedAt <= sys.time
      && unit.ordered !== 'returning' && sys.ship(unit.ship.id) === unit.ship ? [{ ship: unit.ship, parent: unit.parent }] : []);
}

export function expireForwardDock(sys: StarSystem, shipId: number): void {
  const fleet = worlds.get(sys);
  const unit = fleet?.entities.get(shipId);
  if (fleet && unit?.spec.forwardRegen) discard(sys, fleet, unit);
}

export function restoreNpcDeployment(sys: StarSystem, parent: ShipEntity, typeKey: string, hp: ShipEntity['hp'] | null,
  placement?: { position: Vec3; armingS: number; cycleInS?: number; abandonInS?: number }, chargeStock = true): void {
  const bag = npcBays.get(parent);
  if (chargeStock && bag) bag.set(typeKey, Math.max(0, (bag.get(typeKey) ?? 0) - 1));
  if (!hp) return;
  const spec = equipmentSpec(sys, parent, typeKey);
  if (spec?.kind !== 'deployable') return;
  const recovery = bag && (spec.phaseAnchor || spec.pointDefense) ? npcRecovery(bag) : undefined;
  const unit = materialize(sys, parent, spec, 1, placement?.position ?? launchPosition(parent, 0), recovery);
  unit.ship.hp = { ...hp };
  unit.armedAt = sys.time + (placement?.armingS ?? 0);
  if (placement?.cycleInS != null) unit.nextCycleAt = sys.time + placement.cycleInS;
  if (placement?.abandonInS != null) unit.abandonAt = sys.time + placement.abandonInS;
}

export function liveBattleCraft(sys: StarSystem, parentIds: readonly number[]): {
  parentId: number; typeKey: string; kind: CraftKind; surviving: number; hp: ShipEntity['hp']; position: Vec3; armingS: number; cycleInS?: number; abandonInS?: number;
}[] {
  const state = worlds.get(sys);
  if (!state?.entities.size) return [];
  const owners = new Set(parentIds);
  return [...state.entities.values()].filter((unit) => owners.has(unit.parent.id) && !unit.ship.destroyed).map((unit) => ({
    parentId: unit.parent.id, typeKey: unit.spec.typeKey, kind: unit.spec.kind, surviving: surviving(unit), hp: { ...unit.ship.hp },
    position: unit.ship.pos, armingS: Math.max(0, unit.armedAt - sys.time),
    ...(unit.spec.pointDefense ? { cycleInS: Math.max(0, unit.nextCycleAt - sys.time) } : {}),
    ...(unit.abandonAt == null ? {} : { abandonInS: Math.max(0, unit.abandonAt - sys.time) }),
  }));
}

export function permitCraftAttack(parent: ShipEntity, target: ShipEntity): void {
  const permitted = attackPermissions.get(parent);
  if (permitted) permitted.add(target);
  else attackPermissions.set(parent, new WeakSet([target]));
}

export function craftCanAttack(parent: ShipEntity, target: ShipEntity): boolean {
  if (target.securityOfficer || target.protection || target === parent || (parent.owner != null && target.owner === parent.owner)) return false;
  if (parent.isPlayerShip && target.owner != null && target.isPlayerShip) return attackPermissions.get(parent)?.has(target) ?? false;
  return target.side !== parent.side;
}

export function configureNpcCraft(pack: ConfigPack, ship: ShipEntity, bay: Record<string, number> | undefined): void {
  const supplies = new Map(Object.entries(npcAircraftBays(pack, ship.fitted.attrs.uavBay ?? 0, bay)));
  if (supplies.size || ship.fitted.attrs.hatchBay) npcBays.set(ship, supplies);
}

export function snapshotNpcDrones(sys: StarSystem, parent: ShipEntity): BattleDroneStock | undefined {
  const bay = npcBays.get(parent);
  if (!bay) return undefined;
  const reserve = Object.fromEntries([...bay].filter(([key]) => sys.pack.modules[key]?.family === 'drone'));
  const airborne: DroneStock = {};
  if (!parent.warp && !parent.transit) for (const unit of activeOf(sys, parent)) {
    if (unit.spec.kind !== 'drone' || !sys.ship(unit.ship.id) || dist(parent.pos, unit.ship.pos) > LINK_RANGE) continue;
    const key = unit.spec.typeKey;
    const count = surviving(unit);
    if (count) airborne[key] = (airborne[key] ?? 0) + count;
  }
  return { reserve, airborne };
}

export function restoreNpcDroneStock(sys: StarSystem, parent: ShipEntity, stock: DroneStock): void {
  const bay = npcBays.get(parent) ?? new Map<string, number>();
  for (const key of [...bay.keys()]) if (sys.pack.modules[key]?.family === 'drone') bay.delete(key);
  for (const [key, count] of Object.entries(stock)) if (sys.pack.modules[key]?.family === 'drone') bay.set(key, count);
  npcBays.set(parent, bay);
}

export function npcDeploymentStock(parent: ShipEntity, typeKey: string): number | undefined {
  return npcBays.get(parent)?.get(typeKey);
}

export function restoreNpcDeploymentStock(parent: ShipEntity, stock: Record<string, number>): void {
  const bay = npcBays.get(parent) ?? new Map<string, number>();
  for (const [typeKey, count] of Object.entries(stock)) bay.set(typeKey, count);
  npcBays.set(parent, bay);
}

/** 战斗状态分别保存每艘母舰的库存和已出动单位。 */
export function snapshotBattleAircraft(sys: StarSystem, parent: ShipEntity, battleOrigin?: Vec3): BattleAircraftState | undefined {
  const bay = npcBays.get(parent);
  if (!bay) return undefined;
  const reserve = Object.fromEntries([...bay].filter(([key]) => isBattleUav(sys.pack, key) || sys.pack.modules[key]?.family === 'fighter'));
  const flights: BattleAircraftState['flights'] = [];
  for (const unit of activeOf(sys, parent)) {
    const spec = unit.spec;
    if (spec.kind !== 'fighter' && spec.kind !== 'uav') continue;
    const target = unit.targetId == null ? undefined : sys.ship(unit.targetId);
    const damage = spec.damage ? Object.values(spec.damage).reduce((sum, v) => sum + v, 0) : 0;
    const recallS =
      unit.ordered === 'returning' ? Math.max(0, (dist(unit.ship.pos, parent.pos) - parent.radius - 500) / Math.max(1, spec.speed)) : 0;
    const observed = battleOrigin && spec.kind === 'uav' && unit.mode === 'attacking';
    const pointDefenseSignature = observed && unit.ordered === 'attacking' && unit.ship.fitted.resists === BASE_RESISTS && !snapshotCorrosionEtch(unit.ship, sys.time)
      && combatSignature(unit.ship, sys.time) === unit.ship.fitted.attrs.signature ? unit.ship.fitted.attrs.signature : undefined;
    flights.push({
      kind: spec.kind,
      typeKey: spec.typeKey,
      quantity: unit.quantity,
      hp: { ...unit.ship.hp },
      unitHp: { shield: spec.shield, armor: spec.armor, structure: spec.structure },
      mode: unit.mode,
      order: unit.ordered,
      cycleS: spec.cycle,
      cooldownS: Math.max(0, unit.nextCycleAt - sys.time),
      recallS,
      unitDps: (damage / Math.max(0.01, spec.cycle)) * (spec.kind === 'fighter' ? shipBonusMultiplier(parent, 'fighterDamage') : 1),
      ...(target?.battleSquadId == null ? {} : { targetSquadId: target.battleSquadId }),
      ...(observed ? { position: sub(unit.ship.pos, battleOrigin) } : {}),
      ...(pointDefenseSignature != null ? { pointDefenseSignature } : {}),
    });
  }
  return Object.keys(reserve).length || flights.length ? { reserve, flights } : undefined;
}

export function restoreBattleAircraft(sys: StarSystem, parent: ShipEntity, saved: BattleAircraftState, battleOrigin?: Vec3) {
  const bay = npcBays.get(parent) ?? new Map<string, number>();
  npcBays.set(parent, bay);
  for (const key of [...bay.keys()]) if (isBattleUav(sys.pack, key) || sys.pack.modules[key]?.family === 'fighter') bay.delete(key);
  for (const [key, value] of Object.entries(saved.reserve)) bay.set(key, value);
  for (const f of saved.flights) {
    const spec = equipmentSpec(sys, parent, f.typeKey);
    if (!spec || spec.kind !== f.kind || f.quantity < 1) continue;
    const observed = battleOrigin && f.position ? add(battleOrigin, f.position) : undefined;
    const pos = observed ?? launchPosition(parent, 0);
    if (!observed && f.order === 'returning') {
      pos.y = parent.pos.y;
      pos.z = parent.pos.z + parent.radius + 500 + f.recallS * Math.max(1,spec.speed);
    }
    else if (!observed && f.mode === 'unlinked') pos.z += LINK_RANGE;
    const unit = materialize(sys, parent, spec, f.quantity, pos, {
      recover: (key, count) => {
        bay.set(key, (bay.get(key) ?? 0) + count);
      },
    });
    unit.ship.hp = { ...f.hp };
    unit.mode = f.mode;
    unit.ordered = f.order;
    unit.nextCycleAt = sys.time + Math.max(0, f.cooldownS);
    unit.pendingSquadTarget = f.targetSquadId;
  }
}

export function resolveAircraftTargets(sys: StarSystem) {
  for (const unit of worlds.get(sys)?.entities.values() ?? []) {
    if (unit.pendingSquadTarget == null) continue;
    unit.targetId = sys.ships().find((s) => s.battleSquadId === unit.pendingSquadTarget && craftCanAttack(unit.parent, s))?.id ?? null;
    delete unit.pendingSquadTarget;
  }
}

function npcRecovery(bay: Map<string, number>): CraftHooks {
  return { recover: (key, quantity) => { bay.set(key, (bay.get(key) ?? 0) + quantity); } };
}

/** 战略舰队携带标准装配的舱位货物。NPC 只在已接敌时放出战斗单位。 */
export function directNpcCraft(sys: StarSystem, parent: ShipEntity, target: ShipEntity | undefined): void {
  const bay = npcBays.get(parent);
  if (!bay) return;
  const active = activeOf(sys, parent);
  if (!target) {
    for (const unit of active) if (unit.spec.kind !== 'deployable') unit.ordered = 'returning';
    return;
  }
  const hatch = parent.fitted.attrs.hatchBay ?? 0;
  if (hatch > 0 && (parent.supplyRepairMult ?? 1) >= 0.8 && !world(sys).hatching.has(parent)) {
    const current = active.reduce((sum, unit) => sum + (unit.spec.kind === 'subcraft' ? surviving(unit) : 0), 0);
    if (current < hatch && !validateHatch(sys, parent, hatch - current)) hatchCraft(sys, parent, hatch - current);
  }
  const supplies = [...bay];
  if (parent.shipType.route === 'yinglei') {
    const threat = { route: target.shipType.route, hatchLimit: target.fitted.attrs.hatchBay ?? 0 };
    const priority = (key: string) => deploymentPriority(key, !!sys.pack.modules[key]?.params?.missilesPerCycle, threat);
    supplies.sort((a, b) => priority(b[0]) - priority(a[0]));
  }
  for (const [typeKey, remaining] of supplies) {
    if (remaining <= 0) continue;
    const type = sys.pack.modules[typeKey];
    const count = type?.family === 'fighter' ? Math.min(remaining, type.params?.squadronMax ?? 6) : 1;
    if (validateLaunch(sys, parent, typeKey, count, Math.min(5, parent.skillLevel))) continue;
    launchCraft(sys, parent, typeKey, count, undefined, npcRecovery(bay));
    bay.set(typeKey, remaining - count);
    break;
  }
  for (const unit of activeOf(sys, parent)) {
    unit.ordered = 'attacking';
    unit.targetId = target.id;
  }
}

function activeOf(sys: StarSystem, parent: ShipEntity): Craft[] {
  return [...(worlds.get(sys)?.entities.values() ?? [])].filter((unit) => unit.parent === parent && !unit.ship.destroyed);
}

function aircraftVisual(source: ShipEntity, type: ModuleType): string {
  if (type.family === 'deployable') return type.icon ?? source.visual;
  const faction = source.shipType.faction ?? (Object.entries(source.shipType.skins ?? {}).find(([, visual]) => visual === source.visual)?.[0] ?? 'xuanqiong');
  return factionModuleIcon(type, faction) ?? type.icon ?? source.visual;
}

function equipmentSpec(sys: StarSystem, parent: ShipEntity, typeKey: string): CraftSpec | null {
  const raw = sys.pack.modules[typeKey];
  const type = raw && implantedModule(raw,parent.skillMods);
  if (!type) {
    const uav = sys.pack.ships[typeKey];
    if (uav?.npcOnly && uav.route === 'zhixie') {
      const fitting = Object.values(sys.pack.fittings).find((fit) => fit.shipType === typeKey);
      const weapons = (fitting?.modules ?? []).map((key) => sys.pack.modules[key]).filter((item) => item?.damage);
      const range = Math.max(1_000, ...weapons.map((item) => item.optimal ?? (item.missile ? item.missile.speed * item.missile.flightTime * 0.6 : 0)));
      const cycle = weapons.length ? Math.min(...weapons.map((item) => item.cycleTime ?? 1)) : 3;
      const guns = weapons.filter((item) => !item.missile);
      const damage = guns.length ? guns.reduce((sum, item) => {
        const d = scaleDamage(item.damage!, cycle / (item.cycleTime ?? 1));
        return { kin: sum.kin + d.kin, therm: sum.therm + d.therm, exp: sum.exp + d.exp, cor: sum.cor + d.cor };
      }, { kin: 0, therm: 0, exp: 0, cor: 0 }) : undefined;
      const missiles = [...new Set(weapons)].flatMap((item) => item.missile ? [{
        spec: item.missile, damage: scaleDamage(item.damage!, cycle / (item.cycleTime ?? 1)),
        count: weapons.filter((weapon) => weapon === item).length,
      }] : []);
      const a = uav.attributes;
      return { kind: 'uav', typeKey, name: sys.pack.names[typeKey] ?? typeKey, visual: uav.model, sizeM: a.signature, speed: a.maxSpeed,
        shield: a.shieldHp, armor: a.armorHp, structure: a.structureHp, band: 0, cycle, reach: range,
        tracking: guns[0]?.tracking ?? 0.14, weaponSig: guns[0]?.weaponSig ?? 40, damage, missiles, deployS: 0 };
    }
    return null;
  }
  if (type.family !== 'fighter' && type.family !== 'drone' && type.family !== 'deployable') return null;
  const p = type.params ?? {};
  const hp = p.hp ?? 1;
  const fighter = type.family === 'fighter';
  const deploy = type.family === 'deployable';
  const classHp = deploy ? shipBonusMultiplier(parent, 'deployHp') : fighter ? shipBonusMultiplier(parent, 'fighterHp') : 1;
  const pd = pointDefenseSpec(type);
  const cycle = pd?.cycleS ?? type.cycleTime ?? p.cycleS ?? 5;
  // 部署炮台配置的是每秒伤害：单发伤害 = 每秒伤害 × 射击周期（与数值结算按每秒伤害折算一致）
  const damage = deploy && p.dps != null ? { kin: p.dps * cycle, therm: 0, exp: 0, cor: 0 } : type.damage;
  return {
    kind: type.family, typeKey, name: sys.pack.names[typeKey] ?? typeKey, visual: aircraftVisual(parent, type),
    sizeM: p.signature ?? type.weaponSig ?? (fighter ? 300 : deploy ? 125 : 40), speed: p.speed ?? 0,
    shield: (p.shield ?? 0) * classHp, armor: (p.armor ?? 0) * classHp, structure: (p.structure ?? hp) * classHp,
    band: p.bandwidth ?? 0, cycle, reach: pd?.radius ?? type.optimal ?? p.optimal ?? p.range ?? 1_500,
    tracking: type.tracking ?? p.tracking ?? 0.25, weaponSig: type.weaponSig ?? p.weaponSig ?? 40,
    damage, repair: p.repair ?? p.armorRepair, jam: p.jamStrength,
    deployS: (p.deployS ?? 0) * shipBonusMultiplier(parent, 'deployTime'),
    ...(pd ? { pointDefense: pd } : {}),
    ...(baseOf(type.key) === PHASE_ANCHOR_KEY ? { phaseAnchor: true } : {}),
    ...(p.regenPctPerMin ? { forwardRegen: p.regenPctPerMin } : {}),
  };
}

function launchPosition(parent: ShipEntity, offset: number): Vec3 {
  return craftLaunchPosition(parent.pos, parent.radius, offset);
}

function materialize(sys: StarSystem, parent: ShipEntity, spec: CraftSpec, quantity: number, position: Vec3, recover?: CraftHooks): Craft {
  const ship = sys.spawnShip({ shipType: parent.shipType.key, modules: [], side: parent.side, owner: parent.owner,
    isPlayerShip: false, privateTo: parent.privateTo, name: spec.name, visual: spec.visual, pos: position });
  const hull: ShipType = {
    key: spec.typeKey, class: 'frigate', slots: { weapon: 0, active: 0, passive: 0, rig: 0 }, bonuses: [],
    attributes: { ...ship.shipType.attributes, shieldHp: spec.shield * quantity, armorHp: spec.armor * quantity,
      structureHp: spec.structure * quantity, maxSpeed: spec.speed, signature: spec.sizeM, alignTime: 1,
      mass: 1, agility: 1, energyMax: 1, energyRegen: 0, maxLocks: 1, lockRange: spec.reach,
      hatchBay: 0, uavBay: 0, deployBay: 0, droneBandwidth: 0, hangarSlots: 0 },
    model: spec.visual, lengthM: spec.sizeM, basePrice: 0,
  };
  ship.typeKey = spec.typeKey;
  ship.shipType = hull;
  ship.radius = hull.lengthM / 2;
  ship.fitted = computeShipAttributes(hull, [], 0);
  ship.baseMass = 1;
  ship.tau = CRAFT_STEERING_TAU;
  ship.hpMax = { shield: hull.attributes.shieldHp, armor: hull.attributes.armorHp, structure: hull.attributes.structureHp };
  ship.hp = { ...ship.hpMax };
  const active: Craft = { ship, parent, spec, quantity, recover, mode: spec.kind === 'deployable' ? 'deployed' : 'following',
    ordered: 'following', nextCycleAt: sys.time, targetId: null, armedAt: sys.time + spec.deployS, berserkUntil: null, abandonAt: null };
  world(sys).entities.set(ship.id, active);
  return active;
}

function surviving(craft: Craft): number {
  const hp = craft.ship.hp;
  const per = craft.spec.shield + craft.spec.armor + craft.spec.structure;
  return Math.min(craft.quantity, Math.max(0, Math.ceil((hp.shield + hp.armor + hp.structure) / per)));
}

export function craftView(sys: StarSystem, parent: ShipEntity, bay: CraftStatus['bay'], droneLimit: number, biomass = 0): CraftStatus {
  const active = activeOf(sys, parent).map((craft): ActiveCraft => ({
    id: craft.ship.id, typeKey: craft.spec.typeKey, kind: craft.spec.kind, count: surviving(craft), mode: craft.mode, targetId: craft.targetId,
    hp: craft.ship.hp.shield + craft.ship.hp.armor + craft.ship.hp.structure,
    maxHp: craft.ship.hpMax.shield + craft.ship.hpMax.armor + craft.ship.hpMax.structure,
  }));
  const a = parent.fitted.attrs;
  return { bay, active, droneLimit, bandwidth: a.droneBandwidth ?? 0, fighterSquadrons: a.hangarSlots ?? 0,
    hatchLimit: a.hatchBay ?? 0, uavLimit: a.uavBay ?? 0, rangeM: LINK_RANGE, aggression: world(sys).aggression.get(parent) === true, biomass };
}

export function validateLaunch(sys: StarSystem, parent: ShipEntity, typeKey: string, quantity: number, droneLimit: number, position?: Vec3): Fail | null {
  if (parent.warp || parent.transit || cloaked(parent) || !Number.isSafeInteger(quantity) || quantity < 1) return { code: 'INVALID_INPUT' };
  const spec = equipmentSpec(sys, parent, typeKey);
  if (sys.pack.modules[typeKey] && !canInstall(parent.shipType, sys.pack.modules[typeKey])) return { code: 'INVALID_INPUT', params: { reason: 'tier' } };
  if (!spec) return { code: 'INVALID_INPUT', params: { reason: 'craftType' } };
  const active = activeOf(sys, parent);
  const a = parent.fitted.attrs;
  if (spec.kind === 'fighter') {
    const params = sys.pack.modules[typeKey].params;
    if (quantity < (params?.squadronMin ?? 3) || quantity > (params?.squadronMax ?? 6)
      || active.filter((craft) => craft.spec.kind === 'fighter').length >= (a.hangarSlots ?? 0)) return { code: 'NO_PERMISSION', params: { reason: 'fighterLimit' } };
  } else if (spec.kind === 'drone') {
    const drones = active.filter((craft) => craft.spec.kind === 'drone');
    const nextCount = drones.length + quantity;
    const nextBandwidth = drones.reduce((band, craft) => band + craft.spec.band, 0) + spec.band * quantity;
    if (!(a.droneBay ?? 0) || nextCount > droneLimit || nextBandwidth > (a.droneBandwidth ?? 0)) return { code: 'NO_PERMISSION', params: { reason: 'droneLimit' } };
  } else if (spec.kind === 'uav') {
    if (active.filter((craft) => craft.spec.kind === 'uav').length + quantity > (a.uavBay ?? 0)) return { code: 'NO_PERMISSION', params: { reason: 'uavLimit' } };
  } else if (spec.kind === 'deployable') {
    const deployCount = active.filter((craft) => craft.spec.kind === 'deployable').length;
    if (parent.shipType.route !== 'yinglei' || (baseOf(typeKey) === 'deploy_forward_dock' && !parent.shipType.roles?.includes('dock'))
      || quantity !== 1 || deployCount >= (parent.shipType.params?.deployMax ?? 0)) return { code: 'NO_PERMISSION', params: { reason: 'deployLimit' } };
    const deployed = [...(worlds.get(sys)?.entities.values() ?? [])].filter((unit) =>
      unit.spec.kind === 'deployable' && dist(unit.ship.pos, position ?? parent.pos) <= 500_000);
    const samePlayer = parent.owner != null && parent.owner > 0 ? deployed.filter((unit) => unit.parent.owner === parent.owner).length : 0;
    const sameFleet = parent.wreckFleetId != null ? deployed.filter((unit) => unit.parent.wreckFleetId === parent.wreckFleetId).length : 0;
    if (Math.max(samePlayer, sameFleet) >= MAX_DEPLOYMENTS_PER_ENGAGEMENT) return { code: 'NO_PERMISSION', params: { reason: 'deployLimit' } };
    if (len(parent.vel) >= 20 || (position && (![position.x, position.y, position.z].every(Number.isFinite) || dist(parent.pos, position) > 5_000))) {
      return { code: 'INVALID_INPUT', params: { reason: 'deployPosition' } };
    }
  }
  const newEntities = spec.kind === 'fighter' ? 1 : quantity;
  return (worlds.get(sys)?.entities.size ?? 0) + newEntities > MAX_CRAFT_ENTITIES
    ? { code: 'NO_PERMISSION', params: { reason: 'craftFieldLimit' } } : null;
}

export function launchCraft(sys: StarSystem, parent: ShipEntity, typeKey: string, quantity: number, position?: Vec3, recover?: CraftHooks): void {
  const spec = equipmentSpec(sys, parent, typeKey);
  if (!spec) return;
  const entities = spec.kind === 'fighter' ? 1 : quantity;
  for (let index = 0; index < entities; index++) {
    materialize(sys, parent, spec, spec.kind === 'fighter' ? quantity : 1, position ?? launchPosition(parent, index), recover);
  }
}

export function validateHatch(sys: StarSystem, parent: ShipEntity, quantity: number): Fail | null {
  if (parent.warp || parent.transit || cloaked(parent) || !Number.isSafeInteger(quantity) || quantity < 1) return { code: 'INVALID_INPUT' };
  if (world(sys).hatching.has(parent)) return { code: 'ALREADY_TAKEN' };
  const current = activeOf(sys, parent).reduce((sum, unit) => sum + (unit.spec.kind === 'subcraft' ? surviving(unit) : 0), 0);
  if (current + quantity > (parent.fitted.attrs.hatchBay ?? 0)) return { code: 'NO_PERMISSION', params: { reason: 'hatchLimit' } };
  return null;
}

export function hatchCraft(sys: StarSystem, parent: ShipEntity, quantity: number, recover?: CraftHooks): void {
  world(sys).hatching.set(parent, { remaining: quantity, at: sys.time + hatchInterval(parent), recover });
}

/** 数值战斗已出动的子舰，在交接时按存活数量摆回母舰周围。 */
export function restoreHatchedCraft(sys: StarSystem, parent: ShipEntity, count: number): void {
  let remaining = Math.min(Math.floor(count), parent.fitted.attrs.hatchBay ?? 0);
  const fleet = world(sys);
  while (remaining > 0 && fleet.entities.size < MAX_CRAFT_ENTITIES) {
    const group = Math.min(HATCH_GROUP, remaining);
    materialize(sys, parent, SUBCRAFT, group, launchPosition(parent, fleet.entities.size % HATCH_GROUP));
    remaining -= group;
  }
}

export function snapshotBattleSubcraft(sys: StarSystem, parent: ShipEntity, origin: Vec3): BattleSubcraftState | undefined {
  if (!parent.fitted.attrs.hatchBay) return undefined;
  const hatch = worlds.get(sys)?.hatching.get(parent);
  return {
    groups: activeOf(sys, parent).filter((unit) => unit.spec.kind === 'subcraft').map((unit) => ({
      quantity: unit.quantity, hp: { ...unit.ship.hp }, position: sub(unit.ship.pos, origin), velocity: { ...unit.ship.vel },
      mode: unit.mode, order: unit.ordered, cooldownS: Math.max(0, unit.nextCycleAt - sys.time),
      targetSquadId: sys.ship(unit.targetId)?.battleSquadId,
    })),
    ...(hatch ? { hatching: { remaining: hatch.remaining, nextInS: Math.max(0, hatch.at - sys.time) } } : {}),
  };
}

export function restoreBattleSubcraft(sys: StarSystem, parent: ShipEntity, state: BattleSubcraftState, origin: Vec3): void {
  const fleet = world(sys);
  for (const group of state.groups) {
    if (fleet.entities.size >= MAX_CRAFT_ENTITIES) break;
    const unit = materialize(sys, parent, SUBCRAFT, group.quantity, add(origin, group.position));
    unit.ship.hp = { ...group.hp };
    unit.ship.vel = { ...group.velocity };
    unit.mode = group.mode;
    unit.ordered = group.order;
    unit.nextCycleAt = sys.time + group.cooldownS;
    unit.pendingSquadTarget = group.targetSquadId;
  }
  if (state.hatching) fleet.hatching.set(parent, { remaining: state.hatching.remaining, at: sys.time + state.hatching.nextInS });
}

const hatchInterval = (parent: ShipEntity): number => Math.max(1, (parent.shipType.params?.hatchIntervalS ?? 10) * shipBonusMultiplier(parent, 'hatchInterval'));

export function orderCraft(sys: StarSystem, parent: ShipEntity, cmd: Exclude<CraftCommand, { kind: 'launch' | 'hatch' }>): Fail | null {
  if (parent.warp || parent.transit || cloaked(parent)) return { code: 'INVALID_INPUT' };
  if (cmd.kind === 'aggression') { world(sys).aggression.set(parent, cmd.active); return null; }
  const target = cmd.kind === 'attack' ? sys.ship(cmd.targetId) : undefined;
  if (cmd.kind === 'attack' && (!target || target.owner === parent.owner && parent.owner != null || target.id === parent.id
    || target.warp || cloaked(target) || !parent.locks.some((lock) => lock.targetId === target.id && lock.doneAt <= sys.time))) return { code: 'ILLEGAL_TARGET' };
  const units = activeOf(sys, parent).filter((unit) => !cmd.ids || cmd.ids.includes(unit.ship.id));
  for (const unit of units) {
    unit.ordered = cmd.kind === 'attack' ? 'attacking' : cmd.kind === 'recall' ? 'returning' : 'following';
    unit.targetId = target?.id ?? null;
    if (unit.spec.kind !== 'deployable') unit.mode = unit.ordered;
    if (unit.ordered !== 'returning') unit.recoverAt = undefined;
    else if (unit.spec.kind === 'deployable' && dist(unit.ship.pos, parent.pos) <= 5_000) unit.recoverAt ??= sys.time + 20;
  }
  return null;
}

export function phaseAnchored(sys: StarSystem, ship: ShipEntity): boolean {
  for (const unit of worlds.get(sys)?.entities.values() ?? []) if (unit.spec.phaseAnchor && unit.armedAt <= sys.time
    && !unit.ship.destroyed && unit.ship.side !== ship.side && dist(unit.ship.pos, ship.pos) <= unit.spec.reach) return true;
  return false;
}

function enemyNear(sys: StarSystem, unit: Craft): ShipEntity | undefined {
  let nearest: ShipEntity | undefined;
  let best = Infinity;
  for (const ship of sys.ships()) {
    if (ship.side === unit.ship.side || ship.warp || cloaked(ship)) continue;
    if (ship.privateTo != null && ship.privateTo !== unit.ship.privateTo && ship.privateTo !== unit.ship.owner) continue;
    const range = dist(unit.ship.pos, ship.pos);
    if (range < best) { best = range; nearest = ship; }
  }
  return nearest;
}

function follow(sys: StarSystem, unit: Craft, target: ShipEntity, range: number, orbit: boolean): void {
  if (!unit.spec.speed) return;
  const kind = orbit ? 'orbit' : 'keepRange';
  const last = unit.ship.cmd;
  if (last.kind === kind && last.target === target.id) return;
  sys.issueMove(unit.ship.id, orbit ? { kind: 'orbit', target: target.id, radius: range } : { kind: 'keepRange', target: target.id, range });
}

function recoverCraft(sys: StarSystem, fleet: CraftWorld, unit: Craft): void {
  if (unit.recoveryPending) return;
  const remove = () => {
    sys.removeEntity(unit.ship.id);
    fleet.entities.delete(unit.ship.id);
  };
  unit.recoveryPending = true;
  const alive = surviving(unit);
  const result = unit.recover?.recover(unit.spec.typeKey, alive, unit.quantity - alive);
  if (!result) { remove(); return; }
  void result.then((recovered) => {
    if (recovered) remove();
    else { unit.recoveryPending = false; unit.ordered = 'following'; }
  }, () => { unit.recoveryPending = false; unit.ordered = 'following'; });
}

/** 载机从场上消失且未收回：整组算损失。 */
function discard(sys: StarSystem, fleet: CraftWorld, unit: Craft): void {
  if (sys.ship(unit.ship.id)) sys.removeEntity(unit.ship.id);
  fleet.entities.delete(unit.ship.id);
  unit.recover?.lost?.(unit.spec.typeKey, unit.quantity);
}

type CraftHit = (source: ShipEntity, target: ShipEntity, damage: DamageVector, salvo?: { spec: MissileSpec; count: number }) => void;
type AllowCraftAttack = (parent: ShipEntity, target: ShipEntity) => boolean;

function fire(sys: StarSystem, unit: Craft, target: ShipEntity, hit: CraftHit): void {
  const spec = unit.spec;
  const d = dist(unit.ship.pos, target.pos);
  if (d > spec.reach || sys.time < unit.nextCycleAt) return;
  unit.nextCycleAt = sys.time + spec.cycle;
  if (spec.jam) applyJam(sys, unit.ship, target, spec.jam, 20);
  for (const salvo of spec.missiles ?? []) {
    if (d <= salvo.spec.speed * salvo.spec.flightTime) hit(unit.ship, target, salvo.damage, salvo);
  }
  if (!spec.damage) return;
  const los = sub(target.pos, unit.ship.pos);
  const angular = d <= 1 ? 0 : len(cross(sub(target.vel, unit.ship.vel), norm(los))) / d;
  const chance = turretHitChance({ distance: d, optimal: spec.reach, falloff: 0, tracking: spec.tracking, weaponSig: spec.weaponSig,
    targetSig: combatSignature(target, sys.time), angularVelocity: angular });
  const involvePlayer = unit.ship.owner != null || target.owner != null;
  const hitK = involvePlayer ? (sys.rng() < chance ? 0.9 + sys.rng() * 0.2 : 0) : chance;
  if (hitK <= 0) return;
  const damageBonus = spec.kind === 'subcraft' ? shipBonusMultiplier(unit.parent, 'subcraftDamage') * resonanceMultiplier(unit.parent, target.id, sys.time)
    : spec.kind === 'fighter' ? shipBonusMultiplier(unit.parent, 'fighterDamage') : spec.kind === 'drone' ? shipBonusMultiplier(unit.parent, 'droneDamage') : 1;
  hit(unit.ship, target, scaleDamage(spec.damage, surviving(unit) * damageBonus * hitK));
}

function sameControllerFleet(sys: StarSystem, parent: ShipEntity, candidate: ShipEntity): boolean {
  if (candidate.side !== parent.side) return false;
  if (parent.wreckFleetId != null) return candidate.wreckFleetId === parent.wreckFleetId;
  if (parent.owner != null) {
    const group = sys.playerGroupOf(parent.owner);
    return candidate.owner === parent.owner || group != null && candidate.owner != null && sys.playerGroupOf(candidate.owner) === group;
  }
  return parent.squadronId != null && candidate.squadronId === parent.squadronId;
}

function deployCycle(sys: StarSystem, unit: Craft, hit: CraftHit, allow: AllowCraftAttack): void {
  const spec = unit.spec;
  if (spec.repair || spec.forwardRegen || spec.pointDefense) {
    if (unit.nextCycleAt > sys.time) return;
    unit.nextCycleAt = sys.time + spec.cycle;
  }
  const nearby = sys.ships().filter((ship) => ship.id !== unit.ship.id && !ship.warp && dist(ship.pos, unit.ship.pos) <= spec.reach);
  const friends = nearby.filter((ship) => ship.side === unit.ship.side);
  if (spec.repair) for (const ship of friends.sort((a, b) => a.hp.armor / Math.max(1, a.hpMax.armor) - b.hp.armor / Math.max(1, b.hpMax.armor)).slice(0, 5)) {
    const repaired = remoteRepair(sys, unit.parent, ship, 'armor', spec.repair);
    if (repaired > 0) sys.events.push({ kind: 'hp', id: ship.id, hp: { ...ship.hp } });
  }
  if (spec.forwardRegen && (!unit.parent.isPlayerShip || unit.ship.forwardDockOnline)) for (const ship of friends) for (const layer of ['shield', 'armor', 'structure'] as const) {
    if (!ship.isPlayerShip) ship.hp[layer] = Math.min(ship.hpMax[layer], ship.hp[layer] + ship.hpMax[layer] * spec.forwardRegen / 100 * spec.cycle / 60);
  }
  if (spec.pointDefense) {
    let cells = spec.pointDefense.limit;
    for (const missile of sys.combat.missiles) {
      const destination = nearby.find((ship) => ship.id === missile.dst && ship.side === unit.ship.side);
      const shooter = sys.ship(missile.src);
      if (!destination || !shooter || shooter.side === unit.ship.side || cells <= 0) continue;
      const stopped = Math.min(cells, missile.count);
      cells -= stopped;
      missile.count -= stopped;
    }
    sys.combat.missiles = sys.combat.missiles.filter((missile) => missile.count > 0);
    const aircraft = world(sys).entities;
    for (const ship of nearby) if (ship.side !== unit.ship.side && combatSignature(ship, sys.time) <= spec.pointDefense.maxSignature && allow(unit.parent, ship)) {
      const target = aircraft.get(ship.id);
      const count = target?.spec.kind === 'subcraft' ? surviving(target) : 1;
      hit(unit.ship, ship, { kin: spec.pointDefense.damage * count, therm: 0, exp: 0, cor: 0 });
    }
  }
  if (spec.damage) {
    const target = sys.ship(unit.targetId ?? unit.parent.activeTarget) ?? enemyNear(sys, unit);
    if (target && allow(unit.parent, target)) fire(sys, unit, target, hit);
  }
}

export function stepCraft(sys: StarSystem, hit: CraftHit, allow: AllowCraftAttack): void {
  const fleet = worlds.get(sys);
  if (!fleet) return;
  for (const parent of sys.ships()) {
    const hatch = fleet.hatching.get(parent);
    if (!hatch || parent.warp || hatch.at > sys.time) continue;
    hatch.at = sys.time + hatchInterval(parent);
    if (fleet.entities.size >= MAX_CRAFT_ENTITIES) continue;
    const group = activeOf(sys, parent).find((unit) => unit.spec.kind === 'subcraft' && unit.quantity < HATCH_GROUP && unit.ordered !== 'returning');
    if (group) {
      group.quantity++;
      group.ship.hp.armor += SUBCRAFT.armor;
      group.ship.hp.structure += SUBCRAFT.structure;
      group.ship.hpMax.armor += SUBCRAFT.armor;
      group.ship.hpMax.structure += SUBCRAFT.structure;
    } else materialize(sys, parent, SUBCRAFT, 1, launchPosition(parent, 0), hatch.recover);
    hatch.recover?.hatched?.();
    if (--hatch.remaining === 0) fleet.hatching.delete(parent);
  }
  for (const unit of fleet.entities.values()) {
    if (!sys.ship(unit.ship.id) || unit.ship.destroyed) { discard(sys, fleet, unit); continue; }
    if (!sys.ship(unit.parent.id) && unit.spec.kind === 'uav') {
      const successor = sys.ships().filter((ship) => sameControllerFleet(sys, unit.parent, ship) && !ship.warp && !ship.transit
        && (ship.fitted.attrs.uavBay ?? 0) > activeOf(sys, ship).filter((craft) => craft.spec.kind === 'uav').length)
        .sort((a, b) => dist(a.pos, unit.ship.pos) - dist(b.pos, unit.ship.pos))[0];
      if (successor) { unit.parent = successor; unit.ship.owner = successor.owner; }
      else {
        unit.mode = 'unlinked';
        if (unit.ship.warp) discard(sys, fleet, unit);
        else if (unit.ship.cmd.kind !== 'warp') {
          const exit = [...sys.entities.values()].filter((entity) => entity.kind === 'celestial' && (entity.celestial === 'stargate' || entity.celestial === 'station')
            && dist(entity.pos, unit.ship.pos) - entity.radius >= WARP_MIN_DISTANCE)
            .sort((a, b) => dist(a.pos, unit.ship.pos) - dist(b.pos, unit.ship.pos))[0];
          if (exit) sys.issueMove(unit.ship.id, { kind: 'warp', target: exit.id, landing: 0 });
          else discard(sys, fleet, unit);
        }
        continue;
      }
    }
    const parent = sys.ship(unit.parent.id);
    if (unit.spec.kind === 'deployable') {
      if (!parent) unit.abandonAt ??= sys.time + DEPLOYMENT_ABANDON_S;
      else unit.abandonAt = null;
      if ((unit.abandonAt ?? Infinity) <= sys.time) { discard(sys, fleet, unit); continue; }
      if (unit.ordered === 'returning' && parent && !parent.warp && !parent.transit && dist(parent.pos, unit.ship.pos) <= 5_000) {
        unit.recoverAt ??= sys.time + 20;
        unit.mode = 'returning';
        if (sys.time >= unit.recoverAt) recoverCraft(sys, fleet, unit);
      } else {
        unit.recoverAt = undefined;
        const linked = !parent || !craftLinkBroken(parent, sys.time);
        unit.mode = linked ? 'deployed' : 'unlinked';
        if (linked && sys.time >= unit.armedAt) deployCycle(sys, unit, hit, allow);
      }
      continue;
    }
    if (!parent || parent.warp || parent.transit) {
      if (unit.spec.kind === 'subcraft' && unit.parent.destroyed) {
        unit.mode = 'berserk';
        unit.berserkUntil ??= sys.time + 60;
        if (unit.berserkUntil <= sys.time) { discard(sys, fleet, unit); continue; }
        const foe = enemyNear(sys, unit);
        if (foe && allow(unit.parent, foe)) { follow(sys, unit, foe, unit.spec.reach * 0.8, true); fire(sys, unit, foe, hit); }
      } else { unit.mode = 'unlinked'; unit.ship.cmd = { kind: 'stop' }; }
      continue;
    }
    const link = !cloaked(parent) && !craftLinkBroken(parent, sys.time) && (unit.spec.kind !== 'subcraft' || !jammed(parent, sys.time));
    const gap = dist(parent.pos, unit.ship.pos);
    if (!link || gap > LINK_RANGE || unit.ordered === 'returning') {
      unit.mode = unit.ordered === 'returning' ? 'returning' : 'unlinked';
      if (unit.ordered === 'returning' && gap - parent.radius <= 500) recoverCraft(sys, fleet, unit);
      else follow(sys, unit, parent, 0, false);
      continue;
    }
    const target = sys.ship(unit.targetId ?? (fleet.aggression.get(parent) ? parent.lastDamagedBy : null));
    if (target && !target.warp && !cloaked(target) && allow(parent, target)) {
      unit.mode = 'attacking';
      follow(sys, unit, target, unit.spec.reach * 0.8, true);
      fire(sys, unit, target, hit);
    } else {
      unit.mode = 'following';
      follow(sys, unit, parent, parent.radius + 600, true);
      if (unit.spec.repair && sys.time >= unit.nextCycleAt && gap <= unit.spec.reach) {
        unit.nextCycleAt = sys.time + unit.spec.cycle;
        const repaired = remoteRepair(sys, parent, parent, 'armor', unit.spec.repair);
        if (repaired > 0) sys.events.push({ kind: 'hp', id: parent.id, hp: { ...parent.hp } });
      }
    }
  }
}
