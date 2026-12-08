import type { ConfigPack } from '@xj/shared/config/types';
import { computeShipAttributes, M0_SKILL_LEVEL } from '@xj/shared/formulas/fitting';
import { motionTau } from '@xj/shared/formulas/motion';
import type { Vec3 } from '@xj/shared/math/vec3';
import type {
  CombatEvent,
  EntityMotion,
  EntitySnapshot,
  MoveCmd,
  Standing,
} from '@xj/shared/protocol/messages';
import type { Fail } from '@xj/shared/protocol/errors';
import { combatStep, type CombatContext } from './combat';
import type { BeaconEntity, CelestialEntity, Entity, ShipEntity, Side } from './entity';
import { isShip } from './entity';
import { moveShips, validateMove } from './movement';
import type { SystemLayout } from '@xj/shared/world/systemLayout';
import * as targeting from './targeting';
import * as modulesApi from './modules';
import type { AiHooks } from './hooks';
import { NpcAi } from '../ai/npcAi';
import { SiteManager } from './site';

export interface SpawnShipOptions {
  fitting: string;
  side: Side;
  owner: number | null;
  isPlayerShip: boolean;
  pos: Vec3;
  npcKey?: string | null;
  name?: string;
  squadronId?: number | null;
  bounty?: number;
  skillLevel?: number;
}

/** 实体编号分配器：跨星系全局唯一。NPC、天体、信标从 1e12 起（玩家舰船用数据库编号）。 */
export class IdAllocator {
  constructor(private n = 1e12) {}
  next(): number {
    return this.n++;
  }
}

export interface StarSystemOptions {
  /** 宇宙时钟（所有星系共用） */
  startTime?: number;
  ids?: IdAllocator;
}

export interface StepResult {
  time: number;
  motions: EntityMotion[];
  combat: CombatEvent[];
  spawned: EntitySnapshot[];
  despawned: number[];
  durationMs: number;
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
  readonly combat: CombatContext;
  /** NPC AI、异常空间等挂在这里，每步调用（任务 7、8） */
  readonly hooks: AiHooks[] = [];
  /** 玩家钱包（M0 只在内存里） */
  readonly wallets = new Map<number, number>();
  /** NPC 中队和单舰 AI */
  readonly ai = new NpcAi();
  /** 异常空间 */
  readonly sites = new SiteManager();

  constructor(
    readonly layout: SystemLayout,
    readonly pack: ConfigPack,
    readonly rng: () => number = Math.random,
    opts: StarSystemOptions = {},
  ) {
    this.time = opts.startTime ?? 0;
    this.ids = opts.ids ?? new IdAllocator(1);
    this.combat = { missiles: [] };
    this.hooks.push(this.ai, this.sites);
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
  }

  allocId(): number {
    return this.ids.next();
  }

  get(id: number | null | undefined): Entity | undefined {
    return id == null ? undefined : this.entities.get(id);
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

  spawnShip(o: SpawnShipOptions): ShipEntity {
    const fit = this.pack.fittings[o.fitting];
    if (!fit) throw new Error(`未知装配方案 ${o.fitting}`);
    const shipType = this.pack.ships[fit.shipType];
    const modulesFitted = fit.modules.map((k) => this.pack.modules[k]);
    const skillLevel = o.skillLevel ?? M0_SKILL_LEVEL;
    const fitted = computeShipAttributes(shipType, modulesFitted, skillLevel);
    const a = fitted.attrs;
    const id = this.allocId();
    const ship: ShipEntity = {
      id,
      kind: 'ship',
      side: o.side,
      name: o.name ?? this.pack.names[shipType.key] ?? shipType.key,
      typeKey: shipType.key,
      radius: shipType.lengthM / 2,
      visual: shipType.model,
      pos: { ...o.pos },
      vel: { x: 0, y: 0, z: 0 },
      owner: o.owner,
      isPlayerShip: o.isPlayerShip,
      npcKey: o.npcKey ?? null,
      bounty: o.bounty ?? 0,
      squadronId: o.squadronId ?? null,
      shipType,
      modulesFitted,
      fitted,
      baseMass: shipType.attributes.mass,
      tau: motionTau(a.alignTime, a.mass / shipType.attributes.mass, a.agility),
      hp: { shield: a.shieldHp, armor: a.armorHp, structure: a.structureHp },
      hpMax: { shield: a.shieldHp, armor: a.armorHp, structure: a.structureHp },
      energy: a.energyMax,
      cmd: { kind: 'stop' },
      state: 'idle',
      speedFrac: 1,
      warp: null,
      warpReady: false,
      locks: [],
      activeTarget: null,
      modules: modulesFitted
        .map((type, i) => ({ type, i }))
        .filter(({ type }) => type.slotType !== 'passive')
        .map(({ type, i }) => ({
          type,
          slot: i,
          active: false,
          stopping: false,
          cycleStart: 0,
          nextCycleAt: 0,
          targetId: null,
          once: false,
        })),
      lastDamagedBy: null,
      skillLevel,
      destroyed: false,
    };
    this.entities.set(id, ship);
    this.spawnedIds.push(id);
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
    ship.cmd = cmd;
    ship.warpReady = false;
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
    if (!isShip(e)) return 'neutral';
    if (viewer != null && e.owner === viewer) return e.isPlayerShip ? 'self' : 'own';
    if (e.side === 'unflagged') return 'hostile';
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
      motion: this.motionOf(e),
    };
    if (e.kind === 'celestial') {
      s.celestial = e.celestial;
      if (e.staticId != null) s.staticId = e.staticId;
      if (e.gateDest) s.gateDest = { systemId: e.gateDest.systemId, name: e.gateDest.systemName };
    }
    if (isShip(e)) {
      s.hp = { ...e.hp };
      s.hpMax = { ...e.hpMax };
      if (e.squadronId != null) s.squadronId = e.squadronId;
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
      maxSpeed: e.fitted.attrs.maxSpeed,
      tau: e.tau,
    };
    if (e.warp) m.warp = { from: e.warp.from, to: e.warp.to, start: e.warp.start, duration: e.warp.duration };
    return m;
  }

  /** 推进一个模拟步（顺序见《服务器架构与验收》2.1）。 */
  step(dt: number): StepResult {
    const t0 = performance.now();
    // ② NPC 中队和单舰 AI、异常空间
    for (const h of this.hooks) h.beforeMove?.(this, dt);
    // ③ 移动
    moveShips(this, dt);
    this.time += dt;
    // ④⑤⑥⑦ 锁定、模块、伤害、击毁
    targeting.lockStep(this);
    combatStep(this, dt);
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
      spawned,
      despawned: this.despawnedIds.splice(0),
      durationMs: 0,
    };
    this.spawnedIds = [];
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
    default:
      return cmd.kind;
  }
}
