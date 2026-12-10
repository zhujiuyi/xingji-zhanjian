import type { TrainingAccount, TrainingSource } from '@xj/shared/skills/types';
import type { Queryable } from '../db/db';
import { ledger as itemLedger, locKey } from '../db/repos/itemRepo';
import type { ItemRow } from '../db/rows';

/** 技能模块的仓储层（M4 任务 5）：本模块的 SQL 只写在这里。 */

export interface PoolRow {
  character_id: number;
  reserve_points: number;
  starter_points: number;
  idle_points: number;
  week_start: number;
  week_earned: number;
  week_purchased: number;
  catchup: boolean;
  paused: boolean;
  settled_at: number;
  starter_granted: boolean;
  next_finish_at: number | null;
  last_online_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface SkillRow {
  skill_key: string;
  level: number;
  points: number;
}

export interface QueueRow {
  position: number;
  skill_key: string;
  target_level: number;
  started_at: number | null;
}

export interface CharInfoRow {
  id: number;
  origin_faction: string;
  background: string;
  loyalty: string | null;
  loyalty_changed_at: number | null;
  created_at: number;
  clone_base_station_id: number;
}

export interface LedgerInsert {
  account: TrainingAccount;
  delta: number;
  balanceAfter: number;
  source: TrainingSource;
  skillKey?: string;
  countsCap: boolean;
  ref?: { type: string; id: number };
  at: number;
}

export interface LedgerRow {
  id: number;
  character_id: number;
  account: TrainingAccount;
  delta: number;
  balance_after: number;
  source: TrainingSource;
  skill_key: string | null;
  counts_cap: boolean;
  at: number;
}

export interface ImplantRow {
  id: number;
  character_id: number;
  clone_id: number | null;
  slot: number;
  type_key: string;
  bound: boolean;
  installed_at: number;
}

// —— 角色 ——

export async function charInfo(q: Queryable, charId: number): Promise<CharInfoRow | null> {
  const [r] = await q.query<CharInfoRow>(
    `select id, origin_faction, background, loyalty, loyalty_changed_at, created_at, clone_base_station_id from character where id = $1`,
    [charId],
  );
  return r ?? null;
}

/** 爵位记录里的等级（没有记录为 0；冻结的按 0）。任务 6 的 FactionApi 就绪前的默认查询。 */
export async function rankRecordOf(q: Queryable, charId: number, faction: string): Promise<number> {
  const [r] = await q.query<{ rank: number; frozen: boolean }>(`select rank, frozen from rank_record where character_id = $1 and faction_key = $2`, [
    charId,
    faction,
  ]);
  return r && !r.frozen ? r.rank : 0;
}

// —— 训练点账户 ——

export async function insertPool(q: Queryable, charId: number, weekStart: number, now: number): Promise<void> {
  await q.query(
    `insert into training_pool (character_id, week_start, settled_at, created_at, updated_at) values ($1, $2, $3, $3, $3) on conflict do nothing`,
    [charId, weekStart, now],
  );
}

export async function lockPool(q: Queryable, charId: number): Promise<PoolRow | null> {
  const [r] = await q.query<PoolRow>(`select * from training_pool where character_id = $1 for update`, [charId]);
  return r ?? null;
}

export async function poolOf(q: Queryable, charId: number): Promise<PoolRow | null> {
  const [r] = await q.query<PoolRow>(`select * from training_pool where character_id = $1`, [charId]);
  return r ?? null;
}

export async function savePool(q: Queryable, p: PoolRow, now: number): Promise<void> {
  await q.query(
    `update training_pool set reserve_points = $2, starter_points = $3, idle_points = $4, week_start = $5, week_earned = $6, week_purchased = $7,
       catchup = $8, paused = $9, settled_at = $10, starter_granted = $11, next_finish_at = $12, last_online_at = $13, updated_at = $14
     where character_id = $1`,
    [
      p.character_id,
      p.reserve_points,
      p.starter_points,
      p.idle_points,
      p.week_start,
      p.week_earned,
      p.week_purchased,
      p.catchup,
      p.paused,
      p.settled_at,
      p.starter_granted,
      p.next_finish_at,
      p.last_online_at,
      now,
    ],
  );
}

/** 到了预计完成时刻、需要结算的角色（定时扫描）。 */
export async function dueFinishes(q: Queryable, now: number, limit = 500): Promise<number[]> {
  const rows = await q.query<{ character_id: number }>(
    `select character_id from training_pool where next_finish_at is not null and next_finish_at <= $1 order by next_finish_at limit $2`,
    [now, limit],
  );
  return rows.map((r) => r.character_id);
}

// —— 技能与队列 ——

export async function skillRows(q: Queryable, charId: number): Promise<SkillRow[]> {
  return q.query<SkillRow>(`select skill_key, level, points from character_skill where character_id = $1 order by skill_key`, [charId]);
}

export async function skillLevelsOf(q: Queryable, charId: number): Promise<Record<string, number>> {
  return Object.fromEntries((await skillRows(q, charId)).map((row) => [row.skill_key, row.level]));
}

export async function lockSkillRows(q: Queryable, charId: number): Promise<SkillRow[]> {
  return q.query<SkillRow>(`select skill_key, level, points from character_skill where character_id = $1 order by skill_key for update`, [charId]);
}

export async function upsertSkill(q: Queryable, charId: number, key: string, level: number, points: number, now: number): Promise<void> {
  await q.query(
    `insert into character_skill (character_id, skill_key, level, points, created_at, updated_at) values ($1, $2, $3, $4, $5, $5)
     on conflict (character_id, skill_key) do update set level = excluded.level, points = excluded.points, updated_at = excluded.updated_at`,
    [charId, key, level, points, now],
  );
}

export async function queueRows(q: Queryable, charId: number): Promise<QueueRow[]> {
  return q.query<QueueRow>(`select position, skill_key, target_level, started_at from skill_queue where character_id = $1 order by position`, [charId]);
}

export async function replaceQueue(q: Queryable, charId: number, rows: { skillKey: string; targetLevel: number; startedAt: number | null }[]): Promise<void> {
  await q.query(`delete from skill_queue where character_id = $1`, [charId]);
  for (const [i, r] of rows.entries()) {
    await q.query(`insert into skill_queue (character_id, position, skill_key, target_level, started_at) values ($1, $2, $3, $4, $5)`, [
      charId,
      i,
      r.skillKey,
      r.targetLevel,
      r.startedAt,
    ]);
  }
}

// —— 训练点流水 ——

export async function insertLedger(q: Queryable, charId: number, rows: LedgerInsert[]): Promise<void> {
  for (const r of rows) {
    await q.query(
      `insert into training_ledger (character_id, account, delta, balance_after, source, skill_key, counts_cap, ref_type, ref_id, at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [charId, r.account, r.delta, r.balanceAfter, r.source, r.skillKey ?? null, r.countsCap, r.ref?.type ?? null, r.ref?.id ?? null, r.at],
    );
  }
}

export async function ledgerPage(q: Queryable, charId: number, beforeId: number | null, limit: number): Promise<LedgerRow[]> {
  return q.query<LedgerRow>(
    `select id, character_id, account, delta, balance_after, source, skill_key, counts_cap, at from training_ledger
     where character_id = $1 and ($2::bigint is null or id < $2) order by id desc limit $3`,
    [charId, beforeId, limit],
  );
}

/** 某来源自 since 起记入储备池的点数（单项每日上限）。 */
export async function sourceSumSince(q: Queryable, charId: number, source: TrainingSource, since: number): Promise<number> {
  const [r] = await q.query<{ s: number | null }>(
    `select sum(delta) as s from training_ledger where character_id = $1 and source = $2 and at >= $3 and account = 'reserve' and delta > 0`,
    [charId, source, since],
  );
  return Number(r?.s ?? 0);
}

export type MeasuredTrainingSource = 'mining' | 'industry' | 'trade';

/** 追加实际量，并锁住角色该来源的余量，直到扣除本次完整档位并提交。 */
export async function addActivityRemainder(q: Queryable, charId: number, source: MeasuredTrainingSource, amount: number): Promise<number> {
  const [row] = await q.query<{ remainder: number }>(
    `insert into training_activity_progress (character_id, source, remainder) values ($1,$2,$3)
     on conflict (character_id, source) do update set remainder = training_activity_progress.remainder + excluded.remainder
     returning remainder`,
    [charId, source, amount],
  );
  return Number(row.remainder);
}

export async function saveActivityRemainder(q: Queryable, charId: number, source: MeasuredTrainingSource, remainder: number): Promise<void> {
  await q.query(`update training_activity_progress set remainder=$3 where character_id=$1 and source=$2`, [charId, source, remainder]);
}

export async function claimPvpCredit(q: Queryable, killerId: number, victimId: number, dayStart: number, shipId: number): Promise<boolean> {
  const [claimed] = await q.query(
    `insert into training_pvp_credit (killer_id, victim_id, day_start, ship_id) values ($1,$2,$3,$4) on conflict do nothing returning ship_id`,
    [killerId, victimId, dayStart, shipId],
  );
  return !!claimed;
}

// —— 每周结算（1.10 低于中位数放宽） ——

/** 近期活跃角色（last_online_at ≥ since）的总训练点（技能累计点之和）。 */
export async function activeTotals(q: Queryable, since: number): Promise<{ character_id: number; total: number }[]> {
  const rows = await q.query<{ character_id: number; total: number | null }>(
    `select p.character_id, (select sum(s.points) from character_skill s where s.character_id = p.character_id) as total
     from training_pool p where p.last_online_at is not null and p.last_online_at >= $1`,
    [since],
  );
  return rows.map((r) => ({ character_id: r.character_id, total: Number(r.total ?? 0) }));
}

/** 新的一周：重置周计数并按名单设置放宽标记（名单外的清掉）。 */
export async function weeklyReset(q: Queryable, weekStart: number, catchupIds: number[], now: number): Promise<void> {
  await q.query(`update training_pool set week_start = $1, week_earned = 0, week_purchased = 0, updated_at = $2 where week_start < $1`, [weekStart, now]);
  await q.query(`update training_pool set catchup = (character_id = any($1::bigint[])), updated_at = $2`, [catchupIds, now]);
}

export async function serverStateGet(q: Queryable, key: string): Promise<number | null> {
  const [r] = await q.query<{ value: number }>(`select value from server_state where key = $1`, [key]);
  return r ? Number(r.value) : null;
}

export async function serverStateSet(q: Queryable, key: string, value: number, onlyIfMissing = false): Promise<void> {
  await q.query(
    onlyIfMissing
      ? `insert into server_state (key, value) values ($1, $2) on conflict (key) do nothing`
      : `insert into server_state (key, value) values ($1, $2) on conflict (key) do update set value = excluded.value`,
    [key, value],
  );
}

export async function earliestCharacterAt(q: Queryable): Promise<number | null> {
  const [r] = await q.query<{ t: number | null }>(`select min(created_at) as t from character`);
  return r?.t != null ? Number(r.t) : null;
}

// —— 物品（技能书、植入体被消耗）——

/** 消耗一件物品（数量减 1，取完删行）并写物品流水。调用方已用 lockItems 加锁。 */
export async function consumeOne(q: Queryable, it: ItemRow, code: string, to: string, at: number): Promise<void> {
  if (it.quantity <= 1) await q.query(`delete from item where id = $1`, [it.id]);
  else await q.query(`update item set quantity = quantity - 1, updated_at = $2 where id = $1`, [it.id, at]);
  await itemLedger(q, { itemId: it.id, typeKey: it.type_key, delta: -1, ownerId: it.owner_id, from: locKey(it.location_type, it.location_id), to, code, at });
}

// —— 植入体 ——

export async function bodyImplants(q: Queryable, charId: number): Promise<ImplantRow[]> {
  return q.query<ImplantRow>(`select * from implant where character_id = $1 and clone_id is null order by slot`, [charId]);
}

export async function insertImplant(q: Queryable, charId: number, slot: number, typeKey: string, bound: boolean, now: number): Promise<number> {
  const [r] = await q.query<{ id: number }>(
    `insert into implant (character_id, clone_id, slot, type_key, bound, installed_at) values ($1, null, $2, $3, $4, $5) returning id`,
    [charId, slot, typeKey, bound, now],
  );
  return r.id;
}

export async function deleteImplants(q: Queryable, ids: number[]): Promise<void> {
  if (ids.length) await q.query(`delete from implant where id = any($1::bigint[])`, [ids]);
}

// —— 审计 ——

/** 各账户余额与流水之和不一致的角色（reserve / starter / idle）。 */
export async function poolSumMismatches(
  q: Queryable,
): Promise<{ character_id: number; account: string; balance: number; total: number }[]> {
  const rows = await q.query<{ character_id: number; account: string; balance: number; total: number | null }>(
    `with sums as (
       select character_id, account, sum(delta) as total from training_ledger where account in ('reserve', 'starter', 'idle') group by character_id, account
     ), bal as (
       select character_id, 'reserve' as account, reserve_points as balance from training_pool
       union all select character_id, 'starter', starter_points from training_pool
       union all select character_id, 'idle', idle_points from training_pool
     )
     select coalesce(b.character_id, s.character_id) as character_id, coalesce(b.account, s.account) as account,
            coalesce(b.balance, 0) as balance, coalesce(s.total, 0) as total
     from bal b full join sums s on s.character_id = b.character_id and s.account = b.account
     where coalesce(b.balance, 0) <> coalesce(s.total, 0)`,
  );
  return rows.map((r) => ({ character_id: Number(r.character_id), account: r.account, balance: Number(r.balance), total: Number(r.total ?? 0) }));
}

/** 技能累计点与 skill 账户流水之和不一致的 (角色, 技能)。 */
export async function skillSumMismatches(
  q: Queryable,
): Promise<{ character_id: number; skill_key: string; points: number; total: number }[]> {
  const rows = await q.query<{ character_id: number; skill_key: string; points: number | null; total: number | null }>(
    `with sums as (
       select character_id, skill_key, sum(delta) as total from training_ledger where account = 'skill' group by character_id, skill_key
     )
     select coalesce(c.character_id, s.character_id) as character_id, coalesce(c.skill_key, s.skill_key) as skill_key,
            c.points, s.total
     from character_skill c full join sums s on s.character_id = c.character_id and s.skill_key = c.skill_key
     where coalesce(c.points, 0) <> coalesce(s.total, 0)`,
  );
  return rows.map((r) => ({ character_id: Number(r.character_id), skill_key: r.skill_key, points: Number(r.points ?? 0), total: Number(r.total ?? 0) }));
}

/** 周计数与本周流水不一致的角色（游玩积累计周上限的入账、速训）。 */
export async function weekCounterMismatches(
  q: Queryable,
): Promise<{ character_id: number; week_earned: number; earned: number; week_purchased: number; purchased: number }[]> {
  const rows = await q.query<{ character_id: number; week_earned: number; earned: number | null; week_purchased: number; purchased: number | null }>(
    `select p.character_id, p.week_earned, p.week_purchased,
       (select sum(l.delta) from training_ledger l where l.character_id = p.character_id and l.account = 'reserve' and l.counts_cap and l.at >= p.week_start) as earned,
       (select sum(l.delta) from training_ledger l where l.character_id = p.character_id and l.account = 'skill' and l.source = 'purchase' and l.at >= p.week_start) as purchased
     from training_pool p`,
  );
  return rows
    .map((r) => ({
      character_id: Number(r.character_id),
      week_earned: Number(r.week_earned),
      earned: Number(r.earned ?? 0),
      week_purchased: Number(r.week_purchased),
      purchased: Number(r.purchased ?? 0),
    }))
    .filter((r) => r.week_earned !== r.earned || r.week_purchased !== r.purchased);
}
