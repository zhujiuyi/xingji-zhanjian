import type { FactionKey } from '@xj/shared/config/types';
import { strengthOf } from '@xj/shared/formulas/military';
import { etaOf, hopMsOf, neighborsOf, strategicDistances, strategicRoute, STRATEGIC_TICK_MS, wanxiangSystems } from '@xj/shared/formulas/strategic';
import type {
  BattleMode,
  RoutePreviewResult,
  StrategicFleetView,
  StrategicOrder,
  StrategicOrderKind,
  StrategicUpdatePayload,
} from '@xj/shared/military/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import { AssetError, bail } from '../asset/assetService';
import type { StrategicMarch } from '../capital/march';
import { Effects } from '../contract/common';
import type { Queryable } from '../db/db';
import { factionOf } from '../faction/index';
import { npcFleetFaction } from '../faction/standingCombat';
import type { GameServer } from '../game';
import type { M3Events } from '../services';
import { loadLastSeen, saveLastSeen } from './intelRepo';
import { recordRookieActivity } from '../missions/rookieRoutes';
import {
  allFleets,
  fleetById,
  fleetsArriving,
  fleetsInSystem,
  fleetsWithStandingOrders,
  squadronsOf,
  updateFleet,
  updateSquadron,
  type FleetPatch,
  type FleetRow,
  type SquadronRow,
} from '../military/fleetRepo';
import type { FleetService } from '../military/fleetService';
import { controlOf } from '../territory/control';
import { territoryOf } from '../territory';
import { NPC_FLEET_OWNER_BASE } from '@xj/shared/military/types';
import { StrategicPolity } from './polity';

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
/** NPC 势力军队的舰队所有者（编码 −(10 亿 + 势力代码)） */
const isNpcArmyOwner = (ownerId: number): boolean => ownerId <= -NPC_FLEET_OWNER_BASE;
const KINDS: StrategicOrderKind[] = ['move', 'attack', 'siege', 'garrison', 'patrol', 'escort', 'follow', 'retreat', 'scout'];
/** 到达后作为“常驻指令”留在队首的指令（队列里只剩它时）。 */
const STANDING: StrategicOrderKind[] = ['garrison', 'patrol', 'follow', 'escort', 'scout', 'siege'];
const ORDER_NAME: Record<StrategicOrderKind, string> = { move: '移动', attack: '进攻', siege: '围攻', garrison: '驻守', patrol: '巡逻', escort: '护航', follow: '跟随', retreat: '撤退', scout: '侦察' };
/** 推进时一支舰队最多连续补算的跳数（停机很久后开服的追赶上限）。 */
const MAX_CATCHUP_HOPS = 200;

/** 其他模块挂进来的扩展点（任务 6、8 设置）。 */
export interface StrategicHooks {
  /** 能否对这支舰队下这类指令（默认只有所有者；任务 8 加授权） */
  canCommand(charId: number, f: FleetRow, kind?: StrategicOrderKind, q?: Queryable): Promise<boolean>;
  /** 被授权人下了指令（任务 8：记日志、通知授权人） */
  delegated(by: number, owner: number, fleetId: number, action: string): Promise<void>;
  /** 共享视野、显示为友方的角色（任务 8：授权双方） */
  friendsOf(charId: number): Promise<number[]>;
  seesFleet?(charId: number, fleet: FleetRow): boolean;
  authorizedOrder?(q: Queryable, by: number, fleet: FleetRow, order: StrategicOrder): Promise<number | null>;
  /** 正在进行的战斗（任务 6） */
  battles(): { battleId: number; systemId: number; mode: BattleMode }[];
  /** 在途商船队的所属势力。 */
  convoyFactions?(q: Queryable, fleetIds: number[]): Promise<Map<number, FactionKey>>;
  capital?: StrategicMarch;
  /** 监听站视野（M5 任务 13）：本军团运行中的监听站覆盖的星系和规模误差（±20% 记 0.2） */
  listening(charId: number): Promise<{ systemIds: number[]; sizeError: number }>;
  /** M6 任务 7：校验围攻指令（星球存在、可以攻打），返回补全了 planetId、systemId 的指令；没有挂接时围攻仍是“后续版本” */
  checkSiege?(q: Queryable, charId: number, o: StrategicOrder): Promise<StrategicOrder>;
  /** M6 任务 7：对某支舰队下围攻指令时（同一事务）：从出发地空间站机库扣随军占领装置，返回该舰队的指令 */
  prepareSiege?(q: Queryable, charId: number, f: FleetRow, o: StrategicOrder): Promise<StrategicOrder>;
}

/** 监听站视野里的规模估计：按舰队和小时固定的 ±sizeError 偏差（同一小时内不跳动） */
export function estimateSize(value: number, fleetId: number, now: number, sizeError: number): number {
  if (value <= 0 || sizeError <= 0) return value;
  let h = (Math.imul(fleetId ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(Math.floor(now / 3_600_000), 0xc2b2ae35)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b) >>> 0;
  const e = ((h % 2001) / 1000 - 1) * sizeError;
  return Math.max(1, Math.round(value * (1 + e)));
}

/**
 * 战略层（M3 任务 5，《舰队指挥与战略层设计》第 4 章、8.2，《宇宙结构与社交设计》4.4）：
 * 舰队不逐帧模拟，按跳数推进，每跳 60 s × 最慢舰船系数；每 10 s 处理一次到达。寻路绕开万象星域。
 * 指令队列：队首是当前指令；到达目标后，移动、进攻、撤退出队，驻守、巡逻、跟随、护航、侦察在队列只剩它时作为常驻指令留下。
 */
export class StrategicService {
  hooks: StrategicHooks;
  /** 外交身份缓存（M6 任务 11：交战即敌对、同势力 / 结盟 / 附庸共享视野） */
  readonly polity: StrategicPolity;
  /** 观察者 → 舰队 → 最后看到的状态（视野外显示“最后已知位置 + 时间”） */
  private readonly lastSeen = new Map<number, Map<number, StrategicFleetView>>();
  private readonly writtenIntel = new Map<number, Map<number, number>>();
  private readonly lastSent = new Map<number, string>();

  constructor(
    private readonly game: GameServer,
    private readonly fleets: FleetService,
  ) {
    this.polity = new StrategicPolity(game);
    this.hooks = {
      canCommand: async (charId, f) => f.owner_id === charId,
      delegated: async () => {},
      friendsOf: async () => [],
      battles: () => [],
      listening: async () => ({ systemIds: [], sizeError: 0 }),
    };
  }

  /** 舰队每跳用时（按中队里最慢的舰级）。 */
  hopMs(squads: SquadronRow[]): number {
    return hopMsOf(squads.filter((s) => s.count > 0).map((s) => this.game.pack.ships[s.type_key]?.class ?? 'frigate'));
  }

  private async op<T>(charId: number, fn: (q: Queryable, fx: Effects, now: number) => Promise<T>): Promise<Fail | T> {
    const fx = new Effects();
    try {
      const r = await this.game.assets.queue.run(charId, () => this.game.db.tx((q) => fn(q, fx, this.game.now())));
      fx.flush(this.game);
      return r;
    } catch (e) {
      if (e instanceof AssetError) return e.fail;
      throw e;
    }
  }

  private async commandable(q: Queryable, charId: number, fleetId: unknown, kind?: StrategicOrderKind): Promise<FleetRow> {
    if (!isInt(fleetId)) bail('INVALID_INPUT', { field: 'fleetIds' });
    const f = await fleetById(q, fleetId as number, true);
    if (!f || !(await this.hooks.canCommand(charId, f, kind, q))) bail('NO_PERMISSION', { field: 'fleetIds' });
    if (this.game.universe.raidLayouts.has(f!.system_id)) bail('COMBAT_TIMER');
    return f!;
  }

  /** 校验一条指令（目标存在、不进万象星域、高安不能进攻玩家舰队、围攻在 M6）。 */
  private async checkOrder(q: Queryable, charId: number, o: StrategicOrder): Promise<StrategicOrder> {
    if (!o || !KINDS.includes(o.kind)) bail('INVALID_INPUT', { field: 'order' });
    if (o.kind === 'siege' && !this.hooks.checkSiege) bail('INVALID_INPUT', { reason: 'notYet' });
    const map = this.game.map;
    const wx = wanxiangSystems(map);
    const sys = (id: unknown) => {
      if (!isInt(id) || !map.systems[id]) bail('INVALID_INPUT', { field: 'systemId' });
      if (wx.has(id as number)) bail('INVALID_INPUT', { reason: 'wanxiangNoArmies' });
    };
    const out: StrategicOrder = { kind: o.kind, route: o.route === 'safest' ? 'safest' : 'fastest' };
    if (o.arriveAt != null) {
      if (!isInt(o.arriveAt)) bail('INVALID_INPUT', { field: 'arriveAt' });
      out.arriveAt = o.arriveAt;
    }
    switch (o.kind) {
      case 'move':
      case 'scout':
        sys(o.systemId);
        out.systemId = o.systemId;
        break;
      case 'garrison':
        sys(o.systemId);
        out.systemId = o.systemId;
        if (o.stationId != null) {
          if (!isInt(o.stationId) || map.stations[o.stationId]?.systemId !== o.systemId) bail('INVALID_INPUT', { field: 'stationId' });
          out.stationId = o.stationId;
        }
        break;
      case 'attack':
        if (o.targetFleetId != null) {
          if (!isInt(o.targetFleetId)) bail('INVALID_INPUT', { field: 'targetFleetId' });
          const t = await fleetById(q, o.targetFleetId);
          if (!t || t.owner_id === charId || !map.systems[t.system_id]) bail('INVALID_INPUT', { field: 'targetFleetId' });
          if (map.systems[t!.system_id].band === 'high') bail('ILLEGAL_TARGET', { reason: 'highsec' });
          out.targetFleetId = t!.id;
          out.systemId = t!.system_id;
        } else {
          sys(o.systemId);
          out.systemId = o.systemId;
        }
        break;
      case 'patrol':
        if (!Array.isArray(o.systemIds) || o.systemIds.length < 2 || o.systemIds.length > 10) bail('INVALID_INPUT', { field: 'systemIds' });
        for (const id of o.systemIds!) sys(id);
        out.systemIds = [...o.systemIds!];
        break;
      case 'follow':
      case 'escort': {
        if (o.kind === 'escort' && o.targetFleetId != null) {
          if (!isInt(o.targetFleetId)) return bail('INVALID_INPUT', { field: 'targetFleetId' });
          const target = await fleetById(q, o.targetFleetId);
          const convoy = target && (await this.hooks.convoyFactions?.(q, [target.id]))?.get(target.id);
          if (!target || !convoy || this.polity.atWar(charId, target.owner_id, target.system_id)) return bail('ILLEGAL_TARGET');
          const seen = this.lastSeen.get(charId)?.get(target.id);
          const there = this.game.sessions.get(charId)?.systemId === target.system_id;
          const known = seen?.systemId === target.system_id && this.game.now() - (seen.lastSeenAt ?? 0) <= 2 * STRATEGIC_TICK_MS;
          if (!there && !known) return bail('ILLEGAL_TARGET');
          sys(target.system_id);
          out.targetFleetId = target.id;
          out.systemId = target.system_id;
          break;
        }
        const target = o.targetCharId ?? charId;
        if (!isInt(target)) bail('INVALID_INPUT', { field: 'targetCharId' });
        const [c] = await q.query<{ id: number }>(`select id from character where id = $1`, [target]);
        if (!c) bail('INVALID_INPUT', { field: 'targetCharId' });
        out.targetCharId = target;
        break;
      }
      case 'retreat':
        break;
      case 'siege':
        Object.assign(out, await this.hooks.checkSiege!(q, charId, o));
        sys(out.systemId);
        break;
    }
    return out;
  }

  /** 下令：append 为假时替换整个队列并立即执行；为真时排到队尾（舰队空闲时立即执行）。交战中只接受撤退（由战斗模块执行）。 */
  async setOrders(charId: number, p: { fleetIds: number[]; order: StrategicOrder; append?: boolean }, issuer?: number): Promise<Fail | null> {
    if (!Array.isArray(p?.fleetIds) || p.fleetIds.length === 0 || p.fleetIds.length > 50) return { code: 'INVALID_INPUT', params: { field: 'fleetIds' } };
    return this.op(charId, async (q, fx, now) => {
      await this.setOrdersIn(q, fx, now, charId, p, issuer);
      return null;
    });
  }

  /** 服务端已在建舰的事务中时，可同时保存整支舰队的行军命令。 */
  async setOrdersIn(q: Queryable, fx: Effects, now: number, charId: number, p: { fleetIds: number[]; order: StrategicOrder; append?: boolean }, issuer?: number): Promise<void> {
    const order = { ...await this.checkOrder(q, charId, p.order), issuedBy: issuer };
    for (const id of p.fleetIds) {
      const f = await this.commandable(q, charId, id, order.kind);
      const grantor = this.hooks.authorizedOrder ? await this.hooks.authorizedOrder(q, charId, f, order)
        : (f.owner_id > 0 && f.owner_id !== charId ? f.owner_id : null);
      if (grantor != null) fx.after(() => void this.hooks.delegated(charId, grantor, f.id, `下达${ORDER_NAME[order.kind]}指令`));
      // 授权的进攻指令只能打授权人的交战对象（M6 工程决定 13；无主星系的 PvE 不限）
      if (order.kind === 'attack' && grantor != null && this.polity.enabled) await this.checkDelegatedAttack(q, f, order);
      if (order.kind === 'attack' && order.targetFleetId === f.id) bail('INVALID_INPUT', { field: 'targetFleetId' });
      const own = order.kind === 'siege' && this.hooks.prepareSiege ? await this.hooks.prepareSiege(q, grantor ?? charId, f, order) : order;
      const orders = p.append ? [...f.orders, own] : [own];
      if (!p.append) this.forgetAttack(f.id);
      if (f.status === 'combat') {
        await updateFleet(q, f.id, { orders }, now);
      } else if (f.status === 'marching' && p.append) {
        await updateFleet(q, f.id, { orders }, now);
      } else {
        // 行军中改令：先走完当前这一跳，到达后按新指令走；没在行军时立即出发
        const rendezvous = f.status === 'marching' ? await this.hooks.capital?.redirect(q, f, now) : null;
        const patch = rendezvous ?? await this.plan(q, { ...f, orders }, now, f.status === 'marching', true);
        await updateFleet(q, f.id, { ...patch, orders: patch.orders ?? orders }, now);
      }
      fx.push(f.owner_id, 'military');
      fx.after(() => void this.game.events.emit('fleetChanged', { ownerId: f.owner_id, fleetId: f.id }));
      if (order.kind === 'attack') fx.after(() => void this.emitEncounterIfHere(f.id));
      if (order.kind === 'patrol' && charId > 0
        && await recordRookieActivity(this.game, q, charId, 'patrol', f.id)) fx.push(charId, 'missions', 'inventory');
    }
  }

  /** 清空指令队列（行军中的舰队到达下一个星系后停下驻守）。 */
  async cancel(charId: number, fleetIds: number[]): Promise<Fail | null> {
    if (!Array.isArray(fleetIds) || fleetIds.length === 0) return { code: 'INVALID_INPUT', params: { field: 'fleetIds' } };
    return this.op(charId, async (q, fx, now) => {
      for (const id of fleetIds) {
        const f = await this.commandable(q, charId, id);
        const rendezvous = f.status === 'marching' ? await this.hooks.capital?.redirect(q, f, now) : null;
        await updateFleet(q, f.id, { ...rendezvous, orders: [] }, now);
        fx.push(f.owner_id, 'military');
        fx.after(() => void this.game.events.emit('fleetChanged', { ownerId: f.owner_id, fleetId: f.id }));
      }
      return null;
    });
  }

  /** 下令前预览：路线、跳数、每跳用时、到达时间。 */
  async preview(charId: number, fleetId: number, order: StrategicOrder): Promise<Fail | RoutePreviewResult> {
    try {
      const q = this.game.db;
      const o = await this.checkOrder(q, charId, order);
      const f = await this.commandable(q, charId, fleetId, o.kind);
      const target = await this.targetOf(q, f, o);
      if (target == null) bail('INVALID_INPUT', { reason: 'noRoute' });
      const now = this.game.now();
      const start = f.status === 'marching' && f.next_arrive_at != null ? f.next_arrive_at : now;
      const route = await this.hooks.capital?.route(q, f, this.fromOf(f), target!.systemId, o, start);
      if (route?.kind === 'blocked') bail('INVALID_INPUT', { reason: 'jumpRouteUnavailable' });
      if (route?.kind === 'march') {
        const legs = route.view.gates.length ? route.view.gates : route.view.capitals;
        const path = [this.fromOf(f), ...legs.map(l => l.to)];
        if (f.status === 'marching') path.unshift(f.system_id);
        return { path, hops: path.length - 1, hopMs: legs[0].arriveAt - legs[0].departAt, eta: route.view.eta, march: route.view };
      }
      const path = strategicRoute(this.game.map, this.fromOf(f), target!.systemId, o.route);
      if (!path) bail('INVALID_INPUT', { reason: 'noRoute' });
      const hopMs = this.hopMs(await squadronsOf(q, [f.id]));
      const extra = f.status === 'marching' ? 1 : 0;
      const hops = path!.length - 1;
      return { path: f.status === 'marching' ? [f.system_id, ...path!] : path!, hops: hops + extra, hopMs, eta: etaOf(start, hops, hopMs, o.arriveAt).finalArrive };
    } catch (e) {
      if (e instanceof AssetError) return e.fail;
      throw e;
    }
  }

  /** 舰队的出发点：行军中为下一跳星系。 */
  private fromOf(f: FleetRow): number {
    return f.status === 'marching' && f.next_system_id != null ? f.next_system_id : f.system_id;
  }

  /** 指令的目标星系（和空间站）；跟随的对象不在线或在万象星域时返回 null（原地等待）。 */
  private async targetOf(q: Queryable, f: FleetRow, o: StrategicOrder): Promise<{ systemId: number; stationId?: number } | null> {
    switch (o.kind) {
      case 'attack':
        if (o.targetFleetId != null) {
          const t = await fleetById(q, o.targetFleetId);
          return t ? { systemId: t.status === 'marching' && t.next_system_id != null ? t.next_system_id : t.system_id } : null;
        }
        return { systemId: o.systemId! };
      case 'patrol':
        return { systemId: o.systemIds![0] };
      case 'follow':
      case 'escort': {
        if (o.kind === 'escort' && o.targetFleetId != null) {
          const convoy = await fleetById(q, o.targetFleetId);
          if (!convoy || this.polity.atWar(f.owner_id, convoy.owner_id, convoy.system_id)) return null;
          return { systemId: convoy.system_id };
        }
        const s = this.game.sessions.get(o.targetCharId!);
        if (!s || !s.systemId || wanxiangSystems(this.game.map).has(s.systemId)) return null;
        return { systemId: s.systemId };
      }
      case 'retreat':
        return o.stationId != null ? { systemId: this.game.map.stations[o.stationId].systemId, stationId: o.stationId } : this.nearestHaven(q, f);
      default:
        return { systemId: o.systemId!, stationId: o.stationId };
    }
  }

  /**
   * 撤退目标：最近的、在所有者效忠势力控制的星系里的有船坞空间站（M6 任务 11 按领土控制层；没有外交模块时按出身势力的空间站）；
   * 没有就取最近的任意有船坞空间站。
   */
  private async nearestHaven(q: Queryable, f: FleetRow): Promise<{ systemId: number; stationId: number } | null> {
    const [c] = await q.query<{ origin_faction: string }>(`select origin_faction from character where id = $1`, [f.owner_id]);
    let home: (st: { ownerFaction?: string | null; systemId: number }) => boolean = (st) => st.ownerFaction === c?.origin_faction;
    if (this.polity.enabled) {
      await this.polity.ensure([f.owner_id], q);
      const mine = this.polity.partiesOf(f.owner_id).find((p) => !p.startsWith('corp:')) ?? c?.origin_faction ?? null;
      const ctl = controlOf(this.game);
      home = (st) => mine != null && ctl.systemController(st.systemId) === mine;
    }
    const d = strategicDistances(this.game.map, this.fromOf(f));
    let best: { systemId: number; stationId: number; score: number } | null = null;
    for (const st of Object.values(this.game.map.stations)) {
      const hops = d.get(st.systemId);
      if (hops == null || !this.fleets.hasShipyard(st.id)) continue;
      const score = hops + (home(st) ? 0 : 1000);
      if (!best || score < best.score || (score === best.score && st.id < best.stationId)) best = { systemId: st.systemId, stationId: st.id, score };
    }
    return best;
  }

  /**
   * 按队首指令安排行军：已在目标就完成（出队或作为常驻指令留下）并看下一条；否则出发走第一跳。
   * keepHop 为真时（行军中改令）不打断当前这一跳，只换掉后面的计划。返回要写回的字段。
   */
  private async plan(q: Queryable, f: FleetRow, now: number, keepHop = false, requireRoute = false): Promise<FleetPatch> {
    let orders = [...f.orders];
    const here = keepHop && f.next_system_id != null ? f.next_system_id : f.system_id;
    for (let guard = 0; guard < 20 && orders.length; guard++) {
      const o = orders[0];
      const target = await this.targetOf(q, f, o);
      if (!target) {
        // 跟随对象不在线：原地等待，保留指令
        return keepHop ? { orders } : { orders, status: f.station_id != null ? 'docked' : 'garrison', next_system_id: null, next_arrive_at: null };
      }
      if (target.systemId === here) {
        if (o.kind === 'patrol') {
          // 巡逻：转到下一个点
          const ids = o.systemIds!;
          orders[0] = { ...o, systemIds: [...ids.slice(1), ids[0]] };
          continue;
        }
        if (keepHop) return { orders };
        this.noteAttack(f, o);
        const done = await this.complete(q, f, o, target, now);
        // 围攻（M6）留在队首直到攻占模块把它移走（攻下、无法攻打或改令）
        if (STANDING.includes(o.kind) && (orders.length === 1 || o.kind === 'siege')) return { ...done, orders };
        orders = orders.slice(1);
        if (!orders.length) return { ...done, orders };
        Object.assign(f, done);
        continue;
      }
      if (keepHop) return { orders };
      if (o.kind === 'retreat' && o.stationId == null && target.stationId != null) orders[0] = { ...o, stationId: target.stationId };
      const capital = this.hooks.capital;
      const route = await capital?.route(q, f, here, target.systemId, o, now);
      if (route?.kind === 'march') return { orders, ...await capital!.start(q, f, route, now) };
      if (route?.kind === 'blocked') {
        if (requireRoute) bail('INVALID_INPUT', { reason: 'jumpRouteUnavailable' });
        return { orders, status: f.station_id != null ? 'docked' : 'garrison', next_system_id: null, next_arrive_at: null };
      }
      const path = strategicRoute(this.game.map, here, target.systemId, o.route);
      if (!path || path.length < 2) {
        orders = orders.slice(1);
        continue;
      }
      const hopMs = this.hopMs(await squadronsOf(q, [f.id]));
      const { firstArrive } = etaOf(now, path.length - 1, hopMs, o.arriveAt);
      return { orders, status: 'marching', station_id: null, next_system_id: path[1], next_arrive_at: firstArrive };
    }
    return { orders, status: f.station_id != null ? 'docked' : 'garrison', next_system_id: null, next_arrive_at: null };
  }

  /** 到达指令目标：撤退在空间站停靠并修好（工程决定 14）；驻守可以驻在空间站；其余在星系里驻守。 */
  private async complete(q: Queryable, f: FleetRow, o: StrategicOrder, target: { systemId: number; stationId?: number }, now: number): Promise<FleetPatch> {
    if (o.kind === 'retreat' && target.stationId != null) {
      for (const s of await squadronsOf(q, [f.id])) if (Object.keys(s.hp_pool).length) await updateSquadron(q, s.id, { hpPool: {} }, now);
      return { status: 'docked', station_id: target.stationId, next_system_id: null, next_arrive_at: null };
    }
    if (o.kind === 'garrison') return { status: 'garrison', station_id: o.stationId ?? null, next_system_id: null, next_arrive_at: null };
    return { status: 'garrison', station_id: null, next_system_id: null, next_arrive_at: null };
  }

  /**
   * 推进一轮（每 10 s）：处理到达（可以连续补算多跳，停机后开服追赶）、常驻指令（跟随对象换了星系就动身）；
   * 每次到达发 fleetArrived，到达进攻目标发 encounter。返回本轮到达的跳数。
   */
  async advance(): Promise<number> {
    const capital = this.hooks.capital;
    return capital ? capital.withTickCache(() => this.advanceRound()) : this.advanceRound();
  }

  private async advanceRound(): Promise<number> {
    const now = this.game.now();
    let hops = 0;
    const punitiveArrivals = new Map<string, M3Events['fleetArrived'][]>();
    await this.hooks.capital?.advanceDue(now);
    if (this.polity.enabled) await this.polity.refresh(await allFleets(this.game.db));
    const arriving = await fleetsArriving(this.game.db, now);
    const byOwner = new Map<number, FleetRow[]>();
    for (const f0 of arriving) {
      const group = byOwner.get(f0.owner_id);
      if (group) group.push(f0);
      else byOwner.set(f0.owner_id, [f0]);
    }
    for (const [ownerId, group] of byOwner) {
      const done = await this.op(ownerId, async (q, fx) => {
        const list: { f0: FleetRow; arrivals: number[] }[] = [];
        for (const f0 of group) {
          const arrivals: number[] = [];
          let f = await fleetById(q, f0.id, true);
          for (let i = 0; f && f.status === 'marching' && f.next_arrive_at != null && f.next_arrive_at <= now && i < MAX_CATCHUP_HOPS; i++) {
            if (await this.hooks.capital?.pending(q, f.id)) break;
            const at = f.next_arrive_at;
            const arrived: FleetRow = { ...f, system_id: f.next_system_id!, next_system_id: null, next_arrive_at: null };
            arrivals.push(arrived.system_id);
            const patch = await this.plan(q, arrived, at);
            await updateFleet(q, f.id, { system_id: arrived.system_id, next_system_id: null, next_arrive_at: null, ...patch }, now);
            f = await fleetById(q, f.id, true);
          }
          list.push({ f0, arrivals });
        }
        fx.push(ownerId, 'military');
        return list;
      });
      if (!Array.isArray(done)) continue;
      for (const { f0, arrivals } of done) {
        hops += arrivals.length;
        let fromSystemId = f0.system_id;
        const order = f0.orders[0];
        let batchEncounter = false;
        for (const systemId of arrivals) {
          const arrival = { fleetId: f0.id, systemId, fromSystemId };
          if (f0.punitive_wave != null && (order?.kind === 'attack' || order?.kind === 'siege') && order.systemId === systemId) {
            const key = `${f0.owner_id}:${f0.punitive_wave}:${systemId}:${order.arriveAt}`;
            const batch = punitiveArrivals.get(key) ?? [];
            batch.push(arrival);
            punitiveArrivals.set(key, batch);
            batchEncounter = true;
          } else {
            await this.game.events.emit('fleetArrived', arrival);
          }
          fromSystemId = systemId;
        }
        if (arrivals.length) {
          await this.game.events.emit('fleetChanged', { ownerId: f0.owner_id, fleetId: f0.id });
          if (!batchEncounter) await this.emitEncounterIfHere(f0.id);
        }
      }
    }
    for (const batch of punitiveArrivals.values()) {
      const fleetIds = batch.map((arrival) => arrival.fleetId);
      let battleHandled = false;
      for (const id of fleetIds) {
        const result = await this.emitEncounterIfHere(id, fleetIds.filter((other) => other !== id));
        if (result == null) continue;
        battleHandled = result;
        break;
      }
      for (const arrival of batch) await this.game.events.emit('fleetArrived', battleHandled ? { ...arrival, battleHandled } : arrival);
    }
    // 常驻指令：跟随对象换了星系、巡逻到点后继续
    for (const f0 of await fleetsWithStandingOrders(this.game.db)) {
      const moved = await this.op(f0.owner_id, async (q) => {
        const f = await fleetById(q, f0.id, true);
        if (!f || (f.status !== 'garrison' && f.status !== 'docked')) return false;
        const patch = await this.plan(q, f, now);
        if (patch.status !== 'marching') return false;
        await updateFleet(q, f.id, patch, now);
        return true;
      });
      if (moved === true) await this.game.events.emit('fleetChanged', { ownerId: f0.owner_id, fleetId: f0.id });
    }
    return hops;
  }

  /** 交战结束后让舰队接着执行指令队列（战斗模块调用；队首是撤退时去最近的船坞）。 */
  async resume(fleetId: number): Promise<void> {
    const f0 = await fleetById(this.game.db, fleetId);
    if (!f0) return;
    const idleStatus = f0.station_id == null ? 'garrison' : 'docked';
    const alreadyIdle = f0.status === idleStatus && !f0.orders.length && f0.next_system_id == null && f0.next_arrive_at == null;
    if (!alreadyIdle) {
      await this.op(f0.owner_id, async (q, _fx, now) => {
        const f = await fleetById(q, fleetId, true);
        if (!f || (f.status !== 'garrison' && f.status !== 'docked')) return;
        await updateFleet(q, f.id, await this.plan(q, f, now), now);
      });
    }
    await this.game.events.emit('fleetChanged', { ownerId: f0.owner_id, fleetId });
  }

  /** 舰队在进攻目标所在星系、且没在行军时，发 encounter（战斗模块决定打谁、实时还是数值结算）。 */
  private async emitEncounterIfHere(fleetId: number, fellowAttackers?: number[]): Promise<boolean | undefined> {
    const f = await fleetById(this.game.db, fleetId);
    if (!f || f.status === 'marching' || f.status === 'combat') return;
    // 进攻指令在到达时已出队（意图记在 attackTarget / attackedSystem）：本星系里有它要打的、或在打它的舰队，或它就是来进攻这个星系的
    const others = (await fleetsInSystem(this.game.db, f.system_id)).filter((x) => x.id !== f.id && x.owner_id !== f.owner_id && x.status !== 'marching');
    const targets = others.filter((x) => this.isHostile(f, x) || this.isHostile(x, f)).map((x) => x.id);
    if (targets.length || this.attackedSystem.get(f.id) === f.system_id) {
      await this.game.events.emit('encounter', { systemId: f.system_id, fleetIds: [f.id, ...targets], fellowAttackers });
      return true;
    }
    return false;
  }

  /** 进攻指令的目标（舰队编号 → 星系），出队时记下，供到达时判断要不要开战。 */
  private readonly attackedSystem = new Map<number, number>();
  /** 进攻某舰队的指令（进攻方舰队 → 目标舰队），到达后仍记着，直到交战。 */
  private readonly attackTarget = new Map<number, number>();

  /** a 对 b 有敌意：a 正在进攻 b，或 a 在进攻 b 所在的非高安星系，或双方所有者处于交战（M6 工程决定 13）。 */
  isHostile(a: FleetRow, b: FleetRow): boolean {
    if (a.owner_id === b.owner_id) return false;
    if (this.attackTarget.get(a.id) === b.id) return true;
    // NPC 势力军队（M6 任务 16）只和交战对象互为敌对：星系进攻不会把在场的 NPC 势力舰队卷进来
    if (isNpcArmyOwner(a.owner_id) || isNpcArmyOwner(b.owner_id)) {
      const npc = npcFleetFaction(a.owner_id) ?? npcFleetFaction(b.owner_id);
      const character = Math.max(a.owner_id, b.owner_id);
      if (npc && character > 0 && !controlOf(this.game).isLocked(b.system_id) && factionOf(this.game).service.isHostileStanding(character, npc)) return true;
      return this.polity.atWar(a.owner_id, b.owner_id, b.system_id);
    }
    const sysAttack = this.attackedSystem.get(a.id);
    if (sysAttack === b.system_id && this.game.map.systems[b.system_id]?.band !== 'high') return true;
    return this.polity.atWar(a.owner_id, b.owner_id, b.system_id);
  }

  /**
   * 授权进攻的目标校验：进攻舰队时，目标舰队的所有者要与授权人交战；进攻星系时，星系里其他所有者的舰队都要与授权人交战
   * （只有 PvE 目标或交战对象时才能打；星系进攻会把在场的舰队都当成目标）。
   */
  private async checkDelegatedAttack(q: Queryable, f: FleetRow, o: StrategicOrder): Promise<void> {
    const targets = o.targetFleetId != null ? [await fleetById(q, o.targetFleetId)] : (await fleetsInSystem(q, o.systemId!)).filter((x) => x.owner_id !== f.owner_id && !isNpcArmyOwner(x.owner_id));
    await this.polity.ensure([f.owner_id, ...targets.map((t) => t?.owner_id ?? 0)], q);
    for (const t of targets) if (!t || !this.polity.atWar(f.owner_id, t.owner_id, t.system_id)) bail('NO_PERMISSION', { reason: 'notAtWar' });
  }

  /** 记下进攻意图（plan 里进攻指令出队前调用）。 */
  noteAttack(f: FleetRow, o: StrategicOrder): void {
    if (o.kind !== 'attack') return;
    if (o.targetFleetId != null) this.attackTarget.set(f.id, o.targetFleetId);
    else this.attackedSystem.set(f.id, o.systemId!);
  }

  /** 交战结束（战斗模块调用）：忘掉进攻意图。 */
  forgetAttack(fleetId: number): void {
    this.attackTarget.delete(fleetId);
    this.attackedSystem.delete(fleetId);
  }

  // —— 视野与推送（8.2） ——

  private view(f: FleetRow, squads: SquadronRow[], relation: StrategicFleetView['relation'], merchantFaction?: FactionKey): StrategicFleetView {
    const mine = squads.filter((s) => s.fleet_id === f.id);
    return {
      fleetId: f.id,
      ownerId: f.owner_id,
      name: f.name,
      relation,
      systemId: f.system_id,
      nextSystemId: f.next_system_id,
      nextArriveAt: f.next_arrive_at,
      hopMs: f.status === 'marching' ? this.hopMs(mine) : null,
      status: f.status,
      ships: mine.reduce((n, s) => n + s.count, 0),
      strength: mine.reduce((n, s) => n + strengthOf(this.game.pack.ships[s.type_key]?.class ?? 'frigate') * s.count, 0),
      lastSeenAt: null,
      ...(merchantFaction ? { merchantFaction } : {}),
    };
  }

  /**
   * 某角色在战略地图上能看到的舰队（8.2）：己方和友方（授权双方，共享视野）的舰队都可见；
   * 己方 / 友方舰队所在星系、本人座舰所在星系全星系可见；有侦察常驻指令的舰队另外看到相邻 1 跳。
   * 本军团监听站覆盖的星系（所在星系及 3 跳，M5）也可见，只在那里看到的舰队规模按 ±20% 估计（estimated）。
   * 视野外见过的舰队显示最后已知位置和时间。
   */
  async visibleFor(charId: number, all?: FleetRow[], squads?: SquadronRow[], convoyFactions?: ReadonlyMap<number, FactionKey>): Promise<StrategicUpdatePayload> {
    const fleets = all ?? (await allFleets(this.game.db));
    const merchants = convoyFactions ?? await this.hooks.convoyFactions?.(this.game.db, fleets.map((f) => f.id));
    if (!all && this.polity.enabled) await this.polity.refresh(fleets);
    const sq =
      squads ??
      (await squadronsOf(
        this.game.db,
        fleets.map((f) => f.id),
      ));
    const friends = new Set([...(await this.hooks.friendsOf(charId)), ...this.polity.friendlyOwners(charId)]);
    const side = new Set([charId, ...friends]);
    const seeing = new Set<number>();
    await this.addTerritorialSight(charId, seeing);
    for (const id of side) {
      const s = this.game.sessions.get(id);
      if (s?.systemId) seeing.add(s.systemId);
    }
    for (const f of fleets) {
      if (!side.has(f.owner_id) && !this.hooks.seesFleet?.(charId, f)) continue;
      seeing.add(f.system_id);
      if (f.orders[0]?.kind === 'scout' && f.status !== 'marching') for (const n of neighborsOf(this.game.map, f.system_id)) seeing.add(n);
    }
    const listen = await this.hooks.listening(charId);
    const listened = new Set(listen.systemIds.filter((id) => !seeing.has(id)));
    const now = this.game.now();
    let memory = this.lastSeen.get(charId);
    let written = this.writtenIntel.get(charId);
    if (!memory || !written) {
      const saved = await loadLastSeen(this.game.db, charId);
      memory = new Map(saved.map((entry) => [entry.fleetId, entry]));
      written = new Map(saved.map((entry) => [entry.fleetId, entry.lastSeenAt ?? 0]));
      this.lastSeen.set(charId, memory);
      this.writtenIntel.set(charId, written);
    }
    const out: StrategicFleetView[] = [];
    const snapshots: StrategicFleetView[] = [];
    const saw = (view: StrategicFleetView) => {
      const previous = memory.get(view.fleetId);
      const entry = { ...view, lastSeenAt: now };
      memory.set(view.fleetId, entry);
      if (view.relation !== 'own' && (previous?.systemId !== view.systemId || previous?.nextSystemId !== view.nextSystemId
        || now - (written.get(view.fleetId) ?? -Infinity) >= STRATEGIC_TICK_MS)) snapshots.push(entry);
    };
    const present = new Set<number>();
    for (const f of fleets) {
      present.add(f.id);
      const friendly = friends.has(f.owner_id) || this.hooks.seesFleet?.(charId, f);
      const rel: StrategicFleetView['relation'] = f.owner_id === charId ? 'own' : friendly ? 'friendly' : this.hostileTo(f, side, fleets) ? 'hostile' : 'neutral';
      if (rel === 'own' || rel === 'friendly' || seeing.has(f.system_id) || (f.next_system_id != null && seeing.has(f.next_system_id))) {
        const v = this.view(f, sq, rel, merchants?.get(f.id));
        saw(v);
        out.push(v);
      } else if (listened.has(f.system_id) || (f.next_system_id != null && listened.has(f.next_system_id))) {
        const v = this.view(f, sq, rel, merchants?.get(f.id));
        const est = { ...v, ships: estimateSize(v.ships, f.id, now, listen.sizeError), strength: estimateSize(v.strength, f.id, now, listen.sizeError), estimated: true };
        saw(est);
        out.push(est);
      } else {
        // 视野外：显示最后已知位置，关系按当前的算（授权撤销后不再显示为友方）
        const m = memory.get(f.id);
        if (m) {
          out.push({ ...m, relation: rel });
          if ((m.lastSeenAt ?? 0) > (written.get(f.id) ?? 0)) snapshots.push(m);
        }
      }
    }
    for (const id of memory.keys()) if (!present.has(id)) {
      memory.delete(id);
      written.delete(id);
    }
    await saveLastSeen(this.game.db, charId, snapshots);
    for (const entry of snapshots) written.set(entry.fleetId, entry.lastSeenAt ?? now);
    const shownSystems = new Set(out.map((v) => v.systemId));
    return { fleets: out, battles: this.hooks.battles().filter((b) => seeing.has(b.systemId) || shownSystems.has(b.systemId)) };
  }

  private async addTerritorialSight(charId: number, seeing: Set<number>): Promise<void> {
    const friendly = this.polity.friendlyOwners(charId);
    const parties = new Set([charId, ...friendly].flatMap((id) => this.polity.partiesOf(id)));
    const fiefs = territoryOf(this.game).fiefs;
    for (const party of parties) {
      if (party.startsWith('pf:')) {
        for (const planetId of controlOf(this.game).planetsOf(party as `pf:${number}`)) {
          const planet = this.game.map.planets[planetId];
          if (planet) seeing.add(planet.systemId);
        }
      } else if (party.startsWith('corp:')) {
        const held = await fiefs.fiefsOfHolder(this.game.db, { type: 'corp', id: Number(party.slice(5)) });
        let index: Awaited<ReturnType<typeof fiefs.indexOfFaction>> | undefined;
        for (const fief of held) {
          if (fief.kind !== 'planet') index ??= await fiefs.indexOfFaction(this.game.db, fief.faction_key);
          const planetIds = fief.kind === 'planet' ? [fief.target_id] : index!.directPlanetIds(fief);
          for (const planetId of planetIds) {
            const planet = this.game.map.planets[planetId];
            if (planet) seeing.add(planet.systemId);
          }
        }
      }
    }
  }

  private hostileTo(f: FleetRow, side: Set<number>, fleets: FleetRow[]): boolean {
    return fleets.some((x) => side.has(x.owner_id) && (this.isHostile(f, x) || this.isHostile(x, f)));
  }

  /** 给在线角色推送战略地图变化（内容没变就不推）。only 指定时只推这些角色。 */
  async pushUpdates(only?: number[]): Promise<void> {
    // 只推在线的角色；都不在线时不查库
    const targets = (only ?? [...this.game.sessions.keys()]).filter((id) => this.game.sessions.has(id));
    if (!targets.length) return;
    const fleets = await allFleets(this.game.db);
    const squads = await squadronsOf(
      this.game.db,
      fleets.map((f) => f.id),
    );
    const merchants = await this.hooks.convoyFactions?.(this.game.db, fleets.map((f) => f.id));
    for (const charId of targets) {
      const s = this.game.sessions.get(charId);
      if (!s) continue;
      const payload = await this.visibleFor(charId, fleets, squads, merchants);
      const key = JSON.stringify(payload.fleets.map((v) => [v.fleetId, v.systemId, v.nextSystemId, v.nextArriveAt, v.status, v.ships, v.relation, v.lastSeenAt != null, v.merchantFaction])) + JSON.stringify(payload.battles);
      if (this.lastSent.get(charId) === key) continue;
      this.lastSent.set(charId, key);
      s.send(MsgType.StrategicUpdate, payload);
    }
  }

  forgetViewer(charId: number): void {
    this.lastSent.delete(charId);
    this.lastSeen.delete(charId);
    this.writtenIntel.delete(charId);
  }
}
