import { MsgType } from '@xj/shared/protocol/messages';
import type { GameServer } from '../game';
import { AnomalyService } from './service';

const modules = new WeakMap<GameServer, AnomalyService>();

export function anomalyOf(game: GameServer): AnomalyService {
  const service = modules.get(game);
  if (!service) throw new Error('异常空间模块还没有登记');
  return service;
}

export function register(game: GameServer): void {
  const service = new AnomalyService(game);
  modules.set(game, service);
  game.universe.populateAnomalies = (sys) => service.attach(sys);
  game.onBoot('公开异常', async () => service.boot());
  game.scheduler.every('anomalyMaintenance', 1000, () => service.maintain());
  game.registerHandler(MsgType.AnomalyQuery, async (session) => ({ err: null, payload: service.query(session.systemId, session.dockedStationId == null) }), { readOnly: true });
}
