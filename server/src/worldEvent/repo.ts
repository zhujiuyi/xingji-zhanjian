import type { InvasionKind, InvasionStage, RiftDepth, RiftEnvironment } from '@xj/shared/pve/worldEventConfig';
import type { Queryable } from '../db/db';

export const HOUR = 3600000;
export const DAY = 24 * HOUR;
export const SEC = 1000;

export interface EventRow {
  id: number;
  kind: InvasionKind;
  stage: InvasionStage;
  system_ids: number[];
  starts_at: number;
  stage_ends_at: number;
  announced_at: number | null;
  completed_at: number | null;
  origin_region_id: number | null;
  result: string | null;
}

export interface FrontRow {
  event_id: number;
  system_id: number;
  stage: InvasionStage;
  since_at: number;
  due_at: number;
  resistance_due_at: number;
  occupation_planet_id: number | null;
  defender_key: string | null;
  battle_id: number | null;
  invaded_at: number | null;
  siege_phase: 'suppression' | 'contest' | null;
}

export type TargetRole = 'source' | 'guard' | 'boss' | 'convoy' | 'siege' | 'occupation';
export interface TargetRow {
  id: number;
  event_id: number;
  system_id: number;
  role: TargetRole;
  npc_key: string;
  count: number;
  defeated: number;
  pending_at: number | null;
  failed_at: number | null;
}
export interface PresenceRow {
  id: number;
  kind: 'outpost' | 'patrol' | 'ash' | 'nest' | 'keeper';
  system_id: number;
  owner_id: number | null;
  npc_key: string;
  remaining: number;
  starts_at: number;
  expires_at: number | null;
}
export interface NativeSystemRow {
  system_id: number;
  keeper_level: number;
  keeper_at: number | null;
  swarm_level: number;
  swarm_at: number | null;
}
export interface PirateRegionRow {
  region_id: number;
  threat: number;
  day: number;
  incursion_at: number | null;
  raid_at: number | null;
  penalties_until: number | null;
}
export interface RiftRow {
  system_id: number;
  depth: RiftDepth;
  environment: RiftEnvironment;
  origin_system_id: number;
  seed: number;
  expires_at: number;
  warned_at: number | null;
  closed_at: number | null;
  replaces_at: number | null;
}
export interface PortalRow {
  id: number;
  inside_system_id: number;
  outside_system_id: number;
  form: 'entrance' | 'deeper' | 'drift';
  stability: number;
  outside_signal_id: number | null;
  inside_signal_id: number | null;
}

export async function stateOf(q: Queryable, key: string): Promise<number | null> {
  const [r] = await q.query<{ value: number | string }>('select value from server_state where key = $1', [key]);
  return r?.value == null ? null : Number(r.value);
}
export async function saveState(q: Queryable, key: string, value: number) {
  await q.query('insert into server_state(key,value) values ($1,$2) on conflict (key) do update set value = excluded.value', [key, value]);
}
export async function saveFront(q: Queryable, f: FrontRow) {
  await q.query(
    `update world_event_front set stage=$3,since_at=$4,due_at=$5,resistance_due_at=$6,occupation_planet_id=$7,
      defender_key=$8,battle_id=$9,invaded_at=$10,siege_phase=$11 where event_id=$1 and system_id=$2`,
    [f.event_id, f.system_id, f.stage, f.since_at, f.due_at, f.resistance_due_at, f.occupation_planet_id, f.defender_key, f.battle_id, f.invaded_at, f.siege_phase],
  );
}
export async function addTarget(q: Queryable, eventId: number, systemId: number, role: TargetRole, npcKey: string, count: number) {
  await q.query('insert into world_event_target(event_id,system_id,role,npc_key,count) values ($1,$2,$3,$4,$5)', [eventId, systemId, role, npcKey, count]);
}

export interface InvasionPeriod {
  startsAt: number;
  endsAt: number | null;
}

/** 按受侵时间排序，包含结算窗口内已经解除的入侵。 */
export async function invasionPeriods(q: Queryable, systemIds: number[], from: number, to: number): Promise<Map<number, InvasionPeriod[]>> {
  const periods = new Map<number, InvasionPeriod[]>();
  if (!systemIds.length) return periods;
  const rows = await q.query<{ system_id: number; starts_at: number; ends_at: number | null }>(
    `select system_id, invaded_at as starts_at, case when stage in ('won', 'failed') then since_at end as ends_at
       from world_event_front
      where system_id = any($1::bigint[]) and invaded_at < $3
        and (stage not in ('won', 'failed') or since_at > $2)
      order by system_id, invaded_at`,
    [systemIds, from, to],
  );
  for (const row of rows) {
    const list = periods.get(row.system_id) ?? [];
    list.push({ startsAt: row.starts_at, endsAt: row.ends_at });
    periods.set(row.system_id, list);
  }
  return periods;
}

/** 返回有入侵覆盖的毫秒数，重叠的入侵只计一次。periods 按 startsAt 排序。 */
export function invasionDuration(periods: readonly InvasionPeriod[], from: number, to: number): number {
  let duration = 0;
  let coveredUntil = from;
  for (const period of periods) {
    const start = Math.max(coveredUntil, period.startsAt);
    const end = Math.min(to, period.endsAt ?? to);
    if (end <= start) continue;
    duration += end - start;
    coveredUntil = end;
  }
  return duration;
}

export async function recordEventKill(q: Queryable, eventId: number, spawnEpoch: string, entityId: number): Promise<boolean> {
  const [receipt] = await q.query(`insert into world_event_kill(event_id,spawn_epoch,entity_id) values ($1,$2,$3)
    on conflict do nothing returning entity_id`, [eventId, spawnEpoch, entityId]);
  return receipt != null;
}

export async function recordNativeKill(q: Queryable, spawnEpoch: string, entityId: number): Promise<boolean> {
  const [receipt] = await q.query(`insert into world_native_kill(spawn_epoch,entity_id) values ($1,$2)
    on conflict do nothing returning entity_id`, [spawnEpoch, entityId]);
  return receipt != null;
}
