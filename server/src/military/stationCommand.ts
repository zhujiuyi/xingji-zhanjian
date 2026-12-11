import { dist, len, norm } from '@xj/shared/math/vec3';
import type { Fail } from '@xj/shared/protocol/errors';
import {
  MsgType, type CombatEvent, type EntityMotion, type SquadronOrder, type StationCommandStatePayload,
} from '@xj/shared/protocol/messages';
import { NpcAi, type Squadron } from '../ai/npcAi';
import { battlesOf, type LiveBattle } from '../battle/index';
import { FORWARD_DOCK_TYPE } from '../combatSystems/forwardDocks';
import { SYNC_RADIUS, type GameServer } from '../game';
import type { PlayerSession } from '../net/session';
import { siegeOf } from '../siege/index';
import { canSeeEntity, type ShipEntity } from '../space/entity';
import type { StarSystem, StepResult } from '../space/starSystem';
import { dilationField } from '../space/capacity';
import { playerStationAt, stationHas } from '../universe/playerStations';
import { fleetsByIds } from './fleetRepo';

const opening = new WeakMap<PlayerSession, object>();

export function stationOffersCommand(game: GameServer, s: PlayerSession): boolean {
  const station = s.dockedStationId == null ? undefined : game.map.stations[s.dockedStationId];
  if (!station || station.systemId !== s.systemId || game.pack.stations[station.stationType]?.realtimeCommand !== true) return false;
  if (station.stationType === FORWARD_DOCK_TYPE) return game.universe.systems.get(s.systemId)?.get(station.id) != null;
  if (station.stationType.startsWith('player:')) return stationHas(playerStationAt(game, station.id), 'shipyard');
  return true;
}

export function activeStationCommand(game: GameServer, s: PlayerSession) {
  return !s.closed && s.helloDone && s.stationCommand?.stationId === s.dockedStationId && stationOffersCommand(game, s) ? s.stationCommand : null;
}

export function resetStationCommand(s: PlayerSession): void {
  opening.delete(s);
  s.stationCommand = null;
}

function publish(game: GameServer, s: PlayerSession, payload: Pick<StationCommandStatePayload, 'active' | 'anchor' | 'reason'>): void {
  if (s.dockedStationId == null) return;
  s.stationCommandAvailable = stationOffersCommand(game, s);
  s.send(MsgType.StationCommandState, { stationId: s.dockedStationId, available: s.stationCommandAvailable, ...payload });
}

function close(game: GameServer, s: PlayerSession, reason?: StationCommandStatePayload['reason']): void {
  resetStationCommand(s);
  publish(game, s, { active: false, reason });
}

function observable(ship: ShipEntity, viewer: number): boolean {
  return !ship.destroyed && !ship.protection && ship.state !== 'warping' && ship.state !== 'jumping' && canSeeEntity(ship, viewer);
}

export function canCommandStationSquad(sys: StarSystem, by: number, squad: Squadron): boolean {
  return (squad.privateTo == null || squad.privateTo === by) && NpcAi.canCommand(by, squad.owner, squad.fleet)
    && squad.shipIds.some((id) => {
      const ship = sys.ship(id);
      return ship != null && observable(ship, by);
    });
}

export async function stationBattleFleets(game: GameServer, battle: LiveBattle) {
  const ids = battle.saved.state.sides.flatMap((side) => {
    const live = new Set(side.squads.filter((sq) => sq.ships.some((ship) => !ship.evacuated)).map((sq) => sq.fleetId));
    return side.forces.flatMap((force) => force.fleetId != null && !force.gone && live.has(force.fleetId) ? [force.fleetId] : []);
  });
  return ids.length ? fleetsByIds(game.db, ids) : [];
}

async function canObserveBattle(game: GameServer, s: PlayerSession, battle: LiveBattle): Promise<boolean> {
  if (siegeOf(game).isSiegeBattle(battle.systemId)) return false;
  const fleets = await stationBattleFleets(game, battle);
  return fleets.some((fleet) => NpcAi.canCommand(s.characterId, fleet.owner_id, fleet));
}

export async function toggleStationCommand(game: GameServer, s: PlayerSession, active: unknown): Promise<Fail | null> {
  if (typeof active !== 'boolean') return { code: 'INVALID_INPUT' };
  const stationId = s.dockedStationId;
  if (stationId == null) return { code: 'NOT_DOCKED' };
  if (!active) {
    close(game, s);
    return null;
  }
  if (!stationOffersCommand(game, s)) return { code: 'NO_PERMISSION', params: { reason: 'stationCommandFacility' } };
  if (activeStationCommand(game, s)) return null;

  // 切换停靠点、退出或再次请求时，之前未完成的战斗查询作废。
  const request = {};
  opening.set(s, request);
  const sys = game.universe.systems.get(s.systemId);
  const local = sys && [...sys.ai.squadrons.values()].find((sq) => canCommandStationSquad(sys, s.characterId, sq));
  const battle = local ? undefined : battlesOf(game).battleIn(s.systemId);
  const canEnter = local != null || (battle != null && await canObserveBattle(game, s, battle));
  if (opening.get(s) !== request || s.closed || game.sessions.get(s.characterId) !== s) return { code: 'NO_PERMISSION' };
  opening.delete(s);
  if (!stationOffersCommand(game, s)) return { code: 'NO_PERMISSION', params: { reason: 'stationCommandFacility' } };
  if (!canEnter) return { code: 'NO_PERMISSION', params: { reason: 'stationCommandFleet' } };

  game.universe.activate(s.systemId);
  s.stationCommand = { stationId, awaitingBattleId: battle?.id, anchorSent: false, observed: new Map() };
  publish(game, s, { active: true });
  return null;
}

function scopeOf(sys: StarSystem, by: number) {
  const squadIds = new Set<number>();
  const sources: ShipEntity[] = [];
  for (const squad of sys.ai.squadrons.values()) {
    if (!canCommandStationSquad(sys, by, squad)) continue;
    squadIds.add(squad.id);
    for (const id of squad.shipIds) {
      const ship = sys.ship(id);
      if (ship && observable(ship, by)) sources.push(ship);
    }
  }
  const sourceIds = new Set(sources.map((ship) => ship.id));
  const contacts = new Set(sourceIds);
  if (sources.length) for (const entity of sys.entities.values()) {
    if (contacts.has(entity.id) || (entity.kind !== 'ship' && entity.kind !== 'structure')) continue;
    if (entity.kind === 'ship' ? !observable(entity, by) : !canSeeEntity(entity, by)) continue;
    if (sources.some((ship) => dist(ship.pos, entity.pos) <= SYNC_RADIUS && canSeeEntity(entity, ship.owner))) contacts.add(entity.id);
  }
  return { squadIds, sources, sourceIds, contacts };
}

type StationScope = ReturnType<typeof scopeOf>;

export function runStationCommand(
  game: GameServer, s: PlayerSession, ids: unknown, run: (sys: StarSystem, scope: StationScope) => Fail | null,
): Fail | null {
  const sys = game.universe.systems.get(s.systemId);
  if (!activeStationCommand(game, s)) return s.dockedStationId == null
    ? { code: 'MUST_BE_IN_SPACE' } : { code: 'NO_PERMISSION', params: { reason: 'stationCommandClosed' } };
  if (!sys) return { code: 'NO_PERMISSION' };
  if (!Array.isArray(ids) || new Set(ids).size !== ids.length) return { code: 'INVALID_INPUT' };
  const scope = scopeOf(sys, s.characterId);
  if (!ids.length || !ids.every((id) => scope.squadIds.has(id))) return { code: 'NO_PERMISSION' };
  return run(sys, scope);
}

/** 驻站可向当前战术范围内的目标或位置下令。 */
export function validateStationOrder(scope: StationScope, ids: number[], order: SquadronOrder): Fail | null {
  if (order.kind === 'idle' || order.kind === 'retreat') return null;
  if (order.kind === 'attack' || order.kind === 'follow') {
    const target = order.kind === 'attack' ? order.targetId : order.shipId;
    return scope.contacts.has(target) ? null : { code: 'ILLEGAL_TARGET' };
  }
  if (order.kind !== 'moveTo' || !order.pos || ![order.pos.x, order.pos.y, order.pos.z].every(Number.isFinite)) return { code: 'INVALID_INPUT' };
  return scope.sources.some((ship) => ship.squadronId != null && ids.includes(ship.squadronId) && dist(ship.pos, order.pos) <= SYNC_RADIUS)
    ? null : { code: 'OUT_OF_RANGE', params: { required: SYNC_RADIUS } };
}

/** 战术观测只需要即时运动向量，不依赖未被看到的导航目标或跃迁终点。 */
function observedMotion(motion: EntityMotion): EntityMotion {
  const { warp: _warp, ...observed } = motion;
  return { ...observed, cmd: { kind: 'direction', dir: norm(motion.vel) }, speedFrac: 1, maxSpeed: len(motion.vel) };
}

function eventInScope(e: CombatEvent, contacts: Set<number>): boolean {
  if (e.kind === 'hp') return contacts.has(e.id);
  if (e.kind === 'fire' || e.kind === 'missileVolley' || e.kind === 'missileHit') return contacts.has(e.src) && contacts.has(e.dst);
  return false;
}

/** 返回该星系是否仍需为驻站指挥保留实时模拟。 */
export async function syncStationCommand(game: GameServer, s: PlayerSession, step: StepResult | undefined): Promise<boolean> {
  const view = activeStationCommand(game, s);
  if (!view) {
    if (s.stationCommand) close(game, s, 'facilityUnavailable');
    else if (s.stationCommandAvailable !== stationOffersCommand(game, s)) publish(game, s, { active: false });
    return false;
  }

  const sys = game.universe.systems.get(s.systemId);
  const scope = sys && scopeOf(sys, s.characterId);
  if (!sys || !scope?.sources.length) {
    const battle = view.awaitingBattleId == null ? undefined : battlesOf(game).live.get(view.awaitingBattleId);
    const awaiting = battle != null && await canObserveBattle(game, s, battle);
    if (s.stationCommand !== view) return false;
    if (awaiting) return true;
    close(game, s, 'noFleet');
    return false;
  }

  delete view.awaitingBattleId;
  if (!view.anchorSent) {
    publish(game, s, { active: true, anchor: scope.sources[0].pos });
    view.anchorSent = true;
  }
  const { contacts, squadIds, sourceIds } = scope;
  const gone = [...view.observed.keys()].filter((id) => !contacts.has(id));
  const added = [...contacts].filter((id) => view.observed.get(id) !== sourceIds.has(id));
  if (gone.length) s.send(MsgType.EntityDespawn, { ids: gone });
  if (added.length) s.send(MsgType.EntitySpawn, { entities: added.map((id) => {
    const entity = sys.get(id)!;
    const snap = sys.snapshot(entity, s.characterId);
    if (sourceIds.has(id)) snap.standing = 'own';
    else {
      delete snap.squadronId;
      if (entity.kind === 'ship' && entity.battleSquadId != null) {
        const opposed = scope.sources.some((ship) => ship.side !== entity.side && dist(ship.pos, entity.pos) <= SYNC_RADIUS);
        snap.standing = opposed ? 'hostile' : 'neutral';
      }
    }
    snap.motion = observedMotion(snap.motion);
    return snap;
  }) });
  view.observed.clear();
  for (const id of contacts) view.observed.set(id, sourceIds.has(id));
  if (step) {
    const events = step.combat.filter((e) => eventInScope(e, contacts));
    if (events.length) s.send(MsgType.CombatEvents, { time: step.time, events });
    s.send(MsgType.MotionUpdate, { time: step.time, motions: step.motions.filter((m) => contacts.has(m.id)).map(observedMotion), ...dilationField(step.dilation) });
  }
  const squadrons = sys.ai.info(s.characterId, squadIds).map((squad) => ({
    ...squad,
    shipIds: squad.shipIds.filter((id) => sourceIds.has(id)),
    order: validateStationOrder(scope, [squad.id], squad.order) ? { kind: 'idle' as const } : squad.order,
  }));
  s.send(MsgType.SquadronState, { squadrons, skills: sys.ai.skillState(sys, s.characterId, squadIds), time: sys.time });
  return true;
}
