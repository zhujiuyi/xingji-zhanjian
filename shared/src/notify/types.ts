/**
 * M6 通知中心与离线通知的共享类型（《宇宙结构与社交设计》第 12 章；《操作与界面设计》第 7 章；《数据与协议规格》1.6 notification、
 * push_subscription；M6 计划工程决定 14、拍板 4）。消息负载两端共用，字段只追加不改名。时间一律 UTC 毫秒。
 */

/** 级别（7.1）：紧急、重要、普通（与 Notify 横幅 NotifyPayload.level 相同） */
export type NotifyLevel = 'urgent' | 'important' | 'normal';
export const NOTIFY_LEVELS: readonly NotifyLevel[] = ['urgent', 'important', 'normal'];
export const NOTIFY_LEVEL_NAME: Record<NotifyLevel, string> = { urgent: '紧急', important: '重要', normal: '普通' };

/** 渠道（12.2）：站内通知中心、邮件、浏览器推送（渠道按适配器组织，以后新增只加适配器） */
export const NOTIFY_CHANNELS = ['inApp', 'email', 'push'] as const;
export type NotifyChannel = (typeof NOTIFY_CHANNELS)[number];
export const NOTIFY_CHANNEL_NAME: Record<NotifyChannel, string> = { inApp: '站内', email: '邮件', push: '浏览器推送' };

/**
 * 通知事件类型（12.1 的表 + M6 战争事件）。级别、默认渠道、合并键规则在配置 notify.events（任务 2），构建时校验每个类型都有。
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
  'mailReceived', // 收到邮件、离线私聊（M6 不做聊天和邮件，保留类型）
  'calendarReminder', // 活动日历提醒（保留类型）
  'system', // 系统消息（测试通知、维护公告）
] as const;
export type NotifyEventType = (typeof NOTIFY_EVENT_TYPES)[number];

/**
 * 跳转目标（通知“前往”、邮件和推送链接 `PUBLIC_BASE_URL/?goto=<goto>`）：
 * `system:<星系编号>`（打开战略地图定位）、`planet:<星球编号>`、`report:<战报编号>`、`window:<窗口键>[:<页签>]`。
 */
export type NotifyGoto = `system:${number}` | `planet:${number}` | `report:${number}` | `window:${string}`;

/** 一条站内通知（notification） */
export interface NotificationView {
  id: number;
  type: NotifyEventType;
  level: NotifyLevel;
  /** 标题与正文（12.4 格式；站内可写编成，外推按情报规则另行生成） */
  title: string;
  text: string;
  goto: NotifyGoto | null;
  /** 合并累计次数（同一合并键 10 分钟内只发 1 条，后续累加） */
  count: number;
  createdAt: number;
  updatedAt: number;
  readAt: number | null;
  /** 已外推的渠道；外推重试 3 次仍失败的渠道 */
  pushed: NotifyChannel[];
  pushFailed: NotifyChannel[];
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

/** 预设（12.5）：全部、只要紧急、关闭外推 */
export type NotifyPreset = 'all' | 'urgentOnly' | 'inAppOnly' | 'custom';
/** 玩家的通知设置（notification_setting） */
export interface NotificationSettings {
  /** 事件类型 × 渠道矩阵（站内始终开启；没写的类型按配置默认） */
  matrix: Partial<Record<NotifyEventType, NotifyChannel[]>>;
  preset: NotifyPreset;
  /** 免打扰时段（当天分钟数 0～1439，按 tzOffsetMin 换算本地时间；start = end 表示关闭） */
  dnd: { start: number; end: number; tzOffsetMin: number; urgentBypass: boolean };
  /** 外推的最低级别 */
  minLevel: NotifyLevel;
  /** 在线时也外推（默认只在离线或 10 分钟无操作时外推） */
  alwaysExternal: boolean;
}
/** 渠道可用性（未配置环境变量的渠道自动停用，设置页显示“服务器未配置”） */
export interface NotifyChannelStatus {
  email: 'ok' | 'unconfigured' | 'noAddress';
  push: 'ok' | 'unconfigured';
  /** 浏览器推送的 VAPID 公钥（订阅用；未配置为 null） */
  vapidPublicKey: string | null;
}
/** NotificationSettings（542，沿用规格名）：不带 settings = 读取；带 = 保存 */
export interface NotificationSettingsRequest {
  settings?: NotificationSettings;
}
export interface NotificationSettingsResult {
  settings: NotificationSettings;
  channels: NotifyChannelStatus;
  devices: PushDeviceView[];
}

/** 已登记推送的浏览器（推送设备管理） */
export interface PushDeviceView {
  id: number;
  label: string;
  createdAt: number;
  lastOkAt: number | null;
}
/** PushSubscribe（543）：登记浏览器推送订阅（Service Worker 的 PushSubscription） */
export interface PushSubscribeRequest {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  label?: string;
}
/** PushUnsubscribe（544）：删除一台设备 */
export interface PushUnsubscribeRequest {
  id?: number;
  endpoint?: string;
}
/** NotificationTest（545）：向邮箱和每台已登记推送的浏览器发一条测试消息 */
export interface NotificationTestResult {
  email: 'queued' | 'unconfigured' | 'noAddress' | 'disabled';
  push: number;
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
