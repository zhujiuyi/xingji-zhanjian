import type { DelegationPermission, DelegationPreset } from '@xj/shared/military/types';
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
}

const json = <T>(v: unknown): T => (typeof v === 'string' ? (JSON.parse(v) as T) : (v as T));
const norm = (r: DelegationRow): DelegationRow => ({ ...r, fleet_ids: json<number[]>(r.fleet_ids), permissions: json<DelegationPermission[]>(r.permissions) });

export async function insertDelegation(
  q: Queryable,
  d: { grantorId: number; granteeId: number; fleetIds: number[]; permissions: DelegationPermission[]; preset: DelegationPreset; onlyOffline: boolean; expiresAt: number | null; at: number },
): Promise<DelegationRow> {
  const [r] = await q.query<DelegationRow>(
    `insert into delegation (grantor_id, grantee_id, fleet_ids, permissions, preset, only_offline, expires_at, created_at)
     values ($1, $2, $3::jsonb, $4::jsonb, $5, $6, $7, $8) returning *`,
    [d.grantorId, d.granteeId, JSON.stringify(d.fleetIds), JSON.stringify(d.permissions), d.preset, d.onlyOffline, d.expiresAt, d.at],
  );
  return norm(r);
}

export async function deleteDelegation(q: Queryable, id: number): Promise<void> {
  await q.query(`delete from delegation where id = $1`, [id]);
}

export async function delegationById(q: Queryable, id: number): Promise<DelegationRow | null> {
  const [r] = await q.query<DelegationRow>(`select * from delegation where id = $1`, [id]);
  return r ? norm(r) : null;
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

export async function delegationLogOf(q: Queryable, grantorId: number, limit = 50): Promise<{ at: number; grantee_id: number; fleet_id: number | null; action: string }[]> {
  return q.query(`select at, grantee_id, fleet_id, action from delegation_log where grantor_id = $1 order by id desc limit $2`, [grantorId, limit]);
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
