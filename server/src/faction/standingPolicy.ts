import type { StandingTarget } from '@xj/shared/faction/types';
import type { Fail } from '@xj/shared/protocol/errors';
import type { FactionKey } from '@xj/shared/config/types';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';
import { readProfile } from '../security/repo';
import { factionOf } from './index';

export function stationStandingTarget(game: GameServer, stationId: number): StandingTarget | null {
  const station = game.map.stations[stationId];
  if (!station) return null;
  if (game.pack.stations[station.stationType]?.owner === 'wanxiang') return 'wanxiang';
  return station.ownerFaction;
}

export async function stationStanding(game: GameServer, q: Queryable, charId: number, stationId: number): Promise<number> {
  const target = stationStandingTarget(game, stationId);
  return target == null ? 0 : factionOf(game).factionStandingOf(charId, target, q);
}

export async function standingDockRestriction(game: GameServer, q: Queryable, charId: number, stationId: number): Promise<Fail | null> {
  const station = game.map.stations[stationId];
  if (station && game.pack.stations[station.stationType]?.owner === 'unflagged') {
    const profile = await readProfile(q, charId);
    return profile && profile.security_status <= 0 ? null : { code: 'NO_PERMISSION', params: { reason: 'unflaggedDock' } };
  }
  if (await stationStanding(game, q, charId, stationId) <= game.pack.faction.factionStanding.hostileAt) {
    return { code: 'NO_PERMISSION', params: { reason: 'standingDock' } };
  }
  return null;
}

export async function standingServiceAllowed(game: GameServer, q: Queryable, charId: number, stationId: number): Promise<boolean> {
  return await stationStanding(game, q, charId, stationId) >= game.pack.faction.factionStanding.serviceMin;
}

export function standingBrokerDiscount(game: GameServer, standing: number): number {
  const rule = game.pack.faction.factionStanding;
  return Math.min(rule.brokerDiscountCap, Math.max(0, standing) * rule.brokerDiscountPerStanding);
}

export async function updateNationWarStanding(game: GameServer, q: Queryable, polity: `pf:${number}`, target: FactionKey, mode: 'declare' | 'peace'): Promise<void> {
  const members = await q.query<{ id: number }>(`select id from character where loyalty=$1 order by id`, [polity]);
  const faction = factionOf(game).service;
  const rules = game.pack.faction.factionStanding;
  for (const { id } of members) {
    await faction.changeStanding(q, id, target, (before) => mode === 'declare' ? rules.declaringWar : Math.max(before, rules.peaceFloor));
  }
}
