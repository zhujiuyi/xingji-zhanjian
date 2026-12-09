import type { InsurancePolicyView, InsuranceTier } from '@xj/shared/insurance/types';
import type { Queryable } from '../db/db';

type PolicyOutcome = 'expired' | 'transfer' | 'recall' | 'paid' | 'excluded';

export interface PolicyRow {
  id: number;
  ship_id: number;
  character_id: number;
  tier: InsuranceTier;
  base_price: number;
  premium: number;
  payout: number;
  starts_at: number;
  expires_at: number;
}

export function policyView(row: PolicyRow): InsurancePolicyView {
  return {
    id: row.id,
    shipId: row.ship_id,
    tier: row.tier,
    premium: row.premium,
    payout: row.payout,
    startsAt: row.starts_at,
    expiresAt: row.expires_at,
  };
}

export async function lockOpenPolicy(q: Queryable, shipId: number): Promise<PolicyRow | null> {
  const [row] = await q.query<PolicyRow>('select * from ship_insurance where ship_id=$1 and closed_at is null for update', [shipId]);
  return row ?? null;
}

export async function activePolicies(q: Queryable, charId: number, now: number): Promise<PolicyRow[]> {
  return q.query<PolicyRow>('select * from ship_insurance where character_id=$1 and closed_at is null and expires_at>$2', [charId, now]);
}

export async function createPolicy(q: Queryable, row: Omit<PolicyRow, 'id'>): Promise<PolicyRow> {
  const [policy] = await q.query<PolicyRow>(
    `insert into ship_insurance (ship_id,character_id,tier,base_price,premium,payout,starts_at,expires_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8) returning *`,
    [row.ship_id, row.character_id, row.tier, row.base_price, row.premium, row.payout, row.starts_at, row.expires_at],
  );
  return policy;
}

export async function closePolicy(q: Queryable, id: number, outcome: PolicyOutcome, now: number): Promise<void> {
  await q.query('update ship_insurance set outcome=$2, closed_at=$3 where id=$1 and closed_at is null', [id, outcome, now]);
}
