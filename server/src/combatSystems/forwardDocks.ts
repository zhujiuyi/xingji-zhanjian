import type { ConfigPack, StationType } from '@xj/shared/config/types';
import type { SupplyCoverageView } from '@xj/shared/military/types';
import type { StationDef } from '@xj/shared/world/starMap';
import { add, dist } from '@xj/shared/math/vec3';
import { ledger, locKey } from '../db/repos/itemRepo';
import type { ItemRow } from '../db/rows';
import type { GameServer } from '../game';
import { expireForwardDock, readyForwardDocks } from '../space/craft';
import type { ShipEntity } from '../space/entity';
import type { StarSystem } from '../space/starSystem';
import { spendShipSupply } from './consumables';

export const FORWARD_DOCK_TYPE = 'temporary_forward_dock';
const STATION_OFFSET = 6_000_000_000_000;
const FUEL_SECONDS = 3_600;
const RADIUS = 1_500;
const DOCK_CLASSES = new Set<ShipEntity['shipType']['class']>(['capsule', 'frigate', 'destroyer', 'cruiser']);

interface LiveDock {
  stationId: number;
  sys: StarSystem;
  craft: ShipEntity;
  fuelUntil: number;
}
interface EvacuatedShip { id: number; owner_character_id: number; pilot_character_id: number | null }
interface RecoveryPilot { id: number; clone_base_station_id: number }

const registries = new WeakMap<GameServer, ForwardDocks>();
export const forwardDocksOf = (game: GameServer): ForwardDocks => registries.get(game)!;

function defineStationType(pack: ConfigPack): void {
  if (Object.hasOwn(pack.stations, FORWARD_DOCK_TYPE)) return;
  const type: StationType = { key: FORWARD_DOCK_TYPE, owner: 'independent', model: '前线船坞', radius: RADIUS, services: ['fitting', 'repair'], realtimeCommand: true };
  Object.defineProperty(pack.stations, FORWARD_DOCK_TYPE, { value: type, configurable: true });
}

export function registerForwardDocks(game: GameServer): ForwardDocks {
  const docks = new ForwardDocks(game);
  registries.set(game, docks);
  defineStationType(game.pack);
  game.onBoot('forwardDockEvacuation', async () => {
    const old = await game.db.query<{ station_id: number; system_id: number }>('select station_id, system_id from forward_dock order by station_id');
    for (const row of old) {
      const id = Number(row.station_id);
      await docks.evacuate(id, Number(row.system_id));
      delete (game.map.stations as Record<number, StationDef>)[id];
    }
  });
  return docks;
}

/** 舰载临时设施沿部署物生命周期。关闭或开服清理时退回舰船及物品。 */
export class ForwardDocks {
  private readonly live = new Map<number, LiveDock>();

  constructor(private readonly game: GameServer) {}

  async sync(sys: StarSystem): Promise<void> {
    if (!this.game.map.systems[sys.layout.systemId]) return;
    const ready = readyForwardDocks(sys);
    const ids = new Set(ready.map((row) => row.ship.id));
    for (const dock of [...this.live.values()]) if (dock.sys === sys && !ids.has(dock.craft.id)) await this.close(dock);
    for (const { ship, parent } of ready) {
      const dock = this.live.get(ship.id);
      if (dock && dock.fuelUntil > sys.time) continue;
      const stationId = STATION_OFFSET + ship.id;
      if (!await spendShipSupply(this.game, sys, parent, 'fuel_rod', 'forwardDockFuel', dock ? undefined : async (q) => {
        await q.query('insert into forward_dock (station_id, system_id) values ($1,$2) on conflict do nothing', [stationId, sys.layout.systemId]);
      })) {
        if (dock) await this.close(dock);
        expireForwardDock(sys, ship.id);
        continue;
      }
      if (dock) dock.fuelUntil = sys.time + FUEL_SECONDS;
      else this.open(sys, ship, parent, stationId);
    }
  }

  async closeSystem(sys: StarSystem): Promise<void> {
    for (const dock of [...this.live.values()]) if (dock.sys === sys) await this.close(dock);
  }

  suppliesFleet(fleetId: number, systemId: number, range: number): boolean {
    for (const dock of this.live.values()) {
      if (dock.sys.layout.systemId !== systemId || !dock.craft.forwardDockOnline) continue;
      for (const squad of dock.sys.ai.squadrons.values()) {
        if (squad.fleet?.id !== fleetId || squad.owner !== dock.craft.owner) continue;
        if (squad.shipIds.some((id) => {
          const ship = dock.sys.ship(id);
          return ship != null && dist(ship.pos, dock.craft.pos) <= range;
        })) return true;
      }
    }
    return false;
  }

  supplySites(charId: number, rangeM: number): SupplyCoverageView['sources'] {
    return [...this.live.values()].flatMap((dock) => {
      if (!dock.craft.forwardDockOnline || dock.craft.owner !== charId) return [];
      const station = this.game.map.stations[dock.stationId];
      return station ? [{ kind: 'forwardDock' as const, stationId: dock.stationId, systemId: station.systemId, name: station.name, rangeM }] : [];
    });
  }

  private open(sys: StarSystem, craft: ShipEntity, parent: ShipEntity, stationId: number): void {
    const name = `${parent.name} · 前线船坞`;
    const systemId = sys.layout.systemId;
    const pos = add(craft.pos, { x: RADIUS, y: 0, z: 0 });
    const station: StationDef = { id: stationId, name, systemId, pos, stationType: FORWARD_DOCK_TYPE, ownerFaction: null, exitDir: { x: 1, y: 0, z: 0 } };
    Object.defineProperty(this.game.map.stations, stationId, { value: station, configurable: true });
    const dockAccess = (pilot: ShipEntity) => {
      if (!pilot.isPlayerShip || pilot.owner == null || parent.owner == null || !DOCK_CLASSES.has(pilot.shipType.class)
        || !craft.forwardDockOnline || sys.ship(craft.id) !== craft) return false;
      const group = sys.playerGroupOf(pilot.owner);
      return pilot.owner === parent.owner || group != null && group === sys.playerGroupOf(parent.owner);
    };
    sys.entities.set(stationId, { kind: 'celestial', id: stationId, staticId: stationId, celestial: 'station',
      stationType: FORWARD_DOCK_TYPE, name, typeKey: FORWARD_DOCK_TYPE, visual: '', radius: RADIUS, pos, vel: { x: 0, y: 0, z: 0 }, dockAccess });
    craft.forwardDockOnline = true;
    this.live.set(craft.id, { stationId, sys, craft, fuelUntil: sys.time + FUEL_SECONDS });
  }

  private async close(dock: LiveDock): Promise<void> {
    dock.craft.forwardDockOnline = false;
    dock.sys.removeEntity(dock.stationId);
    await this.evacuate(dock.stationId, dock.sys.layout.systemId);
    delete (this.game.map.stations as Record<number, StationDef>)[dock.stationId];
    this.live.delete(dock.craft.id);
  }

  async evacuate(stationId: number, systemId: number): Promise<void> {
    const local = this.game.map.systems[systemId]?.stationIds[0];
    const result = await this.game.db.tx(async (q) => {
      const ships = await q.query<EvacuatedShip>('select id, owner_character_id, pilot_character_id from ship where station_id=$1 for update', [stationId]);
      const items = await q.query<ItemRow>("select * from item where location_type='hangar' and location_id=$1 and owner_type='character' for update", [stationId]);
      const owners = [...new Set([...ships.map((ship) => Number(ship.owner_character_id)), ...items.map((item) => Number(item.owner_id))])];
      const pilots = owners.length ? await q.query<RecoveryPilot>('select id, clone_base_station_id from character where id=any($1::bigint[])', [owners]) : [];
      const destinations = new Map(pilots.map((pilot) => [Number(pilot.id), local ?? Number(pilot.clone_base_station_id)]));
      const at = this.game.now();
      for (const ship of ships) {
        const dest = destinations.get(Number(ship.owner_character_id))!;
        await q.query("update ship set station_id=$2, system_id=$3, space_state='docked', updated_at=$4 where id=$1",
          [ship.id, dest, this.game.map.stations[dest].systemId, at]);
      }
      for (const item of items) {
        const dest = destinations.get(Number(item.owner_id))!;
        const from = locKey('hangar', stationId);
        const to = locKey('hangar', dest);
        const entry = { itemId: item.id, typeKey: item.type_key, ownerId: item.owner_id, code: 'MOVE' as const, refType: 'forwardDockEvacuation', refId: stationId, at };
        await ledger(q, { ...entry, delta: -item.quantity, from, to });
        await q.query('update item set location_id=$2, updated_at=$3 where id=$1', [item.id, dest, at]);
        await ledger(q, { ...entry, delta: item.quantity, to, from });
      }
      await q.query('delete from forward_dock where station_id=$1', [stationId]);
      return { ships, destinations };
    });
    for (const ship of result.ships) {
      this.game.universe.removeShip(Number(ship.id));
      const session = ship.pilot_character_id == null ? undefined : this.game.sessions.get(Number(ship.pilot_character_id));
      const dest = result.destinations.get(Number(ship.owner_character_id));
      if (session?.shipId === Number(ship.id) && dest != null) this.game.enterDocked(session, dest);
    }
    for (const [characterId, dest] of result.destinations) {
      this.game.push(characterId, ['ships', 'inventory']);
      this.game.notify(characterId, 'important', `前线船坞关闭，舰船和物品已转至${this.game.map.stations[dest].name}`);
    }
  }
}
