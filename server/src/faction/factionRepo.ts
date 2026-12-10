import { SHIP_HOLD_LOCATIONS } from '@xj/shared/asset/types';
import type { FactionKey } from '@xj/shared/config/types';
import type { Queryable } from '../db/db';
import type { ItemRow, ShipRow } from '../db/rows';

/** 效忠、贡献、爵位、声望的仓储层（M4 任务 6）。SQL 只在这里出现。 */

/** 角色表里和效忠有关的列 */
export interface LoyaltyRow {
  id: number;
  origin_faction: FactionKey;
  loyalty: FactionKey | null;
  loyalty_changed_at: number | null;
  clone_base_station_id: number;
  created_at: number;
}

export async function loyaltyRow(q: Queryable, charId: number, lock = false): Promise<LoyaltyRow | null> {
  const [r] = await q.query<LoyaltyRow>(
    `select id, origin_faction, loyalty, loyalty_changed_at, clone_base_station_id, created_at from character where id = $1${lock ? ' for update' : ''}`,
    [charId],
  );
  return r ?? null;
}

export async function setLoyalty(q: Queryable, charId: number, loyalty: FactionKey | null, changedAt: number | null): Promise<void> {
  await q.query(`update character set loyalty = $2, loyalty_changed_at = $3, updated_at = $4 where id = $1`, [charId, loyalty, changedAt, Date.now()]);
}

// —— 爵位记录 ——

export interface RankRecordRow {
  character_id: number;
  faction_key: FactionKey;
  rank: number;
  frozen: boolean;
  stripped: boolean;
  reached_at: number | null;
  donation_week_start: number;
  donation_week_points: number;
  bpo_rank: number;
}

export async function rankRecord(q: Queryable, charId: number, faction: FactionKey, lock = false): Promise<RankRecordRow | null> {
  const [r] = await q.query<RankRecordRow>(
    `select * from rank_record where character_id = $1 and faction_key = $2${lock ? ' for update' : ''}`,
    [charId, faction],
  );
  return r ?? null;
}

export async function rankRecordsOf(q: Queryable, charId: number): Promise<RankRecordRow[]> {
  return q.query<RankRecordRow>(`select * from rank_record where character_id = $1 order by faction_key`, [charId]);
}

export async function ensureRankRecord(q: Queryable, charId: number, faction: FactionKey, at: number): Promise<void> {
  await q.query(
    `insert into rank_record (character_id, faction_key, rank, created_at, updated_at) values ($1, $2, 0, $3, $3) on conflict do nothing`,
    [charId, faction, at],
  );
}

export async function updateRankRecord(
  q: Queryable,
  charId: number,
  faction: FactionKey,
  patch: Partial<Pick<RankRecordRow, 'rank' | 'frozen' | 'stripped' | 'reached_at' | 'donation_week_start' | 'donation_week_points' | 'bpo_rank'>>,
  at: number,
): Promise<void> {
  const keys = Object.keys(patch) as (keyof typeof patch)[];
  if (!keys.length) return;
  const sets = keys.map((k, i) => `${k} = $${i + 3}`).join(', ');
  await q.query(`update rank_record set ${sets}, updated_at = $${keys.length + 3} where character_id = $1 and faction_key = $2`, [
    charId,
    faction,
    ...keys.map((k) => patch[k]),
    at,
  ]);
}

// —— 贡献账户与流水 ——

/** 贡献流水的 account_key：`owner_type:owner_id:faction_key` */
export const contributionKeyOf = (ownerType: string, ownerId: number, faction: string): string => `${ownerType}:${ownerId}:${faction}`;

export interface ContributionAccountRow {
  owner_type: string;
  owner_id: number;
  faction_key: FactionKey;
  cumulative: number;
  available: number;
}

export async function contributionAccount(q: Queryable, ownerType: string, ownerId: number, faction: string): Promise<ContributionAccountRow | null> {
  const [r] = await q.query<ContributionAccountRow>(
    `select owner_type, owner_id, faction_key, cumulative, available from contribution_account where owner_type = $1 and owner_id = $2 and faction_key = $3`,
    [ownerType, ownerId, faction],
  );
  return r ?? null;
}

export async function contributionAccountsOf(q: Queryable, ownerType: string, ownerId: number): Promise<ContributionAccountRow[]> {
  return q.query<ContributionAccountRow>(
    `select owner_type, owner_id, faction_key, cumulative, available from contribution_account where owner_type = $1 and owner_id = $2`,
    [ownerType, ownerId],
  );
}

export async function ensureContributionAccount(q: Queryable, ownerType: string, ownerId: number, faction: string, at: number): Promise<void> {
  await q.query(
    `insert into contribution_account (owner_type, owner_id, faction_key, cumulative, available, created_at, updated_at)
     values ($1, $2, $3, 0, 0, $4, $4) on conflict do nothing`,
    [ownerType, ownerId, faction, at],
  );
}

/** 一次贡献变化 */
export interface ContributionChange {
  ownerType: string;
  ownerId: number;
  faction: string;
  deltaCumulative: number;
  deltaAvailable: number;
  source: string;
  ref?: { type: string; id: number };
  at: number;
}

/**
 * 改贡献账户（两个账户的增量都是整数）并写一条贡献流水；任一账户会变成负数时返回 null 且不改动。
 * 账户不存在时先建出来。军团贡献池（owner_type = corpPool）等也走这里，审计“余额 = 流水之和”才对得上。
 */
export async function addContribution(
  q: Queryable,
  c: ContributionChange,
): Promise<{ ledgerId: number; cumulative: number; available: number } | null> {
  if (!Number.isSafeInteger(c.deltaCumulative) || !Number.isSafeInteger(c.deltaAvailable)) {
    throw new Error(`贡献增量必须是整数：${c.deltaCumulative} / ${c.deltaAvailable}`);
  }
  await ensureContributionAccount(q, c.ownerType, c.ownerId, c.faction, c.at);
  const rows = await q.query<{ cumulative: number; available: number }>(
    `update contribution_account set cumulative = cumulative + $4, available = available + $5, updated_at = $6
      where owner_type = $1 and owner_id = $2 and faction_key = $3 and cumulative + $4 >= 0 and available + $5 >= 0
      returning cumulative, available`,
    [c.ownerType, c.ownerId, c.faction, c.deltaCumulative, c.deltaAvailable, c.at],
  );
  if (!rows.length) return null;
  const [l] = await q.query<{ id: number }>(
    `insert into contribution_ledger (account_key, delta_cumulative, delta_available, cumulative_after, available_after, source, ref_type, ref_id, at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
    [
      contributionKeyOf(c.ownerType, c.ownerId, c.faction),
      c.deltaCumulative,
      c.deltaAvailable,
      rows[0].cumulative,
      rows[0].available,
      c.source,
      c.ref?.type ?? null,
      c.ref?.id ?? null,
      c.at,
    ],
  );
  return { ledgerId: l.id, cumulative: rows[0].cumulative, available: rows[0].available };
}

export interface ContributionLedgerRow {
  id: number;
  account_key: string;
  delta_cumulative: number;
  delta_available: number;
  cumulative_after: number;
  available_after: number;
  source: string;
  ref_type: string | null;
  ref_id: number | null;
  at: number;
}

export async function contributionLedgerByIds(q: Queryable, ids: number[]): Promise<ContributionLedgerRow[]> {
  if (!ids.length) return [];
  return q.query<ContributionLedgerRow>(`select * from contribution_ledger where id = any($1::bigint[]) order by id`, [ids]);
}

/** 某个所有者全部势力账户的流水，按编号倒序分页（before = 上一页最后一条编号，不含） */
export async function contributionLedgerPage(
  q: Queryable,
  ownerType: string,
  ownerId: number,
  before: number | null,
  limit: number,
): Promise<ContributionLedgerRow[]> {
  return q.query<ContributionLedgerRow>(
    `select * from contribution_ledger where account_key like $1 and ($2::bigint is null or id < $2) order by id desc limit $3`,
    [`${ownerType}:${ownerId}:%`, before, limit],
  );
}

/** 审计用：每个账户的余额、流水合计和最后一条流水的余额（只返回对不上的）。 */
export interface ContributionMismatchRow {
  account_key: string;
  cumulative: number | null;
  available: number | null;
  sum_cumulative: number;
  sum_available: number;
  last_cumulative: number | null;
  last_available: number | null;
}

export async function contributionMismatches(q: Queryable): Promise<ContributionMismatchRow[]> {
  return q.query<ContributionMismatchRow>(
    `with s as (
       select account_key, sum(delta_cumulative)::bigint as c, sum(delta_available)::bigint as a, max(id) as last_id
         from contribution_ledger group by account_key
     ), acc as (
       select owner_type || ':' || owner_id || ':' || faction_key as account_key, cumulative, available from contribution_account
     )
     select coalesce(acc.account_key, s.account_key) as account_key, acc.cumulative, acc.available,
            coalesce(s.c, 0)::bigint as sum_cumulative, coalesce(s.a, 0)::bigint as sum_available,
            l.cumulative_after as last_cumulative, l.available_after as last_available
       from acc full join s on s.account_key = acc.account_key
       left join contribution_ledger l on l.id = s.last_id
      where coalesce(acc.cumulative, 0) <> coalesce(s.c, 0)
         or coalesce(acc.available, 0) <> coalesce(s.a, 0)
         or (l.id is not null and (l.cumulative_after <> coalesce(acc.cumulative, 0) or l.available_after <> coalesce(acc.available, 0)))
      order by 1`,
  );
}

// —— 声望 ——

export interface StandingRow {
  target_type: string;
  target_key: string;
  value: number;
}

export async function standingsOf(q: Queryable, charId: number): Promise<StandingRow[]> {
  return q.query<StandingRow>(`select target_type, target_key, value from standing where character_id = $1`, [charId]);
}

export async function standingValue(q: Queryable, charId: number, type: string, key: string, lock = false): Promise<number | null> {
  const [r] = await q.query<{ value: number }>(
    `select value from standing where character_id = $1 and target_type = $2 and target_key = $3${lock ? ' for update' : ''}`,
    [charId, type, key],
  );
  return r ? Number(r.value) : null;
}

export async function setStanding(q: Queryable, charId: number, type: string, key: string, value: number, at: number): Promise<void> {
  await q.query(
    `insert into standing (character_id, target_type, target_key, value, updated_at) values ($1, $2, $3, $4, $5)
     on conflict (character_id, target_type, target_key) do update set value = excluded.value, updated_at = excluded.updated_at`,
    [charId, type, key, value, at],
  );
}

export async function insertStandingIfAbsent(q: Queryable, charId: number, type: string, key: string, value: number, at: number): Promise<void> {
  await q.query(
    `insert into standing (character_id, target_type, target_key, value, updated_at) values ($1, $2, $3, $4, $5) on conflict do nothing`,
    [charId, type, key, value, at],
  );
}

/** 势力声望低于 0 的每天回升 amount（不超过 0，5.9）。返回改动的行数。 */
export async function recoverNegativeStandings(q: Queryable, amount: number, at: number): Promise<number> {
  const rows = await q.query(
    `update standing set value = least(0, round((value + $1)::numeric, 4)::double precision), updated_at = $2
      where target_type = 'faction' and value < 0 returning character_id`,
    [amount, at],
  );
  return rows.length;
}

// —— 离开势力：专属舰、专属装备、专属蓝图 ——

/** 角色名下某些舰型的已组装舰船（加锁） */
export async function shipsOfTypes(q: Queryable, charId: number, typeKeys: string[]): Promise<ShipRow[]> {
  if (!typeKeys.length) return [];
  return q.query<ShipRow>(`select * from ship where owner_character_id = $1 and type_key = any($2::text[]) order by id for update`, [charId, typeKeys]);
}

/** 舰船上的装配及所有舱位物品（加锁） */
export async function itemsInShip(q: Queryable, shipId: number): Promise<ItemRow[]> {
  return q.query<ItemRow>(
    `select * from item where location_type=any($2::text[]) and location_id=$1 order by id for update`,
    [shipId, ['fitted', ...SHIP_HOLD_LOCATIONS]],
  );
}

export async function deleteShipWithFitting(q: Queryable, shipId: number): Promise<void> {
  await q.query(`delete from ship_fitting where ship_id = $1`, [shipId]);
  await q.query(`delete from ship where id = $1`, [shipId]);
}

export async function deleteFittingOfItem(q: Queryable, itemId: number): Promise<void> {
  await q.query(`delete from ship_fitting where item_id = $1`, [itemId]);
}

/** 角色名下某些类型、在这些位置的物品（加锁） */
export async function ownedItemsOfTypes(q: Queryable, charId: number, typeKeys: string[], locations: string[]): Promise<ItemRow[]> {
  if (!typeKeys.length) return [];
  return q.query<ItemRow>(
    `select * from item where owner_type = 'character' and owner_id = $1 and type_key = any($2::text[]) and location_type = any($3::text[])
      order by id for update`,
    [charId, typeKeys, locations],
  );
}

/** 角色名下（任何位置）是否有这些类型的物品或已组装舰船 */
export async function ownsAnyOf(q: Queryable, charId: number, typeKeys: string[]): Promise<boolean> {
  if (!typeKeys.length) return false;
  const [a] = await q.query(`select 1 from ship where owner_character_id = $1 and type_key = any($2::text[]) limit 1`, [charId, typeKeys]);
  if (a) return true;
  const [b] = await q.query(`select 1 from item where owner_type = 'character' and owner_id = $1 and type_key = any($2::text[]) limit 1`, [
    charId,
    typeKeys,
  ]);
  return !!b;
}

/** 某艘舰船上装配的物品类型 */
export async function fittedTypesOf(q: Queryable, shipId: number): Promise<string[]> {
  const rows = await q.query<{ type_key: string }>(`select type_key from item where location_type = 'fitted' and location_id = $1`, [shipId]);
  return rows.map((r) => r.type_key);
}

/** 不加锁读物品（捐献估价先在事务外取参考价） */
export async function itemsByIds(q: Queryable, ids: number[]): Promise<ItemRow[]> {
  if (!ids.length) return [];
  return q.query<ItemRow>(`select * from item where id = any($1::bigint[]) order by id`, [ids]);
}
