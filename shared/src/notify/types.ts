/**
 * M6 通知中心与离线通知的共享类型（《宇宙结构与社交设计》第 12 章；《操作与界面设计》第 7 章；《数据与协议规格》1.6 notification；
 * M6 计划工程决定 14）。2026-12-09 用户拍板：去掉邮件和浏览器推送，只保留站内通知中心、站内横幅和离线摘要。
 * 消息负载两端共用，字段只追加不改名。时间一律 UTC 毫秒。
 */

/** 级别（7.1）：紧急、重要、普通（与 Notify 横幅 NotifyPayload.level 相同） */
export type NotifyLevel = 'urgent' | 'important' | 'normal';
export const NOTIFY_LEVELS: readonly NotifyLevel[] = ['urgent', 'important', 'normal'];
export const NOTIFY_LEVEL_NAME: Record<NotifyLevel, string> = { urgent: '紧急', important: '重要', normal: '普通' };

/**
 * 通知事件类型（12.1 的表 + M6 战争事件）。级别、合并键规则在配置 notify.events（任务 2），构建时校验每个类型都有。
 * 后续任务新增事件类型时只在这里追加，并同步配置。
 */
export const NOTIFY_EVENT_TYPES = [
  // 紧急
  'planetAttacked', // 我方星球遭到攻击（护盾受损）
  'captureDeviceDeployed', // 敌方在我方星球部署占领装置
  'punitiveMustering', // 发现讨伐舰队集结（附预计到达时间）
  'listeningAlert', // 监听站发现敌军进入预警范围
  'warDeclared', // 宣战生效（对方对我宣战 / 准备期结束）
  'offlineShipAttacked', // 下线后仍在太空的舰船遭到攻击
  // 重要
  'controlChanged', // 星球或星系易主
  'defensePlanTriggered', // 防御预案被触发，增援出发
  'fleetLost', // 舰队全灭或按撤退条件撤退
  'structureAttacked', // 玩家建筑遭到攻击
  'fuelLow', // 建筑燃料不足 48 小时
  'fundsLow', // 军饷、维持费或贡赋余额不足 3 天
  'auctionOutbid', // 竞拍被超过出价
  'auctionEnded', // 竞拍结束（得标或落败）
  'conscriptionIssued', // 收到征召令
  'delegationUsed', // 托管授权被使用
  'warEnded', // 战争结束（和约、招安、瓦解）
  'treatyProposed', // 收到和谈 / 结盟 / 附庸提议
  'amnestyOffered', // NPC 提出招安
  'commanderFate', // 指挥官阵亡、被俘、逃脱
  'nationFounded', // 建国完成 / 失败、势力瓦解
  'rebellionAlert', // 带地叛乱：封地星球上开始部署势力核心（原势力的封臣收到）
  'fiefRevoke', // 玩家势力领袖下令收回封地（24 小时后生效，M6 任务 6）
  // 普通
  'skillTrained', // 技能训练完成
  'jobCompleted', // 生产、研究完成
  'contractUpdated', // 合同被接受或完成
  'mailReceived', // 收到游戏内邮件或离线私聊（M7）
  'calendarReminder', // 活动日历提醒（保留类型）
  'system', // 系统消息（测试通知、维护公告）
] as const;
export type NotifyEventType = (typeof NOTIFY_EVENT_TYPES)[number];

/**
 * 跳转目标（通知“前往”；地址栏 `?goto=<goto>` 也认）：
 * `system:<星系编号>`（打开战略地图定位）、`planet:<星球编号>`、`report:<战报编号>`、`window:<窗口键>[:<页签>]`。
 */
export type NotifyGoto = `system:${number}` | `planet:${number}` | `report:${number}` | `window:${string}`;

/** 一条站内通知（notification） */
export interface NotificationView {
  id: number;
  type: NotifyEventType;
  level: NotifyLevel;
  /** 标题与正文 */
  title: string;
  text: string;
  goto: NotifyGoto | null;
  /** 合并累计次数（同一合并键 10 分钟内只发 1 条，后续累加） */
  count: number;
  createdAt: number;
  updatedAt: number;
  readAt: number | null;
}

/** NotificationQuery（540）：倒序分页、按级别和类型筛选 */
export interface NotificationQueryRequest {
  /** 只要编号小于它的（翻页） */
  before?: number;
  limit?: number;
  level?: NotifyLevel;
  type?: NotifyEventType;
  unreadOnly?: boolean;
}
export interface NotificationQueryResult {
  items: NotificationView[];
  unread: number;
  hasMore: boolean;
}

/** NotificationMark（541）：标为已读（ids 或 all） */
export interface NotificationMarkRequest {
  ids?: number[];
  all?: boolean;
}

/** OfflineSummaryQuery（546）：上线后的“离线期间摘要” */
export interface OfflineSummaryQueryRequest {
  /** 从这个时刻起（缺省 = 上次下线时刻） */
  since?: number;
}
export interface OfflineSummary {
  since: number;
  until: number;
  reports: { id: number; systemId: number; at: number; title: string }[];
  territory: { planetId: number; from: string | null; to: string | null; at: number }[];
  losses: { kind: 'ship' | 'fleet' | 'structure'; name: string; systemId: number; at: number }[];
  delegation?: { at: number; granteeName: string; fleetId: number | null; action: string }[];
  unreadNotifications: number;
  unreadMail: number;
}

/** NotificationUpdate（253）：未读数和列表变化（横幅仍走 Notify 206） */
export interface NotificationUpdatePayload {
  unread: number;
  added?: NotificationView[];
  /** 被合并更新的通知（count、updatedAt 变化） */
  updated?: NotificationView[];
  readIds?: number[];
}
