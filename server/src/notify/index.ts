import type { GameServer } from '../game';

/**
 * 通知模块（M6 任务 10，工程决定 14）：通知服务与事件登记（`notify.emit(type, recipients, payload, mergeKey)`，并监听 notifyEvent 事件）、
 * 接收人解析（个人、军团、势力、授权人）、在线判断、合并、免打扰、限速与摘要、发件箱与重试（notify_outbox，重启不丢）、
 * 站内 / 邮件 / 浏览器推送三个渠道适配器（未配置 SMTP_URL、VAPID_* 环境变量的渠道自动停用）、设置与预设、推送设备、一键测试、离线摘要。
 * 消息 NotificationQuery 540 ～ OfflineSummaryQuery 546；推送 NotificationUpdate 253，横幅仍用 Notify 206（负载追加 type、goto、id）。
 * GM 子命令写在本目录 gm.ts。任务 1 只登记空壳。
 */
export function register(game: GameServer): void {
  void game;
}
