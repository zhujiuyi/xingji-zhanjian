import {
  ARENA_STATION_TYPE, ARENA_TEAM_SIZES, type ArenaFittingView, type ArenaMatchView, type ArenaQueueRequest,
  type ArenaReplayView, type ArenaTeamSize, type ArenaView,
} from '@xj/shared/arena/types';
import type { SkillRequirement } from '@xj/shared/config/types';
import { SLOT_KINDS, validateFitting, type FittedSlots } from '@xj/shared/formulas/fitting';
import { shipSkillContext } from '@xj/shared/formulas/skills';
import type { Fail } from '@xj/shared/protocol/errors';
import { AssetError, bail, whereIs } from '../asset/assetService';
import type { Queryable } from '../db/db';
import { fittingOf } from '../db/repos/shipRepo';
import type { SavedFittingRow, ShipRow } from '../db/rows';
import type { GameServer } from '../game';
import { skillLevelsOf } from '../skills/skillsRepo';
import { KeyedQueue } from '../util/keyedQueue';
import * as arena from './repo';
import { simulateArena, type ArenaContestant, type ArenaLoadout } from './simulate';

const validId = (id: unknown): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0;
const isTeamSize = (value: unknown): value is ArenaTeamSize => ARENA_TEAM_SIZES.some((size) => size === value);

function requireSkill(levels: Record<string, number>, requirement: SkillRequirement): void {
  const { skill, level } = requirement;
  const have = levels[skill] ?? 0;
  if (have < level) bail('SKILL_REQUIRED', { skill, level, have });
}

function timedEnd(now: number, durationS: number): number {
  return now + Math.max(12_000, durationS * 200);
}

export class ArenaService {
  private readonly queue = new KeyedQueue();

  constructor(private readonly game: GameServer, private readonly changed: (charId: number) => void) {}

  private atVenue(stationId: number | null): boolean {
    return stationId != null && this.game.map.stations[stationId]?.stationType === ARENA_STATION_TYPE;
  }

  private run<T>(fn: (q: Queryable) => Promise<T>): Promise<T | Fail> {
    return this.queue.run(0, async () => {
      try { return await this.game.db.tx(fn); }
      catch (error) {
        if (error instanceof AssetError) return error.fail;
        throw error;
      }
    });
  }

  async query(charId: number): Promise<ArenaView> {
    const q = this.game.db;
    const { docked, ship } = await whereIs(q, charId);
    const eligible = this.atVenue(docked);
    const [mine, me, waiting, rows, top] = await Promise.all([
      arena.queued(q, charId), arena.currentRating(q, charId), arena.queueSizes(q), arena.matchesOf(q, charId), arena.leaders(q),
    ]);
    const pilots = await arena.pilotsOf(q, rows.map((row) => row.id));
    const matches = rows.map((row) => arena.matchView(row, pilots.filter((pilot) => pilot.match_id === row.id)));
    const fittings: ArenaFittingView[] = [];
    if (eligible) {
      if (ship) fittings.push({ fittingId: null, name: '当前舰船装配', shipType: ship.type_key });
      for (const saved of await this.game.fitting.list(charId)) {
        fittings.push({ fittingId: saved.id, name: saved.name, shipType: saved.shipType });
      }
    }
    return {
      eligible, fittings, me: arena.ratingView(me), waiting, queue: mine ? { size: mine.team_size, waitingSince: mine.enqueued_at } : null,
      current: matches.find((match) => match.winner == null) ?? null,
      history: matches.filter((match) => match.winner != null).slice(0, 20), leaders: top.map(arena.ratingView),
    };
  }

  private async loadout(q: Queryable, charId: number, ship: ShipRow | null, id: number | null): Promise<ArenaLoadout> {
    const { pack } = this.game;
    let shipType: string;
    let modules: string[];
    let replica = false;
    const levels = await skillLevelsOf(q, charId);
    if (id != null) {
      const [saved] = await q.query<SavedFittingRow>(`select * from saved_fitting where id=$1 and character_id=$2`, [id, charId]);
      if (!saved) return bail('NO_PERMISSION', { reason: 'arenaFitting' });
      shipType = saved.ship_type;
      const type = pack.ships[shipType];
      if (!type || type.npcOnly) return bail('INVALID_INPUT', { reason: 'arenaHull' });
      const slots = saved.slots as FittedSlots;
      const fitted = validateFitting(type, slots, pack, shipSkillContext(pack, levels, shipType));
      if (!fitted.ok) return bail(fitted.errors[0].code, { reason: fitted.errors[0].reason });
      modules = SLOT_KINDS.flatMap((kind) => slots[kind] ?? []).filter((key): key is string => key != null);
    } else {
      if (!ship) return bail('INVALID_INPUT', { reason: 'arenaFitting' });
      shipType = ship.type_key;
      replica = ship.replica_of != null;
      modules = (await fittingOf(q, ship.id)).filter((row) => row.online && !!pack.modules[row.type_key]).map((row) => row.type_key);
    }
    const hull = pack.ships[shipType];
    if (!hull || hull.npcOnly) return bail('INVALID_INPUT', { reason: 'arenaHull' });
    for (const requirement of hull.requiredSkills ?? []) requireSkill(levels, requirement);
    for (const module of modules) {
      for (const requirement of pack.modules[module]?.requiredSkills ?? []) requireSkill(levels, requirement);
    }
    const { bonusLevel, mods } = shipSkillContext(pack, levels, shipType);
    const { name } = await arena.currentRating(q, charId);
    return { characterId: charId, name, shipType, modules, level: bonusLevel, mods, replica };
  }

  async editQueue(charId: number, result: ArenaQueueRequest): Promise<null | Fail> {
    if (result?.action !== 'join' && result?.action !== 'leave') return { code: 'INVALID_INPUT', params: { field: 'action' } };
    if (result.action === 'join' && (!isTeamSize(result.size) || (result.fittingId != null && !validId(result.fittingId)))) {
      return { code: 'INVALID_INPUT', params: { field: 'fittingId' } };
    }
    const changed = await this.run(async (q) => {
      if (result.action === 'leave') {
        await arena.clearQueue(q, [charId]);
        return [charId];
      }
      const { docked, ship } = await whereIs(q, charId);
      if (!this.atVenue(docked)) return bail('NOT_DOCKED', { reason: 'arenaVenue' });
      if (await arena.activeMatchOf(q, charId)) return bail('INVALID_INPUT', { reason: 'arenaActive' });
      const selection = await this.loadout(q, charId, ship, result.fittingId ?? null);
      const now = this.game.now();
      await arena.upsertQueue(q, selection, result.size, now);
      return [charId, ...await this.formMatch(q, result.size, now)];
    });
    if ('code' in changed) return changed;
    for (const id of new Set(changed)) this.changed(id);
    return null;
  }

  private async formMatch(q: Queryable, size: ArenaTeamSize, now: number): Promise<number[]> {
    const waiting = await arena.takeQueue(q, size);
    if (waiting.length !== size * 2) return [];
    const ranked = await Promise.all(waiting.map(async (row) => ({
      ...row, rating: (await arena.currentRating(q, row.character_id)).rating,
    })));
    ranked.sort((a, b) => b.rating - a.rating || a.enqueued_at - b.enqueued_at || a.character_id - b.character_id);
    const entries: ArenaContestant[] = ranked.map((row, index) => ({ ...row.loadout, side: index % 2 === 0 ? 'a' : 'b' }));
    const { winner, frames } = simulateArena(this.game.pack, entries, now ^ entries[0].characterId);
    const endsAt = timedEnd(now, frames.at(-1)?.at ?? 0);
    const matchId = await arena.addMatch(q, size, now, endsAt, winner, frames);
    for (const [index, entry] of entries.entries()) await arena.addPilot(q, matchId, entry, entry.side, ranked[index].rating);
    const ids = entries.map((entry) => entry.characterId);
    await arena.clearQueue(q, ids);
    return ids;
  }

  async finishDue(now = this.game.now()): Promise<number> {
    const finished = await this.run(async (q) => {
      const due = await arena.dueMatches(q, now);
      const pilots = await arena.pilotsOf(q, due.map((row) => row.id));
      for (const row of due) {
        const players = pilots.filter((pilot) => pilot.match_id === row.id);
        const avg = (side: 'a' | 'b') => players.filter((pilot) => pilot.side === side).reduce((sum, pilot) => sum + pilot.rating_before, 0) / row.team_size;
        const expected = 1 / (1 + Math.pow(10, (avg('b') - avg('a')) / 400));
        const actual = row.outcome === 'draw' ? 0.5 : Number(row.outcome === 'a');
        const delta = Math.round(32 * (actual - expected));
        for (const pilot of players) {
          await arena.settlePilot(q, pilot, Math.max(0, pilot.rating_before + (pilot.side === 'a' ? delta : -delta)), row.outcome);
        }
        await arena.settleMatch(q, row.id, now);
      }
      return { count: due.length, ids: pilots.map((pilot) => pilot.character_id) };
    });
    if ('code' in finished) return 0;
    for (const id of new Set(finished.ids)) this.changed(id);
    return finished.count;
  }

  async replay(charId: number, matchId: unknown): Promise<ArenaReplayView | Fail> {
    if (!validId(matchId)) return { code: 'INVALID_INPUT', params: { field: 'matchId' } };
    const q = this.game.db;
    const match = await arena.replayOf(q, charId, matchId);
    if (!match) return { code: 'NO_PERMISSION' };
    const view: ArenaMatchView = arena.matchView(match, await arena.pilotsOf(q, [matchId]));
    return { ...view, frames: match.frames };
  }
}
