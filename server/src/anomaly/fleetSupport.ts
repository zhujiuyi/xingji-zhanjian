import { buildSquad, ROUND_S, WITHDRAW_ROUNDS } from '@xj/shared/formulas/battle';
import { hasPersistentStandardDrones, recoveredDroneStock } from '@xj/shared/formulas/aircraft';
import { CREW_SERVICE, crewRoster, trainedCrew } from '@xj/shared/formulas/crew';
import { standardFittingOf } from '@xj/shared/formulas/military';
import { dist, type Vec3 } from '@xj/shared/math/vec3';
import { missionSupportsFleet, type MissionFleetRequest, type MissionFleetView } from '@xj/shared/missions/types';
import type { AnomalyFleetRequest, AnomalyFleetView, PveLeasedFleet } from '@xj/shared/pve/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { ENGAGE_RADIUS } from '../ai/npcAi';
import { AssetError, bail } from '../asset/assetService';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';
import {
  deleteFleet, deleteSquadron, fleetById, fleetsOf, squadronsOf, updateFleet, updateSquadron, type FleetRow, type SquadronRow,
} from '../military/fleetRepo';
import { taskById, type TaskRow } from '../missions/repo';
import { detachBattleCraft, restoreNpcDroneStock, snapshotNpcDrones } from '../space/craft';
import type { StarSystem } from '../space/starSystem';
import { KeyedQueue } from '../util/keyedQueue';
import {
  anomalyFleetDeployment, anomalyFleetDeployments, deleteAnomalyFleet, lockSite, posOf, recordAnomalyFleet,
  saveAnomalyFleet, type AnomalyFleetRow, type AnomalyFleetSquad, type AnomalyRow,
} from './repo';

interface Rally {
  systemId: number;
  pos: Vec3;
  mission?: { siteId: number; beaconId: number };
}

type Target = { kind: 'anomaly'; id?: number } | { kind: 'mission'; id: number; siteOf: (id: number, pilot: number) => Rally | undefined };

interface LiveDeployment {
  row: AnomalyFleetRow;
  sys: StarSystem;
  site: Rally;
  name: string;
  squads: { state: AnomalyFleetSquad; id: number; shipIds: number[] }[];
  crewAt: number;
}

const safeId = (id: unknown): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0;
const open = (site: AnomalyRow) => site.cleared_at == null && site.replaced_at == null;
const availableMission = (task: TaskRow | null, pilotId: number, now: number) => task?.status === 'active'
  && task.character_id === pilotId
  && missionSupportsFleet(task.source, task.story_key && task.story_index != null ? task.params.baseTemplate : undefined)
  && (task.expires_at == null || task.expires_at > now);
const channel = (row: AnomalyFleetRow) => row.task_id == null ? 'pve' : 'missions';
const count = (squads: SquadronRow[]) => squads.reduce((sum, squad) => sum + squad.count, 0);
const RECALL_MS = ROUND_S * WITHDRAW_ROUNDS * 1000;

export class AnomalyFleetSupport {
  private readonly live = new Map<number, LiveDeployment>();
  private readonly queue = new KeyedQueue();

  constructor(private readonly game: GameServer) {}

  private pilot(pilotId: number) {
    const session = this.game.sessions.get(pilotId);
    if (!session || session.shipId == null || session.dockedStationId != null) return undefined;
    const loc = this.game.universe.locate(session.shipId);
    return loc?.ship.owner === pilotId && !loc.ship.warp && !loc.ship.transit ? loc : undefined;
  }

  private available(fleet: FleetRow, pilotId: number, systemId: number): boolean {
    return fleet.owner_type === 'character' && fleet.owner_id === pilotId
      && fleet.rent_paid_until > this.game.now() && fleet.system_id === systemId && fleet.station_id == null
      && fleet.status === 'garrison' && (fleet.orders.length === 0
        || fleet.orders.length === 1 && fleet.orders[0].kind === 'follow' && fleet.orders[0].targetCharId === pilotId);
  }

  /** PvE 助战舰队携带可随舰体保存的标准无人机。 */
  private fitting(typeKey: string): string | undefined {
    const pack = this.game.pack;
    const id = standardFittingOf(pack, typeKey);
    const ship = pack.ships[typeKey];
    if (!id || !ship || ship.attributes.hatchBay || ship.attributes.uavBay || ship.attributes.deployBay) return undefined;
    const supplies = Object.entries(pack.fittings[id].bays ?? {}).filter(([, quantity]) => quantity > 0);
    if (supplies.length && (!hasPersistentStandardDrones(typeKey) || supplies.some(([key]) => pack.modules[key]?.family !== 'drone'))) return undefined;
    return id;
  }

  async view(pilotId: number): Promise<AnomalyFleetView> {
    const deployed = [...this.live.values()].flatMap(({ row, name }) => row.pilot_id === pilotId && row.site_id != null
      ? [{ id: row.fleet_id, name, siteId: row.site_id, recalling: row.recall_at != null }] : []);
    return { eligible: await this.eligible(pilotId), deployed };
  }

  async missionView(pilotId: number, systemId: number, missionIds: number[]): Promise<MissionFleetView> {
    const deployed = [...this.live.values()].flatMap(({ row, name }) => row.pilot_id === pilotId && row.task_id != null
      ? [{ id: row.fleet_id, name, missionId: row.task_id, recalling: row.recall_at != null }] : []);
    return { missionIds, eligible: missionIds.length ? await this.eligible(pilotId, systemId) : [], deployed };
  }

  private async eligible(pilotId: number, systemId = this.pilot(pilotId)?.sys.layout.systemId): Promise<PveLeasedFleet[]> {
    if (systemId == null) return [];
    const fleets = (await fleetsOf(this.game.db, pilotId)).filter((fleet) => this.available(fleet, pilotId, systemId));
    const squads = await squadronsOf(this.game.db, fleets.map(({ id }) => id));
    return fleets.flatMap((fleet) => {
      const owned = squads.filter((squad) => squad.fleet_id === fleet.id);
      return count(owned) > 0 && owned.every((squad) => this.fitting(squad.type_key))
        ? [{ id: fleet.id, name: fleet.name, ships: count(owned) }] : [];
    });
  }

  async command(pilotId: number, request: AnomalyFleetRequest): Promise<Fail | null> {
    if (!request) return { code: 'INVALID_INPUT' };
    return this.control(pilotId, request.kind, request.fleetId, { kind: 'anomaly', id: request.kind === 'deploy' ? request.siteId : undefined });
  }

  async missionCommand(pilotId: number, request: MissionFleetRequest, siteOf: Extract<Target, { kind: 'mission' }>['siteOf']): Promise<Fail | null> {
    if (!safeId(request?.missionId)) return { code: 'INVALID_INPUT' };
    return this.control(pilotId, request.kind, request.fleetId, { kind: 'mission', id: request.missionId, siteOf });
  }

  private matches(row: AnomalyFleetRow, target: Target): boolean {
    if (target.kind === 'mission') return row.task_id === target.id;
    return row.site_id != null && (target.id == null || row.site_id === target.id);
  }

  private async control(pilotId: number, kind: 'deploy' | 'recall', fleetId: number, target: Target): Promise<Fail | null> {
    if (!safeId(fleetId) || (kind !== 'recall' && (kind !== 'deploy' || !safeId(target.id)))) return { code: 'INVALID_INPUT' };
    try {
      return await this.queue.run(fleetId, async () => {
        if (kind === 'deploy') await this.deploy(pilotId, target, fleetId);
        else {
          const active = this.live.get(fleetId);
          if (active?.row.pilot_id !== pilotId || !this.matches(active.row, target)) {
            return bail('NO_PERMISSION', { reason: target.kind === 'mission' ? 'missionFleetOwner' : 'anomalyFleetOwner' });
          }
          await this.checkpoint(active, true);
        }
        return null;
      });
    } catch (error) {
      if (error instanceof AssetError) return error.fail;
      throw error;
    }
  }

  private async siteFor(q: Queryable, pilotId: number, target: Target): Promise<Rally | undefined> {
    if (target.kind === 'anomaly') {
      const site = target.id == null ? undefined : await lockSite(q, target.id);
      return site && open(site) ? { systemId: site.system_id, pos: posOf(site) } : undefined;
    }
    const task = await taskById(q, target.id, true);
    if (!availableMission(task, pilotId, this.game.now())) return undefined;
    const site = target.siteOf(target.id, pilotId);
    return site?.mission && task?.location?.systemId === site.systemId ? site : undefined;
  }

  private privateSiteActive(site: Rally, sys: StarSystem, pilotId: number): boolean {
    return !site.mission || (sys.sites.has(site.mission.siteId) && sys.get(site.mission.beaconId)?.privateTo === pilotId);
  }

  private async deploy(pilotId: number, target: Target, fleetId: number): Promise<void> {
    const current = this.live.get(fleetId);
    if (current?.row.pilot_id === pilotId && this.matches(current.row, target) && current.row.recall_at == null) return;
    const loc = this.pilot(pilotId);
    if (!loc) return bail('MUST_BE_IN_SPACE');
    const result = await this.game.db.tx(async (q) => {
      const fleet = await fleetById(q, fleetId, true);
      if (!fleet || !this.available(fleet, pilotId, loc.sys.layout.systemId)) {
        return bail('NO_PERMISSION', { reason: 'anomalyFleetUnavailable' });
      }
      const site = await this.siteFor(q, pilotId, target);
      if (!site || site.systemId !== loc.sys.layout.systemId) return bail('ILLEGAL_TARGET');
      const gap = dist(loc.ship.pos, site.pos);
      if (gap > ENGAGE_RADIUS) return bail('OUT_OF_RANGE', { distance: Math.round(gap), required: ENGAGE_RADIUS });
      const roster: AnomalyFleetSquad[] = [];
      for (const squad of await squadronsOf(q, [fleetId])) {
        const fitting = this.fitting(squad.type_key);
        if (!fitting) return bail('NO_PERMISSION', { reason: 'anomalyFleetCraft' });
        const rosterCrew = crewRoster(squad.crew_service, squad.count, squad.crew_grade);
        const sim = buildSquad(this.game.pack, { id: squad.id, fleetId, ownerId: pilotId, typeKey: squad.type_key,
          count: squad.count, pool: squad.hp_pool, crewService: rosterCrew, droneStock: squad.drone_stock });
        if (!sim) return bail('INVALID_INPUT', { reason: 'emptyFleet' });
        roster.push({ id: squad.id, fitting, grade: squad.crew_grade, max: sim.max,
          ships: sim.ships.map((ship, index) => ({ ...ship, crewService: rosterCrew[index] })) });
      }
      if (!roster.length) return bail('INVALID_INPUT', { reason: 'emptyFleet' });
      // 再核对停靠和跨星系状态，避免等待行锁时在旧星系创建编队。
      if (this.pilot(pilotId)?.ship !== loc.ship || dist(loc.ship.pos, site.pos) > ENGAGE_RADIUS) return bail('ILLEGAL_TARGET');
      await updateFleet(q, fleetId, { status: 'combat' }, this.game.now());
      const row: AnomalyFleetRow = { fleet_id: fleetId, site_id: target.kind === 'anomaly' ? target.id ?? null : null,
        task_id: target.kind === 'mission' ? target.id : null, pilot_id: pilotId, roster, recall_at: null };
      await recordAnomalyFleet(q, row);
      return { row, site, name: fleet.name };
    });
    const sys = loc.sys;
    const active: LiveDeployment = { ...result, sys, squads: [], crewAt: sys.time };
    try {
      if (this.pilot(pilotId)?.ship !== loc.ship || dist(loc.ship.pos, result.site.pos) > ENGAGE_RADIUS
        || !this.privateSiteActive(result.site, sys, pilotId)) return bail('ILLEGAL_TARGET');
      for (const [index, state] of active.row.roster.entries()) {
        const pos = { ...loc.ship.pos, z: loc.ship.pos.z + 2_200 * index };
        const squad = sys.ai.createSquadron(sys, { name: active.name, owner: pilotId, side: 'player', fitting: state.fitting,
          count: state.ships.length, pos, crewGrade: state.grade, crewService: state.ships.map((ship) => ship.crewService),
          battleAnchor: active.site.pos, anomalySiteId: active.row.site_id ?? undefined,
          missionSiteId: active.site.mission?.siteId, privateTo: active.site.mission ? pilotId : undefined });
        active.squads.push({ state, id: squad.id, shipIds: [...squad.shipIds] });
        squad.shipIds.forEach((id, offset) => {
          const ship = sys.ship(id)!;
          const saved = state.ships[offset];
          ship.hp = { shield: saved.s * ship.hpMax.shield / Math.max(1, state.max.s),
            armor: saved.a * ship.hpMax.armor / Math.max(1, state.max.a),
            structure: saved.h * ship.hpMax.structure / Math.max(1, state.max.h) };
          if (saved.drones) restoreNpcDroneStock(sys, ship, saved.drones.reserve);
        });
      }
      this.live.set(fleetId, active);
    } catch (error) {
      this.remove(active);
      await this.recover(fleetId);
      throw error;
    }
    this.game.push(pilotId, [channel(active.row), 'military']);
  }

  private snapshot(active: LiveDeployment): AnomalyFleetSquad[] {
    const { sys } = active;
    const elapsed = Math.max(0, sys.time - active.crewAt);
    const roster = active.squads.map(({ state, shipIds }) => ({
      ...state,
      ships: shipIds.flatMap((id) => {
        const ship = sys.ship(id);
        if (!ship) return [];
        if (ship.crewService != null && ship.lastCombatAt > active.crewAt) ship.crewService = trainedCrew(ship.crewService, elapsed);
        const drones = hasPersistentStandardDrones(ship.typeKey) ? snapshotNpcDrones(sys, ship) : undefined;
        return [{ s: state.max.s * ship.hp.shield / Math.max(1, ship.hpMax.shield),
          a: state.max.a * ship.hp.armor / Math.max(1, ship.hpMax.armor),
          h: state.max.h * ship.hp.structure / Math.max(1, ship.hpMax.structure), crewService: ship.crewService,
          ...(drones ? { drones } : {}) }];
      }),
    }));
    active.crewAt = sys.time;
    return roster;
  }

  private async release(q: Queryable, row: AnomalyFleetRow, fleet: FleetRow): Promise<void> {
    let count = 0;
    for (const saved of row.roster) {
      if (!saved.ships.length) {
        await deleteSquadron(q, saved.id);
        continue;
      }
      count += saved.ships.length;
      const hpPool = { shield: 0, armor: 0, hull: 0 };
      for (const ship of saved.ships) {
        hpPool.shield += ship.s;
        hpPool.armor += ship.a;
        hpPool.hull += ship.h;
      }
      // 同星系收回编队和系统卸载都只归还仍在控制范围内的存活无人机。
      const droneStock = saved.ships.some((ship) => ship.drones) ? saved.ships.map((ship) => ship.drones ? recoveredDroneStock(ship.drones) : null) : undefined;
      await updateSquadron(q, saved.id, { count: saved.ships.length, hpPool,
        crewService: saved.ships.map((ship) => ship.crewService ?? CREW_SERVICE[saved.grade]), droneStock },
      this.game.now());
    }
    if (count) {
      const orders = fleet.orders[0]?.kind === 'retreat' ? [] : fleet.orders;
      await updateFleet(q, fleet.id, { status: 'garrison', station_id: null, orders }, this.game.now());
      await deleteAnomalyFleet(q, row.fleet_id);
    } else await deleteFleet(q, fleet.id);
  }

  private async recover(fleetId: number): Promise<void> {
    await this.game.db.tx(async (q) => {
      const fleet = await fleetById(q, fleetId, true);
      if (!fleet) return;
      const row = await anomalyFleetDeployment(q, fleetId);
      if (row) await this.release(q, row, fleet);
    });
  }

  async boot(): Promise<void> {
    // 重启后先按最近一次战场快照归还舰队，玩家可以再次在现场派遣。
    for (const row of await anomalyFleetDeployments(this.game.db)) {
      await this.recover(row.fleet_id);
    }
  }

  private remove(active: LiveDeployment): void {
    detachBattleCraft(active.sys, active.squads.flatMap(({ shipIds }) => shipIds));
    for (const squad of active.squads) {
      for (const id of squad.shipIds) active.sys.removeEntity(id);
      active.sys.ai.squadrons.delete(squad.id);
    }
    this.live.delete(active.row.fleet_id);
  }

  private async siteActive(q: Queryable, active: LiveDeployment, now: number): Promise<boolean> {
    const row = active.row;
    if (row.site_id != null) {
      const site = await lockSite(q, row.site_id);
      return site != null && open(site);
    }
    return row.task_id != null && this.privateSiteActive(active.site, active.sys, row.pilot_id)
      && availableMission(await taskById(q, row.task_id, true), row.pilot_id, now);
  }

  private async checkpoint(active: LiveDeployment, explicitRecall = false): Promise<void> {
    const stored = active.row;
    const unloaded = this.game.universe.systems.get(active.site.systemId) !== active.sys;
    const roster = unloaded ? stored.roster : this.snapshot(active);
    const loc = this.pilot(stored.pilot_id);
    const absent = !loc || loc.sys !== active.sys || dist(loc.ship.pos, active.site.pos) > ENGAGE_RADIUS;
    const squads = active.squads.flatMap(({ id }) => {
      const squad = active.sys.ai.squadrons.get(id);
      return squad ? [squad] : [];
    });
    const tacticalRetreat = squads.length > 0 && squads.every(({ order }) => order.kind === 'retreat');
    const now = this.game.now();
    const result = await this.game.db.tx(async (q) => {
      const fleet = await fleetById(q, stored.fleet_id, true);
      if (!fleet) return { finished: true } as const;
      const withdrawing = explicitRecall || absent || tacticalRetreat || fleet.orders[0]?.kind === 'retreat';
      const recall_at = stored.recall_at ?? (withdrawing ? now + RECALL_MS : null);
      const row = { ...stored, roster, recall_at };
      if (unloaded || !roster.some((squad) => squad.ships.length) || (recall_at != null && now >= recall_at)
        || !await this.siteActive(q, active, now)) {
        await this.release(q, row, fleet);
        return { finished: true } as const;
      }
      if (JSON.stringify(roster) !== JSON.stringify(stored.roster) || recall_at !== stored.recall_at) {
        await saveAnomalyFleet(q, row);
      }
      return { finished: false, row } as const;
    });
    if (result.finished) {
      this.remove(active);
      this.game.push(stored.pilot_id, [channel(stored), 'military']);
      return;
    }
    active.row = result.row;
    if (result.row.recall_at != null) {
      const ids = squads.filter(({ order }) => order.kind !== 'retreat').map(({ id }) => id);
      if (ids.length) active.sys.ai.order(active.sys, stored.pilot_id, ids, { kind: 'retreat' }, false);
      if (stored.recall_at == null) this.game.push(stored.pilot_id, [channel(stored)]);
    }
  }

  private checkpointCurrent(active: LiveDeployment): Promise<void> {
    const id = active.row.fleet_id;
    return this.queue.run(id, async () => {
      if (this.live.get(id) === active) await this.checkpoint(active);
    });
  }

  async afterStep(sys: StarSystem, rosterChanged: boolean): Promise<void> {
    if (!this.live.size) return;
    for (const active of [...this.live.values()]) if (active.sys === sys && (rosterChanged || sys.time - active.crewAt >= 1)) {
      await this.checkpointCurrent(active);
    }
  }

  async maintain(): Promise<void> {
    if (!this.live.size) return;
    for (const active of [...this.live.values()]) if (this.game.universe.systems.get(active.site.systemId) !== active.sys
      || !this.privateSiteActive(active.site, active.sys, active.row.pilot_id)) {
      await this.checkpointCurrent(active);
    }
  }
}
