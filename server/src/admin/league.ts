import type { GmAction, GmLeagueView } from '@xj/shared/admin/types';
import type { Queryable } from '../db/db';
import { conflict, invalid, missing } from './inputs';

type LeagueAction = Extract<GmAction, { kind: `league${string}` }>;
interface LeagueRow { id: number; name: string; closed_at: number | null }

export async function leagueList(q: Queryable, before: number | null, limit: number): Promise<{ rows: GmLeagueView[]; nextId?: number }> {
  const all = await q.query<LeagueRow>(`select id, name, closed_at from gm_league where ($1::bigint is null or id < $1) order by id desc limit $2`, [before, limit + 1]);
  const rows = all.slice(0, limit);
  const ids = rows.map((r) => r.id);
  if (!ids.length) return { rows: [] };
  const entrants = await q.query<{ league_id: number; charId: number; name: string }>(
    `select e.league_id, c.id as "charId", c.name from gm_league_entry e join character c on c.id = e.character_id
     where e.league_id = any($1::bigint[]) order by e.joined_at, c.id`, [ids],
  );
  const fixtures = await q.query<{ league_id: number } & GmLeagueView['fixtures'][number]>(
    `select league_id, id, first_id as "firstId", second_id as "secondId", scheduled_at as at, first_score as "firstScore", second_score as "secondScore"
     from gm_league_match where league_id = any($1::bigint[]) order by scheduled_at, id`, [ids],
  );
  return {
    rows: rows.map((r) => ({ id: r.id, name: r.name, closedAt: r.closed_at,
      entrants: entrants.filter((e) => e.league_id === r.id).map(({ charId, name }) => ({ charId, name })),
      fixtures: fixtures.filter((f) => f.league_id === r.id).map(({ league_id: _, ...f }) => f),
    })),
    nextId: all.length > limit ? rows.at(-1)?.id : undefined,
  };
}

export async function leagueAction(q: Queryable, action: LeagueAction, at: number): Promise<Record<string, unknown>> {
  if (action.kind === 'leagueCreate') {
    const [league] = await q.query<{ id: number }>('insert into gm_league (name, created_at) values ($1, $2) on conflict do nothing returning id', [action.name, at]);
    if (!league) return conflict('联赛名称已存在');
    return { leagueId: league.id };
  }
  const [league] = await q.query<LeagueRow>('select id, name, closed_at from gm_league where id = $1 for update', [action.leagueId]);
  if (!league) return missing('联赛不存在');
  if (league.closed_at != null) return conflict('联赛已经结束');
  const leagueId = league.id;
  switch (action.kind) {
    case 'leagueEnter': {
      const [r] = await q.query(
        `insert into gm_league_entry (league_id, character_id, joined_at)
         select $1, c.id, $3 from character c join account a on a.id = c.account_id
         where c.id = $2 and c.delete_requested_at is null and a.status = 'active' on conflict do nothing returning character_id`,
        [leagueId, action.charId, at],
      );
      if (!r) return conflict('角色不可报名或已报名');
      return { leagueId, charId: action.charId };
    }
    case 'leaguePair': {
      if (action.firstId === action.secondId) return invalid('对阵需要两名不同选手');
      const roster = await q.query('select character_id from gm_league_entry where league_id = $1 and character_id in ($2, $3)', [leagueId, action.firstId, action.secondId]);
      if (roster.length !== 2) return invalid('对阵选手需要先报名');
      const [r] = await q.query<{ id: number }>(`insert into gm_league_match (league_id, first_id, second_id, scheduled_at) values ($1, $2, $3, $4) returning id`,
        [leagueId, action.firstId, action.secondId, action.at]);
      return { leagueId, matchId: r.id };
    }
    case 'leagueResult': {
      const [r] = await q.query<{ first_score: number | null; second_score: number | null }>(
        'select first_score, second_score from gm_league_match where league_id = $1 and id = $2', [leagueId, action.matchId]);
      if (!r) return missing('对阵不存在');
      await q.query('update gm_league_match set first_score = $3, second_score = $4, recorded_at = $5 where league_id = $1 and id = $2',
        [leagueId, action.matchId, action.firstScore, action.secondScore, at]);
      return { leagueId, matchId: action.matchId, before: [r.first_score, r.second_score], scores: [action.firstScore, action.secondScore] };
    }
    case 'leagueClose': {
      const pending = await q.query('select 1 from gm_league_match where league_id = $1 and recorded_at is null limit 1', [leagueId]);
      if (pending.length) return conflict('仍有对阵未录入比分');
      await q.query('update gm_league set closed_at = $2 where id = $1', [leagueId, at]);
      return { leagueId, closedAt: at };
    }
  }
}
