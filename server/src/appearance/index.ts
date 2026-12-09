import { MsgType } from '@xj/shared/protocol/messages';
import type { GameServer } from '../game';
import { AppearanceService } from './service';

const services = new WeakMap<GameServer, AppearanceService>();

export function register(game: GameServer): AppearanceService {
  const current = services.get(game);
  if (current) return current;
  const appearance = new AppearanceService(game);
  services.set(game, appearance);
  game.registerHandler(MsgType.AppearanceQuery, async (session) => ({ err: null, payload: await appearance.query(session.characterId) }), { readOnly: true });
  game.registerHandler(MsgType.SkinBuy, async (session, { paint }) => {
    const result = await appearance.buy(session.characterId, paint);
    return 'code' in result ? { err: result } : { err: null, payload: result };
  });
  game.registerHandler(MsgType.SkinRedeem, async (session, { paint, itemId }) => ({ err: await appearance.redeem(session.characterId, paint, itemId) }));
  game.registerHandler(MsgType.SkinApply, async (session, { shipId, paint }) => ({ err: await appearance.apply(session.characterId, shipId, paint) }));
  game.registerHandler(MsgType.PortraitChange, async (session, { portrait }) => ({ err: await appearance.changePortrait(session.characterId, portrait) }));
  return appearance;
}
