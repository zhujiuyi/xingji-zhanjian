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
}

export type TargetRole = 'source' | 'guard' | 'boss' | 'convoy';
export interface TargetRow {
  id: number;
  event_id: number;
  system_id: number;
  role: TargetRole;
  npc_key: string;
  count: number;
  defeated: number;
  pending_at: number | null;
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
    'update world_event_front set stage=$3,since_at=$4,due_at=$5,resistance_due_at=$6,occupation_planet_id=$7,defender_key=$8,battle_id=$9 where event_id=$1 and system_id=$2',
    [f.event_id, f.system_id, f.stage, f.since_at, f.due_at, f.resistance_due_at, f.occupation_planet_id, f.defender_key, f.battle_id],
  );
}
export async function addTarget(q: Queryable, eventId: number, systemId: number, role: TargetRole, npcKey: string, count: number) {
  await q.query('insert into world_event_target(event_id,system_id,role,npc_key,count) values ($1,$2,$3,$4,$5)', [eventId, systemId, role, npcKey, count]);
}
