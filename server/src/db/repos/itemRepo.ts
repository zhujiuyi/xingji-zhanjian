import type { Queryable } from '../db';
import type { ItemRow, LocationType } from '../rows';

export interface NewItem {
  typeKey: string;
  quantity: number;
  ownerId: number;
  ownerType?: string;
  locationType: LocationType;
  locationId: number;
  packaged?: boolean;
  bound?: boolean;
  replicaOf?: string | null;
}

export const locKey = (t: string, id: number) => `${t}:${id}`;

/**
 * 物品流水（只增不改，《技术方案》3.7）。
 * at = 流水时间（UTC 毫秒），经济模块传 game.now()（审计、经济报表按它统计）；不传为 Date.now()。
 */
export async function ledger(
  q: Queryable,
  e: {
    itemId: number;
    typeKey: string;
    delta: number;
    ownerId: number;
    from?: string | null;
    to?: string | null;
    code: string;
    refType?: string;
    refId?: number;
    at?: number;
  },
): Promise<void> {
  await q.query(
    `insert into item_ledger (item_id, type_key, delta, owner_id, from_loc, to_loc, code, ref_type, ref_id, at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [e.itemId, e.typeKey, e.delta, e.ownerId, e.from ?? null, e.to ?? null, e.code, e.refType ?? null, e.refId ?? null, e.at ?? Date.now()],
  );
}

/** 新建一堆物品并记流水（来源代码 code，例如 NEW_CHAR、GM）。at = 流水时间（经济模块传 game.now()），不传为 Date.now()。 */
export async function createItem(q: Queryable, it: NewItem, code: string, at?: number): Promise<ItemRow> {
  const now = Date.now();
  const [r] = await q.query<ItemRow>(
    `insert into item (type_key, quantity, owner_type, owner_id, location_type, location_id, packaged, bound, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9) returning *`,
    [it.typeKey, it.quantity, it.ownerType ?? 'character', it.ownerId, it.locationType, it.locationId, !!it.packaged, !!it.bound, now],
  );
  if (it.replicaOf) {
    await q.query(`update item set replica_of=$2,bound=true where id=$1`, [r.id, it.replicaOf]);
    r.replica_of = it.replicaOf;
    r.bound = true;
  }
  await ledger(q, { itemId: r.id, typeKey: r.type_key, delta: r.quantity, ownerId: r.owner_id, to: locKey(r.location_type, r.location_id), code, at });
  return r;
}

export async function itemsAt(q: Queryable, locationType: LocationType, locationId: number): Promise<ItemRow[]> {
  return q.query<ItemRow>(`select * from item where location_type = $1 and location_id = $2 order by id`, [locationType, locationId]);
}

export async function itemsOfOwner(q: Queryable, ownerId: number): Promise<ItemRow[]> {
  return q.query<ItemRow>(`select * from item where owner_type = 'character' and owner_id = $1 order by id`, [ownerId]);
}

/** 加行锁读取（事务内使用）。 */
export async function lockItems(q: Queryable, ids: number[]): Promise<ItemRow[]> {
  if (!ids.length) return [];
  return q.query<ItemRow>(`select * from item where id = any($1::bigint[]) order by id for update`, [ids]);
}
