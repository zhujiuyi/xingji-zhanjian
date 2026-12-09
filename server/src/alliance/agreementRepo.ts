import type { TradeAgreementStatus } from '@xj/shared/alliance/types';
import type { Queryable } from '../db/db';

export interface AgreementRow {
  id: number;
  proposer_id: number;
  counterpart_id: number;
  tariff_basis_points: number;
  transit: boolean;
  status: TradeAgreementStatus;
  proposed_at: number;
  expires_at: number;
  approved_at: number | null;
}

export async function propose(q: Queryable, p: { proposerId: number; counterpartId: number; tariff: number; transit: boolean; now: number; expiry: number }): Promise<AgreementRow | null> {
  const [r] = await q.query<AgreementRow>(`insert into player_trade_agreement
    (proposer_id, counterpart_id, tariff_basis_points, transit, proposed_at, expires_at) values ($1, $2, $3, $4, $5, $6)
    on conflict do nothing returning *`, [p.proposerId, p.counterpartId, p.tariff, p.transit, p.now, p.expiry]);
  return r ?? null;
}

export async function byId(q: Queryable, id: number, lock = false): Promise<AgreementRow | null> {
  const [r] = await q.query<AgreementRow>(`select * from player_trade_agreement where id = $1${lock ? ' for update' : ''}`, [id]);
  return r ?? null;
}

export async function ofFaction(q: Queryable, factionId: number): Promise<(AgreementRow & { proposer_name: string; counterpart_name: string })[]> {
  return q.query(`select t.*, a.name as proposer_name, b.name as counterpart_name
    from player_trade_agreement t join player_faction a on a.id = t.proposer_id join player_faction b on b.id = t.counterpart_id
    where t.proposer_id = $1 or t.counterpart_id = $1 order by t.id desc limit 60`, [factionId]);
}

export async function activeBetween(q: Queryable, a: number, b: number): Promise<AgreementRow | null> {
  const [r] = await q.query<AgreementRow>(`select t.* from player_trade_agreement t
    join player_faction a on a.id = t.proposer_id and a.status = 'active'
    join player_faction b on b.id = t.counterpart_id and b.status = 'active'
    where least(t.proposer_id, t.counterpart_id) = $1 and greatest(t.proposer_id, t.counterpart_id) = $2 and t.status = 'active'`,
    [Math.min(a, b), Math.max(a, b)]);
  return r ?? null;
}

export async function activeTransit(q: Queryable): Promise<{ proposer_id: number; counterpart_id: number }[]> {
  return q.query(`select t.proposer_id, t.counterpart_id from player_trade_agreement t
    join player_faction a on a.id = t.proposer_id and a.status = 'active'
    join player_faction b on b.id = t.counterpart_id and b.status = 'active' where t.status = 'active' and t.transit`);
}

export async function targets(q: Queryable, factionId: number): Promise<{ id: number; name: string }[]> {
  return q.query("select id, name from player_faction where id <> $1 and status = 'active' order by name, id", [factionId]);
}

export async function setStatus(q: Queryable, id: number, status: Exclude<TradeAgreementStatus, 'pending'>, now: number): Promise<void> {
  if (status === 'active') await q.query("update player_trade_agreement set status = 'active', approved_at = $2 where id = $1", [id, now]);
  else await q.query('update player_trade_agreement set status = $2, ended_at = $3 where id = $1', [id, status, now]);
}

export async function settleExpiredPair(q: Queryable, a: number, b: number, now: number): Promise<void> {
  await q.query(`update player_trade_agreement set status = 'expired', ended_at = expires_at
    where least(proposer_id, counterpart_id) = $1 and greatest(proposer_id, counterpart_id) = $2
      and status = 'pending' and expires_at <= $3`, [Math.min(a, b), Math.max(a, b), now]);
}

export async function settleEnded(q: Queryable, now: number): Promise<void> {
  await q.query("update player_trade_agreement set status = 'expired', ended_at = expires_at where status = 'pending' and expires_at <= $1", [now]);
  await q.query(`update player_trade_agreement t set status = 'terminated', ended_at = $1
    where t.status in ('pending', 'active') and exists (
      select 1 from player_faction p where p.id in (t.proposer_id, t.counterpart_id) and p.status <> 'active'
    )`, [now]);
}
