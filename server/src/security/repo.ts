import type { SafetyMode } from '@xj/shared/security/types';
import type { Queryable } from '../db/db';

export interface SecurityProfileRow {
  security_status: number;
  criminal_until: number | null;
  suspect_until: number | null;
  safety_mode: SafetyMode;
  recovery_day: number | null;
  pirate_day: number | null;
  pirate_credit: number;
}

export async function readProfile(q: Queryable, charId: number): Promise<SecurityProfileRow | undefined> {
  const [profile] = await q.query<SecurityProfileRow>(`select c.security_status, p.criminal_until, p.suspect_until,
      coalesce(p.safety_mode,'safe') as safety_mode, p.recovery_day, p.pirate_day, coalesce(p.pirate_credit,0) as pirate_credit
    from character c left join security_profile p on p.character_id=c.id where c.id=$1`, [charId]);
  return profile;
}

/** 先锁角色行，再初始化标记行，统一处罚、恢复和偏好设置的写入顺序。 */
export async function lockProfile(q: Queryable, charId: number): Promise<SecurityProfileRow | undefined> {
  const [pilot] = await q.query('select id from character where id=$1 for update', [charId]);
  if (!pilot) return undefined;
  await q.query('insert into security_profile(character_id) values ($1) on conflict do nothing', [charId]);
  return readProfile(q, charId);
}

export async function addAggression(q: Queryable, attacker: number, victim: number, now: number, until: number): Promise<boolean> {
  const [previous] = await q.query<{ expires_at: number }>(
    'select expires_at from security_aggression where attacker_id=$1 and victim_id=$2', [attacker, victim],
  );
  await q.query(`insert into security_aggression(attacker_id,victim_id,expires_at) values ($1,$2,$3)
    on conflict (attacker_id,victim_id) do update set expires_at=greatest(security_aggression.expires_at,excluded.expires_at)`,
  [attacker, victim, until]);
  return !previous || previous.expires_at <= now;
}

export async function recordLoss(q: Queryable, attacker: number, shipId: number, now: number): Promise<boolean> {
  const [row] = await q.query(`insert into security_loss(attacker_id,ship_id,recorded_at) values ($1,$2,$3)
    on conflict do nothing returning ship_id`, [attacker, shipId, now]);
  return row != null;
}

export async function saveResponse(q: Queryable, shipId: number, charId: number, systemId: number, dueAt: number): Promise<void> {
  await q.query(`insert into security_enforcement(ship_id,character_id,system_id,due_at) values ($1,$2,$3,$4)
    on conflict (ship_id) do update set system_id=excluded.system_id,due_at=least(security_enforcement.due_at,excluded.due_at)`,
  [shipId, charId, systemId, dueAt]);
}

export interface EnforcementResponse {
  ship_id: number;
  character_id: number;
  system_id: number;
  due_at: number;
}

export function dueResponses(q: Queryable, now: number): Promise<EnforcementResponse[]> {
  return q.query('select * from security_enforcement where due_at<=$1 order by due_at,ship_id', [now]);
}

export async function clearResponse(q: Queryable, shipId: number): Promise<void> {
  await q.query('delete from security_enforcement where ship_id=$1', [shipId]);
}

export interface MarkRow {
  id: number;
  security_status: number;
  criminal_until: number | null;
  suspect_until: number | null;
}

export function markedPilots(q: Queryable, wantedStatus: number, now: number): Promise<MarkRow[]> {
  return q.query(`select c.id,c.security_status,p.criminal_until,greatest(p.suspect_until,w.until_at) as suspect_until
    from character c left join security_profile p on p.character_id=c.id
    left join wreck_suspect w on w.character_id=c.id
    where c.security_status<=$1 or p.criminal_until>$2 or p.suspect_until>$2 or w.until_at>$2`, [wantedStatus, now]);
}
