import type { DelegationOrganization, DelegationPermission, DelegationPreset } from '@xj/shared/military/types';
import type { Queryable } from '../db/db';

export interface DelegationRow {
  id: number;
  grantor_id: number;
  grantee_id: number;
  fleet_ids: number[];
  permissions: DelegationPermission[];
  preset: DelegationPreset;
  only_offline: boolean;
  expires_at: number | null;
  created_at: number;
  org_type: DelegationOrganization | null;
  org_id: number | null;
  scope_system_id: number | null;
  scope_planet_id: number | null;
  recruit_budget: number | null;
  recruit_spent: number;
}

const json = <T>(v: unknown): T => (typeof v === 'string' ? (JSON.parse(v) as T) : (v as T));
const norm = (r: DelegationRow): DelegationRow => ({ ...r, fleet_ids: json<number[]>(r.fleet_ids), permissions: json<DelegationPermission[]>(r.permissions) });

export async function insertDelegation(
  q: Queryable,
  d: { grantorId: number; granteeId: number; fleetIds: number[]; permissions: DelegationPermission[]; preset: DelegationPreset; onlyOffline: boolean; expiresAt: number | null; at: number;
    organization?: DelegationOrganization; orgId?: number; systemId?: number; planetId?: number; recruitBudget?: number },
): Promise<DelegationRow> {
  const [r] = await q.query<DelegationRow>(
    `insert into delegation (grantor_id, grantee_id, fleet_ids, permissions, preset, only_offline, expires_at, created_at, org_type, org_id, scope_system_id, scope_planet_id, recruit_budget)
     values ($1, $2, $3::jsonb, $4::jsonb, $5, $6, $7, $8, $9, $10, $11, $12, $13) returning *`,
    [d.grantorId, d.granteeId, JSON.stringify(d.fleetIds), JSON.stringify(d.permissions), d.preset, d.onlyOffline, d.expiresAt, d.at,
      d.organization ?? null, d.orgId ?? null, d.systemId ?? null, d.planetId ?? null, d.recruitBudget ?? null],
  );
  return norm(r);
}

export async function deleteDelegation(q: Queryable, id: number): Promise<void> {
  await q.query(`delete from delegation where id = $1`, [id]);
}

export async function delegationById(q: Queryable, id: number, lock = false): Promise<DelegationRow | null> {
  const [r] = await q.query<DelegationRow>(`select * from delegation where id = $1${lock ? ' for update' : ''}`, [id]);
  return r ? norm(r) : null;
}

export async function spendRecruitBudget(q: Queryable, id: number, amount: number): Promise<number | null> {
  const [row] = await q.query<{ recruit_spent: number }>(
    `update delegation set recruit_spent = recruit_spent + $2 where id = $1
      and (recruit_budget is null or recruit_spent + $2 <= recruit_budget) returning recruit_spent`, [id, amount],
  );
  return row?.recruit_spent ?? null;
}

/** 全部没过期的授权（开服载入内存缓存）。 */
export async function activeDelegations(q: Queryable, at: number): Promise<DelegationRow[]> {
  return (await q.query<DelegationRow>(`select * from delegation where expires_at is null or expires_at > $1 order by id`, [at])).map(norm);
}

export async function pruneDelegations(q: Queryable, at: number): Promise<void> {
  await q.query(`delete from delegation where expires_at is not null and expires_at <= $1`, [at]);
}

export async function insertDelegationLog(q: Queryable, l: { grantorId: number; granteeId: number; fleetId: number | null; action: string; detail?: unknown; at: number }): Promise<void> {
  await q.query(`insert into delegation_log (grantor_id, grantee_id, fleet_id, action, detail, at) values ($1, $2, $3, $4, $5::jsonb, $6)`, [
    l.grantorId,
    l.granteeId,
    l.fleetId,
    l.action,
    JSON.stringify(l.detail ?? {}),
    l.at,
  ]);
}

export async function delegationLogOf(q: Queryable, grantorId: number, limit = 50, range?: { since: number; until: number }): Promise<{ at: number; grantee_id: number; fleet_id: number | null; action: string }[]> {
  return q.query(`select at, grantee_id, fleet_id, action from delegation_log where grantor_id = $1
    and ($3::bigint is null or at > $3) and ($4::bigint is null or at <= $4) order by id desc limit $2`,
  [grantorId, limit, range?.since ?? null, range?.until ?? null]);
}

export async function namesOf(q: Queryable, ids: number[]): Promise<Map<number, string>> {
  if (!ids.length) return new Map();
  const rows = await q.query<{ id: number; name: string }>(`select id, name from character where id = any($1)`, [ids]);
  return new Map(rows.map((r) => [Number(r.id), r.name]));
}

export async function characterIdByName(q: Queryable, name: string): Promise<number | null> {
  const [r] = await q.query<{ id: number }>(`select id from character where name = $1`, [name]);
  return r ? Number(r.id) : null;
}
