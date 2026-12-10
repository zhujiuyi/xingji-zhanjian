import type { SecurityBand } from '@xj/shared/world/starMap';
import type { Fail } from '@xj/shared/protocol/errors';
import type { GameServer } from '../game';
import type { Queryable } from '../db/db';
import { controlOf } from '../territory/control';

const DAY_MS = 86_400_000;
type Risk = Extract<SecurityBand, 'low' | 'null'>;
const cache = new WeakMap<GameServer, Map<number, Set<string>>>();

function riskOf(game: GameServer, systemId: number): Risk | null {
  if (!game.map.systems[systemId]) return null;
  const { band } = controlOf(game).securityInfo(systemId);
  return band === 'high' ? null : band;
}

const activity = (risk: Risk) => `travelRisk:${risk}`;
const denied = (risk: Risk): Fail => ({ code: 'NO_PERMISSION', params: { reason: 'rookieTravel', band: risk } });

export async function refreshRookieTravel(game: GameServer): Promise<void> {
  const since = game.now() - game.pack.security.rookieDays * DAY_MS;
  const rows = await game.db.query<{ id: number; activity: string | null }>(
    `select ch.id,r.activity from character ch
     left join rookie_activity r on r.character_id=ch.id and r.activity in ('travelRisk:low','travelRisk:null')
     where ch.created_at > $1`,
    [since],
  );
  const state = new Map<number, Set<string>>();
  for (const row of rows) {
    const accepted = state.get(row.id) ?? new Set<string>();
    if (row.activity) accepted.add(row.activity);
    state.set(row.id, accepted);
  }
  cache.set(game, state);
}

export function rookieTravelBlock(game: GameServer, charId: number, systemId: number): Fail | null {
  const accepted = cache.get(game)?.get(charId);
  const risk = accepted ? riskOf(game, systemId) : null;
  return risk && !accepted!.has(activity(risk)) ? denied(risk) : null;
}

export function rememberRookieTravel(game: GameServer, charId: number, systemId: number): void {
  const risk = riskOf(game, systemId);
  if (risk) cache.get(game)?.get(charId)?.add(activity(risk));
}

export async function checkRookieTravel(
  game: GameServer,
  charId: number,
  systemId: number,
  confirmed: boolean,
  q: Queryable = game.db,
): Promise<Fail | null> {
  const risk = riskOf(game, systemId);
  if (!risk) return null;
  const since = game.now() - game.pack.security.rookieDays * DAY_MS;
  const [row] = await q.query<{ accepted: boolean }>(
    `select exists(select 1 from rookie_activity where character_id=$1 and activity=$2) as accepted
    from character where id=$1 and created_at>$3`,
    [charId, activity(risk), since],
  );
  if (!row) return null;
  if (row.accepted) {
    cache.get(game)?.get(charId)?.add(activity(risk));
    return null;
  }
  if (!confirmed) return denied(risk);
  await q.query(`insert into rookie_activity(character_id,activity,event_key) values ($1,$2,'confirmed') on conflict do nothing`, [
    charId,
    activity(risk),
  ]);
  if (q === game.db) rememberRookieTravel(game, charId, systemId);
  return null;
}
