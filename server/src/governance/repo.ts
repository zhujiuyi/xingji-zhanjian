import type { FactionKey } from '@xj/shared/config/types';
import type { CouncilTally, CouncilTopic } from '@xj/shared/faction/governance';
import type { Queryable } from '../db/db';
import type { Government } from './politics';

const readJson = <T>(value: T): T => typeof value === 'string' ? JSON.parse(value) as T : value;

export async function governmentOf(q: Queryable, faction: FactionKey, lock = false): Promise<Government | null> {
  const [row] = await q.query<{ governance: Government | null }>(`select governance from npc_faction_state where faction_key=$1${lock ? ' for update' : ''}`, [faction]);
  return readJson(row?.governance ?? null);
}

export async function saveGovernment(q: Queryable, faction: FactionKey, state: Government): Promise<void> {
  await q.query('update npc_faction_state set governance=$2::jsonb where faction_key=$1', [faction, JSON.stringify(state)]);
}

export interface AllegianceRow {
  faction_key: FactionKey;
  group_key: string;
  changed_at: number;
}

export async function allegianceOf(q: Queryable, charId: number): Promise<AllegianceRow | null> {
  const [row] = await q.query<AllegianceRow>('select faction_key,group_key,changed_at from faction_political_allegiance where character_id=$1', [charId]);
  return row ?? null;
}

export async function saveAllegiance(q: Queryable, charId: number, faction: FactionKey, group: string, now: number): Promise<void> {
  await q.query(`insert into faction_political_allegiance(character_id,faction_key,group_key,changed_at) values($1,$2,$3,$4)
    on conflict(character_id) do update set faction_key=excluded.faction_key,group_key=excluded.group_key,changed_at=excluded.changed_at`, [charId, faction, group, now]);
}

export async function politicalTitles(q: Queryable, charId: number): Promise<string[]> {
  const rows = await q.query<{ title: string }>('select title from faction_political_title where character_id=$1 order by earned_at,group_key', [charId]);
  return rows.map(({ title }) => title);
}

export async function earnPoliticalTitle(q: Queryable, charId: number, group: string, title: string, now: number): Promise<boolean> {
  return (await q.query(`insert into faction_political_title(character_id,group_key,title,earned_at) values($1,$2,$3,$4)
    on conflict(character_id,group_key) do nothing returning title`, [charId, group, title, now])).length > 0;
}

export interface DukeRow {
  character_id: number;
  corp_id: number | null;
  alliance_id: number | null;
}

export async function dukesOf(q: Queryable, faction: FactionKey): Promise<Omit<DukeRow, 'alliance_id'>[]> {
  return q.query(`select r.character_id,m.corp_id from rank_record r
    join character c on c.id=r.character_id left join corp_member m on m.character_id=c.id
    where r.faction_key=$1 and r.rank=7 and not r.frozen and not r.stripped and c.delete_requested_at is null
      and (c.loyalty=$1 or (c.loyalty is null and c.loyalty_changed_at is null and c.origin_faction=$1))
    order by r.reached_at nulls last,r.character_id`, [faction]);
}

export interface CouncilRow {
  id: number;
  faction_key: FactionKey;
  week_start: number;
  closes_at: number;
  topics: CouncilTopic[];
  ballots: Record<string, Record<string, string>>;
  result: Record<string, CouncilTally> | null;
  closed_at: number | null;
  enacted_at: number | null;
}

function normalize(row: CouncilRow): CouncilRow {
  return { ...row, topics: readJson(row.topics), ballots: readJson(row.ballots), result: readJson(row.result) };
}

export async function latestCouncil(q: Queryable, faction: FactionKey, closed: boolean, lock = false): Promise<CouncilRow | null> {
  const [row] = await q.query<CouncilRow>(`select * from council_vote where faction_key=$1${closed ? ' and closed_at is not null' : ''}
    order by week_start desc limit 1${lock ? ' for update' : ''}`, [faction]);
  return row ? normalize(row) : null;
}

export async function councilById(q: Queryable, id: number, lock = false): Promise<CouncilRow | null> {
  const [row] = await q.query<CouncilRow>(`select * from council_vote where id=$1${lock ? ' for update' : ''}`, [id]);
  return row ? normalize(row) : null;
}

export async function activePolicy(q: Queryable, faction: FactionKey, previousWeek: number): Promise<CouncilRow | null> {
  const [row] = await q.query<CouncilRow>('select * from council_vote where faction_key=$1 and closed_at is not null and week_start<=$2 order by week_start desc limit 1', [faction, previousWeek]);
  return row ? normalize(row) : null;
}

export async function openCouncil(q: Queryable, f: FactionKey, week: number, closesAt: number, topics: CouncilTopic[]): Promise<boolean> {
  return (await q.query(`insert into council_vote(faction_key,week_start,closes_at,topics) values($1,$2,$3,$4::jsonb)
    on conflict(faction_key,week_start) do nothing returning id`, [f, week, closesAt, JSON.stringify(topics)])).length > 0;
}

export async function saveBallots(q: Queryable, id: number, ballots: CouncilRow['ballots']): Promise<void> {
  await q.query('update council_vote set ballots=$2::jsonb where id=$1', [id, JSON.stringify(ballots)]);
}

export async function closeCouncil(q: Queryable, id: number, result: Record<string, CouncilTally>, now: number): Promise<void> {
  await q.query('update council_vote set result=$2::jsonb,closed_at=$3 where id=$1', [id, JSON.stringify(result), now]);
}

export async function enactCouncil(q: Queryable, id: number, at: number): Promise<boolean> {
  return (await q.query('update council_vote set enacted_at=$2 where id=$1 and enacted_at is null returning id', [id, at])).length > 0;
}

export async function workToday(q: Queryable, charId: number, dayAt: number): Promise<number> {
  const [row] = await q.query<{ n: number }>(`select count(*)::int as n from task_instance
    where character_id=$1 and source='board' and params ? 'political' and created_at>=$2`, [charId, dayAt]);
  return row.n;
}
