import type { NationTreasuryLogKind } from '@xj/shared/nation/types';
import type { Queryable } from '../db/db';
import { createItem, ledger, locKey } from '../db/repos/itemRepo';
import type { ItemRow, LocationType } from '../db/rows';

/**
 * 金库流水、仓库标价、势力仓库物品的仓储层（M6 任务 5；表 nation_treasury_log、nation_price 见迁移 0029）。
 * 势力仓库：item.location_type = 'factionHangar'，location_id = 势力核心空间站编号，owner_type = 'playerFaction'，owner_id = 势力编号（0025 约定）。
 */

export const FACTION_HANGAR = 'factionHangar' as LocationType;
export const FACTION_OWNER = 'playerFaction';

export interface TreasuryLogRow {
  id: number;
  faction_id: number;
  character_id: number | null;
  kind: NationTreasuryLogKind;
  amount: number;
  at: number;
}

export async function insertTreasuryLog(q: Queryable, l: { factionId: number; charId: number | null; kind: NationTreasuryLogKind; amount: number; at: number }): Promise<number> {
  const [r] = await q.query<{ id: number }>(`insert into nation_treasury_log (faction_id, character_id, kind, amount, at) values ($1, $2, $3, $4, $5) returning id`, [
    l.factionId,
    l.charId,
    l.kind,
    l.amount,
    l.at,
  ]);
  return Number(r.id);
}

export async function treasuryLogPage(q: Queryable, factionId: number, before: number | null, limit: number): Promise<(TreasuryLogRow & { name: string | null })[]> {
  const rows = await q.query<TreasuryLogRow & { name: string | null }>(
    `select l.*, c.name from nation_treasury_log l left join character c on c.id = l.character_id
      where l.faction_id = $1 and ($2::bigint is null or l.id < $2) order by l.id desc limit $3`,
    [factionId, before, limit],
  );
  return rows.map((r) => ({ ...r, id: Number(r.id), faction_id: Number(r.faction_id), character_id: r.character_id == null ? null : Number(r.character_id), amount: Number(r.amount), at: Number(r.at) }));
}

// —— 标价 ——

export interface PriceRow {
  type_key: string;
  contribution: number;
  coins: number;
}

export async function pricesOf(q: Queryable, factionId: number): Promise<Map<string, PriceRow>> {
  const rows = await q.query<PriceRow>(`select type_key, contribution, coins from nation_price where faction_id = $1`, [factionId]);
  return new Map(rows.map((r) => [r.type_key, { type_key: r.type_key, contribution: Number(r.contribution), coins: Number(r.coins) }]));
}

export async function upsertPrice(q: Queryable, factionId: number, typeKey: string, contribution: number, coins: number, at: number): Promise<void> {
  await q.query(
    `insert into nation_price (faction_id, type_key, contribution, coins, updated_at) values ($1, $2, $3, $4, $5)
     on conflict (faction_id, type_key) do update set contribution = excluded.contribution, coins = excluded.coins, updated_at = excluded.updated_at`,
    [factionId, typeKey, contribution, coins, at],
  );
}

export async function deletePrice(q: Queryable, factionId: number, typeKey: string): Promise<void> {
  await q.query(`delete from nation_price where faction_id = $1 and type_key = $2`, [factionId, typeKey]);
}

// —— 势力仓库物品 ——

const normItem = (r: ItemRow): ItemRow => ({ ...r, id: Number(r.id), quantity: Number(r.quantity), owner_id: Number(r.owner_id), location_id: Number(r.location_id) });

/** 势力仓库里的全部物品（按类型、编号） */
export async function warehouseItems(q: Queryable, factionId: number, stationId: number, lock = false): Promise<ItemRow[]> {
  const rows = await q.query<ItemRow>(
    `select * from item where owner_type = $1 and owner_id = $2 and location_type = $3 and location_id = $4 order by type_key, id${lock ? ' for update' : ''}`,
    [FACTION_OWNER, factionId, FACTION_HANGAR, stationId],
  );
  return rows.map(normItem);
}

/** 势力仓库里某类型的物品（加锁，按编号） */
export async function warehouseItemsOfType(q: Queryable, factionId: number, stationId: number, typeKey: string): Promise<ItemRow[]> {
  const rows = await q.query<ItemRow>(
    `select * from item where owner_type = $1 and owner_id = $2 and location_type = $3 and location_id = $4 and type_key = $5 order by id for update`,
    [FACTION_OWNER, factionId, FACTION_HANGAR, stationId, typeKey],
  );
  return rows.map(normItem);
}

/** 放进势力仓库：可堆叠的合并到同类堆（打包状态、绑定相同），否则新建行。流水 code（NATION），from = 来源位置 */
export async function putIntoWarehouse(
  q: Queryable,
  w: { factionId: number; stationId: number },
  proto: { type_key: string; packaged: boolean; bound: boolean },
  qty: number,
  stackable: boolean,
  code: string,
  from: string | null,
  at: number,
): Promise<number> {
  const to = locKey(FACTION_HANGAR, w.stationId);
  if (stackable) {
    const [same] = await q.query<ItemRow>(
      `select * from item where owner_type = $1 and owner_id = $2 and location_type = $3 and location_id = $4
         and type_key = $5 and packaged = $6 and bound = $7 order by id limit 1 for update`,
      [FACTION_OWNER, w.factionId, FACTION_HANGAR, w.stationId, proto.type_key, proto.packaged, proto.bound],
    );
    if (same) {
      await q.query(`update item set quantity = quantity + $2, updated_at = $3 where id = $1`, [same.id, qty, at]);
      await ledger(q, { itemId: Number(same.id), typeKey: same.type_key, delta: qty, ownerId: w.factionId, from, to, code, at });
      return Number(same.id);
    }
    const it = await createItem(
      q,
      { typeKey: proto.type_key, quantity: qty, ownerId: w.factionId, ownerType: FACTION_OWNER, locationType: FACTION_HANGAR, locationId: w.stationId, packaged: proto.packaged, bound: proto.bound },
      code,
      at,
    );
    return Number(it.id);
  }
  let last = 0;
  for (let i = 0; i < qty; i++) {
    const it = await createItem(
      q,
      { typeKey: proto.type_key, quantity: 1, ownerId: w.factionId, ownerType: FACTION_OWNER, locationType: FACTION_HANGAR, locationId: w.stationId, packaged: proto.packaged, bound: proto.bound },
      code,
      at,
    );
    last = Number(it.id);
  }
  return last;
}

/** 势力仓库整体搬到另一座空间站（重建势力核心后；调用方补流水） */
export async function relocateWarehouse(q: Queryable, factionId: number, from: number, to: number, at: number): Promise<{ id: number; type_key: string; quantity: number }[]> {
  const rows = await q.query<{ id: number; type_key: string; quantity: number }>(
    `update item set location_id = $4, updated_at = $5 where owner_type = $6 and owner_id = $1 and location_type = $2 and location_id = $3 returning id, type_key, quantity`,
    [factionId, FACTION_HANGAR, from, to, at, FACTION_OWNER],
  );
  return rows.map((r) => ({ id: Number(r.id), type_key: r.type_key, quantity: Number(r.quantity) }));
}
