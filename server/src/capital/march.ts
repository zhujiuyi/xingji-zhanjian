import { gateMarch, jumpMarch, type BeaconWindow, type MarchLeg } from '@xj/shared/capital/routes';
import type { CapitalMarchView } from '@xj/shared/capital/types';
import { bridgeFuel, capital, JUMP_BEACON_MS, jumpCooldown, jumpDriveSpec, jumpRange, systemDistance } from '@xj/shared/capital/travel';
import type { ShipType } from '@xj/shared/config/types';
import { standardFittingOf } from '@xj/shared/formulas/military';
import { HOP_BASE_MS, hopMsOf, STRATEGIC_TICK_MS, strategicDistances, strategicRoute } from '@xj/shared/formulas/strategic';
import { decodeFleetOwner, type StrategicOrder } from '@xj/shared/military/types';
import { playerFactionKey } from '@xj/shared/nation/types';
import type { Queryable } from '../db/db';
import { addBalance, balanceOf, lockWallets } from '../db/repos/walletRepo';
import type { GameServer } from '../game';
import { deleteFleet, fleetById, insertSquadron, squadronsOf, updateFleet, type FleetPatch, type FleetRow, type SquadronRow } from '../military/fleetRepo';
import { insertNpcFleet } from '../npcArmy/armyRepo';
import { mainCorpOfNation } from '../structure/repo';
import { controlOf } from '../territory/control';
import * as R from './repo';
import * as M from './marchRepo';
import type { JumpService } from './service';
import type { BridgeBase, JumpActor, JumpStructure } from './structures';

type Route = { kind: 'normal' } | { kind: 'blocked' } | { kind: 'march'; view: CapitalMarchView; plan: M.FleetMarch; scouts: Set<number> };
type ShipGroup = { ship: ShipType; count: number };
type MarchOwner = Pick<FleetRow, 'id' | 'owner_type' | 'owner_id' | 'quota_corp_id'>;
type MarchSquad = Pick<SquadronRow, 'type_key' | 'count'>;

const track = (legs: MarchLeg[]): M.MarchTrack => ({ legs, next: 0, departed: false });
const shiftLegs = (legs: MarchLeg[], delta: number): MarchLeg[] =>
  delta > 0 ? legs.map((l) => ({ ...l, departAt: l.departAt + delta, arriveAt: l.arriveAt + delta })) : legs;
const nextAt = (t: M.MarchTrack): number => (t.departed ? t.legs[t.next]?.arriveAt : t.legs[t.next]?.departAt) ?? Infinity;
const eta = (p: M.FleetMarch): number => Math.max(p.requestedAt, p.gates.legs.at(-1)?.arriveAt ?? 0, p.capitals.legs.at(-1)?.arriveAt ?? 0);
const noActor: JumpActor = { charId: null, corpId: null, faction: null, manage: false };

/** 一轮战略推进内复用的只读数据：跳跃桥图、在线信标塔、亮着的信标及其主人、全面战争方、联盟关系。 */
interface TickCache {
  fullWar?: Set<string>;
  bridges?: BridgeBase[];
  towers?: { tower: JumpStructure; settings: R.JumpSettings | undefined }[];
  beacons?: { row: R.BeaconRow; owner: JumpActor }[];
  alliances: Map<string, boolean>;
}

export class StrategicMarch {
  private cache: TickCache | null = null;

  constructor(private readonly game: GameServer, private readonly jump: JumpService) {}

  /**
   * 在 fn 期间缓存规划用的跳跃桥图和信标（每轮战略推进算一次，不再每支舰队、每对跳跃桥查库）。
   * 只用于规划；过桥扣燃料、收费仍在 burnBridge 里加锁实时校验。
   */
  async withTickCache<T>(fn: () => Promise<T>): Promise<T> {
    if (this.cache) return fn();
    this.cache = { alliances: new Map() };
    try {
      return await fn();
    } finally {
      this.cache = null;
    }
  }

  private async fullWar(q: Queryable): Promise<Set<string>> {
    const c = this.cache;
    if (!c) return R.fullWarFactions(q);
    return c.fullWar ??= await R.fullWarFactions(q);
  }

  private async bridges(q: Queryable): Promise<BridgeBase[]> {
    const c = this.cache;
    if (!c) return this.jump.structures.bridgeBase(q);
    return c.bridges ??= await this.jump.structures.bridgeBase(q);
  }

  private async towers(q: Queryable, systemId?: number): Promise<NonNullable<TickCache['towers']>> {
    const c = this.cache;
    if (c?.towers) return c.towers;
    const settings = await R.jumpSettings(q);
    const out: NonNullable<TickCache['towers']> = [];
    for (const r of this.jump.structures.rows()) {
      if (r.type_key !== 'beaconTower' || (!c && systemId != null && r.system_id !== systemId)) continue;
      const tower = await this.jump.structures.load(q, r.id);
      if (tower && await this.jump.structures.online(q, tower)) out.push({ tower, settings: settings.get(tower.id) });
    }
    if (c) c.towers = out;
    return out;
  }

  private async beacons(q: Queryable, at: number, systemId?: number): Promise<NonNullable<TickCache['beacons']>> {
    const c = this.cache;
    if (!c?.beacons) {
      const rows = (await R.liveBeacons(q, c ? 0 : at)).filter(b => c || systemId == null || b.system_id === systemId);
      const owners = new Map<number, JumpActor>();
      const list: NonNullable<TickCache['beacons']> = [];
      for (const row of rows) {
        let owner = owners.get(row.character_id);
        if (!owner) owners.set(row.character_id, owner = await this.jump.structures.actor(q, row.character_id));
        list.push({ row, owner });
      }
      if (!c) return list;
      c.beacons = list;
    }
    return c.beacons.filter(b => b.row.expires_at > at);
  }

  private async sameAlliance(q: Queryable, a: number, b: number): Promise<boolean> {
    const c = this.cache;
    if (!c) return this.jump.structures.sameAlliance(q, a, b);
    const key = a < b ? `${a}:${b}` : `${b}:${a}`;
    const known = c.alliances.get(key);
    if (known != null) return known;
    const result = await this.jump.structures.sameAlliance(q, a, b);
    c.alliances.set(key, result);
    return result;
  }

  private async actor(q: Queryable, f: MarchOwner): Promise<JumpActor> {
    const o = decodeFleetOwner(f.owner_type, f.owner_id);
    if (o?.type === 'character') return this.jump.structures.actor(q, o.id);
    if (o?.type === 'playerFaction') {
      return { ...noActor, corpId: f.quota_corp_id ?? await mainCorpOfNation(q, o.id), faction: playerFactionKey(o.id) };
    }
    return o?.type === 'npcFaction' ? { ...noActor, faction: o.faction } : noActor;
  }

  private groups(squads: MarchSquad[]): { capitals: ShipGroup[]; gates: ShipGroup[] } {
    const capitals: ShipGroup[] = [];
    const gates: ShipGroup[] = [];
    for (const s of squads) {
      const ship = this.game.pack.ships[s.type_key];
      if (!ship || s.count < 1) continue;
      (capital(ship) ? capitals : gates).push({ ship, count: s.count });
    }
    return { capitals, gates };
  }

  private driveRange(group: ShipGroup): number {
    const key = standardFittingOf(this.game.pack, group.ship.key);
    const fitting = key == null ? undefined : this.game.pack.fittings[key];
    const drive = fitting?.modules.map(k => this.game.pack.modules[k]).find(m => m.family === 'jumpDrive');
    const spec = jumpDriveSpec(group.ship, drive, true);
    return spec ? jumpRange(spec, 3) : 0;
  }

  private async realBeacons(q: Queryable, actor: JumpActor, now: number, systemId?: number): Promise<Map<number, BeaconWindow[]>> {
    const fullWar = await this.fullWar(q);
    const windows = new Map<number, BeaconWindow[]>();
    const include = (id: number, expiry: number) => {
      if (systemId != null && id !== systemId) return;
      if (!this.jump.destinationAllowed(id, fullWar)) return;
      const w = { opensAt: now, expiresAt: expiry };
      const list = windows.get(id);
      if (list) list.push(w);
      else windows.set(id, [w]);
    };
    for (const { tower, settings } of await this.towers(q, systemId)) {
      if (systemId != null && tower.system_id !== systemId) continue;
      if (await this.jump.structures.canUse(q, tower, settings, actor)) include(tower.system_id, Infinity);
    }
    for (const { row: b, owner } of await this.beacons(q, now, systemId)) {
      if ((systemId != null && b.system_id !== systemId) || this.game.universe.locate(b.ship_id)?.ship.destroyed) continue;
      const friendly = owner.charId === actor.charId || (owner.corpId != null && owner.corpId === actor.corpId)
        || (actor.faction != null && owner.faction === actor.faction)
        || (actor.corpId != null && owner.corpId != null && await this.sameAlliance(q, actor.corpId, owner.corpId));
      if (friendly) include(b.system_id, b.expires_at);
    }
    return windows;
  }

  async route(q: Queryable, f: MarchOwner, from: number, target: number, order: StrategicOrder, now: number, squads?: MarchSquad[]): Promise<Route> {
    const { gates, capitals } = this.groups(squads ?? await squadronsOf(q, [f.id]));
    const canBridge = this.jump.structures.rows().some(r => r.type_key === 'jumpBridge');
    if ((!capitals.length && !canBridge) || from === target) return { kind: 'normal' };
    const actor = await this.actor(q, f);
    const hopMs = hopMsOf(gates.map(g => g.ship.class));
    const cost = gates.reduce((sum, g) => sum + bridgeFuel(g.ship) * g.count, 0);
    const links = gates.length && canBridge ? await this.jump.structures.links(q, actor, undefined, await this.bridges(q)) : [];
    const edges = links.filter(l => l.view.canCross && l.view.from.fuel >= cost).map(l => ({ id: l.from.id, from: l.from.system_id, to: l.to.system_id }));
    if (!capitals.length && !edges.length) return { kind: 'normal' };
    let gateLegs = gates.length
      ? gateMarch(this.game.map, from, target, now, hopMs, order.route ?? 'fastest', edges, id => controlOf(this.game).securityInfo(id).band)
      : [];
    if (!gateLegs) return { kind: 'blocked' };
    if (!capitals.length && !gateLegs.some(l => l.kind === 'bridge')) return { kind: 'normal' };
    if (order.arriveAt != null && gateLegs.length) {
      const gateDelay = order.arriveAt - gateLegs.at(-1)!.arriveAt;
      if (gateDelay > 0) gateLegs = shiftLegs(gateLegs, gateDelay);
    }
    const scouts = new Set<number>();
    let jumpLegs: MarchLeg[] = [];
    if (capitals.length) {
      const windows = await this.realBeacons(q, actor, now);
      const npc = f.owner_type === 'npcFaction';
      const planned = new Map<number, BeaconWindow>();
      if (npc) {
        const fullWar = await this.fullWar(q);
        for (const [id, hops] of strategicDistances(this.game.map, from)) {
          if (id === from || !this.jump.destinationAllowed(id, fullWar)) continue;
          const list = windows.get(id) ?? [];
          const window = { opensAt: now + hops * HOP_BASE_MS + STRATEGIC_TICK_MS, expiresAt: Infinity };
          list.push(window);
          windows.set(id, list);
          planned.set(id, window);
        }
      }
      const range = Math.min(...capitals.map(g => this.driveRange(g)));
      const start = Math.max(now, await M.fleetReadyAt(q, f.id));
      const path = jumpMarch(this.game.map, from, target, start, range, windows);
      if (!path) return { kind: 'blocked' };
      jumpLegs = path;
      if (order.arriveAt != null && jumpLegs.length) {
        const jumpDelay = order.arriveAt - jumpLegs.at(-1)!.arriveAt;
        if (jumpDelay > 0) {
          const shifted = shiftLegs(jumpLegs, jumpDelay);
          const valid = shifted.every((leg) => (windows.get(leg.to) ?? []).some((w) => w.opensAt <= leg.departAt && leg.departAt < w.expiresAt));
          if (valid) jumpLegs = shifted;
        }
      }
      for (const leg of jumpLegs) {
        if (!planned.has(leg.to)) continue;
        const known = windows.get(leg.to)!.some(w => w !== planned.get(leg.to) && w.opensAt <= leg.departAt && leg.departAt < w.expiresAt);
        if (!known) scouts.add(leg.to);
      }
    }
    const plan = { target, gates: track(gateLegs), capitals: track(jumpLegs), requestedAt: order.arriveAt ?? now };
    return { kind: 'march', plan, view: { gates: gateLegs, capitals: jumpLegs, eta: eta(plan) }, scouts };
  }

  /** NPC 信标由单舰侦察队沿星门抵达目标后展开。出发时间按该段跃迁的预计时刻倒推。 */
  private async dispatchScout(q: Queryable, parent: FleetRow, systemId: number, needAt: number, now: number): Promise<boolean> {
    const owner = decodeFleetOwner(parent.owner_type, parent.owner_id);
    if (owner?.type !== 'npcFaction') return false;
    if (await M.activeScoutFor(q, parent.owner_id, systemId, needAt)) return true;
    const path = strategicRoute(this.game.map, parent.system_id, systemId);
    const ships = this.game.pack.npcArmy.formations[owner.faction].patrol;
    const typeKey = ships.find(s => this.game.pack.ships[s.typeKey]?.class === 'frigate')?.typeKey;
    if (!path || !typeKey) return false;
    const id = await insertNpcFleet(q, { ownerId: parent.owner_id, name: '跳跃信标侦察舰', systemId: path[0], stationId: null, at: now });
    await insertSquadron(q, { fleetId: id, typeKey, count: 1, at: now });
    const hops = path.length - 1;
    const depart = Math.max(now, needAt - STRATEGIC_TICK_MS - hops * HOP_BASE_MS);
    const deployAt = depart + hops * HOP_BASE_MS;
    if (hops > 0) await updateFleet(q, id, {
      status: 'marching', orders: [{ kind: 'move', systemId }], next_system_id: path[1], next_arrive_at: depart + HOP_BASE_MS,
    }, now);
    await M.putScout(q, { fleet_id: id, march_fleet_id: parent.id, system_id: systemId, deploy_at: deployAt, expires_at: deployAt + JUMP_BEACON_MS });
    return true;
  }

  async start(q: Queryable, fleet: FleetRow, route: Extract<Route, { kind: 'march' }>, now: number): Promise<FleetPatch> {
    for (const leg of route.plan.capitals.legs) {
      if (route.scouts.has(leg.to)) await this.dispatchScout(q, fleet, leg.to, leg.departAt, now);
    }
    await M.setMarch(q, fleet.id, route.plan, Math.min(nextAt(route.plan.capitals), nextAt(route.plan.gates)));
    return { status: 'marching', station_id: null, next_system_id: route.plan.target, next_arrive_at: route.view.eta };
  }

  /** 改令时各路先完成已出发的一段，再在旗舰所在星系汇合。 */
  async redirect(q: Queryable, fleet: FleetRow, now: number): Promise<FleetPatch | null> {
    const march = await M.marchOf(q, fleet.id);
    if (!march) return null;
    const travelled = (t: M.MarchTrack) => t.legs.slice(0, t.next + (t.departed ? 1 : 0));
    const capLegs = travelled(march.capitals);
    const gateLegs = travelled(march.gates);
    const gatesAt = gateLegs.at(-1)?.to ?? fleet.system_id;
    const target = capLegs.at(-1)?.to ?? (march.capitals.legs.length ? fleet.system_id : gatesAt);
    const start = Math.max(now, gateLegs.at(-1)?.arriveAt ?? now);
    const groups = this.groups(await squadronsOf(q, [fleet.id]));
    const recovery = groups.gates.length
      ? gateMarch(this.game.map, gatesAt, target, start, hopMsOf(groups.gates.map(s => s.ship.class)), 'fastest', [], id => controlOf(this.game).securityInfo(id).band)
      : [];
    if (!recovery) return null;
    march.target = target;
    march.requestedAt = now;
    march.capitals.legs = capLegs;
    march.gates.legs = [...gateLegs, ...recovery];
    await M.setMarch(q, fleet.id, march, Math.min(now, nextAt(march.capitals), nextAt(march.gates)));
    return { next_system_id: target, next_arrive_at: eta(march) };
  }

  private async burnBridge(q: Queryable, fleet: FleetRow, actor: JumpActor, legs: ShipGroup[], leg: MarchLeg, at: number): Promise<boolean> {
    const id = leg.bridgeId!;
    const first = (await this.jump.structures.links(q, actor, id)).find(l => l.from.id === id && l.to.system_id === leg.to);
    if (!first) return false;
    await this.jump.structures.lock(q, [id, first.to.id]);
    const link = (await this.jump.structures.links(q, actor, id)).find(l => l.from.id === id && l.to.id === first.to.id);
    const cost = legs.reduce((sum, g) => sum + bridgeFuel(g.ship) * g.count, 0);
    if (!link?.view.canCross || link.view.from.fuel < cost || cost <= 0) return false;
    const toll = (link.settings?.toll ?? 0) * legs.reduce((sum, g) => sum + g.count, 0);
    const ownerType = fleet.owner_type;
    const ownerId = Math.abs(fleet.owner_id);
    const corpId = link.from.owner_corp_id;
    if (!Number.isSafeInteger(toll) || (toll > 0 && ownerType === 'npcFaction')) return false;
    if (toll > 0) {
      await lockWallets(q, [{ ownerType, ownerId }, { ownerType: 'corp', ownerId: corpId }]);
      if (await balanceOf(q, ownerType, ownerId) < toll) return false;
    }
    if (!(await R.burnBridgeFuel(q, id, cost))) return false;
    if (toll > 0) {
      const ref = { type: 'jumpToll', id };
      await addBalance(q, ownerType, ownerId, -toll, 'T', ref, at);
      await addBalance(q, 'corp', corpId, toll, 'T', ref, at);
    }
    return true;
  }

  private async canJump(q: Queryable, fleet: FleetRow, actor: JumpActor, leg: MarchLeg, now: number): Promise<boolean> {
    if ((await this.realBeacons(q, actor, leg.departAt, leg.to)).has(leg.to)) return true;
    if (fleet.owner_type !== 'npcFaction' || !this.jump.destinationAllowed(leg.to, await this.fullWar(q))) return false;
    if ((await M.liveScouts(q, leg.departAt)).some(s => s.system_id === leg.to && s.owner_id === fleet.owner_id)) return true;
    const scout = (await M.scoutsOf(q, fleet.id)).find(s => s.system_id === leg.to);
    if (scout) {
      const crew = await fleetById(q, scout.fleet_id, true);
      if ((crew?.status === 'garrison' || crew?.status === 'combat') && crew.system_id === leg.to && (await squadronsOf(q, [crew.id])).some(s => s.count > 0)) {
        await M.putScout(q, { ...scout, deploy_at: now, expires_at: now + JUMP_BEACON_MS });
        return true;
      }
      if (crew?.status === 'marching') return false;
      if (crew && crew.status !== 'combat') await deleteFleet(q, crew.id);
      else if (crew) return false;
    }
    if (await M.activeScoutFor(q, fleet.owner_id, leg.to, now)) return false;
    await this.dispatchScout(q, fleet, leg.to, now, now);
    return false;
  }

  private async progress(q: Queryable, fleet: FleetRow, actor: JumpActor, ships: ShipGroup[], t: M.MarchTrack, now: number): Promise<void> {
    while (nextAt(t) <= now) {
      const leg = t.legs[t.next];
      if (t.departed) {
        t.next++;
        t.departed = false;
        continue;
      }
      const canDepart = leg.kind === 'gate' || (leg.kind === 'jump'
        ? await this.canJump(q, fleet, actor, leg, now)
        : await this.burnBridge(q, fleet, actor, ships, leg, leg.departAt));
      if (!canDepart) {
        if (leg.kind === 'bridge') {
          const from = leg.from;
          const dest = t.legs.at(-1)!.to;
          const pref = fleet.orders[0]?.route ?? 'fastest';
          const reroute = gateMarch(this.game.map, from, dest, now, hopMsOf(ships.map(s => s.ship.class)), pref, [], id => controlOf(this.game).securityInfo(id).band);
          if (reroute) {
            t.legs.splice(t.next, t.legs.length - t.next, ...reroute);
            continue;
          }
        }
        if (leg.kind === 'jump' && fleet.owner_type !== 'npcFaction') {
          const range = Math.min(...ships.map(s => this.driveRange(s)));
          const windows = await this.realBeacons(q, actor, now);
          const start = Math.max(now, await M.fleetReadyAt(q, fleet.id));
          const recovery = jumpMarch(this.game.map, leg.from, t.legs.at(-1)!.to, start, range, windows);
          if (recovery?.length) {
            t.legs.splice(t.next, t.legs.length - t.next, ...recovery);
            continue;
          }
        }
        const wait = now + STRATEGIC_TICK_MS - leg.departAt;
        for (const later of t.legs.slice(t.next)) {
          later.departAt += wait;
          later.arriveAt += wait;
        }
        return;
      }
      if (leg.kind === 'jump') await M.setFleetReadyAt(q, fleet.id, leg.arriveAt + jumpCooldown(systemDistance(this.game.map, leg.from, leg.to)));
      t.departed = true;
    }
  }

  async advanceDue(now: number): Promise<void> {
    for (const fleetId of await M.dueMarches(this.game.db, now)) {
      await this.game.db.tx(async q => {
        const fleet = await fleetById(q, fleetId, true);
        const march = await M.marchOf(q, fleetId);
        if (!fleet || !march) return;
        if (fleet.status !== 'marching' || fleet.next_system_id !== march.target) {
          await M.finishMarch(q, fleetId);
          return;
        }
        const actor = await this.actor(q, fleet);
        const ships = this.groups(await squadronsOf(q, [fleetId]));
        await this.progress(q, fleet, actor, ships.gates, march.gates, now);
        await this.progress(q, fleet, actor, ships.capitals, march.capitals, now);
        const next = Math.min(nextAt(march.gates), nextAt(march.capitals));
        if (!Number.isFinite(next)) {
          await M.finishMarch(q, fleetId);
        } else {
          await M.setMarch(q, fleetId, march, next);
        }
        if (fleet.next_arrive_at !== eta(march)) await updateFleet(q, fleetId, { next_arrive_at: eta(march) }, now);
      });
    }
    const expired = await M.expiredScouts(this.game.db, now);
    if (!expired.length) return;
    await this.game.db.tx(async q => {
      for (const id of expired) {
        const scout = await fleetById(q, id, true);
        if (scout && scout.status !== 'combat') await deleteFleet(q, id);
      }
    });
  }

  pending(q: Queryable, fleetId: number): Promise<M.FleetMarch | null> {
    return M.marchOf(q, fleetId);
  }

  async scoutsOf(q: Queryable, fleetIds: number[]): Promise<Set<number>> {
    if (!fleetIds.length) return new Set();
    const rows = await q.query<{ fleet_id: number }>('select fleet_id from fleet_scout_beacon where fleet_id = any($1::bigint[])', [fleetIds]);
    return new Set(rows.map(r => r.fleet_id));
  }
}
