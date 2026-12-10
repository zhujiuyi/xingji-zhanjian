import { FACTION_NAME, type FactionKey } from '@xj/shared/config/types';
import { encodeFleetOwner } from '@xj/shared/military/types';
import { isNpcFactionKey } from '@xj/shared/nation/types';
import type { Squadron } from '../ai/npcAi';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';
import { deleteSquadron, insertSquadron, type HpPool, type SquadronRow, updateSquadron } from '../military/fleetRepo';
import type { ShipEntity, StructureEntity } from '../space/entity';
import type { StarSystem } from '../space/starSystem';
import { addReplenish, insertNpcFleet, type OutpostRow } from './armyRepo';

interface GuardHealth {
  count: number;
  hpPool: HpPool;
}

export interface OutpostGuard {
  row: SquadronRow;
  group: Squadron;
  ships: ShipEntity[];
  saved: GuardHealth;
}

export async function createOutpostGarrison(game: GameServer, q: Queryable, row: OutpostRow, faction: FactionKey, at: number): Promise<number> {
  const { ownerId } = encodeFleetOwner({ type: 'npcFaction', faction });
  const fleetId = await insertNpcFleet(q, { ownerId, name: `${FACTION_NAME[faction]}边境据点守军`, systemId: row.system_id, stationId: null, at });
  const army = game.pack.npcArmy;
  const template = army.outpost.garrison;
  for (const ship of army.formations[faction][template]) {
    await insertSquadron(q, { fleetId, typeKey: ship.typeKey, count: ship.count, crewGrade: army.crewGrade[template], at });
  }
  return fleetId;
}

function health(ships: readonly ShipEntity[]): GuardHealth {
  const survivors = ships.filter((ship) => !ship.destroyed);
  const full = survivors.every((ship) => ship.hp.shield === ship.hpMax.shield && ship.hp.armor === ship.hpMax.armor && ship.hp.structure === ship.hpMax.structure);
  const hpPool = full ? {} : {
    shield: Math.round(survivors.reduce((sum, ship) => sum + ship.hp.shield, 0)),
    armor: Math.round(survivors.reduce((sum, ship) => sum + ship.hp.armor, 0)),
    hull: Math.round(survivors.reduce((sum, ship) => sum + ship.hp.structure, 0)),
  };
  return { count: survivors.length, hpPool };
}

export function spawnOutpostGuard(sys: StarSystem, body: StructureEntity, row: SquadronRow, slot: number, faction?: string): OutpostGuard | null {
  const fit = Object.values(sys.pack.fittings).find(({ shipType }) => shipType === row.type_key);
  if (!fit || row.count <= 0) return null;
  const pos = { ...body.pos, x: body.pos.x + 4_000 + slot * 1_500, z: body.pos.z + 5_000 };
  const group = sys.ai.createSquadron(sys, {
    name: '边境据点守军', owner: null, side: 'player', fitting: fit.key, count: row.count, pos, crewGrade: row.crew_grade,
    order: { kind: 'moveTo', pos },
  });
  const ships = group.shipIds.map((id) => sys.ship(id)!);
  for (const ship of ships) {
    if (isNpcFactionKey(faction)) ship.npcFaction = faction;
    ship.wreckFleetId = row.fleet_id;
    ship.wreckSquadronId = row.id;
    ship.hp = {
      shield: Math.min(ship.hpMax.shield, (row.hp_pool.shield ?? ship.hpMax.shield * row.count) / row.count),
      armor: Math.min(ship.hpMax.armor, (row.hp_pool.armor ?? ship.hpMax.armor * row.count) / row.count),
      structure: Math.min(ship.hpMax.structure, (row.hp_pool.hull ?? ship.hpMax.structure * row.count) / row.count),
    };
  }
  return { row, group, ships, saved: health(ships) };
}

export function dismissOutpostGuard(sys: StarSystem, guard: OutpostGuard): void {
  for (const ship of guard.ships) sys.removeEntity(ship.id);
}

export function changedGuards(guards: Iterable<OutpostGuard>): { guard: OutpostGuard; next: GuardHealth }[] {
  const updates: { guard: OutpostGuard; next: GuardHealth }[] = [];
  for (const guard of guards) {
    const next = health(guard.ships);
    const { saved } = guard;
    if (next.count !== saved.count || next.hpPool.shield !== saved.hpPool.shield || next.hpPool.armor !== saved.hpPool.armor || next.hpPool.hull !== saved.hpPool.hull) {
      updates.push({ guard, next });
    }
  }
  return updates;
}

export async function saveOutpostGuards(game: GameServer, q: Queryable, outpost: OutpostRow, updates: ReturnType<typeof changedGuards>, now: number): Promise<void> {
  for (const { guard, next } of updates) {
    const { row, saved } = guard;
    if (!next.count) await deleteSquadron(q, row.id);
    else await updateSquadron(q, row.id, next, now);
    await addReplenish(q, { faction: outpost.faction_key, regionId: game.map.systems[outpost.system_id].regionId,
      target: `fleet:${row.fleet_id}`, typeKey: row.type_key, count: saved.count - next.count, at: now });
  }
}
