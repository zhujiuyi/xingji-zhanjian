import type { MarchLeg } from '@xj/shared/capital/routes';
import type { Queryable } from '../db/db';

export interface MarchTrack {
  legs: MarchLeg[];
  next: number;
  departed: boolean;
}

export interface FleetMarch {
  target: number;
  gates: MarchTrack;
  capitals: MarchTrack;
  requestedAt: number;
}

export interface ScoutBeacon {
  fleet_id: number;
  march_fleet_id: number | null;
  system_id: number;
  deploy_at: number;
  expires_at: number;
}

export async function fleetReadyAt(q: Queryable, fleetId: number): Promise<number> {
  const [r] = await q.query<{ ready_at: number }>('select ready_at from fleet_jump_cooldown where fleet_id = $1', [fleetId]);
  return r?.ready_at ?? 0;
}

export async function setFleetReadyAt(q: Queryable, fleetId: number, at: number): Promise<void> {
  await q.query(
    'insert into fleet_jump_cooldown (fleet_id, ready_at) values ($1,$2) on conflict (fleet_id) do update set ready_at = excluded.ready_at',
    [fleetId, at],
  );
}

export async function marchOf(q: Queryable, fleetId: number): Promise<FleetMarch | null> {
  const [r] = await q.query<{ plan: FleetMarch | string }>('select plan from fleet_jump_march where fleet_id = $1', [fleetId]);
  return r ? (typeof r.plan === 'string' ? JSON.parse(r.plan) as FleetMarch : r.plan) : null;
}

export async function setMarch(q: Queryable, fleetId: number, march: FleetMarch, nextAt: number): Promise<void> {
  await q.query(
    `insert into fleet_jump_march (fleet_id, plan, next_at) values ($1,$2::jsonb,$3)
     on conflict (fleet_id) do update set plan = excluded.plan, next_at = excluded.next_at`,
    [fleetId, JSON.stringify(march), nextAt],
  );
}

export async function dueMarches(q: Queryable, now: number): Promise<number[]> {
  const rows = await q.query<{ fleet_id: number }>('select fleet_id from fleet_jump_march where next_at <= $1 order by next_at, fleet_id', [now]);
  return rows.map(r => r.fleet_id);
}

export async function finishMarch(q: Queryable, fleetId: number): Promise<void> {
  await q.query('delete from fleet_jump_march where fleet_id = $1', [fleetId]);
}

export async function scoutsOf(q: Queryable, parentFleetId: number): Promise<ScoutBeacon[]> {
  return q.query<ScoutBeacon>('select * from fleet_scout_beacon where march_fleet_id = $1 order by fleet_id', [parentFleetId]);
}

export async function liveScouts(q: Queryable, now: number): Promise<ScoutBeacon[]> {
  return q.query<ScoutBeacon>(
    `select b.* from fleet_scout_beacon b join fleet f on f.id = b.fleet_id
     where b.deploy_at <= $1 and b.expires_at > $1 and f.status = 'garrison' and f.system_id = b.system_id
       and exists (select 1 from squadron s where s.fleet_id = f.id and s.count > 0)
     order by b.fleet_id`,
    [now],
  );
}

export async function putScout(q: Queryable, scout: ScoutBeacon): Promise<void> {
  await q.query(
    `insert into fleet_scout_beacon (fleet_id, march_fleet_id, system_id, deploy_at, expires_at) values ($1,$2,$3,$4,$5)
     on conflict (fleet_id) do update set deploy_at = excluded.deploy_at, expires_at = excluded.expires_at`,
    [scout.fleet_id, scout.march_fleet_id, scout.system_id, scout.deploy_at, scout.expires_at],
  );
}

export async function expiredScouts(q: Queryable, now: number): Promise<number[]> {
  const rows = await q.query<{ fleet_id: number }>(
    `select b.fleet_id from fleet_scout_beacon b join fleet f on f.id = b.fleet_id
     where b.expires_at <= $1 and f.status <> 'combat'
       and not exists (select 1 from fleet_jump_march m where m.fleet_id = b.march_fleet_id)
     order by b.fleet_id`,
    [now],
  );
  return rows.map(r => r.fleet_id);
}
