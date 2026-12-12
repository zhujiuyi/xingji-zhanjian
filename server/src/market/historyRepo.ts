import type { Queryable } from '../db/db';

/**
 * 价格历史仓储（M2 任务 7；《经济与产业设计》5.5）。日线、5 分钟桶都由 market_trade 聚合，可以随时重算。
 * 价格为 0.01 币；金额乘积用 numeric 计算，避免 bigint 溢出。
 */

export interface DayAgg {
  region_id: number;
  type_key: string;
  open: number;
  high: number;
  low: number;
  close: number;
  vwap: number;
  volume: number;
  order_count: number;
}

export interface DayRow extends DayAgg {
  day: number;
}

export interface BucketRow {
  bucket: number;
  vwap: number;
  volume: number;
}

/** 聚合 [from, to) 内的成交（可只取一个区域的一种物品）。 */
export async function aggregateTrades(q: Queryable, from: number, to: number, only?: { regionId: number; typeKey: string }): Promise<DayAgg[]> {
  return q.query<DayAgg>(
    `select region_id, tech_book(type_key) as type_key,
            (array_agg(price order by traded_at, id))[1] as open,
            max(price) as high, min(price) as low,
            (array_agg(price order by traded_at desc, id desc))[1] as close,
            round(sum(qty::numeric * price) / sum(qty))::bigint as vwap,
            sum(qty)::bigint as volume, count(*)::int as order_count
       from market_trade
      where traded_at >= $1 and traded_at < $2 and ($3::int is null or (region_id = $3 and tech_book(type_key) = tech_book($4)))
      group by region_id, tech_book(type_key)`,
    [from, to, only?.regionId ?? null, only?.typeKey ?? null],
  );
}

/** 写一天的日线（有则覆盖）。 */
export async function upsertDay(q: Queryable, day: number, r: DayAgg): Promise<void> {
  await q.query(
    `insert into price_history (region_id, type_key, day, open, high, low, close, vwap, volume, order_count)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     on conflict (region_id, type_key, day) do update set open = excluded.open, high = excluded.high, low = excluded.low,
       close = excluded.close, vwap = excluded.vwap, volume = excluded.volume, order_count = excluded.order_count`,
    [r.region_id, r.type_key, day, r.open, r.high, r.low, r.close, r.vwap, r.volume, r.order_count],
  );
}

/** 重算一个 5 分钟桶（[bucket, bucket + len)）。 */
export async function refreshBucket(q: Queryable, regionId: number, typeKey: string, bucket: number, len: number): Promise<void> {
  await q.query(
    `insert into price_history_5m (region_id, type_key, bucket, vwap, volume)
     select $1, tech_book($2), $3, round(sum(qty::numeric * price) / sum(qty))::bigint, sum(qty)::bigint
       from market_trade where region_id = $1 and tech_book(type_key) = tech_book($2) and traded_at >= $3 and traded_at < $4
     having count(*) > 0
     on conflict (region_id, type_key, bucket) do update set vwap = excluded.vwap, volume = excluded.volume`,
    [regionId, typeKey, bucket, bucket + len],
  );
}

export async function dayRows(q: Queryable, regionId: number, typeKey: string, fromDay: number): Promise<DayRow[]> {
  return q.query<DayRow>(`select * from price_history where region_id = $1 and tech_book(type_key) = tech_book($2) and day >= $3 order by day`, [regionId, typeKey, fromDay]);
}

export async function bucketRows(q: Queryable, regionId: number, typeKey: string, fromBucket: number): Promise<BucketRow[]> {
  return q.query<BucketRow>(
    `select bucket, vwap, volume from price_history_5m where region_id = $1 and tech_book(type_key) = tech_book($2) and bucket >= $3 order by bucket`,
    [regionId, typeKey, fromBucket],
  );
}

/** [since, ∞) 的成交加权均价（0.01 币）；没有成交为 null。 */
export async function vwapSince(q: Queryable, regionId: number, typeKey: string, since: number): Promise<number | null> {
  const [r] = await q.query<{ v: number | null }>(
    `select round(sum(qty::numeric * price) / nullif(sum(qty), 0))::bigint as v
       from market_trade where region_id = $1 and tech_book(type_key) = tech_book($2) and traded_at >= $3`,
    [regionId, typeKey, since],
  );
  return r?.v == null ? null : Number(r.v);
}

/** 删旧：日线早于 minDay、5 分钟桶早于 minBucket 的行。返回删除的行数。 */
export async function pruneHistory(q: Queryable, minDay: number, minBucket: number): Promise<{ days: number; buckets: number }> {
  const d = await q.query(`delete from price_history where day < $1 returning 1`, [minDay]);
  const b = await q.query(`delete from price_history_5m where bucket < $1 returning 1`, [minBucket]);
  return { days: d.length, buckets: b.length };
}

export async function distribution(q:Queryable,region:number,key:string,from:number) {
 const [sample]=await q.query<{median:number|null;samples:number}>(`select
   percentile_disc(0.5) within group (order by price) as median, count(*)::int samples
   from market_trade where region_id=$1 and tech_book(type_key)=tech_book($2) and traded_at>=$3`,[region,key,from]);
 return {median:sample.median??undefined,samples:sample.samples};
}
