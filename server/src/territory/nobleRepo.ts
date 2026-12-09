import type { FactionKey } from '@xj/shared/config/types';
import type { DevDirection, FiefKind } from '@xj/shared/territory/types';
import type { Queryable } from '../db/db';

/**
 * NPC 贵族经营的仓储层（M5 任务 11）：noble_buy_plan、noble_buy_order 的读写，npc_noble 的升降级与虚拟贡献列。
 * 采购单本身是 market_order 行（由市场的 orderRepo 写），这里只按编号读它的剩余量。
 */

const num = (v: unknown): number => Number(v);
const numOrNull = (v: unknown): number | null => (v == null ? null : Number(v));

/** 贵族采购单的 NPC 档位（市场 NPC 商人只用 0～5，回补时查不到计划就跳过） */
export const NOBLE_NPC_TIER = 100;

export type NoblePlanState = 'open' | 'started' | 'cancelled';

export interface NoblePlanRow {
  id: number;
  noble_id: number;
  fief_id: number;
  planet_id: number;
  direction: DevDirection;
  target_level: number;
  region_id: number;
  station_id: number;
  premium: number;
  state: NoblePlanState;
  project_id: number | null;
  created_at: number;
  closed_at: number | null;
}

const PLAN_COLS = 'id, noble_id, fief_id, planet_id, direction, target_level, region_id, station_id, premium, state, project_id, created_at, closed_at';
const normPlan = (r: NoblePlanRow): NoblePlanRow => ({
  ...r,
  id: num(r.id),
  noble_id: num(r.noble_id),
  fief_id: num(r.fief_id),
  planet_id: num(r.planet_id),
  target_level: num(r.target_level),
  region_id: num(r.region_id),
  station_id: num(r.station_id),
  premium: num(r.premium),
  project_id: numOrNull(r.project_id),
  created_at: num(r.created_at),
  closed_at: numOrNull(r.closed_at),
});

/** 采购计划的一张买单（含市场订单的当前剩余量与状态） */
export interface NobleOrderRow {
  order_id: number;
  plan_id: number;
  type_key: string;
  qty: number;
  price: number;
  qty_left: number;
  state: string;
}

const normOrder = (r: NobleOrderRow): NobleOrderRow => ({
  ...r,
  order_id: num(r.order_id),
  plan_id: num(r.plan_id),
  qty: num(r.qty),
  price: num(r.price),
  qty_left: num(r.qty_left),
});

export interface NewPlan {
  nobleId: number;
  fiefId: number;
  planetId: number;
  direction: DevDirection;
  targetLevel: number;
  regionId: number;
  stationId: number;
  premium: number;
}

/** 批量插入采购计划，按输入顺序返回编号 */
export async function insertPlans(q: Queryable, rows: NewPlan[], at: number): Promise<number[]> {
  if (!rows.length) return [];
  const r = await q.query<{ id: number; ord: number }>(
    `insert into noble_buy_plan (noble_id, fief_id, planet_id, direction, target_level, region_id, station_id, premium, state, created_at)
     select t.nid, t.fid, t.pid, t.dir, t.lv, t.rid, t.sid, t.pm, 'open', $9
       from unnest($1::bigint[], $2::bigint[], $3::bigint[], $4::text[], $5::int[], $6::bigint[], $7::bigint[], $8::float8[]) with ordinality as t(nid, fid, pid, dir, lv, rid, sid, pm, ord)
      order by t.ord
     returning id`,
    [
      rows.map((x) => x.nobleId),
      rows.map((x) => x.fiefId),
      rows.map((x) => x.planetId),
      rows.map((x) => x.direction),
      rows.map((x) => x.targetLevel),
      rows.map((x) => x.regionId),
      rows.map((x) => x.stationId),
      rows.map((x) => x.premium),
      at,
    ],
  );
  return r.map((x) => num(x.id)).sort((a, b) => a - b);
}

/** 登记采购计划的买单 */
export async function insertPlanOrders(q: Queryable, rows: { orderId: number; planId: number; typeKey: string; qty: number }[]): Promise<void> {
  if (!rows.length) return;
  await q.query(
    `insert into noble_buy_order (order_id, plan_id, type_key, qty)
     select * from unnest($1::bigint[], $2::bigint[], $3::text[], $4::bigint[])`,
    [rows.map((x) => x.orderId), rows.map((x) => x.planId), rows.map((x) => x.typeKey), rows.map((x) => x.qty)],
  );
}

/** 进行中的采购计划，附各买单剩余量之和（left） */
export async function openPlansWithLeft(q: Queryable): Promise<(NoblePlanRow & { left: number })[]> {
  const rows = await q.query<NoblePlanRow & { left: number }>(
    `select ${PLAN_COLS.split(', ').map((c) => `p.${c}`).join(', ')}, coalesce(sum(o.qty_left), 0)::bigint as left
       from noble_buy_plan p
       left join noble_buy_order b on b.plan_id = p.id
       left join market_order o on o.id = b.order_id
      where p.state = 'open'
      group by p.id
      order by p.id`,
  );
  return rows.map((r) => ({ ...normPlan(r), left: num(r.left) }));
}

export async function planById(q: Queryable, id: number, lock = false): Promise<NoblePlanRow | null> {
  const [r] = await q.query<NoblePlanRow>(`select ${PLAN_COLS} from noble_buy_plan where id = $1${lock ? ' for update' : ''}`, [id]);
  return r ? normPlan(r) : null;
}

/** 采购计划（按条件；最新的在前） */
export async function plansWhere(
  q: Queryable,
  w: { nobleId?: number; fiefId?: number; planetId?: number; state?: NoblePlanState },
  limit = 50,
): Promise<NoblePlanRow[]> {
  return (
    await q.query<NoblePlanRow>(
      `select ${PLAN_COLS} from noble_buy_plan
        where ($1::bigint is null or noble_id = $1) and ($2::bigint is null or fief_id = $2)
          and ($3::bigint is null or planet_id = $3) and ($4::text is null or state = $4)
        order by id desc limit $5`,
      [w.nobleId ?? null, w.fiefId ?? null, w.planetId ?? null, w.state ?? null, limit],
    )
  ).map(normPlan);
}

/** 进行中的采购计划所在的星球 */
export async function openPlanPlanets(q: Queryable): Promise<Set<number>> {
  return new Set((await q.query<{ planet_id: number }>(`select planet_id from noble_buy_plan where state = 'open'`)).map((r) => num(r.planet_id)));
}

/** 采购计划的买单（加锁时锁市场订单行） */
export async function planOrders(q: Queryable, planIds: number[], lock = false): Promise<NobleOrderRow[]> {
  if (!planIds.length) return [];
  return (
    await q.query<NobleOrderRow>(
      `select b.order_id, b.plan_id, b.type_key, b.qty, o.price, o.qty_left, o.state
         from noble_buy_order b join market_order o on o.id = b.order_id
        where b.plan_id = any($1::bigint[])
        order by b.order_id${lock ? ' for update of o' : ''}`,
      [planIds],
    )
  ).map(normOrder);
}

/** 关闭采购计划（开工或取消） */
export async function closePlan(q: Queryable, id: number, state: 'started' | 'cancelled', at: number, projectId: number | null = null): Promise<void> {
  await q.query(`update noble_buy_plan set state = $2, closed_at = $3, project_id = $4 where id = $1`, [id, state, at, projectId]);
}

// ———————————————— 贵族（升降级、虚拟贡献） ————————————————

export interface NobleRankRow {
  id: number;
  faction_key: FactionKey;
  rank: number;
  last_rank_check_at: number | null;
  created_at: number;
  fiefless_since: number | null;
  virtual_contribution: number;
}

/** 一个势力在任的贵族（升级判定用） */
export async function rankRowsOf(q: Queryable, faction: FactionKey, lock = false): Promise<NobleRankRow[]> {
  return (
    await q.query<NobleRankRow>(
      `select id, faction_key, rank, last_rank_check_at, created_at, fiefless_since, virtual_contribution from npc_noble
        where faction_key = $1 and removed_at is null order by id${lock ? ' for update' : ''}`,
      [faction],
    )
  ).map((r) => ({
    ...r,
    id: num(r.id),
    rank: num(r.rank),
    last_rank_check_at: numOrNull(r.last_rank_check_at),
    created_at: num(r.created_at),
    fiefless_since: numOrNull(r.fiefless_since),
    virtual_contribution: num(r.virtual_contribution),
  }));
}

/**
 * 失去全部封地时降 1 级（男爵不再降），只在“有封地 → 没有”时做一次（fiefless_since 为空且现在一块封地也没有）。
 * 返回 { from, to }；不满足条件返回 null。
 */
export async function demoteIfFiefless(q: Queryable, nobleId: number, minRank: number, at: number): Promise<{ from: number; to: number } | null> {
  const [cur] = await q.query<{ rank: number }>(
    `select rank from npc_noble where id = $1 and removed_at is null and fiefless_since is null
        and not exists (select 1 from fief where holder_type = 'noble' and holder_id = $1)
      for update`,
    [nobleId],
  );
  if (!cur) return null;
  const from = num(cur.rank);
  const to = Math.max(from - 1, minRank);
  await q.query(`update npc_noble set rank = $2, fiefless_since = $3, updated_at = $3 where id = $1`, [nobleId, to, at]);
  return { from, to };
}

/** 重新取得封地：清掉“失去全部封地”标记 */
export async function clearFiefless(q: Queryable, nobleId: number, at: number): Promise<void> {
  await q.query(`update npc_noble set fiefless_since = null, updated_at = $2 where id = $1 and fiefless_since is not null`, [nobleId, at]);
}

/** 被玩家势力攻灭的贵族退出在任名单，历史战报和拍卖记录保留原编号。 */
export async function retireConqueredNobles(q: Queryable, nobleIds: readonly number[], at: number): Promise<void> {
  if (!nobleIds.length) return;
  await q.query(`update npc_noble n set removed_at=$2,updated_at=$2
    where n.id=any($1::bigint[]) and n.removed_at is null
      and not exists (select 1 from fief where holder_type='noble' and holder_id=n.id)`, [nobleIds, at]);
}

/** 记一次升级判定（rank 给出时同时升级） */
export async function markRankCheck(q: Queryable, ids: number[], at: number): Promise<void> {
  if (!ids.length) return;
  await q.query(`update npc_noble set last_rank_check_at = $2, updated_at = $2 where id = any($1::bigint[])`, [ids, at]);
}

export async function setRank(q: Queryable, id: number, rank: number, at: number): Promise<void> {
  await q.query(`update npc_noble set rank = $2, updated_at = $3 where id = $1`, [id, rank, at]);
}

/** 贵族持有的封地（各类型块数；只算 tribute_from ≤ weekStart 的，和贡赋出账口径一致） */
export async function nobleFiefKinds(q: Queryable, weekStart?: number): Promise<{ holder_id: number; kind: FiefKind; n: number }[]> {
  return (
    await q.query<{ holder_id: number; kind: FiefKind; n: number }>(
      `select holder_id, kind, count(*)::int as n from fief
        where holder_type = 'noble' and ($1::bigint is null or (tribute_from is not null and tribute_from <= $1))
        group by holder_id, kind`,
      [weekStart ?? null],
    )
  ).map((r) => ({ holder_id: num(r.holder_id), kind: r.kind, n: num(r.n) }));
}

/** 虚拟贡献周收入（按 weekStart 防重）；返回是否记上 */
export async function addWeeklyIncome(q: Queryable, nobleId: number, amount: number, weekStart: number, at: number): Promise<boolean> {
  const r = await q.query(
    `update npc_noble set virtual_contribution = virtual_contribution + $2, income_week = $3, updated_at = $4
      where id = $1 and removed_at is null and (income_week is null or income_week < $3) returning id`,
    [nobleId, amount, weekStart, at],
  );
  return r.length > 0;
}
