import type { ConfigPack, Modifier } from '@xj/shared/config/types';
import { computeShipAttributes, M0_SKILL_LEVEL, withFittedWeapon } from '@xj/shared/formulas/fitting';
import { mountedReplicaEquipment, replicaHullSpec } from '@xj/shared/formulas/fusion';
import { implantedModule } from '@xj/shared/formulas/implants';
import { motionTau } from '@xj/shared/formulas/motion';
import { dist, type Vec3 } from '@xj/shared/math/vec3';
import { WARP_MIN_DISTANCE } from '@xj/shared/formulas/motion';
import type {
  CombatEvent,
  EntityMotion,
  EntitySnapshot,
  MoveCmd,
  Standing,
} from '@xj/shared/protocol/messages';
import type { Fail } from '@xj/shared/protocol/errors';
import type { InsuredShipLossCause } from '@xj/shared/insurance/types';
import { combatStep, destroyShip, type CombatContext } from './combat';
import { updateCommandLinks } from './commandLinks';
import type { AsteroidEntity, BeaconEntity, CelestialEntity, Entity, InstalledModule, ShipEntity, Side } from './entity';
import { isShip, isWreck } from './entity';
import { motionForViewer, moveShips, movementMaxSpeed, validateMove } from './movement';
import { maintainCloak } from './cloak';
import { expireEwar } from './ewar';
import { expireInterdiction } from './interdiction';
import { stepRoutes } from './routeMechanics';
import type { SystemLayout } from '@xj/shared/world/systemLayout';
import type { SecurityBand } from '@xj/shared/world/starMap';
import * as targeting from './targeting';
import * as modulesApi from './modules';
import type { AiHooks } from './hooks';
import type { AnomalyProgress, AnomalyUnitIdentity } from './anomalyProgress';
import { NpcAi } from '../ai/npcAi';
import type { FactionCombatImpact } from '../faction/standingCombat';
import { SiteManager } from './site';
import { StructureSim, structureInfo } from './structures';
import { SiegeSim } from './siegeSim';
import { ThreatSim, type ThreatState, type WorldEventThreat } from './threats';
import type { WreckDeath } from '../wreck/loss';
import type { WreckModuleCycle } from '../wreck/sim';
import type { CapBoosterCycle } from '../combatSystems/consumables';
import { DEFAULT_REALTIME, ReinforcementQueue, TimeDilation, type ReinforcementTicket } from './capacity';

export interface SpawnShipOptions {
  /** 配置装配方案；与 shipType + modules 二选一 */
  fitting?: string;
  shipType?: string;
  replica?: boolean;
  /** 配置模拟使用模块 key，持久化舰船另带实际槽号与热损。 */
  modules?: readonly (string | InstalledModule)[];
  /** 指定实体编号（玩家舰船 = 数据库 ship.id） */
  id?: number;
  /** 当前血量（不给则满血） */
  hp?: { shield: number; armor: number; structure: number };
  /** 外观模型名 */
  visual?: string;
  side: Side;
  owner: number | null;
  isPlayerShip: boolean;
  pos: Vec3;
  npcKey?: string | null;
  name?: string;
  squadronId?: number | null;
  bounty?: number;
  privateTo?: number;
  threat?: ThreatState;
  skillLevel?: number;
  /** 驾驶员技能给的属性修正器（M4 任务 8） */
  skillMods?: Modifier[];
  protection?: ShipEntity['protection'];
}

/** 过境事件：跳门完成、开始停靠、停靠完成。由宇宙层处理（换星系、写库、发 SystemEnter）。 */
export type TransitEvent =
  | { kind: 'jump'; shipId: number; gateStaticId: number; destSystemId: number; destGateId: number }
  | { kind: 'dockStart'; shipId: number; stationStaticId: number }
  | { kind: 'dock'; shipId: number; stationStaticId: number }
  /** 跃迁正常落地（未被拦截），用于教程「跃迁」步骤 */
  | { kind: 'warpLanded'; shipId: number };

/** 一次采矿循环的产出（M2）：由 mining 模块在步后写库（矿舱或货舱，流水 MINE）。 */
export interface HarvestEvent {
  shipId: number;
  charId?: number;
  /** 采矿器所在模块槽位 */
  slot: number;
  asteroidId: number;
  beltId: number;
  idx: number;
  signalId?: number;
  /** 矿石物品 key */
  typeKey: string;
  units: number;
  /** 本循环后舱位已满（模块已停止，mining 模块据此通知“矿舱已满”） */
  holdFull?: boolean;
  hold?: import('@xj/shared/formulas/harvesting').HarvestHold;
}

/** 本步被击毁的舰船和最近 15 分钟内对它造成伤害的玩家角色（M2，悬赏分配用）。 */
export interface KillRecord {
  shipId: number;
  battleTotals?: ShipEntity['battleTotals'];
  attackers: { charId: number; damage: number; repair?: number }[];
  wreck?: WreckDeath;
  lossCause?: InsuredShipLossCause;
  finisherOwner?: number;
  combatTimerUntil?: number;
  threat?: {
    npcKey: string;
    tier: number;
    siteId: number | null;
    pos: Vec3;
    elite: boolean;
    explorationBoss: boolean;
    bounties: { charId: number; amount: number }[];
    rewardMultiplier: number;
    anomaly?: AnomalyUnitIdentity;
    worldEvent?: WorldEventThreat;
  };
}

/** 实体编号分配器：跨星系全局唯一。NPC、天体、信标从 1e12 起（玩家舰船用数据库编号）。 */
export class IdAllocator {
  constructor(private n = 1e12) {}
  next(): number {
    return this.n++;
  }
}

export interface StarSystemOptions {
  boosterFactor?: (charId:number,effect:import('@xj/shared/skills/boosters').BoosterEffect) => number;
  playerGroupOf?: (charId: number) => number | undefined;
  /** 宇宙时钟（所有星系共用） */
  startTime?: number;
  ids?: IdAllocator;
  /** 深空裂隙实例由创建者标记。 */
  rift?: boolean;
  raid?: boolean;
  environmentMods?: (owner: number | null) => Modifier[];
  resourceYieldMultiplier?: () => number;
  rewardBand?: () => SecurityBand;
  moveRestriction?: (sys: StarSystem, ship: ShipEntity, cmd: MoveCmd, target?: Entity) => Fail | null;
}

export interface StepResult {
  time: number;
  motions: EntityMotion[];
  combat: CombatEvent[];
  spawned: EntitySnapshot[];
  despawned: number[];
  transits: TransitEvent[];
  factionCombat?: FactionCombatImpact[];
  /** 本步的采矿产出（M2） */
  harvests: HarvestEvent[];
  /** 本步击毁的舰船及其攻击方（M2） */
  kills: KillRecord[];
  wreckCycles?: WreckModuleCycle[];
  capBoosterCycles?: CapBoosterCycle[];
  anomalyProgress: AnomalyProgress[];
  durationMs: number;
  /** 本步使用的降速系数（模拟时间流速；1 = 没有降速） */
  dilation: number;
}

/**
 * 一个实时模拟的星系（《服务器架构与验收》2.1）。
 * 只在内存里；所有时间用星系时间（秒）。
 */
export class StarSystem {
  time = 0;
  readonly entities = new Map<number, Entity>();
  private readonly ids: IdAllocator;
  /** 本步新出现、消失的实体和战斗事件（step 结束时取走） */
  private spawnedIds: number[] = [];
  private despawnedIds: number[] = [];
  readonly events: CombatEvent[] = [];
  readonly transits: TransitEvent[] = [];
  /** 本步的采矿产出、击毁记录（step 结束时取走） */
  readonly harvests: HarvestEvent[] = [];
  readonly kills: KillRecord[] = [];
  readonly wreckCycles: WreckModuleCycle[] = [];
  readonly capBoosterCycles: CapBoosterCycle[] = [];
  readonly anomalyProgress: AnomalyProgress[] = [];
  readonly combat: CombatContext;
  /** NPC AI、异常空间等挂在这里，每步调用（任务 7、8） */
  readonly hooks: AiHooks[] = [];
  /** 玩家钱包（M0 只在内存里） */
  readonly wallets = new Map<number, number>();
  readonly factionCombat = new Map<string, FactionCombatImpact>();
  /** NPC 中队和单舰 AI */
  readonly ai = new NpcAi();
  /** 异常空间 */
  readonly sites = new SiteManager();
  readonly threats = new ThreatSim();
  readonly rift: boolean;
  readonly raid: boolean;
  private readonly environmentMods?: (owner: number | null) => Modifier[];
  readonly resourceYieldMultiplier: () => number;
  readonly rewardBand: () => SecurityBand;
  readonly moveRestriction?: StarSystemOptions['moveRestriction'];
  readonly playerGroupOf: (charId: number) => number | undefined;
  readonly boosterFactor: NonNullable<StarSystemOptions['boosterFactor']>;
  /** 舱位用量还在从库里读的舰船（M2：读完之前采矿循环不出矿，避免按 0 判断满舱） */
  readonly holdsLoading = new Set<number>();
  /** 玩家建筑（M5 任务 8）：受击、炮台自动交战；建筑实体由 structure 模块在星系激活时摆放 */
  readonly structures = new StructureSim();
  /** 星球防御（护盾发生器、轨道炮台）与占领装置（M6 任务 7）：实体由 siege 模块在星系激活时摆放 */
  readonly siege = new SiegeSim();
  /** 单场 NPC 数量上限的场外队列（《技术方案》3.5） */
  readonly reinforcements = new ReinforcementQueue();
  /** 战斗降速控制器：由宇宙层每步按实际耗时更新，决定下一步的步长 */
  readonly dilation = new TimeDilation(() => this.realtimeConfig.timeDilation);
  /** 因降速累计落后宇宙时钟的秒数（宇宙层维护；星系时钟 = 宇宙时钟 − timeLag） */
  timeLag = 0;

  constructor(
    readonly layout: SystemLayout,
    readonly pack: ConfigPack,
    readonly rng: () => number = Math.random,
    opts: StarSystemOptions = {},
  ) {
    this.time = opts.startTime ?? 0;
    this.playerGroupOf = opts.playerGroupOf ?? (() => undefined);
    this.boosterFactor = opts.boosterFactor ?? (() => 1);
    this.rift = opts.rift ?? false;
    this.raid = opts.raid ?? false;
    this.environmentMods = opts.environmentMods;
    this.resourceYieldMultiplier = opts.resourceYieldMultiplier ?? (() => 1);
    this.rewardBand = opts.rewardBand ?? (() => layout.band);
    this.moveRestriction = opts.moveRestriction;
    this.ids = opts.ids ?? new IdAllocator(1);
    this.combat = { missiles: [] };
    this.hooks.push(this.ai, this.threats, this.sites, this.structures, this.siege);
    for (const c of layout.celestials) {
      const e: CelestialEntity = {
        id: this.allocId(),
        kind: 'celestial',
        name: c.name,
        typeKey: c.stationType ?? c.celestial,
        celestial: c.celestial,
        staticId: c.staticId,
        gateDest: c.gateDest,
        stationType: c.stationType,
        exitDir: c.exitDir,
        radius: c.radius,
        visual: c.visual,
        pos: { ...c.pos },
        vel: { x: 0, y: 0, z: 0 },
      };
      this.entities.set(e.id, e);
    }
    // M5：玩家建筑（按本宇宙登记的宿主摆放）
    this.structures.attach(this, this.ids);
    // M6：星球防御与占领装置
    this.siege.attach(this, this.ids);
  }

  get realtimeConfig() {
    return this.pack.realtime ?? DEFAULT_REALTIME;
  }

  /** 单场 NPC 实体上限（含子舰群、无人舰、部署件） */
  npcCap(): number {
    return this.realtimeConfig.npcEntityCap;
  }

  /** 场上的 NPC 实体数：所有非玩家驾驶的舰船（NPC 中队、玩家的 NPC 舰队、子舰群、无人舰、部署件） */
  npcCount(): number {
    let n = 0;
    for (const e of this.entities.values()) if (isShip(e) && !e.destroyed && !e.isPlayerShip) n++;
    return n;
  }

  /** 场上还空着的 NPC 名额 */
  npcRoom(): number {
    return Math.max(0, this.npcCap() - this.npcCount());
  }

  /**
   * 请求一批 NPC 进场（《技术方案》3.5）：没人排队且放得下就立即调用 admit 并返回 null；
   * 否则排到场外，等场上有空位时在模拟步开头按先来后到放行，返回排队票据（可 cancel）。
   */
  requestNpcEntry(count: number, admit: () => boolean | void, label = ''): ReinforcementTicket | null {
    const n = Math.max(0, Math.ceil(count));
    if (!this.reinforcements.busy && (n <= this.npcRoom() || this.npcCount() === 0)) {
      admit();
      return null;
    }
    const ticket: ReinforcementTicket = { count: n, label, admit, cancelled: false, queuedAt: this.time };
    this.reinforcements.push(ticket);
    return ticket;
  }

  /** 有空位时放行场外排队的增援；返回进场批数。 */
  admitReinforcements(): number {
    if (!this.reinforcements.busy) return 0;
    return this.reinforcements.admit(() => this.npcRoom(), () => this.npcCount() === 0);
  }

  /** 放一个实体（M5 建筑等）。announce 为真时记入本步出现列表。 */
  addEntity(e: Entity, announce = true): void {
    this.entities.set(e.id, e);
    if (announce) this.spawnedIds.push(e.id);
  }

  allocId(): number {
    return this.ids.next();
  }

  get(id: number | null | undefined): Entity | undefined {
    return id == null ? undefined : this.entities.get(id);
  }

  wreck(id: number | null | undefined) {
    const e = this.get(id);
    return isWreck(e) ? e : undefined;
  }

  ship(id: number | null | undefined): ShipEntity | undefined {
    const e = this.get(id);
    return isShip(e) && !e.destroyed ? e : undefined;
  }

  ships(): ShipEntity[] {
    const out: ShipEntity[] = [];
    for (const e of this.entities.values()) if (isShip(e) && !e.destroyed) out.push(e);
    return out;
  }

  addBeacon(name: string, typeKey: string, pos: Vec3, siteId: number): BeaconEntity {
    const b: BeaconEntity = {
      id: this.allocId(),
      kind: 'beacon',
      name,
      typeKey,
      siteId,
      radius: 100,
      visual: '信号点信标',
      pos: { ...pos },
      vel: { x: 0, y: 0, z: 0 },
    };
    this.entities.set(b.id, b);
    this.spawnedIds.push(b.id);
    return b;
  }

  /** 放一颗小行星（M2）。announce 为真时记入本步出现列表；星系激活时批量摆放不必。 */
  addAsteroid(a: AsteroidEntity, announce = true): AsteroidEntity {
    this.entities.set(a.id, a);
    if (announce) this.spawnedIds.push(a.id);
    return a;
  }

  asteroid(id: number | null | undefined): AsteroidEntity | undefined {
    const e = this.get(id);
    return e?.kind === 'asteroid' ? e : undefined;
  }

  /** 移除小行星（采空、每日校正）：所有对它的采矿器立即停止，锁定丢失。 */
  removeAsteroid(id: number): void {
    for (const s of this.ships()) {
      for (const m of s.modules) {
        if (m.active && m.targetId === id && m.type.family === 'miner') {
          m.active = false;
          m.stopping = false;
          m.targetId = null;
        }
      }
    }
    this.removeEntity(id);
  }

  spawnShip(o: SpawnShipOptions, register = true): ShipEntity {
    const fit = o.fitting ? this.pack.fittings[o.fitting] : null;
    if (o.fitting && !fit) throw new Error(`未知装配方案 ${o.fitting}`);
    const baseShip = this.pack.ships[fit ? fit.shipType : o.shipType!];
    if (!baseShip) throw new Error(`未知舰船 ${o.shipType}`);
    const hull = replicaHullSpec(this.pack.fusion, baseShip, !!o.replica);
    const scaleHp = !o.isPlayerShip && o.npcKey ? this.pack.npcs[o.npcKey]?.durabilityScale ?? 1 : 1;
    const attrs = hull.attributes;
    const shipType = scaleHp === 1 ? hull : {
      ...hull,
      attributes: {
        ...attrs,
        shieldHp: Math.round(attrs.shieldHp * scaleHp),
        armorHp: Math.round(attrs.armorHp * scaleHp),
        structureHp: Math.round(attrs.structureHp * scaleHp),
      },
    };
    // NPC 使用标准武器和模块，玩家模板还会装上改装件（6.2）。
    const installed = fit ? [...fit.modules, ...(o.isPlayerShip ? fit.rigs ?? [] : [])] : (o.modules ?? []);
    const nextIndex = { weapon: 0, active: 0, passive: 0, rig: 0, bay: 0 };
    const loadout = installed.flatMap((entry) => {
      const mount = typeof entry === 'string' ? undefined : entry;
      const module = this.pack.modules[typeof entry === 'string' ? entry : entry.key];
      if (!module) return [];
      const type = implantedModule(mountedReplicaEquipment(this.pack.fusion, shipType.key, module), o.skillMods ?? []);
      const rackIndex = mount?.index ?? nextIndex[type.slotType]++;
      return [{ type, rackIndex, mount }];
    });
    const modulesFitted = loadout.filter(({ mount }) => mount?.online !== false).map(({ type }) => type);
    const skillLevel = o.skillLevel ?? M0_SKILL_LEVEL;
    const skillMods = [...(o.skillMods ?? []), ...(this.environmentMods?.(o.owner) ?? [])];
    const fitted = computeShipAttributes(shipType, modulesFitted, skillLevel, [], skillMods);
    const a = fitted.attrs;
    const id = o.id ?? this.allocId();
    const ship: ShipEntity = {
      id,
      kind: 'ship',
      side: o.side,
      name: o.name ?? this.pack.names[shipType.key] ?? shipType.key,
      typeKey: shipType.key,
      radius: shipType.lengthM / 2,
      visual: o.visual ?? shipType.model,
      pos: { ...o.pos },
      vel: { x: 0, y: 0, z: 0 },
      owner: o.owner,
      isPlayerShip: o.isPlayerShip,
      npcKey: o.npcKey ?? null,
      threat: o.threat,
      privateTo: o.privateTo,
      bounty: o.bounty ?? 0,
      squadronId: o.squadronId ?? null,
      shipType,
      modulesFitted,
      installedModules: loadout.flatMap(({ mount }) => mount ? [mount] : []),
      fitted,
      baseMass: shipType.attributes.mass,
      tau: motionTau(a.alignTime, a.mass / shipType.attributes.mass, a.agility),
      hp: o.hp ? { shield: Math.min(o.hp.shield, a.shieldHp), armor: Math.min(o.hp.armor, a.armorHp), structure: Math.min(o.hp.structure, a.structureHp) } : { shield: a.shieldHp, armor: a.armorHp, structure: a.structureHp },
      hpMax: { shield: a.shieldHp, armor: a.armorHp, structure: a.structureHp },
      energy: a.energyMax,
      cmd: { kind: 'stop' },
      state: 'idle',
      speedFrac: 1,
      warp: null,
      warpReady: false,
      afterWarp: null,
      transit: null,
      protection: o.protection ?? null,
      combatTimerUntil: -Infinity,
      locks: [],
      activeTarget: null,
      modules: loadout
        .map((entry, i) => ({ ...entry, i }))
        .filter(({ type }) => type.slotType !== 'passive' && type.slotType !== 'rig')
        .map(({ type, i, rackIndex, mount }) => ({
          type: withFittedWeapon(type, fitted),
          unfittedWeapon: type.family === 'turret' || type.family === 'missile' ? type : undefined,
          slot: i,
          rackIndex,
          mount,
          heatDamage: mount?.heatDamage ?? 0,
          superReadyAt: mount?.superReadyAt ?? (mount?.superReadyWallAt ? this.time + Math.max(0, (mount.superReadyWallAt - Date.now()) / 1000) : undefined),
          active: false,
          stopping: false,
          cycleStart: 0,
          nextCycleAt: 0,
          targetId: null,
          once: false,
        })),
      lastDamagedBy: null,
      lastCombatAt: -Infinity,
      skillLevel,
      skillMods,
      destroyed: false,
      damageBy: new Map(),
      holdUsed: { cargo: 0, ore: 0 },
    };
    if (register) {
      this.entities.set(id, ship);
      this.spawnedIds.push(id);
    }
    return ship;
  }

  /** 移除实体（击毁、离开星系）。 */
  removeEntity(id: number): void {
    const e = this.entities.get(id);
    if (!e) return;
    this.entities.delete(id);
    this.despawnedIds.push(id);
    targeting.forgetTarget(this, id);
  }

  // —— 指令（返回 null 表示接受） ——

  issueMove(shipId: number, cmd: MoveCmd): Fail | null {
    const ship = this.ship(shipId);
    if (!ship) return { code: 'INVALID_INPUT', params: { field: 'shipId' } };
    const err = validateMove(this, ship, cmd);
    if (err) return err;
    ship.groupWarpLanding = undefined;
    if (ship.protection?.kind !== 'ejection') ship.protection = null;
    ship.warpReady = false;
    ship.afterWarp = null;
    // 跳门、停靠：150 km 以外先跃迁至 0 km（1.4、1.5）
    if (cmd.kind === 'jump' || cmd.kind === 'dock') {
      const t = this.get(cmd.kind === 'jump' ? cmd.gate : cmd.station)!;
      if (dist(ship.pos, t.pos) - t.radius >= WARP_MIN_DISTANCE) {
        ship.cmd = { kind: 'warp', target: t.id, landing: 0 };
        ship.state = 'warpPrep';
        ship.afterWarp = cmd;
        return null;
      }
    }
    ship.cmd = cmd;
    ship.state = stateOf(cmd);
    return null;
  }

  setSpeed(shipId: number, frac: number): Fail | null {
    const ship = this.ship(shipId);
    if (!ship) return { code: 'INVALID_INPUT', params: { field: 'shipId' } };
    if (!Number.isFinite(frac)) return { code: 'INVALID_INPUT', params: { field: 'frac' } };
    ship.speedFrac = Math.round(Math.max(0, Math.min(1, frac)) * 10) / 10;
    return null;
  }

  lock(shipId: number, targetId: number): Fail | null {
    return targeting.lock(this, shipId, targetId);
  }
  unlock(shipId: number, targetId: number): Fail | null {
    return targeting.unlock(this, shipId, targetId);
  }
  setActiveTarget(shipId: number, targetId: number): Fail | null {
    return targeting.setActiveTarget(this, shipId, targetId);
  }
  activateModule(shipId: number, slot: number, targetId?: number | null, once = false): Fail | null {
    return modulesApi.activate(this, shipId, slot, targetId ?? null, once);
  }
  deactivateModule(shipId: number, slot: number): Fail | null {
    return modulesApi.deactivate(this, shipId, slot);
  }

  /** 关系：从观察者（玩家名）看某实体。 */
  standingOf(e: Entity, viewer: number | null): Standing {
    if (!isShip(e)) return e.kind === 'structure' && e.threat ? 'hostile' : 'neutral';
    if (viewer != null && e.owner === viewer) return e.isPlayerShip ? 'self' : 'own';
    if (e.threat || e.side === 'unflagged' || e.side === 'rival') return 'hostile';
    if (e.owner != null && e.isPlayerShip) return 'player';
    return 'neutral';
  }

  snapshot(e: Entity, viewer: number | null): EntitySnapshot {
    const s: EntitySnapshot = {
      id: e.id,
      kind: e.kind,
      name: e.name,
      typeKey: e.typeKey,
      radius: e.radius,
      visual: e.visual,
      owner: isShip(e) ? e.owner : null,
      standing: this.standingOf(e, viewer),
      motion: motionForViewer(this.motionOf(e), isShip(e) && viewer != null && e.owner === viewer),
    };
    if (e.kind === 'celestial') {
      s.celestial = e.celestial;
      if (e.staticId != null) s.staticId = e.staticId;
      if (e.gateDest) s.gateDest = { systemId: e.gateDest.systemId, name: e.gateDest.systemName };
    }
    if (isShip(e)) {
      s.hp = { ...e.hp };
      if(e.isPlayerShip)s.piloted=true;
      s.hpMax = { ...e.hpMax };
      if (e.squadronId != null) s.squadronId = e.squadronId;
    }
    if (e.kind === 'asteroid') {
      s.ore = e.ore;
      s.remaining = e.remaining;
    }
    if (e.kind === 'wreck') s.wreck = { size: e.size, expiresAt: e.expiresAt, salvageable: e.salvageable };
    if (e.kind === 'structure') {
      s.structure = structureInfo(e);
      s.hp = { ...e.hp };
      s.hpMax = { ...e.hpMax };
    }
    return s;
  }

  motionOf(e: Entity): EntityMotion {
    if (!isShip(e)) {
      return { id: e.id, pos: e.pos, vel: e.vel, cmd: { kind: 'stop' }, state: 'idle', speedFrac: 0, maxSpeed: 0, tau: 1 };
    }
    const m: EntityMotion = {
      id: e.id,
      pos: e.pos,
      vel: e.vel,
      cmd: e.cmd,
      state: e.state,
      speedFrac: e.speedFrac,
      maxSpeed: movementMaxSpeed(e, this.time),
      tau: e.tau,
    };
    if (e.warp) m.warp = { from: e.warp.from, to: e.warp.to, start: e.warp.start, duration: e.warp.duration };
    return m;
  }

  /** 推进一个模拟步（顺序见《服务器架构与验收》2.1）。 */
  step(dt: number): StepResult {
    const t0 = performance.now();
    // ① 场外排队的增援：有空位就按先来后到进场，本步即参与行动
    this.admitReinforcements();
    expireEwar(this);
    expireInterdiction(this);
    stepRoutes(this, dt);
    // ② NPC 中队和单舰 AI、异常空间
    for (const h of this.hooks) h.beforeMove?.(this, dt);
    // 弹出保护按本步的战斗时间到期，其余保护仍按移动前的时间到期。
    for (const ship of this.ships()) {
      const protection = ship.protection;
      if (!protection) continue;
      const checkedAt = protection.kind === 'ejection' ? this.time + dt : this.time;
      if (protection.until <= checkedAt) ship.protection = null;
    }
    // ③ 移动
    moveShips(this, dt);
    this.time += dt;
    maintainCloak(this);
    // ④⑤⑥⑦ 锁定、模块、伤害、击毁
    targeting.lockStep(this);
    combatStep(this, dt);
    for(const ship of this.ships()){
      if(ship.selfDestructAt!=null&&ship.selfDestructAt<=this.time){
        destroyShip(this,ship,null,'selfDestruct');
        if(ship.destroyed)delete ship.selfDestructAt;
      }
    }
    updateCommandLinks(this);
    // ⑧ 状态和计时
    for (const h of this.hooks) h.afterCombat?.(this, dt);

    const motions: EntityMotion[] = [];
    for (const s of this.ships()) motions.push(this.motionOf(s));
    const spawned = this.spawnedIds
      .map((id) => this.entities.get(id))
      .filter((e): e is Entity => !!e)
      .map((e) => this.snapshot(e, null));
    const result: StepResult = {
      time: this.time,
      motions,
      combat: this.events.splice(0),
      transits: this.transits.splice(0),
      factionCombat: [...this.factionCombat.values()],
      harvests: this.harvests.splice(0),
      kills: this.kills.splice(0),
      wreckCycles: this.wreckCycles.splice(0),
      capBoosterCycles: this.capBoosterCycles.splice(0),
      anomalyProgress: this.anomalyProgress.splice(0),
      spawned,
      despawned: this.despawnedIds.splice(0),
      durationMs: 0,
      dilation: dt,
    };
    this.spawnedIds = [];
    this.factionCombat.clear();
    result.durationMs = performance.now() - t0;
    return result;
  }
}

export function stateOf(cmd: MoveCmd): ShipEntity['state'] {
  switch (cmd.kind) {
    case 'stop':
      return 'idle';
    case 'direction':
    case 'moveTo':
      return 'direction';
    case 'warp':
      return 'warpPrep';
    case 'jump':
      return 'gateApproach';
    case 'dock':
      return 'dockApproach';
    default:
      return cmd.kind;
  }
}
