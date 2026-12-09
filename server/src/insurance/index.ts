import type { InsuranceBuyRequest } from '@xj/shared/insurance/types';
import { MsgType } from '@xj/shared/protocol/messages';
import type { GameServer } from '../game';
import { InsuranceService } from './service';

const services = new WeakMap<GameServer, InsuranceService>();

export function insuranceOf(game: GameServer): InsuranceService {
  const service = services.get(game);
  if (!service) throw new Error('舰船保险模块未登记');
  return service;
}

export function register(game: GameServer): void {
  const service = new InsuranceService(game, game.pack.insurance);
  services.set(game, service);
  game.assets.cancelInsurance = (q, shipId, at) => service.cancelForTransfer(q, shipId, at);
  game.registerHandler(MsgType.InsuranceQuery, async (s) => {
    const result = await service.query(s.characterId);
    return 'code' in result ? { err: result } : { err: null, payload: result };
  }, { readOnly: true });
  game.registerHandler(MsgType.InsuranceBuy, async (s, payload) => {
    const result = await service.buy(s.characterId, payload as unknown as InsuranceBuyRequest);
    return 'code' in result ? { err: result } : { err: null, payload: result };
  });
}
