import type { Queryable } from '../db/db';
import { ledger, locKey } from '../db/repos/itemRepo';
import type { ItemRow, LocationType, ShipRow } from '../db/rows';

export function technologyPolity(row: ItemRow | ShipRow | null): string | null {
  return row?.replica_of ?? null;
}

/** 整堆原地转移。原件的研究等级、剩余次数和势力标记随原物品编号保留。 */
export async function moveTechnologyItem(
  q: Queryable,
  item: ItemRow,
  dest: { ownerType: string; ownerId: number; locationType: LocationType; locationId: number },
  code: string,
  at: number,
  ref?: { type: string; id: number },
): Promise<number> {
  const from = locKey(item.location_type, item.location_id);
  const to = locKey(dest.locationType, dest.locationId);
  const entry = { itemId: item.id, typeKey: item.type_key, from, to, code, at, refType: ref?.type, refId: ref?.id };
  await q.query(`update item set owner_type=$2,owner_id=$3,location_type=$4,location_id=$5,updated_at=$6 where id=$1`,
    [item.id, dest.ownerType, dest.ownerId, dest.locationType, dest.locationId, at]);
  await ledger(q, { ...entry, ownerId: item.owner_id, delta: -item.quantity });
  await ledger(q, { ...entry, ownerId: dest.ownerId, delta: item.quantity });
  return item.id;
}
