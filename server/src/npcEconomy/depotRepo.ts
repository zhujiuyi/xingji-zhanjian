import type { Queryable } from '../db/db';

/**
 * NPC 经济的仓储（M6 任务 17；迁移 0041）：物资库 npc_depot、结算进度 npc_economy_state、采购合同、经济事件、物价指数。
 */

const num = (v: unknown): number => Number(v);

export interface DepotRow {
  owner: string;
  region_id: number;
  category: string;
  stock: number;
  target: number;
}
const normD = (r: DepotRow): DepotRow => ({ ...r, region_id: num(r.region_id), stock: Number(r.stock), target: Number(r.target) });

export async function depotCount(q: Queryable): Promise<number> {
  const [r] = await q.query<{ n: number }>(`select count(*)::int as n from npc_depot`);
  return num(r?.n ?? 0);
}

/** 一个所有者一个星域的全部大类（加锁） */
export async function depotOf(q: Queryable, owner: string, regionId: number, lock = false): Promise<DepotRow[]> {
  return (await q.query<DepotRow>(`select * from npc_depot where owner = $1 and region_id = $2 order by category${lock ? ' for update' : ''}`, [owner, regionId])).map(normD);
}

export async function allDepots(q: Queryable): Promise<DepotRow[]> {
  return (await q.query<DepotRow>(`select * from npc_depot order by owner, region_id, category`)).map(normD);
}

export async function depotCell(q: Queryable, owner: string, regionId: number, category: string, lock = false): Promise<DepotRow | null> {
  const [r] = await q.query<DepotRow>(`select * from npc_depot where owner = $1 and region_id = $2 and category = $3${lock ? ' for update' : ''}`, [owner, regionId, category]);
  return r ? normD(r) : null;
}

/** 批量写回（有则改、无则建） */
export async function saveDepot(q: Queryable, rows: DepotRow[], at: number): Promise<void> {
  if (!rows.length) return;
  await q.query(
    `insert into npc_depot (owner, region_id, category, stock, target, updated_at)
     select t.o, t.r, t.c, t.s, t.t, $6 from unnest($1::text[], $2::bigint[], $3::text[], $4::float8[], $5::float8[]) as t(o, r, c, s, t)
     on conflict (owner, region_id, category) do update set stock = excluded.stock, target = excluded.target, updated_at = excluded.updated_at`,
    [rows.map((x) => x.owner), rows.map((x) => x.region_id), rows.map((x) => x.category), rows.map((x) => Math.max(0, x.stock)), rows.map((x) => x.target), at],
  );
}

/** 给新纳入模拟的市场大类补物资库，只写缺少的行。 */
export async function addMissingDepotCells(q: Queryable, owner: string, regionId: number, targets: ReadonlyMap<string, number>, at: number): Promise<void> {
  if (!targets.size) return;
  await q.query(
    `insert into npc_depot (owner, region_id, category, stock, target, updated_at)
     select $1, $2, category, units, units, $5 from unnest($3::text[], $4::float8[]) as p(category, units)
     on conflict (owner, region_id, category) do nothing`,
    [owner, regionId, [...targets.keys()], [...targets.values()], at],
  );
}

export async function creditDepot(q: Queryable, owner: string, regionId: number, category: string, units: number, at: number): Promise<void> {
  await q.query(
    `insert into npc_depot (owner, region_id, category, stock, target, updated_at) values ($1, $2, $3, $4, 0, $5)
     on conflict (owner, region_id, category) do update set stock = npc_depot.stock + excluded.stock, updated_at = excluded.updated_at`,
    [owner, regionId, category, units, at],
  );
}

export async function settledHour(q: Queryable, key: string): Promise<number | null> {
  const [r] = await q.query<{ settled_hour: number }>(`select settled_hour from npc_economy_state where key = $1`, [key]);
  return r ? num(r.settled_hour) : null;
}

export async function setSettledHour(q: Queryable, key: string, hour: number): Promise<void> {
  await q.query(`insert into npc_economy_state (key, settled_hour) values ($1, $2) on conflict (key) do update set settled_hour = excluded.settled_hour`, [key, hour]);
}

export interface ContractRow {
  id: number;
  owner: string;
  region_id: number;
  station_id: number;
  category: string;
  share_qty: number;
  unit_price: number;
  shares_total: number;
  shares_left: number;
  tier: number;
  status: 'open' | 'done' | 'expired';
  created_at: number;
  expires_at: number;
}
const normC = (r: ContractRow): ContractRow => ({
  ...r,
  id: num(r.id),
  region_id: num(r.region_id),
  station_id: num(r.station_id),
  share_qty: Number(r.share_qty),
  unit_price: num(r.unit_price),
  shares_total: num(r.shares_total),
  shares_left: num(r.shares_left),
  tier: num(r.tier),
  created_at: num(r.created_at),
  expires_at: num(r.expires_at),
});

export async function openContract(q: Queryable, owner: string, regionId: number, category: string): Promise<ContractRow | null> {
  const [r] = await q.query<ContractRow>(`select * from procurement_contract where owner = $1 and region_id = $2 and category = $3 and status = 'open'`, [owner, regionId, category]);
  return r ? normC(r) : null;
}

export async function insertContract(
  q: Queryable,
  c: { owner: string; regionId: number; stationId: number; category: string; shareQty: number; unitPrice: number; shares: number; tier: number; at: number; expiresAt: number },
): Promise<ContractRow> {
  const [r] = await q.query<ContractRow>(
    `insert into procurement_contract (owner, region_id, station_id, category, share_qty, unit_price, shares_total, shares_left, tier, created_at, expires_at)
     values ($1, $2, $3, $4, $5, $6, $7, $7, $8, $9, $10) returning *`,
    [c.owner, c.regionId, c.stationId, c.category, c.shareQty, c.unitPrice, c.shares, c.tier, c.at, c.expiresAt],
  );
  return normC(r);
}

export async function contractsIn(q: Queryable, regionId?: number): Promise<ContractRow[]> {
  return (
    await q.query<ContractRow>(`select * from procurement_contract where status = 'open'${regionId != null ? ' and region_id = $1' : ''} order by id`, regionId != null ? [regionId] : [])
  ).map(normC);
}

export async function contractReservations(q: Queryable, charId: number, ids: number[]): Promise<Map<number, { reserved: number; mine: boolean }>> {
  if (!ids.length) return new Map();
  const rows = await q.query<{ procurement_id: number; reserved: number; mine: boolean }>(`
    select e.procurement_id, count(*)::int as reserved, bool_or(p.character_id = $1) as mine
    from task_board_entry e join task_board_participant p on p.entry_id = e.id
    where e.procurement_id = any($2::bigint[]) group by e.procurement_id`, [charId, ids]);
  return new Map(rows.map((r) => [num(r.procurement_id), { reserved: r.reserved, mine: r.mine }]));
}

export async function expireContracts(q: Queryable, now: number): Promise<string[]> {
  const rows = await q.query<{ owner: string }>(`update procurement_contract set status = 'expired' where status = 'open' and expires_at <= $1 returning owner`, [now]);
  return rows.map((r) => r.owner);
}

export async function insertPricePoints(q: Queryable, rows: { regionId: number; at: number; value: number }[]): Promise<void> {
  if (!rows.length) return;
  await q.query(
    `insert into price_index_point (region_id, at, value) select * from unnest($1::bigint[], $2::bigint[], $3::float8[]) on conflict (region_id, at) do update set value = excluded.value`,
    [rows.map((r) => r.regionId), rows.map((r) => r.at), rows.map((r) => r.value)],
  );
}

export async function pricePoints(q: Queryable, regionId: number, since: number): Promise<{ at: number; value: number }[]> {
  return (await q.query<{ at: number; value: number }>(`select at, value from price_index_point where region_id = $1 and at >= $2 order by at`, [regionId, since])).map((r) => ({
    at: num(r.at),
    value: Number(r.value),
  }));
}

export interface EventRow {
  id: number;
  kind: string;
  region_id: number | null;
  starts_at: number;
  ends_at: number;
}
export async function activeEvents(q: Queryable, now: number): Promise<EventRow[]> {
  return (await q.query<EventRow>(`select id, kind, region_id, starts_at, ends_at from npc_economy_event where starts_at <= $1 and ends_at > $1 order by id`, [now])).map((r) => ({
    ...r,
    id: num(r.id),
    region_id: r.region_id == null ? null : num(r.region_id),
    starts_at: num(r.starts_at),
    ends_at: num(r.ends_at),
  }));
}

export async function insertEvent(q: Queryable, e: { kind: string; regionId: number | null; startsAt: number; endsAt: number }): Promise<number> {
  const [r] = await q.query<{ id: number }>(`insert into npc_economy_event (kind, region_id, starts_at, ends_at) values ($1, $2, $3, $4) returning id`, [e.kind, e.regionId, e.startsAt, e.endsAt]);
  return num(r.id);
}

/** 一份采购合同（交付时加锁） */
export async function contractById(q: Queryable, id: number, lock = false): Promise<ContractRow | null> {
  const [r] = await q.query<ContractRow>(`select * from procurement_contract where id = $1${lock ? ' for update' : ''}`, [id]);
  return r ? normC(r) : null;
}

/** 交付后改剩余份数；交完置 done */
export async function setContractSharesLeft(q: Queryable, id: number, left: number): Promise<void> {
  await q.query(`update procurement_contract set shares_left = $2, status = case when $2 <= 0 then 'done' else status end where id = $1`, [id, Math.max(0, left)]);
}
