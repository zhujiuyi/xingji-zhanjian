import type { FactionKey } from '@xj/shared/config/types';
import {
  effectiveSecurity,
  isControlLocked,
  recoveryOnChange,
  securityBandOf,
  systemSecurityBase,
  type SecurityRecovery,
  type SystemSecurityView,
} from '@xj/shared/formulas/control';
import { isNpcFactionKey, isPlayerFactionKey, type PolityKey } from '@xj/shared/nation/types';
import { MsgType } from '@xj/shared/protocol/messages';
import type { ControlChangeReason, ControlInfo, ControlLevel } from '@xj/shared/siege/types';
import type { TerritoryUpdatePayload } from '@xj/shared/territory/types';
import type { StarMap } from '@xj/shared/world/starMap';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';
import type { M6Events } from '../services';
import * as C from './controlRepo';

/** controlChanged 事件负载（星球、星系、星域各一条） */
export type ControlChangedEvent = M6Events['controlChanged'];

/** 一次星球控制者变更的结果（事务里由 setPlanetController 返回，提交后交给 publish） */
export interface ControlUpdate {
  planetId: number;
  systemId: number;
  regionId: number;
  from: PolityKey | null;
  to: PolityKey | null;
  reason: ControlChangeReason;
  at: number;
  /** 要发的 controlChanged：星球一条；首府星球另有星系一条；星域首府星系的首府星球再加星域一条。控制者没变时为空（不发、不推送） */
  events: ControlChangedEvent[];
  /** 首府星球变化时该星系收复后的安全值保持（null = 清除）；不是首府星球为 undefined */
  recovery?: SecurityRecovery | null;
}

/** 安全等级恢复扫描间隔（到期后推送刷新；读取按 restoreAt 判断，不依赖扫描） */
export const SECURITY_RESTORE_SCAN_MS = 60_000;

/**
 * 领土控制层（M6 任务 4，工程决定 3；《势力爵位与领地系统》1.2 首府规则、10 第 5 条；《宇宙结构与社交设计》5.6）。
 *
 * - 存储：只存星球的控制者（planet_state.controller_key、controlled_at）；星系控制者 = 首府星球的控制者，星域控制者 = 首府星系的
 *   控制者，按星图首府推导，不单独存。faction_key（= 星图 systems[].faction）保留为“开服归属 / 原势力”。
 * - 写：攻占、建国、和约、招安、瓦解、开疆、边境战役、GM 一律调 setPlanetController（在调用方事务里，加行锁，控制者没变是空操作），
 *   提交后调 publish（更新内存缓存、发 controlChanged、给在线玩家推 TerritoryUpdate）。不要直接改那两列。
 *   新手星系、万象星域的星球控制权锁定，调用会抛错。
 * - 读：同步方法读内存缓存（开服时载入、publish 时更新；载入前按开服归属回答，与补写结果一致），给每帧 / 每轮的热路径用；
 *   带 q 的方法直接读库（事务内要和本事务的写一致时用）。
 * - 安全等级：securityOf(systemId) 按 5.6 由星系控制者算；被原势力收复后保持收复前的安全值 72 小时（system_security_recovery）。
 * - 开服补写：ensureInitialized() 先等 M5 的开服补生成（planet_state 行），再把 controlled_at 为空的行补成开服归属（幂等）。
 */
export class ControlService {
  private readonly planets = new Map<number, { controller: PolityKey | null; since: number }>();
  private readonly recoveries = new Map<number, SecurityRecovery>();
  private initP: Promise<void> | null = null;
  private initDone = false;
  /** 等 M5 开服补生成（planet_state 行）的函数；领地模块登记时接上 */
  waitWorldInit: (() => Promise<void>) | null = null;
  /** 最近一次开服补写的行数（本次启动没补写为 0） */
  lastBackfill = 0;

  constructor(private readonly game: GameServer) {}

  private get map(): StarMap {
    return this.game.map;
  }

  // ———————————————— 开服补写与缓存 ————————————————

  /**
   * 确认控制者已补写并载入缓存：先等开服补生成，再把 controlled_at 为空的星球补成开服归属（controlled_at = 现在）。
   * 可重复、并发调用（只做一次）；**不能在事务里调用**（自己开事务）。
   */
  ensureInitialized(): Promise<void> {
    if (this.initDone) return Promise.resolve();
    if (!this.initP) {
      this.initP = (async () => {
        if (this.waitWorldInit) await this.waitWorldInit();
        const n = await this.game.db.tx((q) => C.backfillControllers(q, this.game.now()));
        await this.reload();
        this.initDone = true;
        this.lastBackfill = n;
        if (n) this.game.log(`领土控制层开服补写：${n} 颗星球按开服归属写入控制者`);
      })().catch((e: unknown) => {
        this.initP = null;
        throw e;
      });
    }
    return this.initP;
  }

  get initialized(): boolean {
    return this.initDone;
  }

  /** 从库重新载入缓存（开服、GM 直接改库后用） */
  async reload(q: Queryable = this.game.db): Promise<void> {
    const rows = await C.allPlanetControls(q);
    const recs = await C.allRecoveries(q);
    this.planets.clear();
    for (const r of rows) this.planets.set(r.planet_id, { controller: r.controller_key, since: r.controlled_at ?? 0 });
    this.recoveries.clear();
    for (const [sid, rec] of recs) this.recoveries.set(sid, rec);
  }

  // ———————————————— 静态信息 ————————————————

  /** 星系的开服归属（原势力；万象、无主区为 null） */
  originOfSystem(systemId: number): FactionKey | null {
    return this.map.systems[systemId]?.faction ?? null;
  }
  originOfPlanet(planetId: number): FactionKey | null {
    const p = this.map.planets[planetId];
    return p ? this.originOfSystem(p.systemId) : null;
  }
  originOfRegion(regionId: number): FactionKey | null {
    const r = this.map.regions[regionId];
    return r ? this.originOfSystem(r.capitalSystemId) : null;
  }
  /** 星系控制权是否锁定（新手星系、万象星域永远不变） */
  isLocked(systemId: number): boolean {
    const s = this.map.systems[systemId];
    return !!s && isControlLocked(s, this.map.regions[s.regionId]?.zone ?? 'deepWild');
  }
  capitalPlanetOf(systemId: number): number {
    return this.map.systems[systemId].capitalPlanetId;
  }
  capitalSystemOf(regionId: number): number {
    return this.map.regions[regionId].capitalSystemId;
  }

  // ———————————————— 同步查询（缓存） ————————————————

  /** 星球控制者（null = 无主） */
  planetController(planetId: number): PolityKey | null {
    const c = this.planets.get(planetId);
    return c ? c.controller : this.originOfPlanet(planetId);
  }
  /** 星系控制者 = 首府星球的控制者 */
  systemController(systemId: number): PolityKey | null {
    const s = this.map.systems[systemId];
    return s ? this.planetController(s.capitalPlanetId) : null;
  }
  /** 星域控制者 = 首府星系的控制者 */
  regionController(regionId: number): PolityKey | null {
    const r = this.map.regions[regionId];
    return r ? this.systemController(r.capitalSystemId) : null;
  }
  controllerOf(level: ControlLevel, targetId: number): PolityKey | null {
    return level === 'planet' ? this.planetController(targetId) : level === 'system' ? this.systemController(targetId) : this.regionController(targetId);
  }
  /** 星系控制者是 NPC 势力时返回它，否则 null（玩家势力、无主） */
  npcControllerOfSystem(systemId: number): FactionKey | null {
    const c = this.systemController(systemId);
    return isNpcFactionKey(c) ? c : null;
  }

  /** 星球 / 星系 / 星域的控制信息（since = 取得控制的时刻；星系、星域取首府的） */
  info(level: ControlLevel, targetId: number): ControlInfo {
    const pid =
      level === 'planet' ? targetId : level === 'system' ? this.map.systems[targetId]?.capitalPlanetId : this.map.systems[this.map.regions[targetId]?.capitalSystemId]?.capitalPlanetId;
    const c = pid != null ? this.planets.get(pid) : undefined;
    const origin = level === 'planet' ? this.originOfPlanet(targetId) : level === 'system' ? this.originOfSystem(targetId) : this.originOfRegion(targetId);
    return { level, targetId, controller: this.controllerOf(level, targetId), since: c?.since ?? 0, origin };
  }

  /** 某势力控制的星球（编号升序） */
  planetsOf(controller: PolityKey): number[] {
    const out: number[] = [];
    for (const p of Object.values(this.map.planets)) if (this.planetController(p.id) === controller) out.push(p.id);
    return out.sort((a, b) => a - b);
  }
  /** 某势力控制的星系（首府星球在它手里） */
  systemsOf(controller: PolityKey): number[] {
    return Object.values(this.map.systems)
      .filter((s) => this.planetController(s.capitalPlanetId) === controller)
      .map((s) => s.id)
      .sort((a, b) => a - b);
  }
  /** 某势力控制的星域 */
  regionsOf(controller: PolityKey): number[] {
    return Object.values(this.map.regions)
      .filter((r) => this.systemController(r.capitalSystemId) === controller)
      .map((r) => r.id)
      .sort((a, b) => a - b);
  }

  /** 星系当前生效的安全值（5.6；收复保持期内为收复前的值） */
  securityOf(systemId: number, now: number = this.game.now()): number {
    const s = this.map.systems[systemId];
    if (!s) return 0;
    return effectiveSecurity(systemSecurityBase(this.map, systemId), this.systemController(systemId), this.recoveries.get(systemId) ?? null, now);
  }
  /** 安全等级视图（当前值、档位、原值、恢复时刻） */
  securityInfo(systemId: number, now: number = this.game.now()): SystemSecurityView {
    const base = systemSecurityBase(this.map, systemId);
    const security = this.securityOf(systemId, now);
    const rec = this.recoveries.get(systemId);
    const holding = !!rec && now < rec.restoreAt && security < base.security;
    return { systemId, security, band: securityBandOf(security), base: base.security, restoreAt: holding ? rec!.restoreAt : null };
  }

  // ———————————————— 读库查询（事务内） ————————————————

  /** 星球控制信息（读库；lock = 给星球状态行加锁） */
  async planetQ(q: Queryable, planetId: number, lock = false): Promise<ControlInfo | null> {
    const r = await C.planetControl(q, planetId, lock);
    return r ? { level: 'planet', targetId: planetId, controller: r.controller_key, since: r.controlled_at ?? 0, origin: r.faction_key } : null;
  }
  /** 星系控制信息（读首府星球的行） */
  async systemQ(q: Queryable, systemId: number, lock = false): Promise<ControlInfo | null> {
    const s = this.map.systems[systemId];
    if (!s) return null;
    const p = await this.planetQ(q, s.capitalPlanetId, lock);
    return p ? { ...p, level: 'system', targetId: systemId, origin: s.faction } : null;
  }
  /** 星域控制信息（读首府星系首府星球的行） */
  async regionQ(q: Queryable, regionId: number, lock = false): Promise<ControlInfo | null> {
    const r = this.map.regions[regionId];
    if (!r) return null;
    const s = await this.systemQ(q, r.capitalSystemId, lock);
    return s ? { ...s, level: 'region', targetId: regionId } : null;
  }
  /** 某势力控制的星球编号（读库，升序） */
  async planetsOfQ(q: Queryable, controller: PolityKey): Promise<number[]> {
    return (await C.planetsControlledBy(q, controller)).map((r) => r.planet_id);
  }
  /** 星系安全值（读库；事务内和本事务的易主一致） */
  async securityQ(q: Queryable, systemId: number, now: number = this.game.now()): Promise<number> {
    const s = await this.systemQ(q, systemId);
    if (!s) return 0;
    return effectiveSecurity(systemSecurityBase(this.map, systemId), s.controller, await C.recoveryOf(q, systemId), now);
  }

  // ———————————————— 写 ————————————————

  /**
   * 改一颗星球的控制者（在调用方事务里；加行锁；控制者没变返回 events 为空的结果，什么都不写）。
   * 首府星球连带星系（和星域）控制权：结果里带对应的 controlChanged，并按 5.6 设置或清除该星系的收复保持。
   * 提交后把结果交给 publish。新手星系、万象星域的星球、星图里没有的星球、还没有星球状态行时抛错。
   */
  async setPlanetController(q: Queryable, planetId: number, to: PolityKey | null, reason: ControlChangeReason, at: number = this.game.now()): Promise<ControlUpdate> {
    const p = this.map.planets[planetId];
    if (!p) throw new Error(`星球 ${planetId} 不存在`);
    if (to != null && !isNpcFactionKey(to) && !isPlayerFactionKey(to)) throw new Error(`不是势力键：${String(to)}`);
    const sys = this.map.systems[p.systemId];
    if (this.isLocked(sys.id)) throw new Error(`星系 ${sys.name} 的控制权锁定（新手星系、万象星域）`);
    const row = await C.planetControl(q, planetId, true);
    if (!row) throw new Error(`星球 ${planetId} 还没有星球状态（开服补生成未完成）`);
    const from = row.controller_key;
    const u: ControlUpdate = { planetId, systemId: sys.id, regionId: sys.regionId, from, to, reason, at, events: [] };
    if (from === to) return u;
    u.events.push({ level: 'planet', targetId: planetId, from, to, reason, at });
    if (sys.capitalPlanetId === planetId) {
      u.events.push({ level: 'system', targetId: sys.id, from, to, reason, at });
      if (this.map.regions[sys.regionId]?.capitalSystemId === sys.id) u.events.push({ level: 'region', targetId: sys.regionId, from, to, reason, at });
      const base = systemSecurityBase(this.map, sys.id);
      const old = await C.recoveryOf(q, sys.id);
      const rec = recoveryOnChange(base, from, to, effectiveSecurity(base, from, old, at), at);
      if (rec) await C.upsertRecovery(q, sys.id, rec);
      else if (old) await C.deleteRecovery(q, sys.id);
      u.recovery = rec;
    }
    await C.setPlanetController(q, planetId, to, at);
    return u;
  }

  /** 批量改控制者（和约割让、招安、瓦解等；按给定顺序逐颗处理） */
  async setPlanetsController(q: Queryable, planetIds: number[], to: PolityKey | null, reason: ControlChangeReason, at: number = this.game.now()): Promise<ControlUpdate[]> {
    const out: ControlUpdate[] = [];
    for (const pid of planetIds) out.push(await this.setPlanetController(q, pid, to, reason, at));
    return out;
  }

  /** 提交后：更新缓存、发 controlChanged（星球、星系、星域）、给全部在线玩家推 TerritoryUpdate（changed: fiefs，带受影响的星球） */
  publish(updates: ControlUpdate | ControlUpdate[]): void {
    const list = (Array.isArray(updates) ? updates : [updates]).filter((u) => u.events.length);
    if (!list.length) return;
    const pids = new Set<number>();
    for (const u of list) {
      this.planets.set(u.planetId, { controller: u.to, since: u.at });
      if (u.recovery !== undefined) {
        if (u.recovery) this.recoveries.set(u.systemId, u.recovery);
        else this.recoveries.delete(u.systemId);
      }
      pids.add(u.planetId);
      for (const e of u.events) {
        if (e.level === 'system') this.map.systems[e.targetId].planetIds.forEach((x) => pids.add(x));
        if (e.level === 'region') for (const sid of this.map.regions[e.targetId].systemIds) this.map.systems[sid].planetIds.forEach((x) => pids.add(x));
      }
    }
    this.pushAll({ changed: ['fiefs'], planetIds: [...pids].sort((a, b) => a - b) });
    for (const u of list) for (const e of u.events) void this.game.events.emit('controlChanged', e);
  }

  /** 到期的收复保持：删行、清缓存、推送刷新（自己开事务）。返回恢复了原安全值的星系 */
  async restoreDue(now: number = this.game.now()): Promise<number[]> {
    const sids = await this.game.db.tx((q) => C.deleteDueRecoveries(q, now));
    for (const [sid, rec] of [...this.recoveries]) if (rec.restoreAt <= now) this.recoveries.delete(sid);
    if (sids.length) {
      const pids = sids.flatMap((sid) => this.map.systems[sid]?.planetIds ?? []);
      this.pushAll({ changed: ['fiefs'], planetIds: pids.sort((a, b) => a - b) });
    }
    return sids;
  }

  private pushAll(payload: TerritoryUpdatePayload): void {
    for (const charId of [...this.game.sessions.keys()]) this.game.sendTo(charId, MsgType.TerritoryUpdate, payload);
  }
}

const services = new WeakMap<GameServer, ControlService>();

/**
 * 取领土控制层（没有登记过就现建一个，只能做同步查询和读库；开服补写由领地模块登记的 onBoot 完成）。
 * 给任务 5～11：判断“这里归谁”一律用它，不要再读 map.systems[].faction（那是开服归属 / 原势力）。
 */
export function controlOf(game: GameServer): ControlService {
  let s = services.get(game);
  if (!s) {
    s = new ControlService(game);
    services.set(game, s);
  }
  return s;
}

/** 领地模块登记时调用：接上开服补生成、开服补写（onBoot）、恢复扫描 */
export function registerControl(game: GameServer, waitWorldInit: () => Promise<void>): ControlService {
  const s = controlOf(game);
  s.waitWorldInit = waitWorldInit;
  game.onBoot('territoryControlInit', () => s.ensureInitialized());
  game.scheduler.every('controlSecurityRestore', SECURITY_RESTORE_SCAN_MS, async (at) => {
    if (!s.initialized) return;
    await s.restoreDue(at);
  });
  return s;
}
