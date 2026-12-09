import { SHIP_HOLD_LOCATIONS } from '@xj/shared/asset/types';
import type { Queryable } from '../db/db';
import { ledger, locKey } from '../db/repos/itemRepo';
import type { ItemRow, LocationType } from '../db/rows';

/**
 * 玩家空间站的仓储（M5 任务 12）：办公室计数、被毁 / 拆除时清理站内的舰船、军团办公室、订单、制造作业、克隆基地、领地仓库。
 * 都在调用方事务里执行。
 */

/** 物品销毁（流水 DESTROY，关联建筑） */
async function destroyItem(q: Queryable, it: ItemRow, structureId: number, at: number): Promise<void> {
  await q.query(`delete from item where id = $1`, [it.id]);
  await ledger(q, {
    itemId: Number(it.id),
    typeKey: it.type_key,
    delta: -Number(it.quantity),
    ownerId: Number(it.owner_id),
    from: locKey(it.location_type, Number(it.location_id)),
    code: 'DESTROY',
    refType: 'structure',
    refId: structureId,
    at,
  });
}

async function itemsAt(q: Queryable, locType: LocationType, ids: number[]): Promise<ItemRow[]> {
  if (!ids.length) return [];
  return q.query<ItemRow>(`select * from item where location_type = $1 and location_id = any($2::bigint[]) order by id for update`, [locType, ids]);
}

/** 本站的军团办公室数（开办公室时检查空间站的办公室上限） */
export async function officeCountAt(q: Queryable, stationId: number): Promise<number> {
  const [r] = await q.query<{ n: number }>(`select count(*)::int as n from corp_office where station_id = $1`, [stationId]);
  return Number(r?.n ?? 0);
}

/** 销毁停在站里的舰船和所有舱位物品。返回受影响的驾驶员或所有者。 */
export async function destroyDockedShips(
  q: Queryable, stationId: number, structureId: number, at: number, cancelPolicy?: (shipId: number) => Promise<void>,
): Promise<number[]> {
  const ships = await q.query<{ id: number; owner_character_id: number; pilot_character_id: number | null }>(
    `select id, owner_character_id, pilot_character_id from ship where station_id = $1 order by id for update`,
    [stationId],
  );
  const chars = new Set<number>();
  for (const s of ships) {
    const id = Number(s.id);
    const items = await q.query<ItemRow>(`select * from item where location_type=any($2::text[]) and location_id=$1 order by id for update`, [id, ['fitted', ...SHIP_HOLD_LOCATIONS]]);
    await q.query(`delete from ship_fitting where ship_id = $1`, [id]);
    for (const it of items) await destroyItem(q, it, structureId, at);
    await cancelPolicy?.(id);
    await q.query(`delete from ship where id = $1`, [id]);
    chars.add(Number(s.pilot_character_id ?? s.owner_character_id));
  }
  return [...chars];
}

/** 本站的军团办公室：军团仓库物品销毁，删分区和办公室；返回受影响的军团 */
export async function removeOffices(q: Queryable, stationId: number, structureId: number, at: number): Promise<number[]> {
  const offices = await q.query<{ id: number; corp_id: number }>(`select id, corp_id from corp_office where station_id = $1 order by id for update`, [stationId]);
  if (!offices.length) return [];
  const divs = await q.query<{ id: number }>(`select id from corp_hangar_division where station_id = $1`, [stationId]);
  for (const it of await itemsAt(q, 'corpHangar', divs.map((d) => Number(d.id)))) await destroyItem(q, it, structureId, at);
  await q.query(`delete from corp_hangar_division where station_id = $1`, [stationId]);
  await q.query(`delete from corp_office where station_id = $1`, [stationId]);
  // 领地仓库设在这里的军团：清空设置（需要重新指定）
  await q.query(`update territory_settings set warehouse_station_id = null, warehouse_division = null, updated_at = $2 where warehouse_station_id = $1`, [stationId, at]);
  return [...new Set(offices.map((o) => Number(o.corp_id)))];
}

/** 本站挂着的玩家订单：卖单托管物品销毁，买单托管余额由调用方退回；订单改为已撤销。返回订单 */
export async function closeOrdersAt(q: Queryable, stationId: number, structureId: number, at: number): Promise<{ id: number; character_id: number; is_buy: boolean }[]> {
  const orders = await q.query<{ id: number; character_id: number; is_buy: boolean }>(
    `select id, character_id, is_buy from market_order where station_id = $1 and state = 'open' and character_id is not null order by id for update`,
    [stationId],
  );
  const sells = orders.filter((o) => !o.is_buy).map((o) => Number(o.id));
  for (const it of await itemsAt(q, 'order', sells)) await destroyItem(q, it, structureId, at);
  if (orders.length) await q.query(`update market_order set state = 'cancelled' where id = any($1::bigint[])`, [orders.map((o) => Number(o.id))]);
  return orders.map((o) => ({ id: Number(o.id), character_id: Number(o.character_id), is_buy: !!o.is_buy }));
}

/** 本站进行中的制造 / 科研作业：托管的材料和蓝图销毁，作业改为已取消。返回作业的角色 */
export async function cancelJobsAt(q: Queryable, stationId: number, structureId: number, at: number): Promise<number[]> {
  const jobs = await q.query<{ id: number; character_id: number }>(`select id, character_id from industry_job where station_id = $1 and status = 'active' order by id for update`, [stationId]);
  if (!jobs.length) return [];
  for (const it of await itemsAt(q, 'industry', jobs.map((j) => Number(j.id)))) await destroyItem(q, it, structureId, at);
  await q.query(`update industry_job set status = 'cancelled', finished_at = $2 where id = any($1::bigint[])`, [jobs.map((j) => Number(j.id)), at]);
  return [...new Set(jobs.map((j) => Number(j.character_id)))];
}

/** 克隆基地设在本站的角色（调用方改回出身势力的新手空间站） */
export async function cloneBasesAt(q: Queryable, stationId: number): Promise<{ id: number; origin_faction: string }[]> {
  return (await q.query<{ id: number; origin_faction: string }>(`select id, origin_faction from character where clone_base_station_id = $1 for update`, [stationId])).map((r) => ({
    id: Number(r.id),
    origin_faction: r.origin_faction,
  }));
}

export async function setCloneBase(q: Queryable, charId: number, stationId: number, at: number): Promise<void> {
  await q.query(`update character set clone_base_station_id = $2, updated_at = $3 where id = $1`, [charId, stationId, at]);
}
