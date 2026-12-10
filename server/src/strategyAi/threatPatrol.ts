import type { FactionKey } from '@xj/shared/config/types';
import { systemGraph } from '@xj/shared/world/starMap';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';
import { controlOf } from '../territory/control';
import { logsOf } from './aiRepo';

const DAY = 86_400_000;

/** 只派队清剿边境附近的无主星系。以海盗威胁和巢穴规模排序。 */
export async function threatPatrolTargets(game: GameServer, q: Queryable, faction: FactionKey, now: number): Promise<{ systemId: number; urgency: number; value: number }[]> {
  if ((await logsOf(q, faction, { kind: 'clearThreat', since: now - DAY, limit: 1 })).length) return [];
  const territory = controlOf(game);
  const graph = systemGraph(game.map);
  const borders = new Map<number, number>();
  for (const owned of territory.systemsOf(faction)) {
    for (const neighbor of graph.get(owned) ?? []) {
      const zone = game.map.regions[game.map.systems[neighbor].regionId].zone;
      if (territory.systemController(neighbor) == null && (zone === 'nearWild' || zone === 'deepWild')) {
        borders.set(neighbor, (borders.get(neighbor) ?? 0) + 1);
      }
    }
  }
  if (!borders.size) return [];
  const nests = await q.query<{ system_id: number; swarm_level: number }>(
    `select system_id,swarm_level from world_native_system where system_id=any($1::bigint[])`, [[...borders.keys()]]);
  const pirates = await q.query<{ region_id: number; threat: number }>(`select region_id,threat from world_pirate_region`);
  const pirateThreat = new Map(pirates.map((row) => [Number(row.region_id), row.threat]));
  const swarms = new Map(nests.map((row) => [Number(row.system_id), row.swarm_level]));
  const trigger = game.pack.worldEvent.pirates.incursionAt;
  return [...borders].flatMap(([systemId, neighbors]) => {
    const threat = pirateThreat.get(game.map.systems[systemId].regionId) ?? 0;
    const swarm = swarms.get(systemId) ?? 0;
    return threat >= trigger || swarm >= 3 ? [{ systemId, urgency: Math.min(8, threat / 20 + swarm), value: Math.min(3, neighbors) }] : [];
  });
}
