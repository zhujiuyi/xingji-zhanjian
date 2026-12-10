import { buildSquad } from '@xj/shared/formulas/battle';
import type { LayerHp } from '@xj/shared/formulas/combat';
import { crewGradeOf, crewRoster, trainedCrew } from '@xj/shared/formulas/crew';
import { standardFittingOf } from '@xj/shared/formulas/military';
import type { RaidTemplateConfig } from '@xj/shared/pve/raidConfig';
import type { Vec3 } from '@xj/shared/math/vec3';
import { bail } from '../asset/assetService';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';
import { deleteFleet, deleteSquadron, fleetById, fleetsInSystem, squadronsOf, updateFleet, updateSquadron, type FleetRow, type SquadronRow } from '../military/fleetRepo';
import { canManageFleets, factionRoleOf, type FactionRole } from '../military/supplyService';
import { nationOf } from '../nation/index';
import type { StarSystem } from '../space/starSystem';
import { isLocked } from '../space/targeting';
import type { RaidRow } from './repo';

interface WingShip { hp: LayerHp; pos: Vec3; crewService: number }
interface WingSquad {
  id: number;
  fitting: string;
  grade: SquadronRow['crew_grade'];
  ships: WingShip[];
}

export interface RaidFleetState {
  fleetId: number;
  fleetName: string;
  ownerId: number;
  pilotId: number;
  initialCount: number;
  squads: WingSquad[];
}

async function mayDeploy(game: GameServer, q: Queryable, pilot: number, fleet: FleetRow, role: FactionRole | null): Promise<boolean> {
  if (fleet.owner_type === 'character') return fleet.owner_id === pilot;
  if (fleet.owner_type !== 'playerFaction') return false;
  if (!role || role.factionId !== -fleet.owner_id) return false;
  if (role.leader || role.posts.includes('military') || role.posts.includes('quartermaster')) return true;
  if (fleet.quota_corp_id != null && fleet.quota_corp_id === role.corpId && role.corpPerms.has('fleet.command')) return true;
  const nation = nationOf(game);
  if (role.corpId != null && role.corpId === nation.service.byId(role.factionId)?.main_corp_id && canManageFleets(role)) return true;
  return (await nation.loan.borrowerOf(q, fleet.id)) === pilot;
}

const canDepart = (raid: RaidRow, fleet: FleetRow) => fleet.system_id === raid.system_id && fleet.status === 'garrison' && fleet.station_id == null && !fleet.orders.length;
const sizeOf = (squads: readonly SquadronRow[]) => squads.reduce((sum, squad) => sum + squad.count, 0);
const eligibleHull = (game: GameServer, template: RaidTemplateConfig, typeKey: string) =>
  template.classes.includes(game.pack.ships[typeKey]?.class) && standardFittingOf(game.pack, typeKey) != null;

export async function availableFleets(game: GameServer, raid: RaidRow, template: RaidTemplateConfig, charId: number): Promise<{ id: number; name: string; ships: number }[]> {
  const q = game.db;
  const role = await factionRoleOf(game, q, charId);
  const fleets: FleetRow[] = [];
  for (const fleet of await fleetsInSystem(q, raid.system_id)) {
    if (canDepart(raid, fleet) && await mayDeploy(game, q, charId, fleet, role)) fleets.push(fleet);
  }
  const squads = await squadronsOf(q, fleets.map((fleet) => fleet.id));
  return fleets.flatMap((fleet) => {
    const own = squads.filter((squad) => squad.fleet_id === fleet.id);
    const ships = sizeOf(own);
    return ships > 0 && ships <= game.pack.raid.maxNpcShips && own.every((squad) => eligibleHull(game, template, squad.type_key))
      ? [{ id: fleet.id, name: fleet.name, ships }] : [];
  });
}

/** 部署和开启实例共用事务。舰队离开常规星系，直到战损结算后返回。 */
export async function deployFleet(game: GameServer, q: Queryable, raid: RaidRow, template: RaidTemplateConfig, pilotId: number, fleetId: number): Promise<RaidFleetState> {
  const fleet = await fleetById(q, fleetId, true);
  const role = fleet?.owner_type === 'playerFaction' ? await factionRoleOf(game, q, pilotId) : null;
  if (!fleet || !await mayDeploy(game, q, pilotId, fleet, role)) return bail('NO_PERMISSION', { reason: 'raidFleetOwner' });
  if (!canDepart(raid, fleet)) {
    return bail('INVALID_INPUT', { reason: 'raidFleetUnavailable' });
  }
  const squads = await squadronsOf(q, [fleetId]);
  const initialCount = sizeOf(squads);
  if (!initialCount || initialCount > game.pack.raid.maxNpcShips) return bail('INVALID_INPUT', { reason: 'raidFleetSize', max: game.pack.raid.maxNpcShips });
  const wings: WingSquad[] = [];
  for (const [index, squad] of squads.entries()) {
    const crewService = crewRoster(squad.crew_service, squad.count, squad.crew_grade);
    const sim = buildSquad(game.pack, { id: squad.id, fleetId, ownerId: pilotId, typeKey: squad.type_key,
      count: squad.count, pool: squad.hp_pool, crewService });
    const fitting = standardFittingOf(game.pack, squad.type_key);
    if (!sim || !fitting || !eligibleHull(game, template, squad.type_key)) return bail('NO_PERMISSION', { reason: 'raidFleetClass' });
    wings.push({
      id: squad.id, fitting, grade: squad.crew_grade,
      ships: sim.ships.map((hp, slot) => ({
        pos: { x: -2200 - slot * 500, y: 0, z: index * 2200 },
        hp: { shield: hp.s, armor: hp.a, structure: hp.h },
        crewService: crewService[slot],
      })),
    });
  }
  await updateFleet(q, fleetId, { system_id: raid.private_system_id!, status: 'combat' }, game.now());
  return { fleetId, fleetName: fleet.name, ownerId: fleet.owner_id, pilotId, initialCount, squads: wings };
}

export async function releaseFleet(q: Queryable, raid: RaidRow, state: RaidFleetState, now: number): Promise<boolean> {
  const fleet = await fleetById(q, state.fleetId, true);
  if (!fleet || fleet.system_id !== raid.private_system_id) return false;
  const survivors = new Map(state.squads.map((wing) => [wing.id, wing.ships]));
  let count = 0;
  for (const squad of await squadronsOf(q, [fleet.id])) {
    const ships = survivors.get(squad.id) ?? [];
    count += ships.length;
    if (!ships.length) {
      await deleteSquadron(q, squad.id);
      continue;
    }
    const hpPool = { shield: 0, armor: 0, hull: 0 };
    for (const { hp } of ships) {
      hpPool.shield += hp.shield;
      hpPool.armor += hp.armor;
      hpPool.hull += hp.structure;
    }
    await updateSquadron(q, squad.id, { count: ships.length, hpPool, crewService: ships.map((ship) => ship.crewService) }, now);
  }
  if (count) await updateFleet(q, fleet.id, { system_id: raid.system_id, status: 'garrison', orders: [] }, now);
  else await deleteFleet(q, fleet.id);
  return true;
}

/** 雇佣舰船仍使用指挥视角、阵型和攻击指令。铺开时血量沿用中队存量。 */
export class RaidWing {
  private readonly entityIds = new Map<number, number[]>();
  private readonly wingIds = new Set<number>();

  constructor(private readonly sys: StarSystem, private readonly state: RaidFleetState) {
    for (const squad of state.squads) {
      if (!squad.ships.length) continue;
      const live = sys.ai.createSquadron(sys, {
        name: state.fleetName, owner: state.pilotId, side: 'player', fitting: squad.fitting,
        crewGrade: squad.grade, crewService: squad.ships.map((ship) => ship.crewService),
        count: squad.ships.length, pos: squad.ships[0].pos,
      });
      this.entityIds.set(squad.id, live.shipIds);
      for (const [index, id] of live.shipIds.entries()) {
        this.wingIds.add(id);
        const ship = sys.ship(id)!;
        const { hp, pos } = squad.ships[index];
        ship.pos = { ...pos };
        ship.hp = { shield: Math.min(ship.hpMax.shield, hp.shield), armor: Math.min(ship.hpMax.armor, hp.armor), structure: Math.min(ship.hpMax.structure, hp.structure) };
      }
    }
  }

  lostShip(id: number): boolean { return this.wingIds.delete(id); }

  advanceCrew(dt: number): boolean {
    let promoted = false;
    for (const id of this.wingIds) {
      const ship = this.sys.ship(id);
      if (ship?.crewService == null || ship.lastCombatAt <= this.sys.time - dt) continue;
      const previous = ship.crewService;
      ship.crewService = trainedCrew(previous, dt);
      if (crewGradeOf(previous) !== crewGradeOf(ship.crewService)) promoted = true;
    }
    return promoted;
  }

  attemptTackle(): void {
    for (const id of this.wingIds) {
      const ship = this.sys.ship(id);
      if (!ship) continue;
      const target = this.sys.ship(ship.activeTarget);
      if (!target?.threat || !isLocked(this.sys, ship, target.id)) continue;
      for (const module of ship.modules) {
        if ((module.type.family === 'warpScrambler' || module.type.family === 'warpDisruptor') && !module.active) {
          this.sys.activateModule(ship.id, module.slot, target.id);
        }
      }
    }
  }

  snapshot(): RaidFleetState {
    return {
      ...this.state,
      squads: this.state.squads.map((squad) => ({
        ...squad,
        ships: (this.entityIds.get(squad.id) ?? []).flatMap((id) => {
          const ship = this.sys.ship(id);
          return ship && this.wingIds.has(id) ? [{ hp: { ...ship.hp }, pos: { ...ship.pos }, crewService: ship.crewService! }] : [];
        }),
      })),
    };
  }

  remove(): void {
    for (const id of this.wingIds) this.sys.removeEntity(id);
    this.wingIds.clear();
  }
}
