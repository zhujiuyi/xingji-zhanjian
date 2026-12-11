import type { ConfigPack, FactionKey } from '@xj/shared/config/types';
import type { Modifier } from '@xj/shared/config/types';
import type { SecurityBand, StarMap } from '@xj/shared/world/starMap';
import { layoutFromMap, type SystemLayout } from '@xj/shared/world/systemLayout';
import type { ShipRow } from '../db/rows';
import { populateAsteroids, type MinedLookup } from '../space/asteroids';
import type { InstalledModule, ShipEntity } from '../space/entity';
import { IdAllocator, StarSystem, type StarSystemOptions, type StepResult } from '../space/starSystem';

/** 星系空了多久卸载（秒，M1 工程决定 11）。 */
export const UNLOAD_AFTER = 60;
/** 单步预算（《服务器架构与验收》2.1）。 */
export const STEP_BUDGET_MS = 600;

export interface UniverseStep {
  time: number;
  perSystem: Map<number, StepResult>;
  durationMs: number;
}

/**
 * 多星系宇宙（M1 计划任务 8）：只实时模拟有玩家舰船的星系（《技术方案》3.2）。
 * 所有星系共用一个宇宙时钟；实体编号全局唯一（玩家舰船 = 数据库编号，其余从 1e12 起）。
 */
export class Universe {
  /** 公共异常由持久化模块在星系激活时挂入。 */
  populateAnomalies?: (sys: StarSystem) => void;
  resourceYieldOf: (systemId: number) => number = () => 1;
  moveRestriction?: StarSystemOptions['moveRestriction'];
  playerGroupOf?: (charId: number) => number | undefined;
  boosterFactor?: (charId: number, effect: import('@xj/shared/skills/boosters').BoosterEffect) => number;
  time = 0;
  readonly systems = new Map<number, StarSystem>();
  readonly riftLayouts = new Map<number, { layout: SystemLayout; modsFor: (owner: number | null) => Modifier[] }>();
  readonly raidLayouts = new Map<number, { layout: SystemLayout; attach: (sys: StarSystem) => void; rewardBand: () => SecurityBand }>();
  readonly ids = new IdAllocator(1e12);
  /** 星系最后一次有玩家舰船的时刻 */
  private readonly lastOccupied = new Map<number, number>();
  /** 卸载前回调（写快照） */
  onBeforeUnload: ((sys: StarSystem) => Promise<void>) | null = null;
  /** 小行星已采走的单位数（M2，由 mining 模块按 asteroid_state 提供；默认全满） */
  minedOf: MinedLookup = () => 0;
  /** 舰船放进模拟后（M2：mining 模块从库里读舱位用量） */
  onShipPlaced: ((sys: StarSystem, ship: ShipEntity, row: ShipRow) => void) | null = null;
  /** 驾驶员的技能上下文（M4 任务 8：技能模块按等级缓存提供舰体加成等级和属性修正器） */
  shipSkillsOf: ((charId: number, shipKey: string) => { skillLevel: number; skillMods: Modifier[] } | undefined) | null = null;

  constructor(
    readonly map: StarMap,
    readonly pack: ConfigPack,
    readonly rng: () => number = Math.random,
    readonly log: (m: string) => void = () => {},
    private readonly rewardBandOf?: (systemId: number) => SecurityBand,
  ) {}

  /**
   * 取得（必要时创建）星系模拟。新星系刷 1 个一级异常空间占位（M1 工程决定 11），
   * 并按小行星带种子放小行星：剩余 = 储量 − 已采，≤ 0 的不放（M2 工程决定 8）。
   */
  layoutFor(systemId: number): SystemLayout {
    return this.riftLayouts.get(systemId)?.layout ?? this.raidLayouts.get(systemId)?.layout ?? layoutFromMap(this.map, this.pack, systemId);
  }

  activate(systemId: number): StarSystem {
    let sys = this.systems.get(systemId);
    if (sys) return sys;
    const rift = this.riftLayouts.get(systemId);
    const raid = this.raidLayouts.get(systemId);
    const layout = this.layoutFor(systemId);
    sys = new StarSystem(layout, this.pack, this.rng, {
      rift: !!rift,
      raid: !!raid,
      environmentMods: rift?.modsFor,
      resourceYieldMultiplier: () => this.resourceYieldOf(systemId),
      moveRestriction: this.moveRestriction,
      playerGroupOf: (id) => this.playerGroupOf?.(id),
      boosterFactor: (id,stat) => this.boosterFactor?.(id,stat) ?? 1,
      startTime: this.time,
      ids: this.ids,
      rewardBand: raid?.rewardBand ?? (() => rift ? layout.band : (this.rewardBandOf?.(systemId) ?? layout.band)),
    });
    if (!rift && !raid) {
      this.populateAnomalies?.(sys);
      populateAsteroids(sys, this.map, this.pack, this.minedOf, false);
    }
    this.systems.set(systemId, sys);
    this.lastOccupied.set(systemId, this.time);
    raid?.attach(sys);
    return sys;
  }

  /** 到期的临时星系在移走舰船后释放。 */
  removeRaid(systemId: number): void {
    this.removeSystem(systemId);
    this.raidLayouts.delete(systemId);
  }

  /** 把数据库里的舰船放进它所在星系的模拟（已在就直接返回）。 */
  placeShip(row: ShipRow, modules: readonly (string | InstalledModule)[], pos?: { x: number; y: number; z: number }): ShipEntity {
    const found = this.locate(row.id);
    if (found) return found.ship;
    const sys = this.activate(row.system_id);
    const p = pos ?? { x: row.pos_x ?? sys.layout.spawn.x, y: row.pos_y ?? sys.layout.spawn.y, z: row.pos_z ?? sys.layout.spawn.z };
    const skins = this.pack.ships[row.type_key]?.skins;
    const ship = sys.spawnShip({
      id: row.id,
      shipType: row.type_key,
      replica: row.replica_of != null,
      modules,
      side: 'player',
      owner: row.pilot_character_id ?? row.owner_character_id,
      isPlayerShip: row.pilot_character_id != null,
      pos: p,
      name: row.name ?? undefined,
      hp: { shield: row.shield_hp, armor: row.armor_hp, structure: row.structure_hp },
      visual: skins?.[row.skin as FactionKey],
      ...(row.pilot_character_id != null ? this.shipSkillsOf?.(row.pilot_character_id, row.type_key) : undefined),
    });
    if(row.self_destruct_at!=null&&row.station_id==null)ship.selfDestructAt=sys.time+Math.max(0,(row.self_destruct_at-Date.now())/1000);
    this.onShipPlaced?.(sys, ship, row);
    return ship;
  }

  /** 某星系的模拟时间：已激活的取星系时钟（降过速会慢于宇宙时钟），没激活的取宇宙时钟。 */
  timeOf(systemId: number): number {
    return this.systems.get(systemId)?.time ?? this.time;
  }

  locate(shipId: number): { sys: StarSystem; ship: ShipEntity } | null {
    for (const sys of this.systems.values()) {
      const ship = sys.ship(shipId);
      if (ship) return { sys, ship };
    }
    return null;
  }

  removeShip(shipId: number): void {
    const f = this.locate(shipId);
    if (f) f.sys.removeEntity(shipId);
  }

  removeSystem(systemId: number): void {
    this.systems.delete(systemId);
    this.lastOccupied.delete(systemId);
  }

  /**
   * 推进一步：按星系编号升序逐个 step。
   * 战斗降速（《技术方案》3.5）：每个星系按自己的降速系数推进（步长 = 系数 × 1 s），所以降过速的星系时钟会慢于宇宙时钟（差值记在 timeLag）；
   * 宇宙时钟（下线停留、战略层、经济时钟）始终按 1 s 推进，不受影响。
   */
  tick(): UniverseStep {
    const t0 = performance.now();
    const perSystem = new Map<number, StepResult>();
    for (const id of [...this.systems.keys()].sort((a, b) => a - b)) {
      const sys = this.systems.get(id)!;
      const before = sys.dilation.factor;
      // 星系时钟 = 宇宙时钟 − 降速累计落后的秒数（没降过速时与宇宙时钟一致）
      sys.time = this.time - sys.timeLag;
      const step = sys.step(before);
      sys.timeLag += 1 - before;
      perSystem.set(id, step);
      const after = sys.dilation.observe(step.durationMs);
      // 只在跨过 10% 档位时记日志，避免每步刷屏
      if (Math.floor(after * 10) !== Math.floor(before * 10)) {
        this.log(after >= 1 ? `星系 ${id} 恢复正常时间流速`
          : `星系 ${id} 降速 ${Math.round(after * 100)}%（平滑单步耗时 ${sys.dilation.averageMs.toFixed(0)} ms）`);
      }
      if (sys.ships().some((s) => s.owner != null && s.isPlayerShip)) this.lastOccupied.set(id, this.time + 1);
    }
    this.time += 1;
    const durationMs = performance.now() - t0;
    if (durationMs > STEP_BUDGET_MS) this.log(`告警：宇宙模拟步耗时 ${durationMs.toFixed(0)} ms，超过 ${STEP_BUDGET_MS} ms`);
    return { time: this.time, perSystem, durationMs };
  }

  /** 卸载连续 60 s 没有玩家舰船的星系：先写快照再移除。 */
  async unloadIdle(retainedSystems: ReadonlySet<number> = new Set()): Promise<number[]> {
    const out: number[] = [];
    for (const [id, sys] of [...this.systems]) {
      if (retainedSystems.has(id)) {
        this.lastOccupied.set(id, this.time);
        continue;
      }
      const occupied = sys.ships().some((s) => s.owner != null && s.isPlayerShip);
      if (occupied) continue;
      if (this.time - (this.lastOccupied.get(id) ?? this.time) < UNLOAD_AFTER) continue;
      if (this.onBeforeUnload) await this.onBeforeUnload(sys);
      this.removeSystem(id);
      out.push(id);
    }
    return out;
  }

  /** 所有活跃星系里的玩家舰船（含下线停留中的）。 */
  playerShips(): { sys: StarSystem; ship: ShipEntity }[] {
    const out: { sys: StarSystem; ship: ShipEntity }[] = [];
    for (const sys of this.systems.values()) for (const ship of sys.ships()) if (ship.owner != null && ship.isPlayerShip) out.push({ sys, ship });
    return out;
  }
}
