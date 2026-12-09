/**
 * M4 技能与训练点的共享类型（《成长、探索与 PvE 设计》第 1 章、2.1 学识类植入体；《技能与配方全表》第 1 章；
 * 《数据与协议规格》1.2 character_skill / skill_queue / training_pool、2.3“成长”）。
 * 消息负载两端共用，字段只追加不改名。训练点一律整数。
 */

/** 技能 9 大类（1.3 的 ①～⑨） */
export type SkillCategory = 'combat' | 'navigation' | 'engineering' | 'industry' | 'trade' | 'science' | 'exploration' | 'command' | 'neuro';
export const SKILL_CATEGORIES: readonly SkillCategory[] = ['combat', 'navigation', 'engineering', 'industry', 'trade', 'science', 'exploration', 'command', 'neuro'];
export const SKILL_CATEGORY_NAME: Record<SkillCategory, string> = {
  combat: '战斗',
  navigation: '舰船操控',
  engineering: '舰船工程',
  industry: '工业',
  trade: '贸易',
  science: '科研',
  exploration: '探索',
  command: '指挥',
  neuro: '神经科学与势力路线',
};

/** 技能等级 0～5（1.1） */
export const SKILL_MAX_LEVEL = 5;
/** 技能队列最多 50 项（1.6） */
export const SKILL_QUEUE_MAX = 50;

/**
 * 训练点的来源（1.7 来源表、1.8 速训、1.10 起步点；《NPC 与任务清单》4.2 第一次完成某种模板）。
 * 写训练点流水的 source 列；capExempt 的来源不计周上限（见 TRAINING_CAP_EXEMPT）。
 */
export type TrainingSource =
  | 'realtime' // 现实时间训练（直接进队首技能；队列为空时进闲置时间点）
  | 'mission' // 势力任务
  | 'daily' // 每日委托 3 个全完成
  | 'weekly' // 每周军令
  | 'anomaly' // 异常空间清理完毕
  | 'raid' // 团队空间每周首领奖
  | 'site' // 探索站点完成
  | 'scan' // 扫描定位信号
  | 'mining'
  | 'industry'
  | 'trade'
  | 'courier' // 运输合同
  | 'pvp'
  | 'worldEvent'
  | 'war'
  | 'tutorial' // 教程链（不计周上限）
  | 'achievement' // 成就（不计周上限）
  | 'mentor' // 导师奖励（不计周上限）
  | 'firstTemplate' // 第一次完成某种任务模板 1,000（不计周上限）
  | 'starter' // 后来者起步点（进起步池）
  | 'purchase' // 游戏币速训（直接注入队首）
  | 'apply' // 手动从储备池 / 起步池注入队首（池子减少、技能增加）
  | 'idleApply' // 闲置时间点自动注入
  | 'gm';

/** 不计周上限的来源（1.7“不计周上限”） */
export const TRAINING_CAP_EXEMPT: readonly TrainingSource[] = ['tutorial', 'achievement', 'mentor', 'firstTemplate', 'starter', 'gm'];

/** 训练点账户：储备池、起步池、闲置时间点；skill = 注入到技能上（流水的另一侧） */
export type TrainingAccount = 'reserve' | 'starter' | 'idle' | 'skill';

/** 角色的一个技能（character_skill） */
export interface SkillView {
  key: string;
  /** 已完成的等级 0～5 */
  level: number;
  /** 累计训练点（含正在练的下一级已有进度） */
  points: number;
}

/** 技能队列的一项（skill_queue） */
export interface SkillQueueEntry {
  skillKey: string;
  /** 目标等级 1～5；同一技能多级要逐级排（例如 巡洋舰驾驶 1、2、3 三项） */
  targetLevel: number;
}

/** 队列项的显示数据（服务器按 1.2 公式和当前速度算好） */
export interface SkillQueueItemView extends SkillQueueEntry {
  /** 本级所需训练点 P(L) */
  needed: number;
  /** 本级已有进度（只有队首可能非 0） */
  done: number;
  /** 预计完成时间（UTC 毫秒，按现实时间速度；暂停时为 null） */
  finishAt: number | null;
}

/** 训练点账户（training_pool，1.7、1.8、1.10） */
export interface TrainingPoolView {
  /** 储备池（游玩积累，上限 reserveCap） */
  reserve: number;
  reserveCap: number;
  /** 起步池（后来者起步点，只能注入 D ≤ 8 且目标等级 ≤ 4 的技能） */
  starter: number;
  /** 闲置时间点（队列为空时现实训练存在这里，最多 24 小时的量） */
  idle: number;
  idleCap: number;
  /** 本周开始时刻（UTC 毫秒，每周一每日维护后重置） */
  weekStart: number;
  /** 本周游玩积累已得 / 上限（低于中位数放宽时上限 ×1.5） */
  weekEarned: number;
  weekEarnedCap: number;
  /** 本周速训已买 / 上限 */
  weekPurchased: number;
  weekPurchaseCap: number;
  /** 本周落后玩家放宽（1.10：游玩上限 ×1.5、速训单价 ×0.5） */
  catchup: boolean;
}

/** SkillsQuery 的回应 */
export interface SkillsView {
  skills: SkillView[];
  queue: SkillQueueItemView[];
  paused: boolean;
  pool: TrainingPoolView;
  /** 当前现实时间训练速度（点/小时，含学识植入体；新手加速按技能另算，见 newbieBoostUntil） */
  speedPerHour: number;
  /** 新手加速期截止（UTC 毫秒；过期或不适用为 null） */
  newbieBoostUntil: number | null;
  /** 已安装的植入体（槽位 1～6） */
  implants?: { slot: number; typeKey: string; bound: boolean }[];
}

/** SkillInject：注入背包或机库里的一本技能书（技能书消失，技能出现在技能表里，等级 0） */
export interface SkillInjectPayload {
  itemId: number;
}
/** SkillQueueEdit：整表替换队列（拖动排序、删除、追加都发完整列表；服务器做前置检查，见 1.6） */
export interface SkillQueueEditPayload {
  entries: SkillQueueEntry[];
}
/** SkillQueuePause：暂停 / 继续（暂停时队首进度保留） */
export interface SkillQueuePausePayload {
  paused: boolean;
}
/** TrainingPointsApply：从储备池或起步池注入队首（一次最多到该级完成，剩余留在池里） */
export interface TrainingPointsApplyPayload {
  from: 'reserve' | 'starter';
  amount: number;
}
/** TrainingPurchase：游戏币速训（S06），买 points 点直接注入队首 */
export interface TrainingPurchasePayload {
  points: number;
}
/** TrainingPurchase 的回应：实际买到的点数和花费 */
export interface TrainingPurchaseResult {
  points: number;
  cost: number;
}
/** SkillBookBuy：在停靠的空间站 NPC 商店买技能书（S05；势力路线技能书走势力商店） */
export interface SkillBookBuyPayload {
  skillKey: string;
  quantity?: number;
}
/** TrainingLedgerQuery：训练点流水分页（beforeId 往前翻） */
export interface TrainingLedgerQueryPayload {
  beforeId?: number;
}
export interface TrainingLedgerEntry {
  id: number;
  account: TrainingAccount;
  delta: number;
  balanceAfter: number;
  source: TrainingSource;
  /** 注入到哪个技能（account = skill 时） */
  skillKey?: string;
  /** 是否计入周上限 */
  countsCap: boolean;
  at: number;
}
export interface TrainingLedgerPage {
  entries: TrainingLedgerEntry[];
  more: boolean;
}
/** ImplantInstall：安装学识类植入体（M4 只做学识类和死亡丢失，《成长、探索与 PvE 设计》第 2 章） */
export interface ImplantInstallPayload {
  itemId: number;
}

/** SkillUpdate 推送（训练完成一级、队首变化、池子变化时；客户端据此刷新技能窗口和顶部提示） */
export interface SkillUpdatePayload {
  /** 当前队首（队列为空为 null） */
  head: (SkillQueueItemView & { startedAt: number }) | null;
  /** 刚练完的等级 */
  completed?: { skillKey: string; level: number }[];
  pool?: TrainingPoolView;
  paused?: boolean;
}
