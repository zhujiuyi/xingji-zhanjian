import type { Vec3 } from '@xj/shared/math/vec3';
import type { RaidRewardView, RaidStatus } from '@xj/shared/pve/raidTypes';
import type { Queryable } from '../db/db';
import type { EncounterState } from './encounter';

export interface RaidRow {
  id: number;
  template_key: string;
  system_id: number;
  private_system_id: number | null;
  leader_id: number | null;
  stage: number;
  status: RaidStatus;
  participants: number[];
  invitees: number[];
  return_positions: Record<string, Vec3>;
  encounter: Partial<EncounterState>;
  started_at: number;
  expires_at: number | null;
  completed_at: number | null;
  closed_at: number | null;
}

export interface RaidRewardRow {
  instance_id: number;
  character_id: number;
  template_key: string;
  week_start: number;
  drops: RaidRewardView['drops'];
  claimed_at: number | null;
}

export async function raidById(q: Queryable, id: number, lock = false): Promise<RaidRow | undefined> {
  const [raid] = await q.query<RaidRow>(`select * from raid_instance where id=$1${lock ? ' for update' : ''}`, [id]);
  return raid;
}

export async function findOpenRaid(q: Queryable, charId: number, now: number): Promise<RaidRow | undefined> {
  const [raid] = await q.query<RaidRow>(`select * from raid_instance
    where private_system_id is not null and status in ('forming','active') and expires_at > $2
      and participants @> jsonb_build_array($1::bigint) limit 1`, [charId, now]);
  return raid;
}

export async function hasBlockedContact(q: Queryable, leader: number, guests: number[]): Promise<boolean> {
  if (!guests.length) return false;
  const [blocked] = await q.query(`select 1 from contact_block
    where (character_id=$1 and target_id=any($2::bigint[])) or (target_id=$1 and character_id=any($2::bigint[])) limit 1`, [leader, guests]);
  return !!blocked;
}

export async function createRaid(q: Queryable, input: { templateKey: string; systemId: number; leader: number; invitees: number[]; now: number; expires: number }): Promise<RaidRow> {
  const [raid] = await q.query<RaidRow>(`insert into raid_instance
    (template_key,system_id,private_system_id,leader_id,status,participants,invitees,started_at,expires_at,lockout_until)
    values ($1,$2,nextval('raid_system_id'),$3,'forming',jsonb_build_array($3::bigint),$4::jsonb,$5,$6,$6) returning *`,
    [input.templateKey, input.systemId, input.leader, JSON.stringify(input.invitees), input.now, input.expires]);
  return raid;
}

export async function raidsFor(q: Queryable, charId: number, now: number): Promise<RaidRow[]> {
  return q.query<RaidRow>(`select * from raid_instance
    where participants @> jsonb_build_array($1::bigint)
      or (status='forming' and expires_at>$2 and invitees @> jsonb_build_array($1::bigint))
    order by id desc limit 50`, [charId, now]);
}

export async function readWeekRewards(q: Queryable, charId: number, ids: number[], week: number): Promise<RaidRewardRow[]> {
  return q.query<RaidRewardRow>(`select * from raid_reward where character_id=$1 and (instance_id=any($2::bigint[]) or week_start=$3)`, [charId, ids, week]);
}

export async function reserveReward(q: Queryable, raid: RaidRow, charId: number, week: number): Promise<boolean> {
  const [reserved] = await q.query(`insert into raid_reward(instance_id,character_id,template_key,week_start)
    values ($1,$2,$3,$4) on conflict do nothing returning instance_id`, [raid.id, charId, raid.template_key, week]);
  return !!reserved;
}

export async function writeProgress(q: Queryable, raid: RaidRow, stage: number, state: EncounterState, outcome: 'cleared' | 'escaped' | null, now: number): Promise<RaidRow> {
  const [updated] = await q.query<RaidRow>(`update raid_instance set stage=$2, encounter=$3::jsonb,
    status=coalesce($4,status), completed_at=case when $4::text is null then completed_at else $5 end
    where id=$1 returning *`, [raid.id, stage, JSON.stringify(state), outcome, now]);
  return updated;
}
