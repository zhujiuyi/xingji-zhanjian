import type { FactionKey } from '@xj/shared/config/types';
import { encodeFleetOwner } from '@xj/shared/military/types';
import type { StarMap } from '@xj/shared/world/starMap';
import type { Queryable } from '../db/db';
import { npcFleetFaction } from '../faction/standingCombat';
import type { FleetRow } from '../military/fleetRepo';
import { addReplenish } from './armyRepo';

type NobleFief = { id: number; rank: number; kind: string; target_id: number };

/** 在本次军务已有的出兵预算内，为符合地域的贵族调配舰队。 */
export async function assignNobleFleets(q: Queryable, map: StarMap, faction: FactionKey, fleetIds: readonly number[], regions?: readonly number[], limit = fleetIds.length): Promise<number[]> {
  if (!fleetIds.length) return [];
  // 按同一顺序锁定贵族，再锁舰队。每位贵族只能有一支私兵，舰队保持原有所有者和中队。
  const fiefs = await q.query<NobleFief>(`select n.id,n.rank,f.kind,f.target_id
    from npc_noble n join fief f on f.holder_type='noble' and f.holder_id=n.id and f.faction_key=n.faction_key
    where n.faction_key=$1 and n.removed_at is null order by n.id,f.id for update of n`, [faction]);
  const eligible = new Map<number, NobleFief & { region: number }>();
  for (const fief of fiefs.sort((a, b) => b.rank - a.rank)) {
    const id = Number(fief.id);
    const systemId = fief.kind === 'system' ? fief.target_id : map.planets[fief.target_id]?.systemId;
    const region = fief.kind === 'region' ? Number(fief.target_id) : systemId == null ? undefined : map.systems[systemId]?.regionId;
    if (!eligible.has(id) && region != null && map.regions[region] && (regions == null || regions.includes(region))) eligible.set(id, { ...fief, region });
  }
  if (!eligible.size) return [];
  const assigned = await q.query<{ noble_private_id: number }>(`select noble_private_id from fleet where noble_private_id=any($1::bigint[])`, [[...eligible.keys()]]);
  const seated = new Set(assigned.map((fleet) => Number(fleet.noble_private_id)));
  const owner = encodeFleetOwner({ type: 'npcFaction', faction }).ownerId;
  const locked = await q.query<{ id: number; noble_private_id: number | null }>(`select id,noble_private_id from fleet
    where id=any($1::bigint[]) and owner_id=$2 and owner_type='npcFaction' and status<>'combat' order by id for update`, [fleetIds, owner]);
  const byId = new Map(locked.map((fleet) => [Number(fleet.id), fleet]));
  const candidates = [...new Set(fleetIds)].flatMap((id) => byId.get(id) ?? []);
  const pledged = candidates.filter((fleet) => fleet.noble_private_id != null && eligible.has(Number(fleet.noble_private_id)))
    .slice(0, limit).map((fleet) => Number(fleet.id));
  const vacant = candidates.filter((row) => row.noble_private_id == null);
  const nobles = [...eligible.values()].filter((row) => !seated.has(Number(row.id)));
  const count = Math.min(vacant.length, nobles.length, limit - pledged.length);
  for (let i = 0; i < count; i++) {
    const fleet = vacant[i];
    const noble = nobles[i];
    await q.query(`update fleet set noble_private_id=$2,noble_depot_region_id=$3 where id=$1`, [fleet.id, noble.id, noble.region]);
    pledged.push(Number(fleet.id));
  }
  return pledged;
}

export async function recordNobleFleetLoss(q: Queryable, fleet: FleetRow, typeKey: string, count: number, at: number): Promise<void> {
  if (fleet.noble_private_id == null || fleet.noble_depot_region_id == null || count <= 0) return;
  const faction = npcFleetFaction(fleet.owner_id);
  if (faction) await addReplenish(q, { faction, regionId: fleet.noble_depot_region_id, target: `fleet:${fleet.id}`, typeKey, count, at });
}
