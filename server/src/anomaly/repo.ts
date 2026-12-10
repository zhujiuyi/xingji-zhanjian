import type { SiteWaveEntry } from '@xj/shared/config/types';
import type { LayerHp } from '@xj/shared/formulas/battle';
import type { Vec3 } from '@xj/shared/math/vec3';
import type { Queryable } from '../db/db';
import type { SquadronRow } from '../military/fleetRepo';
import type { AnomalyReinforcement } from '../space/anomalyProgress';
import type { KillRecord } from '../space/starSystem';

export interface AnomalyRow {
  id: number;
  system_id: number;
  region_id: number;
  template_key: string;
  tier: number;
  pos_x: number;
  pos_y: number;
  pos_z: number;
  waves: SiteWaveEntry[][];
  wave: number;
  ready_at: number;
  cleared_at: number | null;
  vanish_at: number | null;
  replace_at: number | null;
  replaced_at: number | null;
}

export interface AnomalyUnitRow {
  site_id: number;
  unit_key: string;
  wave: number;
  reinforcement: AnomalyReinforcement | null;
  ended_at: number | null;
  defeated: boolean | null;
  attackers: KillRecord['attackers'] | null;
  bounty: number;
}

export type AnomalyPlan = Pick<AnomalyRow, 'system_id' | 'region_id' | 'template_key' | 'tier' | 'pos_x' | 'pos_y' | 'pos_z' | 'waves' | 'ready_at'>;

export const posOf = (row: Pick<AnomalyRow, 'pos_x' | 'pos_y' | 'pos_z'>): Vec3 =>
  ({ x: row.pos_x, y: row.pos_y, z: row.pos_z });

export interface AnomalyFleetSquad {
  id: number;
  fitting: string;
  grade: SquadronRow['crew_grade'];
  max: LayerHp;
  ships: LayerHp[];
}

export interface AnomalyFleetRow {
  fleet_id: number;
  pilot_id: number;
  site_id: number | null;
  task_id: number | null;
  roster: AnomalyFleetSquad[];
  recall_at: number | null;
}

export async function anomalyFleetDeployments(q: Queryable): Promise<AnomalyFleetRow[]> {
  return q.query<AnomalyFleetRow>('select * from anomaly_fleet_deployment order by fleet_id');
}

export async function anomalyFleetDeployment(q: Queryable, fleetId: number): Promise<AnomalyFleetRow | undefined> {
  return (await q.query<AnomalyFleetRow>('select * from anomaly_fleet_deployment where fleet_id=$1', [fleetId]))[0];
}

export async function hasAnomalyFleet(q: Queryable, fleetId: number): Promise<boolean> {
  return (await q.query('select 1 from anomaly_fleet_deployment where fleet_id=$1', [fleetId])).length > 0;
}

export async function recordAnomalyFleet(q: Queryable, row: AnomalyFleetRow): Promise<void> {
  await q.query('insert into anomaly_fleet_deployment(fleet_id,site_id,task_id,pilot_id,roster) values($1,$2,$3,$4,$5::jsonb)',
    [row.fleet_id, row.site_id, row.task_id, row.pilot_id, JSON.stringify(row.roster)]);
}

export async function saveAnomalyFleet(q: Queryable, row: AnomalyFleetRow): Promise<void> {
  await q.query('update anomaly_fleet_deployment set roster=$2::jsonb,recall_at=$3 where fleet_id=$1',
    [row.fleet_id, JSON.stringify(row.roster), row.recall_at]);
}

export async function deleteAnomalyFleet(q: Queryable, fleetId: number): Promise<void> {
  await q.query('delete from anomaly_fleet_deployment where fleet_id=$1', [fleetId]);
}

export async function openSites(q: Queryable): Promise<AnomalyRow[]> {
  return q.query<AnomalyRow>(`select * from anomaly_site where replaced_at is null order by id`);
}

export async function lockSite(q: Queryable, id: number): Promise<AnomalyRow | undefined> {
  return (await q.query<AnomalyRow>(`select * from anomaly_site where id = $1 for update`, [id]))[0];
}

export async function insertSites(q: Queryable, plans: AnomalyPlan[]): Promise<AnomalyRow[]> {
  if (!plans.length) return [];
  return q.query<AnomalyRow>(
    `insert into anomaly_site (system_id, region_id, template_key, tier, pos_x, pos_y, pos_z, waves, ready_at)
     select system_id, region_id, template_key, tier, pos_x, pos_y, pos_z, waves, ready_at
     from jsonb_to_recordset($1::jsonb) as p(system_id bigint, region_id bigint, template_key text, tier integer,
       pos_x double precision, pos_y double precision, pos_z double precision, waves jsonb, ready_at bigint) returning *`,
    [JSON.stringify(plans)],
  );
}

export async function currentUnits(q: Queryable): Promise<AnomalyUnitRow[]> {
  return q.query<AnomalyUnitRow>(
    `select u.* from anomaly_unit u join anomaly_site s on s.id = u.site_id and s.wave = u.wave
     where s.cleared_at is null and s.replaced_at is null order by u.site_id, u.unit_key`,
  );
}

/** 与这艘舰的赏金、掉落共用事务。重复、结束或已推进的实例不可再为同一单位派赏。 */
export async function recordAnomalyKill(q: Queryable, systemId: number, kill: KillRecord, at: number): Promise<boolean> {
  const identity = kill.threat?.anomaly;
  if (!identity) return true;
  const site = await lockSite(q, identity.id);
  if (!site || site.system_id !== systemId || site.wave !== identity.wave || site.cleared_at != null || site.replaced_at != null) return false;
  const bounty = kill.threat!.bounties.reduce((sum, share) => sum + share.amount, 0);
  const written = await q.query<{ unit_key: string }>(
    `insert into anomaly_unit (site_id, unit_key, wave, ended_at, defeated, attackers, bounty)
     values ($1, $2, $3, $4, true, $5::jsonb, $6)
     on conflict (site_id, unit_key) do update set
       ended_at = excluded.ended_at, defeated = true, attackers = excluded.attackers, bounty = excluded.bounty
     where anomaly_unit.ended_at is null returning unit_key`,
    [identity.id, identity.key, identity.wave, at, JSON.stringify(kill.attackers), bounty],
  );
  return written.length !== 0;
}

export async function recordReinforcements(q: Queryable, site: AnomalyRow, units: AnomalyReinforcement[]): Promise<void> {
  if (!units.length) return;
  await q.query(
    `insert into anomaly_unit (site_id, unit_key, wave, reinforcement)
     select $1, unit->>'key', $2, unit from jsonb_array_elements($3::jsonb) as unit
     on conflict (site_id, unit_key) do update set reinforcement = coalesce(anomaly_unit.reinforcement, excluded.reinforcement)`,
    [site.id, site.wave, JSON.stringify(units)],
  );
}

export async function recordEscapes(q: Queryable, site: AnomalyRow, keys: string[], at: number): Promise<void> {
  if (!keys.length) return;
  await q.query(
    `insert into anomaly_unit (site_id, unit_key, wave, ended_at, defeated)
     select $1, key, $2, $3, false from unnest($4::text[]) as key
     on conflict (site_id, unit_key) do update set ended_at = excluded.ended_at, defeated = false where anomaly_unit.ended_at is null`,
    [site.id, site.wave, at, keys],
  );
}
