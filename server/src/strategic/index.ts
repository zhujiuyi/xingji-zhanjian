import { STRATEGIC_TICK_MS } from '@xj/shared/formulas/strategic';
import type { RoutePreviewPayload, StrategicOrderCancelPayload, StrategicOrderSetPayload } from '@xj/shared/military/types';
import { MsgType } from '@xj/shared/protocol/messages';
import type { GameServer } from '../game';
import { militaryOf, reply } from '../military/index';
import { StrategicService } from './strategicService';

export { StrategicService, type StrategicHooks } from './strategicService';

const mods = new WeakMap<GameServer, StrategicService>();

/** 取战略层服务（战斗、预案模块和测试用）。 */
export function strategicOf(game: GameServer): StrategicService {
  const m = mods.get(game);
  if (!m) throw new Error('战略层模块还没有登记');
  return m;
}

/**
 * 战略层模块（M3 任务 5）：
 * - 消息 StrategicOrderSet 370、StrategicOrderCancel 371、StrategicQuery 372、RoutePreview 373；
 * - 每 10 s 推进行军（到达、常驻指令、遭遇），然后给在线玩家推 StrategicUpdate（内容没变不推）；
 * - fleetChanged：立即给所有者推一次。
 */
export function register(game: GameServer): void {
  const svc = new StrategicService(game, militaryOf(game).fleets);
  mods.set(game, svc);

  game.registerHandler(MsgType.StrategicOrderSet, async (s, p) => reply(await svc.setOrders(s.characterId, p as unknown as StrategicOrderSetPayload)));
  game.registerHandler(MsgType.StrategicOrderCancel, async (s, p) => reply(await svc.cancel(s.characterId, (p as unknown as StrategicOrderCancelPayload).fleetIds)));
  game.registerHandler(MsgType.StrategicQuery, async (s) => reply(await svc.visibleFor(s.characterId)), { readOnly: true });
  game.registerHandler(
    MsgType.RoutePreview,
    async (s, p) => {
      const x = p as unknown as RoutePreviewPayload;
      return reply(await svc.preview(s.characterId, x.fleetId, x.order));
    },
    { readOnly: true },
  );

  game.scheduler.every('strategicAdvance', STRATEGIC_TICK_MS, async () => {
    await svc.advance();
    await svc.pushUpdates();
  });
  game.events.on('fleetChanged', (e) => svc.pushUpdates([e.ownerId]));
}
