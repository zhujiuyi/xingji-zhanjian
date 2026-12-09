import { MsgType } from '@xj/shared/protocol/messages';
import type { WreckTakeRequest } from '@xj/shared/wreck/types';
import { battlesOf } from '../battle/index';
import type { GameServer } from '../game';
import { threatOf } from '../threat/index';
import { settleBattleWrecks } from './battle';
import { wreckForThreatDrop } from './repo';
import { WreckRuntime } from './runtime';

const modules = new WeakMap<GameServer, WreckRuntime>();

export function wreckOf(game: GameServer): WreckRuntime {
  const service = modules.get(game);
  if (!service) throw new Error('残骸模块还没有登记');
  return service;
}

const positiveId = (id: unknown): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0;

export function register(game: GameServer): void {
  const mod = new WreckRuntime(game);
  modules.set(game, mod);
  const { service, scene } = mod;
  const onShipPlaced = game.universe.onShipPlaced;
  game.universe.onShipPlaced = (sys, ship, row) => {
    onShipPlaced?.(sys, ship, row);
    const tractor = game.pack.modules.tractor_beam;
    const range = ship.shipType.params?.tractorRangeM;
    if (!tractor || !range || ship.modules.some((m) => m.type.family === 'tractorBeam')) return;
    ship.modules.push({
      type: { ...tractor, params: { ...tractor.params, range } }, slot: ship.modulesFitted.length,
      active: false, stopping: false, cycleStart: 0, nextCycleAt: 0, targetId: null, once: false,
    });
  };
  battlesOf(game).hooks.settleWrecks = (q, b, at) => settleBattleWrecks(service, q, b, at);
  const threat = threatOf(game);
  threat.wrecks.created = (q, kill, death) => service.createThreatWreck(q, kill, death);
  threat.wrecks.committed = (row) => scene.publish(row);
  threat.wrecks.marker = (sys, killId) => scene.markerOfThreat(sys, killId);
  threat.wrecks.take = async (charId, dropId) => {
    const wreckId = await wreckForThreatDrop(game.db, dropId, game.now());
    if (wreckId == null) return undefined;
    const result = await service.take(charId, wreckId, 'threat', dropId, false);
    if ('code' in result) return result;
    const sys = game.universe.systems.get(game.sessions.get(charId)?.systemId ?? 0);
    if (sys) await scene.sync([sys]);
    return null;
  };
  game.registerHandler(MsgType.WreckQuery, async (s, p) => {
    const id = p?.entityId;
    const sys = game.universe.systems.get(s.systemId);
    const target = positiveId(id) ? sys?.wreck(id) : undefined;
    if (!target) return { err: { code: 'ILLEGAL_TARGET' } };
    const result = await service.inspect(s.characterId, target.wreckId, target.id);
    return 'code' in result ? { err: result } : { err: null, payload: result };
  }, { readOnly: true });
  game.registerHandler(MsgType.WreckTake, async (s, p) => {
    const req = p as unknown as WreckTakeRequest | undefined;
    if (!positiveId(req?.entityId) || !positiveId(req?.id) || (req.source !== 'item' && req.source !== 'threat')) return { err: { code: 'INVALID_INPUT' } };
    const sys = game.universe.systems.get(s.systemId);
    const target = sys?.wreck(req.entityId);
    if (!sys || !target) return { err: { code: 'ILLEGAL_TARGET' } };
    const result = await service.take(s.characterId, target.wreckId, req.source, req.id, req.acceptSuspect === true);
    if ('code' in result) return { err: result };
    await scene.sync([sys]);
    return { err: null, payload: result };
  });
  game.onBoot('wrecks', async ({ now }) => {
    await service.expire(now);
    await service.recoverLegacyThreats(now);
    await scene.sync([...game.universe.systems.values()]);
  });
  game.scheduler.every('wrecks', 10_000, async () => {
    await service.expire();
    await scene.sync([...game.universe.systems.values()]);
  });
}
