import {
  INITIAL_ARENA_RATING, type ArenaFrame, type ArenaMatchView, type ArenaRatingView, type ArenaSide,
  type ArenaTeamSize, type ArenaWinner,
} from '@xj/shared/arena/types';
import type { Queryable } from '../db/db';
import type { ArenaLoadout } from './simulate';

export interface QueueRow {
  character_id: number;
  team_size: ArenaTeamSize;
  enqueued_at: number;
  loadout: ArenaLoadout;
}

export interface MatchRow {
  id: number;
  team_size: ArenaTeamSize;
  starts_at: number;
  ends_at: number;
  outcome: ArenaWinner;
  settled_at: number | null;
}

export interface PilotRow {
  match_id: number;
  character_id: number;
  name: string;
  side: ArenaSide;
  ship_type: string;
  rating_before: number;
  rating_after: number | null;
}

interface RatingRow {
  character_id: number;
  name: string;
  rating: number;
  wins: number;
  losses: number;
  draws: number;
}

const MATCH_VIEW_COLUMNS = 'm.id,m.team_size,m.starts_at,m.ends_at,m.outcome,m.settled_at';

export const ratingView = (row: RatingRow): ArenaRatingView => ({
  characterId: row.character_id, name: row.name, rating: row.rating, wins: row.wins, losses: row.losses, draws: row.draws,
});

export function matchView(match: MatchRow, pilots: PilotRow[]): ArenaMatchView {
  return {
    id: match.id, size: match.team_size, startsAt: match.starts_at, endsAt: match.ends_at,
    winner: match.settled_at == null ? null : match.outcome,
    pilots: pilots.map((pilot) => ({
      characterId: pilot.character_id, name: pilot.name, side: pilot.side, shipType: pilot.ship_type,
      rating: pilot.rating_after ?? pilot.rating_before,
    })),
  };
}

export async function upsertQueue(q: Queryable, entry: ArenaLoadout, size: ArenaTeamSize, now: number): Promise<void> {
  await q.query(`insert into arena_queue(character_id,team_size,enqueued_at,loadout) values ($1,$2,$3,$4::jsonb)
    on conflict(character_id) do update set team_size=excluded.team_size,loadout=excluded.loadout,
      enqueued_at=case when arena_queue.team_size=excluded.team_size then arena_queue.enqueued_at else excluded.enqueued_at end`,
  [entry.characterId, size, now, JSON.stringify(entry)]);
}

export async function queued(q: Queryable, charId: number): Promise<QueueRow | undefined> {
  const [row] = await q.query<QueueRow>(`select * from arena_queue where character_id=$1`, [charId]);
  return row;
}

export async function queueSizes(q: Queryable): Promise<Partial<Record<ArenaTeamSize, number>>> {
  const rows = await q.query<{ team_size: ArenaTeamSize; count: number }>(`select team_size,count(*)::int as count from arena_queue group by team_size`);
  return Object.fromEntries(rows.map((row) => [row.team_size, row.count]));
}

export async function takeQueue(q: Queryable, size: ArenaTeamSize): Promise<QueueRow[]> {
  return q.query<QueueRow>(`select * from arena_queue where team_size=$1 order by enqueued_at,character_id limit $2 for update`, [size, size * 2]);
}

export async function clearQueue(q: Queryable, ids: number[]): Promise<void> {
  await q.query(`delete from arena_queue where character_id=any($1::bigint[])`, [ids]);
}

export async function currentRating(q: Queryable, charId: number): Promise<RatingRow> {
  const [row] = await q.query<RatingRow>(`select c.id as character_id,c.name,coalesce(r.rating,$2::int) as rating,
      coalesce(r.wins,0) as wins,coalesce(r.losses,0) as losses,coalesce(r.draws,0) as draws
    from character c left join arena_rating r on r.character_id=c.id where c.id=$1`, [charId, INITIAL_ARENA_RATING]);
  return row;
}

export async function leaders(q: Queryable): Promise<RatingRow[]> {
  return q.query<RatingRow>(`select r.*,c.name from arena_rating r join character c on c.id=r.character_id
    order by r.rating desc,r.wins desc,r.character_id limit 50`);
}

export async function addMatch(q: Queryable, size: ArenaTeamSize, now: number, endsAt: number, winner: ArenaWinner, frames: ArenaFrame[]): Promise<number> {
  const [row] = await q.query<{ id: number }>(`insert into arena_match(team_size,starts_at,ends_at,outcome,frames)
    values ($1,$2,$3,$4,$5::jsonb) returning id`, [size, now, endsAt, winner, JSON.stringify(frames)]);
  return row.id;
}

export async function addPilot(q: Queryable, matchId: number, loadout: ArenaLoadout, side: ArenaSide, rating: number): Promise<void> {
  await q.query(`insert into arena_match_pilot(match_id,character_id,name,side,ship_type,rating_before) values ($1,$2,$3,$4,$5,$6)`,
    [matchId, loadout.characterId, loadout.name, side, loadout.shipType, rating]);
}

export async function pilotsOf(q: Queryable, matchIds: number[]): Promise<PilotRow[]> {
  if (!matchIds.length) return [];
  return q.query<PilotRow>(`select * from arena_match_pilot where match_id=any($1::bigint[]) order by match_id,side,character_id`, [matchIds]);
}

export async function matchesOf(q: Queryable, id: number): Promise<MatchRow[]> {
  return q.query<MatchRow>(`select ${MATCH_VIEW_COLUMNS} from arena_match m join arena_match_pilot p on m.id=p.match_id
    where p.character_id=$1 order by m.id desc limit 21`, [id]);
}

export async function activeMatchOf(q: Queryable, id: number): Promise<boolean> {
  const [row] = await q.query(`select m.id from arena_match m join arena_match_pilot p on m.id=p.match_id
    where p.character_id=$1 and m.settled_at is null limit 1`, [id]);
  return row != null;
}

export async function dueMatches(q: Queryable, now: number): Promise<MatchRow[]> {
  return q.query<MatchRow>(`select ${MATCH_VIEW_COLUMNS} from arena_match m where m.settled_at is null and m.ends_at <= $1
    order by m.ends_at,m.id limit 100 for update skip locked`, [now]);
}

export async function settleMatch(q: Queryable, matchId: number, now: number): Promise<void> {
  await q.query(`update arena_match set settled_at=$2 where id=$1`, [matchId, now]);
}

export async function settlePilot(q: Queryable, pilot: PilotRow, rating: number, winner: ArenaWinner): Promise<void> {
  const win = Number(winner === pilot.side);
  const loss = Number(winner !== 'draw' && winner !== pilot.side);
  const draw = Number(winner === 'draw');
  await q.query(`insert into arena_rating(character_id,rating,wins,losses,draws) values ($1,$2,$3,$4,$5)
    on conflict(character_id) do update set rating=excluded.rating,wins=arena_rating.wins+excluded.wins,
      losses=arena_rating.losses+excluded.losses,draws=arena_rating.draws+excluded.draws`, [pilot.character_id, rating, win, loss, draw]);
  await q.query(`update arena_match_pilot set rating_after=$3 where match_id=$1 and character_id=$2`, [pilot.match_id, pilot.character_id, rating]);
}

export async function replayOf(q: Queryable, charId: number, matchId: number): Promise<(MatchRow & { frames: ArenaFrame[] }) | undefined> {
  const [row] = await q.query<MatchRow & { frames: ArenaFrame[] }>(`select m.* from arena_match m join arena_match_pilot p on m.id=p.match_id
    where p.character_id=$1 and m.id=$2 and m.settled_at is not null`, [charId, matchId]);
  return row;
}
