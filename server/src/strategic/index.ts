import { STRATEGIC_TICK_MS } from '@xj/shared/formulas/strategic';
import type { RoutePreviewPayload, StrategicOrderCancelPayload, StrategicOrderSetPayload } from '@xj/shared/military/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { memberOf } from '../corp/corpRepo';
import type { GameServer } from '../game';
import { militaryOf, reply } from '../military/index';
import { structuresOf } from '../structure/index';
import { StrategicService } from './strategicService';

export { estimateSize, StrategicService, type StrategicHooks } from './strategicService';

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
  const mil = militaryOf(game);
  const svc = new StrategicService(game, mil.fleets);
  mods.set(game, svc);
  mil.strategic = svc;
  // 授权（任务 8）：被授权人可以下防御 / 进攻指令；授权人共享视野；被授权人的指令记日志并通知授权人
  svc.hooks.canCommand = async (by, f, kind) => mil.delegation.canOrder(by, f, kind);
  svc.hooks.friendsOf = async (charId) => mil.delegation.visionFrom(charId);
  svc.hooks.delegated = (by, owner, fleetId, action) => mil.delegation.record(by, owner, fleetId, action);
  // 监听站视野（M5 任务 13，工程决定 13）：本军团运行中的监听站所在星系及 3 跳对成员可见
  svc.hooks.listening = async (charId) => {
    const structures = structuresOf(game);
    if (!structures.cache.size) return { systemIds: [], sizeError: 0 };
    const m = await memberOf(game.db, charId);
    return m ? structures.listeningCoverage(Number(m.corp_id)) : { systemIds: [], sizeError: 0 };
  };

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
  // fleetChanged：攒一批所有者，下一轮事件循环统一推一次（一轮推进里很多舰队到达时只查一次库）
  const dirty = new Set<number>();
  let scheduled = false;
  game.events.on('fleetChanged', (e) => {
    if (!game.sessions.has(e.ownerId)) return;
    dirty.add(e.ownerId);
    if (scheduled) return;
    scheduled = true;
    setTimeout(() => {
      scheduled = false;
      const ids = [...dirty];
      dirty.clear();
      void game.track(svc.pushUpdates(ids));
    }, 0);
  });
}
