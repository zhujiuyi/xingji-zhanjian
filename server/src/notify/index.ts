import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import type { GameServer, Reply } from '../game';
import { NotifyService } from './notifyService';
import { buildGalaxyNews } from './galaxyNews';

export { NotifyService, type NotifyEmitPayload, type NotifyEmitResult } from './notifyService';

const mods = new WeakMap<GameServer, NotifyService>();

/** 取通知服务（其他模块、测试、GM 用）。各模块优先发 notifyEvent 事件，不必直接依赖本模块 */
export function notifyOf(game: GameServer): NotifyService {
  const m = mods.get(game);
  if (!m) throw new Error('通知模块还没有登记');
  return m;
}

const reply = <T>(r: Fail | T): Reply =>
  r && typeof r === 'object' && 'code' in (r as object) && typeof (r as Fail).code === 'string' ? { err: r as Fail } : { err: null, payload: r ?? {} };

/**
 * 通知模块（M6 任务 10，工程决定 14）：通知服务与事件登记（`notify.emit(type, recipients, payload, mergeKey)`，并监听 notifyEvent 事件）、
 * 接收人解析（个人、军团、势力、授权人）、合并、站内通知中心、离线摘要。2026-12-09 用户拍板去掉邮件和浏览器推送，只有站内渠道。
 * 消息 NotificationQuery 540、NotificationMark 541、OfflineSummaryQuery 546（542～545 已停用）；推送 NotificationUpdate 253，
 * 横幅仍用 Notify 206（负载追加 type、goto、id）。
 */
export function register(game: GameServer): void {
  const s = new NotifyService(game);
  mods.set(game, s);

  game.events.on('notifyEvent', async (e) => {
    await s.emit(e.type, e.recipients, e, e.mergeKey);
  });
  game.events.on('characterOnline', ({ charId }) => s.onOnline(charId));
  game.events.on('daily', async () => {
    await s.purge();
  });
  // M6 任务 11：已有事件接入（技能练完；其他事件由各模块发 notifyEvent）
  game.events.on('skillTrained', async ({ charId, skillKey, level }) => {
    const name = game.pack.skills[skillKey]?.name ?? skillKey;
    await s.emit('skillTrained', [{ kind: 'character', id: charId }], { title: '技能训练完成', text: `${name} 已练到 ${level} 级`, goto: 'window:skills', banner: false });
  });

  game.registerHandler(MsgType.NotificationQuery, async (ss, p) => reply(await s.query(ss.characterId, p as never)), { readOnly: true });
  game.registerHandler(MsgType.NotificationMark, async (ss, p) => reply(await s.mark(ss.characterId, p as never)));
  game.registerHandler(MsgType.OfflineSummaryQuery, async (ss, p) => reply(await s.offlineSummary(ss.characterId, p as never)), { readOnly: true });
  game.registerHandler(MsgType.GalaxyNewsQuery, async () => reply(await buildGalaxyNews(game)), { readOnly: true });
}
