import type { FiefKind } from '@xj/shared/territory/types';
import type { Queryable } from '../db/db';

/**
 * 分封、贡赋、维持费与兵力的仓储（M6 任务 6；迁移 0030）。表：fief（tribute_contribution / coin_share / revoke_at）、
 * player_faction（upkeep_day / arrears）、force_quota、fleet_loan、fleet（quota_corp_id、rent_currency）。
 */

const num = (v: unknown): number => Number(v);
const numOrNull = (v: unknown): number | null => (v == null ? null : Number(v));

// ———————————————— 封地 ————————————————

/** 确保有这块封地的行（玩家势力领土从没分封过时没有行）；已有行但属于别的势力键（控制已转给本势力）时改过来。返回封地编号 */
export async function ensureFief(q: Queryable, kind: FiefKind, targetId: number, key: string, at: number): Promise<number> {
  await q.query(`insert into fief (kind, target_id, faction_key, created_at, updated_at) values ($1, $2, $3, $4, $4) on conflict (kind, target_id) do nothing`, [kind, targetId, key, at]);
  const [r] = await q.query<{ id: number; faction_key: string }>(`select id, faction_key from fief where kind = $1 and target_id = $2 for update`, [kind, targetId]);
  if (r.faction_key !== key) await q.query(`update fief set faction_key = $2, updated_at = $3 where id = $1`, [r.id, key, at]);
  return num(r.id);
}

export async function setRevokeAt(q: Queryable, fiefId: number, revokeAt: number | null, at: number): Promise<void> {
  await q.query(`update fief set revoke_at = $2, updated_at = $3 where id = $1`, [fiefId, revokeAt, at]);
}

export async function setTributeRate(q: Queryable, fiefId: number, contribution: number | null, coinShare: number, at: number): Promise<void> {
  await q.query(`update fief set tribute_contribution = $2, coin_share = $3, updated_at = $4 where id = $1`, [fiefId, contribution, coinShare, at]);
}

/** 收回生效时刻已到的封地 */
export async function revokesDue(q: Queryable, now: number): Promise<number[]> {
  return (await q.query<{ id: number }>(`select id from fief where revoke_at is not null and revoke_at <= $1 order by id`, [now])).map((r) => num(r.id));
}

// ———————————————— 维持费与欠款 ————————————————

/** 记维持费结算到的维护日，欠款加 addArrears */
export async function setUpkeepDay(q: Queryable, factionId: number, day: number, addArrears: number, at: number): Promise<void> {
  await q.query(`update player_faction set upkeep_day = $2, arrears = arrears + $3, updated_at = $4 where id = $1`, [factionId, day, addArrears, at]);
}

/** 欠款（加锁读） */
export async function arrearsOf(q: Queryable, factionId: number): Promise<number> {
  const [r] = await q.query<{ arrears: number }>(`select arrears from player_faction where id = $1 for update`, [factionId]);
  return r ? num(r.arrears) : 0;
}

export async function reduceArrears(q: Queryable, factionId: number, amount: number, at: number): Promise<void> {
  await q.query(`update player_faction set arrears = greatest(0, arrears - $2), updated_at = $3 where id = $1`, [factionId, amount, at]);
}

// ———————————————— 兵力配额 ————————————————

export interface QuotaRow {
  faction_id: number;
  corp_id: number;
  points: number;
  price_per_week: number;
  paid_until: number;
}
const normQuota = (r: QuotaRow): QuotaRow => ({
  faction_id: num(r.faction_id),
  corp_id: num(r.corp_id),
  points: num(r.points),
  price_per_week: num(r.price_per_week),
  paid_until: num(r.paid_until),
});

export async function quotaOf(q: Queryable, factionId: number, corpId: number, lock = false): Promise<QuotaRow | null> {
  const [r] = await q.query<QuotaRow>(`select * from force_quota where faction_id = $1 and corp_id = $2${lock ? ' for update' : ''}`, [factionId, corpId]);
  return r ? normQuota(r) : null;
}

export async function quotasOf(q: Queryable, factionId: number): Promise<QuotaRow[]> {
  return (await q.query<QuotaRow>(`select * from force_quota where faction_id = $1 order by corp_id`, [factionId])).map(normQuota);
}

export async function upsertQuota(q: Queryable, r: QuotaRow, at: number): Promise<void> {
  await q.query(
    `insert into force_quota (faction_id, corp_id, points, price_per_week, paid_until, created_at, updated_at) values ($1, $2, $3, $4, $5, $6, $6)
     on conflict (faction_id, corp_id) do update set points = excluded.points, price_per_week = excluded.price_per_week, paid_until = excluded.paid_until, updated_at = excluded.updated_at`,
    [r.faction_id, r.corp_id, r.points, r.price_per_week, r.paid_until, at],
  );
}

export async function deleteQuota(q: Queryable, factionId: number, corpId: number): Promise<void> {
  await q.query(`delete from force_quota where faction_id = $1 and corp_id = $2`, [factionId, corpId]);
}

export async function deleteQuotasOfFaction(q: Queryable, factionId: number): Promise<void> {
  await q.query(`delete from force_quota where faction_id = $1`, [factionId]);
}

/** 周费到期的配额 */
export async function quotasDue(q: Queryable, now: number): Promise<QuotaRow[]> {
  return (await q.query<QuotaRow>(`select * from force_quota where paid_until <= $1 order by faction_id, corp_id`, [now])).map(normQuota);
}

/** 配额舰队（附庸军团在配额内招的势力舰队）的编号 */
export async function quotaFleetIds(q: Queryable, factionId: number, corpId: number): Promise<number[]> {
  return (await q.query<{ id: number }>(`select id from fleet where owner_type = 'playerFaction' and owner_id = $1 and quota_corp_id = $2 order by id`, [-factionId, corpId])).map((r) => num(r.id));
}

/** 军团离开势力 / 配额取消：它的配额舰队归势力直属（军饷改由金库付） */
export async function clearQuotaFleets(q: Queryable, factionId: number, corpId: number | null, at: number): Promise<void> {
  if (corpId == null) await q.query(`update fleet set quota_corp_id = null, updated_at = $2 where owner_type = 'playerFaction' and owner_id = $1 and quota_corp_id is not null`, [-factionId, at]);
  else await q.query(`update fleet set quota_corp_id = null, updated_at = $3 where owner_type = 'playerFaction' and owner_id = $1 and quota_corp_id = $2`, [-factionId, corpId, at]);
}

// ———————————————— 借用势力舰队 ————————————————

export interface LoanRow {
  id: number;
  faction_id: number;
  fleet_id: number;
  borrower_id: number;
  strength: number;
  price_per_day: number;
  started_at: number;
  paid_until: number;
  ends_at: number | null;
  status: 'active' | 'returned' | 'expired';
  ended_at: number | null;
}
const normLoan = (r: LoanRow): LoanRow => ({
  ...r,
  id: num(r.id),
  faction_id: num(r.faction_id),
  fleet_id: num(r.fleet_id),
  borrower_id: num(r.borrower_id),
  strength: num(r.strength),
  price_per_day: num(r.price_per_day),
  started_at: num(r.started_at),
  paid_until: num(r.paid_until),
  ends_at: numOrNull(r.ends_at),
  ended_at: numOrNull(r.ended_at),
});

export async function insertLoan(
  q: Queryable,
  l: {
    factionId: number;
    fleetId: number;
    borrowerId: number;
    strength: number;
    pricePerDay: number;
    at: number;
    paidUntil: number;
    endsAt: number;
  },
): Promise<LoanRow> {
  const [r] = await q.query<LoanRow>(
    `insert into fleet_loan (faction_id, fleet_id, borrower_id, strength, price_per_day, started_at, paid_until, ends_at) values ($1, $2, $3, $4, $5, $6, $7, $8) returning *`,
    [l.factionId, l.fleetId, l.borrowerId, l.strength, l.pricePerDay, l.at, l.paidUntil, l.endsAt],
  );
  return normLoan(r);
}

export async function loanById(q: Queryable, id: number, lock = false): Promise<LoanRow | null> {
  const [r] = await q.query<LoanRow>(`select * from fleet_loan where id = $1${lock ? ' for update' : ''}`, [id]);
  return r ? normLoan(r) : null;
}

/** 势力的借用记录（进行中的在前，最近 50 条） */
export async function loansOf(q: Queryable, factionId: number): Promise<LoanRow[]> {
  return (await q.query<LoanRow>(`select * from fleet_loan where faction_id = $1 order by (status = 'active') desc, id desc limit 50`, [factionId])).map(normLoan);
}

/** 舰队进行中的借用（指挥放行用） */
export async function activeLoanOfFleet(q: Queryable, fleetId: number): Promise<LoanRow | null> {
  const [r] = await q.query<LoanRow>(`select * from fleet_loan where fleet_id = $1 and status = 'active'`, [fleetId]);
  return r ? normLoan(r) : null;
}

/** 进行中、日费付到时刻已到的借用（续扣或到期） */
export async function loansDue(q: Queryable, now: number): Promise<LoanRow[]> {
  return (await q.query<LoanRow>(`select * from fleet_loan where status = 'active' and paid_until <= $1 order by id`, [now])).map(normLoan);
}

export async function setLoanPaid(q: Queryable, id: number, paidUntil: number): Promise<void> {
  await q.query(`update fleet_loan set paid_until = $2 where id = $1`, [id, paidUntil]);
}

export async function endLoan(q: Queryable, id: number, status: 'returned' | 'expired', at: number): Promise<void> {
  await q.query(`update fleet_loan set status = $2, ended_at = $3 where id = $1 and status = 'active'`, [id, status, at]);
}

/** 势力结束：进行中的借用全部结束 */
export async function endLoansOfFaction(q: Queryable, factionId: number, at: number): Promise<void> {
  await q.query(`update fleet_loan set status = 'returned', ended_at = $2 where faction_id = $1 and status = 'active'`, [factionId, at]);
}
