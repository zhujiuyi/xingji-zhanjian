import { MsgType } from '@xj/shared/protocol/messages';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';
import { recordActivity } from './repo';
import { eventFactionName, eventRankName, ProfileService } from './service';

const services = new WeakMap<GameServer, ProfileService>();

async function corpLeader(game: GameServer, id: number): Promise<number | undefined> {
  const [row] = await game.db.query<{ leader_id: number }>(`select leader_id from corp where id=$1`, [id]);
  return row?.leader_id;
}

export async function recordRiftEntry(game: GameServer, q: Queryable, charId: number, systemId: number, depth: number): Promise<void> {
  if (services.has(game)) await recordActivity(q, charId, 'rift', String(systemId), game.now(), depth);
}

export function register(game: GameServer): ProfileService {
  const current = services.get(game);
  if (current) return current;
  const profile = new ProfileService(game);
  services.set(game, profile);
  game.registerHandler(MsgType.ProfileQuery, async (session, { character }) => {
    const result = await profile.query(session.characterId, character);
    return 'code' in result ? { err: result } : { err: null, payload: result };
  }, { readOnly: true });
  game.registerHandler(MsgType.ProfileSettings, async (session, payload) => ({ err: await profile.settings(session.characterId, payload) }));
  game.registerHandler(MsgType.LeaderboardQuery, async (_session, { metric, period }) => {
    const result = await profile.leaderboard(metric, period);
    return Array.isArray(result) ? { err: null, payload: result } : { err: result };
  }, { readOnly: true });

  game.events.on('signalResolved', ({ charId, signalId }) => profile.record(charId, 'signal', String(signalId)));
  game.events.on('shipDestroyed', ({ shipId, typeKey, ownerId, attackers }) => {
    const pilot = attackers.filter((record) => record.damage > 0 && record.charId !== ownerId)
      .sort((a, b) => b.damage - a.damage || a.charId - b.charId)[0];
    if (pilot) return profile.record(pilot.charId, 'kill', String(shipId), Math.round(game.pack.items[typeKey]?.basePrice ?? 0),
      { typeKey, class: game.pack.ships[typeKey]?.class });
  });
  game.events.on('rankChanged', ({ charId, faction, to }) => profile.record(charId, 'rank', `${faction}:${to}:${game.now()}`, to,
    { label: `${eventFactionName(faction, game)} · ${eventRankName(game, faction, to)}` }));
  game.events.on('loyaltyChanged', ({ charId, from, to }) => profile.record(charId, 'loyalty', `${from}:${to}:${game.now()}`, 0,
    { label: `${eventFactionName(from, game)} → ${eventFactionName(to, game)}` }));
  game.events.on('auctionClosed', async ({ auctionId, winner }) => {
    if (winner?.type !== 'corp') return;
    const leader = await corpLeader(game, winner.id);
    if (leader != null) await profile.record(leader, 'auction', String(auctionId));
  });
  game.events.on('fiefChanged', async ({ fiefId, kind, targetId, from, to }) => {
    const key = `${fiefId}:${game.now()}`;
    if (from?.type === 'corp') {
      const leader = await corpLeader(game, from.id);
      if (leader != null) {
        const [gain] = await game.db.query<{ at: number }>(`select at from profile_activity where character_id=$1 and kind='fiefGain' and value=$2 order by at desc limit 1`, [leader, fiefId]);
        await profile.record(leader, 'fiefLoss', key, fiefId, { kind, targetId, heldSince: gain?.at });
      }
    }
    if (to?.type === 'corp') {
      const leader = await corpLeader(game, to.id);
      if (leader != null) await profile.record(leader, 'fiefGain', key, fiefId, { kind, targetId });
    }
  });
  return profile;
}
