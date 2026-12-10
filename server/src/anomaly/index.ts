import type { AnomalyFleetRequest } from '@xj/shared/pve/types';
import { MsgType } from '@xj/shared/protocol/messages';
import type { GameServer } from '../game';
import { AnomalyFleetSupport } from './fleetSupport';
import { AnomalyService } from './service';

const modules = new WeakMap<GameServer, AnomalyService>();
const fleets = new WeakMap<GameServer, AnomalyFleetSupport>();

export function anomalyOf(game: GameServer): AnomalyService {
  const service = modules.get(game);
  if (!service) throw new Error('异常空间模块还没有登记');
  return service;
}

export function anomalyFleetOf(game: GameServer): AnomalyFleetSupport {
  const support = fleets.get(game);
  if (!support) throw new Error('公开异常助战模块还没有登记');
  return support;
}

export function register(game: GameServer): void {
  const service = new AnomalyService(game);
  modules.set(game, service);
  const support = new AnomalyFleetSupport(game);
  fleets.set(game, support);
  game.universe.populateAnomalies = (sys) => service.attach(sys);
  game.onBoot('公开异常', async () => {
    await service.boot();
    await support.boot();
  });
  game.scheduler.every('anomalyMaintenance', 1000, () => service.maintain());
  game.scheduler.every('anomalyFleetMaintenance', 1000, () => support.maintain());
  game.registerHandler(MsgType.AnomalyQuery, async (session) => ({
    err: null,
    payload: { ...service.query(session.systemId, session.dockedStationId == null), fleets: await support.view(session.characterId) },
  }), { readOnly: true });
  game.registerHandler(MsgType.AnomalyFleet, async (session, request) => ({
    err: await support.command(session.characterId, request as unknown as AnomalyFleetRequest),
  }));
}
