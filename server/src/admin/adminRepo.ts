import type { GmAccountStatus, GmAccountView, GmAuditRow, GmCharacterSummary, GmIdentity } from '@xj/shared/admin/types';
import type { Queryable } from '../db/db';
import type { AccountRole, ItemRow } from '../db/rows';

interface CharacterReadRow {
  char_id: number;
  char_name: string;
  origin_faction: string;
  loyalty: string | null;
  clone_base_station_id: number;
  delete_requested_at: number | null;
}

const CHARACTER_COLUMNS = `c.id as char_id, c.name as char_name, c.origin_faction,
  coalesce(c.loyalty, case when c.loyalty_changed_at is null then c.origin_faction end) as loyalty,
  c.clone_base_station_id, c.delete_requested_at`;

const characterView = (r: CharacterReadRow): GmCharacterSummary => ({
  id: r.char_id, name: r.char_name, origin: r.origin_faction, loyalty: r.loyalty,
  baseStationId: r.clone_base_station_id, deleting: r.delete_requested_at != null,
});

export async function accountSearch(q: Queryable, opts: { query: string; before: number | null; limit: number; accountId: number | null; status: GmAccountStatus | null }): Promise<GmAccountView[]> {
  const rows = await q.query<CharacterReadRow & { id: number; username: string; role: AccountRole; status: GmAccountStatus; created_at: number }>(
    `select a.id, a.username, a.role, a.status, a.created_at, ${CHARACTER_COLUMNS}
     from account a left join character c on c.account_id = a.id
     where ($1::text = '' or strpos(lower(a.username), lower($1)) > 0 or strpos(lower(c.name), lower($1)) > 0
       or a.id::text = $1 or c.id::text = $1)
       and ($2::bigint is null or a.id < $2) and ($3::bigint is null or a.id = $3) and ($4::text is null or a.status = $4)
     order by a.id desc limit $5`, [opts.query, opts.before, opts.accountId, opts.status, opts.limit],
  );
  return rows.map((r) => ({ id: r.id, username: r.username, role: r.role, status: r.status, createdAt: r.created_at, character: r.char_id == null ? null : characterView(r) }));
}

export async function characterDetail(q: Queryable, id: number): Promise<{
  character: GmCharacterSummary; balance: number; rank: number; availableContribution: number; security: number; tradeFrozen: boolean;
} | null> {
  const [r] = await q.query<CharacterReadRow & { security_status: number; trade_frozen_at: number | null; balance: number; available: number; rank: number }>(
    `with person as (select ${CHARACTER_COLUMNS}, c.security_status, c.trade_frozen_at from character c where c.id = $1)
     select c.*, coalesce(w.balance, 0) as balance, coalesce(a.available, 0) as available, coalesce(r.rank, 0) as rank
     from person c left join wallet w on w.owner_type = 'character' and w.owner_id = c.char_id and w.division = 1
     left join contribution_account a on a.owner_type = 'character' and a.owner_id = c.char_id and a.faction_key = c.loyalty
     left join rank_record r on r.character_id = c.char_id and r.faction_key = c.loyalty`, [id],
  );
  return r ? { character: characterView(r), balance: r.balance, rank: r.rank, availableContribution: r.available, security: r.security_status, tradeFrozen: r.trade_frozen_at != null } : null;
}

export function characterItems(q: Queryable, charId: number, before: number | null, limit: number): Promise<ItemRow[]> {
  return q.query<ItemRow>(`select * from item where owner_type = 'character' and owner_id = $1 and ($2::bigint is null or id < $2) order by id desc limit $3`, [charId, before, limit]);
}

export async function lockCharacter(q: Queryable, id: number): Promise<{ id: number; clone_base_station_id: number } | null> {
  const [r] = await q.query<{ id: number; clone_base_station_id: number }>(`select id, clone_base_station_id from character where id = $1 and delete_requested_at is null for update`, [id]);
  return r ?? null;
}

export async function activeGm(q: Queryable, id: number, lock = false): Promise<GmIdentity | null> {
  const [r] = await q.query<GmIdentity>(`select id, username, role, must_change_password as "mustChangePassword" from account where id = $1 and status = 'active' and role in ('gmAdmin', 'gmObserver')${lock ? ' for update' : ''}`, [id]);
  return r ?? null;
}

export async function issueSession(q: Queryable, id: number, tokenHash: string, expiresAt: number, now: number): Promise<void> {
  await q.query('delete from gm_session where expires_at <= $1', [now]);
  await q.query('insert into gm_session (token_hash, account_id, expires_at) values ($1, $2, $3)', [tokenHash, id, expiresAt]);
}

export async function validSession(q: Queryable, tokenHash: string, now: number): Promise<GmIdentity | null> {
  const [r] = await q.query<GmIdentity>(
    `select a.id, a.username, a.role, a.must_change_password as "mustChangePassword" from gm_session s join account a on a.id = s.account_id
     where s.token_hash = $1 and s.expires_at > $2 and a.status = 'active' and a.role in ('gmAdmin', 'gmObserver')`, [tokenHash, now],
  );
  return r ?? null;
}

export async function deleteSession(q: Queryable, tokenHash: string): Promise<void> {
  await q.query('delete from gm_session where token_hash = $1', [tokenHash]);
}

export async function revokeSessions(q: Queryable, id: number): Promise<void> {
  await q.query('delete from gm_session where account_id = $1', [id]);
  await q.query('delete from session where account_id = $1', [id]);
}

export async function lockBanTarget(q: Queryable, id: number): Promise<{ status: GmAccountStatus; char_id: number | null } | null> {
  const [r] = await q.query<{ status: GmAccountStatus; char_id: number | null }>(
    `select a.status, c.id as char_id from account a left join character c on c.account_id = a.id where a.id = $1 for update of a`, [id],
  );
  return r ?? null;
}

export async function writeAudit(q: Queryable, entry: {
  actorId: number; action: string; at: number; targetKind?: string; targetId?: number; params?: object; requestKey?: string;
}): Promise<number | null> {
  const [r] = await q.query<{ id: number }>(
    `insert into audit_gm (actor_account_id, action, target_kind, target_id, params, request_key, at)
     values ($1, $2, $3, $4, $5::jsonb, $6, $7) on conflict (actor_account_id, request_key) do nothing returning id`,
    [entry.actorId, entry.action, entry.targetKind ?? null, entry.targetId ?? null, JSON.stringify(entry.params ?? {}), entry.requestKey ?? null, entry.at],
  );
  return r?.id ?? null;
}

export async function previousAction(q: Queryable, actorId: number, key: string, params: object): Promise<{ id: number; result: Record<string, unknown> } | null> {
  const [r] = await q.query<{ id: number; result: Record<string, unknown> }>(
    'select id, result from audit_gm where actor_account_id = $1 and request_key = $2 and params = $3::jsonb', [actorId, key, JSON.stringify(params)],
  );
  return r ?? null;
}

export async function finishAudit(q: Queryable, id: number, outcome: Record<string, unknown>): Promise<void> {
  await q.query('update audit_gm set result = $2::jsonb where id = $1', [id, JSON.stringify(outcome)]);
}

export function listAudit(q: Queryable, scope: {
  before: number | null; actorId: number | null; charId: number | null; itemId: number | null; from: number; until: number; limit: number;
}): Promise<GmAuditRow[]> {
  return q.query<GmAuditRow>(
    `select id, actor_account_id as "actorId", action, target_kind as "targetKind", target_id as "targetId", params, result, at
     from audit_gm where ($1::bigint is null or id < $1) and ($2::bigint is null or actor_account_id = $2)
       and ($3::bigint is null or (target_kind = 'character' and target_id = $3))
       and ($4::bigint is null or (params->>'itemId') = $4::text or (result->>'itemId') = $4::text)
       and at >= $5 and at <= $6 order by id desc limit $7`, [scope.before, scope.actorId, scope.charId, scope.itemId, scope.from, scope.until, scope.limit],
  );
}
