import type { JobStatus } from '@xj/shared/econ/types';
import type { ReactionJobView } from '@xj/shared/resource/reactions';
import type { Queryable } from '../db/db';
import type { ItemRow } from '../db/rows';
import { lockHangarStacks } from '../industry/blueprintRepo';

export type ConsumedStack = Pick<ItemRow, 'type_key' | 'quantity' | 'bound' | 'packaged'>;

export interface ReactionJobRow {
  id: number;
  character_id: number;
  station_id: number;
  product: string;
  runs: number;
  output_quantity: number;
  materials: Record<string, number>;
  consumed: ConsumedStack[];
  fee: number;
  started_at: number;
  ends_at: number;
  status: JobStatus;
  finished_at: number | null;
}

export const reactionJobView = (row: ReactionJobRow): ReactionJobView => ({
  id: row.id, stationId: row.station_id, product: row.product, runs: row.runs,
  startedAt: row.started_at, endsAt: row.ends_at, status: row.status, materials: row.materials, fee: row.fee,
});

/** 反应可用的机库原料堆；带势力仿制标记（replica_of）的不参与，避免经取消退料洗成普通物品（同制造）。 */
export async function reactionStacks(q: Queryable, charId: number, stationId: number, types: string[], lock: boolean): Promise<ItemRow[]> {
  if (lock) return (await lockHangarStacks(q, charId, stationId, types)).filter((stack) => !stack.replica_of);
  return q.query<ItemRow>(`select * from item where owner_type='character' and owner_id=$1
    and location_type='hangar' and location_id=$2 and type_key=any($3::text[]) and replica_of is null order by id`, [charId, stationId, types]);
}

type NewJob = Omit<ReactionJobRow, 'id' | 'status' | 'finished_at'>;

export async function insertReaction(q: Queryable, row: NewJob): Promise<ReactionJobRow> {
  const [job] = await q.query<ReactionJobRow>(`insert into reaction_job
    (character_id, station_id, product, runs, output_quantity, materials, consumed, fee, started_at, ends_at)
    values ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,$9,$10) returning *`, [
    row.character_id, row.station_id, row.product, row.runs, row.output_quantity, JSON.stringify(row.materials),
    JSON.stringify(row.consumed), row.fee, row.started_at, row.ends_at,
  ]);
  return job;
}

export async function listReactions(q: Queryable, charId: number, since: number): Promise<ReactionJobRow[]> {
  return q.query<ReactionJobRow>(`select * from reaction_job where character_id=$1 and (status='active' or finished_at >= $2)
    order by (status='active') desc,id desc limit 200`, [charId, since]);
}

export async function activeReactionCount(q: Queryable, charId: number): Promise<number> {
  const [row] = await q.query<{ n: number }>(`select count(*)::int as n from reaction_job where character_id=$1 and status='active'`, [charId]);
  return row.n;
}

export async function dueReactions(q: Queryable, now: number): Promise<Pick<ReactionJobRow, 'id' | 'character_id'>[]> {
  return q.query(`select id,character_id from reaction_job where status='active' and ends_at <= $1 order by ends_at,id limit 500`, [now]);
}

export async function lockReaction(q: Queryable, id: number): Promise<ReactionJobRow | undefined> {
  const [row] = await q.query<ReactionJobRow>('select * from reaction_job where id=$1 for update', [id]);
  return row;
}

export async function finishReaction(q: Queryable, id: number, status: Exclude<JobStatus, 'active'>, now: number): Promise<void> {
  await q.query('update reaction_job set status=$2,finished_at=$3 where id=$1', [id, status, now]);
}

export async function cancelStationReactions(q: Queryable, stationId: number, now: number): Promise<number[]> {
  const affected = await q.query<{ character_id: number }>(`update reaction_job set status='cancelled',finished_at=$2
    where station_id=$1 and status='active' returning character_id`, [stationId, now]);
  return [...new Set(affected.map((row) => row.character_id))];
}

export async function activeReactionStations(q: Queryable): Promise<number[]> {
  const rows = await q.query<{ station_id: number }>(`select distinct station_id from reaction_job where status='active'`);
  return rows.map((row) => row.station_id);
}

export async function lockStructure(q: Queryable, structureId: number, online = false): Promise<boolean> {
  const [row] = await q.query(`select id from structure where id=$1 and (not $2::boolean or state='online') for share`, [structureId, online]);
  return row != null;
}
