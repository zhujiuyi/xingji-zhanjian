import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import type { GameServer, Reply } from '../game';
import { NotifyService, OUTBOX_SCAN_MS } from './notifyService';

export { NotifyService, MAX_PUSH_DEVICES, OUTBOX_SCAN_MS, TEST_COOLDOWN_MS, type NotifyEmitPayload, type NotifyEmitResult } from './notifyService';
export { PushGoneError, readNotifyEnv, type EmailTransport, type ExternalMessage, type NotifyEnv, type PushTarget, type PushTransport } from './channels';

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
 * 接收人解析（个人、军团、势力、授权人）、在线判断、合并、免打扰、限速与摘要、发件箱与重试（notify_outbox，重启不丢）、
 * 站内 / 邮件 / 浏览器推送三个渠道适配器（未配置 SMTP_URL、VAPID_* 环境变量的渠道自动停用）、设置与预设、推送设备、一键测试、离线摘要。
 * 消息 NotificationQuery 540 ～ OfflineSummaryQuery 546；推送 NotificationUpdate 253，横幅仍用 Notify 206（负载追加 type、goto、id）。
 */
export function register(game: GameServer): void {
  const s = new NotifyService(game);
  mods.set(game, s);

  game.events.on('notifyEvent', async (e) => {
    await s.emit(e.type, e.recipients, e, e.mergeKey);
  });
  game.events.on('characterOnline', ({ charId }) => s.onOnline(charId));
  // 发件箱：到期的待发消息（含重启前没发完的、重试到期的、限速摘要）
  game.scheduler.every('notifyOutbox', OUTBOX_SCAN_MS, () => s.flush().then(() => undefined));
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
  game.registerHandler(MsgType.NotificationSettings, async (ss, p) => reply(await s.settings(ss.characterId, p as never)));
  game.registerHandler(MsgType.PushSubscribe, async (ss, p) => reply(await s.subscribe(ss.characterId, p as never)));
  game.registerHandler(MsgType.PushUnsubscribe, async (ss, p) => reply(await s.unsubscribe(ss.characterId, p as never)));
  game.registerHandler(MsgType.NotificationTest, async (ss) => reply(await s.test(ss.characterId)));
  game.registerHandler(MsgType.OfflineSummaryQuery, async (ss, p) => reply(await s.offlineSummary(ss.characterId, p as never)), { readOnly: true });
}
