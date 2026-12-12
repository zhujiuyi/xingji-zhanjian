import type { Queryable } from '../db/db';
import { ledger, locKey } from '../db/repos/itemRepo';
import type { ItemRow } from '../db/rows';

/**
 * 市场仓储（M2 任务 6、7）：订单、成交、托管物品与 NPC 批量挂单。市场模块里的 SQL 只写在这里和 historyRepo。
 * 单价以 0.01 币存整数；时间为 UTC 毫秒。
 */

export type OrderState = 'open' | 'filled' | 'cancelled' | 'expired';

export interface OrderRow {
  id: number;
  region_id: number;
  station_id: number;
  character_id: number | null;
  type_key: string;
  is_buy: boolean;
  price: number;
  qty_total: number;
  qty_left: number;
  range: string;
  min_qty: number;
  npc_tier: number | null;
  state: OrderState;
  issued_at: number;
  expires_at: number | null;
  last_price_change_at: number | null;
}

export interface NewOrder {
  regionId: number;
  stationId: number;
  characterId: number | null;
  typeKey: string;
  isBuy: boolean;
  price: number;
  qty: number;
  range: string;
  minQty: number;
  npcTier: number | null;
  issuedAt: number;
  expiresAt: number | null;
}

export async function insertOrder(q: Queryable, o: NewOrder): Promise<OrderRow> {
  const [r] = await q.query<OrderRow>(
    `insert into market_order (region_id, station_id, character_id, type_key, is_buy, price, qty_total, qty_left, range, min_qty, npc_tier, state, issued_at, expires_at)
     values ($1, $2, $3, $4, $5, $6, $7, $7, $8, $9, $10, 'open', $11, $12) returning *`,
    [o.regionId, o.stationId, o.characterId, o.typeKey, o.isBuy, o.price, o.qty, o.range, o.minQty, o.npcTier, o.issuedAt, o.expiresAt],
  );
  return r;
}

export async function orderById(q: Queryable, id: number): Promise<OrderRow | null> {
  const [r] = await q.query<OrderRow>(`select * from market_order where id = $1`, [id]);
  return r ?? null;
}

/** 加行锁读取订单（事务内）。 */
export async function lockOrder(q: Queryable, id: number): Promise<OrderRow | null> {
  const [r] = await q.query<OrderRow>(`select * from market_order where id = $1 for update`, [id]);
  return r ?? null;
}

/**
 * 撮合的对手单（加行锁）：同区域、同物品、open、对向、有剩余、价格交叉。
 * 对手是卖单：price ≤ limit，按价格升序；对手是买单：price ≥ limit，按价格降序；再按挂单时间、编号升序（5.3）。
 */
export async function counterOrders(
  q: Queryable,
  o: { regionId: number; typeKey: string; counterIsBuy: boolean; limitPrice: number; excludeId: number | null },
): Promise<OrderRow[]> {
  const cross = o.counterIsBuy ? 'price >= $4' : 'price <= $4';
  const dir = o.counterIsBuy ? 'desc' : 'asc';
  return q.query<OrderRow>(
    `select * from market_order
      where region_id = $1 and tech_book(type_key)=tech_book($2) and tech_roll(type_key) ${o.counterIsBuy?'<=':'>='} tech_roll($2) and is_buy = $3 and state = 'open' and qty_left > 0 and ${cross}
        and ($5::bigint is null or id <> $5)
      order by price ${dir}, issued_at asc, id asc for update`,
    [o.regionId, o.typeKey, o.counterIsBuy, o.limitPrice, o.excludeId],
  );
}

/** 成交后更新剩余量；state 给出时一并改状态。 */
export async function setOrderLeft(q: Queryable, id: number, left: number, state?: OrderState): Promise<void> {
  if (state) await q.query(`update market_order set qty_left = $2, state = $3 where id = $1`, [id, left, state]);
  else await q.query(`update market_order set qty_left = $2 where id = $1`, [id, left]);
}

export async function setOrderState(q: Queryable, id: number, state: OrderState): Promise<void> {
  await q.query(`update market_order set state = $2 where id = $1`, [id, state]);
}

/** 改价：新价格，重置时间优先（issued_at = at），记改价时间（工程决定 18）。 */
export async function setOrderPrice(q: Queryable, id: number, price: number, at: number): Promise<void> {
  await q.query(`update market_order set price = $2, issued_at = $3, last_price_change_at = $3 where id = $1`, [id, price, at]);
}

export async function countOpenOrders(q: Queryable, charId: number): Promise<number> {
  const [r] = await q.query<{ n: number }>(`select count(*)::int as n from market_order where character_id = $1 and state = 'open'`, [charId]);
  return r?.n ?? 0;
}

export async function openOrdersOf(q: Queryable, charId: number): Promise<OrderRow[]> {
  return q.query<OrderRow>(`select * from market_order where character_id = $1 and state = 'open' order by id`, [charId]);
}

/** 订单簿（有剩余的 open 订单）：卖单价格升序、买单价格降序，同价按时间。 */
export async function bookOrders(q: Queryable, regionId: number, typeKey: string): Promise<OrderRow[]> {
  return q.query<OrderRow>(
    `select * from market_order where region_id = $1 and tech_book(type_key)=tech_book($2) and state = 'open' and qty_left > 0
      order by is_buy, case when is_buy then -price else price end, issued_at, id`,
    [regionId, typeKey],
  );
}

/** 到期的玩家订单（NPC 订单 expires_at 为空，不会选中）。 */
export async function dueOrders(q: Queryable, now: number): Promise<OrderRow[]> {
  return q.query<OrderRow>(`select * from market_order where state = 'open' and expires_at <= $1 order by region_id, id`, [now]);
}

/** 订单托管中的物品（加行锁，按编号升序）。 */
export async function escrowItems(q: Queryable, orderId: number): Promise<ItemRow[]> {
  return q.query<ItemRow>(`select * from item where location_type = 'order' and location_id = $1 order by id for update`, [orderId]);
}

/** 加行锁读取一堆物品。 */
export async function lockItem(q: Queryable, itemId: number): Promise<ItemRow | null> {
  const [r] = await q.query<ItemRow>(`select * from item where id = $1 for update`, [itemId]);
  return r ?? null;
}

export interface NewTrade {
  regionId: number;
  buyOrderId: number | null;
  sellOrderId: number | null;
  buyerId: number | null;
  sellerId: number | null;
  typeKey: string;
  qty: number;
  price: number;
  amount: number;
  stationId: number;
  tax: number;
  at: number;
}

export async function insertTrade(q: Queryable, t: NewTrade): Promise<number> {
  const [r] = await q.query<{ id: number }>(
    `insert into market_trade (region_id, buy_order_id, sell_order_id, buyer_id, seller_id, type_key, qty, price, amount, station_id, tax, traded_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) returning id`,
    [t.regionId, t.buyOrderId, t.sellOrderId, t.buyerId, t.sellerId, t.typeKey, t.qty, t.price, t.amount, t.stationId, t.tax, t.at],
  );
  return r.id;
}

/** 某角色全部 open 买单的托管钱包余额合计（钱包窗口的“托管中：买单”）。 */
export async function buyEscrowOf(q: Queryable, charId: number): Promise<number> {
  const [r] = await q.query<{ s: number | null }>(
    `select coalesce(sum(w.balance), 0)::bigint as s from market_order o
       join wallet w on w.owner_type = 'order' and w.owner_id = o.id and w.division = 1
      where o.character_id = $1 and o.state = 'open' and o.is_buy`,
    [charId],
  );
  return Number(r?.s ?? 0);
}

/** 角色当前所在星系：驾驶的舰船所在星系（停靠或太空中）；没有座舰时为克隆基地所在星系（由 stationSystem 换算）。 */
export async function currentLocationOf(q: Queryable, charId: number): Promise<{ systemId: number | null; cloneStationId: number | null }> {
  const [ship] = await q.query<{ system_id: number }>(`select system_id from ship where pilot_character_id = $1`, [charId]);
  if (ship) return { systemId: ship.system_id, cloneStationId: null };
  const [c] = await q.query<{ clone_base_station_id: number }>(`select clone_base_station_id from character where id = $1`, [charId]);
  return { systemId: null, cloneStationId: c?.clone_base_station_id ?? null };
}

// —— NPC 商人（任务 7）——

/** 全部 NPC 订单（character_id 为空、open）。 */
/** 改 NPC 订单的价格（M6 任务 17：按物资库短缺率改价；不动数量和挂单时间） */
export async function setNpcOrderPrice(q: Queryable, orderId: number, price: number): Promise<void> {
  await q.query(`update market_order set price = $2 where id = $1 and character_id is null`, [orderId, price]);
}

export async function npcOrders(q: Queryable, regionId?: number): Promise<OrderRow[]> {
  return q.query<OrderRow>(
    `select * from market_order where character_id is null and npc_tier is distinct from 101 and state = 'open' and ($1::int is null or region_id = $1) order by id`,
    [regionId ?? null],
  );
}

/** 批量新建订单（NPC 首次挂单用）。返回新行（与输入同序）。 */
export async function insertOrdersBulk(q: Queryable, list: NewOrder[]): Promise<OrderRow[]> {
  if (!list.length) return [];
  const col = <T>(f: (o: NewOrder) => T) => list.map(f);
  const rows = await q.query<OrderRow>(
    `insert into market_order (region_id, station_id, character_id, type_key, is_buy, price, qty_total, qty_left, range, min_qty, npc_tier, state, issued_at, expires_at)
     select r, st, ch, tk, ib, pr, qt, qt, rg, mq, nt, 'open', ia, ea
       from unnest($1::int[], $2::bigint[], $3::bigint[], $4::text[], $5::boolean[], $6::bigint[], $7::bigint[], $8::text[], $9::bigint[], $10::smallint[], $11::bigint[], $12::bigint[])
         with ordinality as t(r, st, ch, tk, ib, pr, qt, rg, mq, nt, ia, ea, ord)
      order by ord
     returning *`,
    [
      col((o) => o.regionId),
      col((o) => o.stationId),
      col((o) => o.characterId),
      col((o) => o.typeKey),
      col((o) => o.isBuy),
      col((o) => o.price),
      col((o) => o.qty),
      col((o) => o.range),
      col((o) => o.minQty),
      col((o) => o.npcTier),
      col((o) => o.issuedAt),
      col((o) => o.expiresAt),
    ],
  );
  return rows.sort((a, b) => a.id - b.id);
}

/**
 * 批量生成 NPC 一方的托管物品（owner npc:0、位置 order:订单号），每行写一条 NPC_SUPPLY 流水。
 * 与 AssetService.createNpcItem 逐件生成的结果相同，只是合并成三条 SQL（开服首次挂单约 3,000 行）。
 */
export async function createNpcItemsBulk(
  q: Queryable,
  list: { typeKey: string; qty: number; orderId: number; packaged: boolean }[],
  at: number,
): Promise<number> {
  if (!list.length) return 0;
  const rows = await q.query<{ id: number; type_key: string; quantity: number; location_id: number }>(
    `insert into item (type_key, quantity, owner_type, owner_id, location_type, location_id, packaged, bound, created_at, updated_at)
     select tk, qt, 'npc', 0, 'order', oid, pk, false, $5, $5
       from unnest($1::text[], $2::bigint[], $3::bigint[], $4::boolean[]) as t(tk, qt, oid, pk)
     returning id, type_key, quantity, location_id`,
    [list.map((x) => x.typeKey), list.map((x) => x.qty), list.map((x) => x.orderId), list.map((x) => x.packaged), at],
  );
  await q.query(
    `insert into item_ledger (item_id, type_key, delta, owner_id, from_loc, to_loc, code, ref_type, ref_id, at)
     select iid, tk, qt, 0, null, 'order:' || oid, 'NPC_SUPPLY', null, null, $5
       from unnest($1::bigint[], $2::text[], $3::bigint[], $4::bigint[]) as t(iid, tk, qt, oid)`,
    [rows.map((r) => r.id), rows.map((r) => r.type_key), rows.map((r) => r.quantity), rows.map((r) => r.location_id), at],
  );
  return rows.length;
}

/** 往已有的 NPC 托管物品堆里补 qty 件（可堆叠物品回补），写 NPC_SUPPLY 流水。 */
export async function supplyIntoItem(q: Queryable, it: ItemRow, qty: number, at: number): Promise<void> {
  await q.query(`update item set quantity = quantity + $2, updated_at = $3 where id = $1`, [it.id, qty, at]);
  await ledger(q, { itemId: it.id, typeKey: it.type_key, delta: qty, ownerId: it.owner_id, to: locKey(it.location_type, it.location_id), code: 'NPC_SUPPLY', at });
}

/** NPC 调整挂单量：剩余量 + n（卖档同时调整总量）。 */
export async function addOrderQty(q: Queryable, id: number, n: number, alsoTotal: boolean): Promise<void> {
  if (alsoTotal) await q.query(`update market_order set qty_left = qty_left + $2, qty_total = qty_total + $2 where id = $1`, [id, n]);
  else await q.query(`update market_order set qty_left = qty_left + $2 where id = $1`, [id, n]);
}
