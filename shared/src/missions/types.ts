/**
 * M4 任务的共享类型：代理人、任务实例与步骤、追踪器、首次指引、每日委托与每周军令、故事线、教程链
 * （《NPC 与任务清单》第 3～5 章；《成长、探索与 PvE 设计》5.1～5.4、6.2；《故事线任务脚本》；
 * 《数据与协议规格》1.6 task_instance / story_progress、1.2 first_task_flag）。
 * 消息负载两端共用，字段只追加不改名。
 */
import type { Vec3 } from '../math/vec3';
import type { PveLeasedFleet } from '../pve/types';
import type { FactionKey } from '../config/types';
import type { AgentDept } from '../faction/types';
import type { LearningExercise } from './learning';

/** 14 种任务模板（《NPC 与任务清单》4.3 的 #1～#14） */
export type MissionTemplateKey =
  | 'clear' // 1 清剿
  | 'eliminate' // 2 歼灭
  | 'escort' // 3 护送
  | 'defend' // 4 守点
  | 'pursue' // 5 追缉
  | 'supply' // 6 补给运送
  | 'express' // 7 急件
  | 'harvest' // 8 采集交付
  | 'deliverGoods' // 9 交付制造品
  | 'deploy' // 10 部署
  | 'detect' // 11 侦测
  | 'retrieve' // 12 取回
  | 'survey' // 13 勘测
  | 'story'; // 14 故事线
export const MISSION_TEMPLATES: readonly MissionTemplateKey[] = [
  'clear',
  'eliminate',
  'escort',
  'defend',
  'pursue',
  'supply',
  'express',
  'harvest',
  'deliverGoods',
  'deploy',
  'detect',
  'retrieve',
  'survey',
  'story',
];
export const MISSION_TEMPLATE_NAME: Record<MissionTemplateKey, string> = {
  clear: '清剿',
  eliminate: '歼灭',
  escort: '护送',
  defend: '守点',
  pursue: '追缉',
  supply: '补给运送',
  express: '急件',
  harvest: '采集交付',
  deliverGoods: '交付制造品',
  deploy: '部署',
  detect: '侦测',
  retrieve: '取回',
  survey: '勘测',
  story: '故事线',
};

/** 任务类型（《成长、探索与 PvE 设计》5.2；类型系数乘在游戏币上） */
export type MissionCategory = 'combat' | 'transport' | 'mining' | 'build' | 'explore' | 'story';
export const MISSION_CATEGORY_OF: Record<MissionTemplateKey, MissionCategory> = {
  clear: 'combat',
  eliminate: 'combat',
  escort: 'combat',
  defend: 'combat',
  pursue: 'combat',
  supply: 'transport',
  express: 'transport',
  harvest: 'mining',
  deliverGoods: 'build',
  deploy: 'build',
  detect: 'explore',
  retrieve: 'explore',
  survey: 'explore',
  story: 'story',
};

/** 任务阶 1～5 */
export type MissionTier = 1 | 2 | 3 | 4 | 5;

/** 任务从哪里来（task_instance.source） */
export type MissionSource = 'agent' | 'daily' | 'weekly' | 'story' | 'tutorial' | 'board';

/** 剧情助战由清剿和守点的专属战场承载。 */
export function missionSupportsFleet(source: string, storyTemplate?: unknown): boolean {
  return source === 'agent' || source === 'daily' || (source === 'story' && (storyTemplate === 'clear' || storyTemplate === 'defend'));
}

/** 任务状态：offered = 代理人给出、还没接（不占 5 个名额） */
export type MissionStatus = 'offered' | 'active' | 'completed' | 'failed' | 'abandoned' | 'expired';

/** 任务奖励（5.3 的阶 × 5.2 类型系数 × 部门声望加成；限时完成另 +10%） */
export interface MissionRewards {
  coins: number;
  contribution: number;
  trainingPoints: number;
  items: { typeKey: string; quantity: number }[];
  /** 部门声望变化 */
  deptStanding: number;
  /** 势力声望变化（5.9） */
  factionStanding: number;
}

/** 任务地点（只对接任务的人和他的编队可见，4.1） */
export interface MissionLocation {
  systemId: number;
  /** 目的地空间站（运输、交付、护送） */
  stationId?: number;
  /** 剧情货物和船队出发的空间站。 */
  originStationId?: number;
  originSystemId?: number;
  /** 任务信号点 / 站点 / 信标的实体编号（到达星系后才有） */
  entityId?: number;
  /** 歼灭或追缉目标的实体编号，与可跃迁的任务信标分开。 */
  targetEntityId?: number;
  /** 任务信号点在星系里的位置（m） */
  pos?: Vec3;
  /** 勘测：要去的多个星系 */
  systemIds?: number[];
}

/** 任务的一步（最多三步，4.1） */
export interface MissionStepView {
  text: string;
  done: boolean;
  /** 计数类进度（波次、立方米、件数、已扫描星系数） */
  progress?: { cur: number; max: number };
}

/** 任务实例（task_instance）的显示数据 */
export interface MissionView {
  id: number;
  template: MissionTemplateKey;
  /** 故事线任务实际用的模板（template = story 时） */
  baseTemplate?: Exclude<MissionTemplateKey, 'story'>;
  tier: MissionTier;
  source: MissionSource;
  /** “动作：对象”（4.5） */
  title: string;
  /** 发任务的一方；万象港中立代理人的任务为 wanxiang */
  faction: FactionKey | 'wanxiang';
  agentId: number | null;
  agentName: string | null;
  /** 剧情原文中的开场对白。 */
  storyLine?: string;
  learningExercise?: LearningExercise;
  canDeliver?: boolean;
  dept: AgentDept | null;
  status: MissionStatus;
  steps: MissionStepView[];
  /** 当前步骤下标 */
  step: number;
  location: MissionLocation | null;
  acceptedAt: number | null;
  /** 时限截止（UTC 毫秒） */
  expiresAt: number | null;
  /** 押金（运输类，失败扣） */
  deposit: number;
  rewards: MissionRewards;
  /** 第一次做这种模板（时限 ×2、失败不罚、完成另给 1,000 训练点，4.2） */
  firstTime: boolean;
  /** 在任务追踪器里显示 */
  tracked: boolean;
  /** 路线经过低安（接任务前提示） */
  lowsec: boolean;
  /** 被保护对象的血量比例 0～1（护送船队、守点信标），追踪器显示 */
  guardedHp?: number;
  /** 故事线位置 */
  story?: { faction: FactionKey; chapter: number; index: number };
}

/** 代理人（agent 表；《NPC 与任务清单》3.1、3.2） */
export interface AgentView {
  id: number;
  name: string;
  faction: FactionKey | 'wanxiang';
  dept: AgentDept;
  tier: MissionTier;
  stationId: number;
  /** 需要的爵位（按阶，5.4） */
  minRank: number;
  /** 给我的任务（没有、冷却中或我已经接了这个代理人的任务时为 null） */
  offer: MissionOfferView | null;
  /** 拒绝后换任务的冷却截止 */
  cooldownUntil: number | null;
  /** 不能接的原因（爵位不够、已有 5 个代理人任务等；null = 可以接） */
  blocked: string | null;
}

/** 代理人给出的任务（接之前看到的内容） */
export interface MissionOfferView {
  /** 已生成的任务实例编号（status = offered） */
  missionId: number;
  template: MissionTemplateKey;
  tier: MissionTier;
  title: string;
  /** 开场白，不超过 3 句（4.5） */
  lines: string[];
  rewards: MissionRewards;
  /** 时限（秒） */
  timeLimitS: number;
  deposit: number;
  location: MissionLocation | null;
  /** 跳数 */
  jumps: number;
  lowsec: boolean;
  firstTime: boolean;
}

/** 每日委托（5.1：每天 3 个，全完成另给训练点 3,000、贡献 50 × (爵位级 + 1)） */
export interface DailyView {
  /** UTC 日序号 */
  day: number;
  tasks: { template: MissionTemplateKey; tier: MissionTier; missionId: number | null; done: boolean }[];
  reward: { trainingPoints: number; contribution: number };
  claimed: boolean;
}

/** 每周军令（5.1：每周完成 15 个任意势力任务） */
export interface WeeklyView {
  weekStart: number;
  count: number;
  target: number;
  reward: { trainingPoints: number; contribution: number };
  claimed: boolean;
}

/** 首次指引卡（4.2：3～5 步，高亮界面元素；教程里做过的步骤折叠成一行） */
export interface GuideCardView {
  template: MissionTemplateKey;
  missionId: number | null;
  steps: { text: string; highlight?: string; folded?: boolean }[];
  current: number;
  state: 'active' | 'done' | 'skipped';
}

/** 教程链（《成长、探索与 PvE 设计》6.2，22 步） */
/** 第 10 步根据角色当前的舰船和保单定位下一步，兼容已领取的旧存档。 */
export type TutorialInsurance =
  | { state: 'insured' }
  | { state: 'missing' }
  | { state: 'packaged'; stationId: number; itemId: number }
  | { state: 'assembled'; stationId: number; shipId: number };

export interface TutorialView {
  /** 当前步骤 1～22；毕业后为 total + 1 */
  step: number;
  total: number;
  title: string;
  text: string;
  done: boolean;
  insurance?: TutorialInsurance;
}

/** 私人战斗任务的租赁舰队派遣或召回。 */
export type MissionFleetRequest = { kind: 'deploy' | 'recall'; missionId: number; fleetId: number };

export interface MissionFleetView {
  missionIds: number[];
  eligible: PveLeasedFleet[];
  deployed: { id: number; name: string; missionId: number; recalling: boolean }[];
}

/** MissionsQuery 的回应：我的任务 + 追踪器数据 */
export interface MissionsView {
  missions: MissionView[];
  fleetSupport?: MissionFleetView;
  daily: DailyView | null;
  weekly: WeeklyView | null;
  guide: GuideCardView | null;
  tutorial: TutorialView | null;
  /** 同时进行的代理人任务数 / 上限（5） */
  agentActive: number;
  agentMax: number;
}

/** AgentsQuery：停靠空间站里的代理人（不传 stationId = 当前停靠站） */
export interface AgentsQueryPayload {
  stationId?: number;
}
export interface AgentsView {
  stationId: number;
  agents: AgentView[];
}
/** MissionAccept / MissionDecline：对代理人给出的任务（或每日委托、故事线的下一个任务）接受或拒绝 */
export type MissionAcceptPayload =
  | { missionId: number }
  | { dailyIndex: number }
  | { storyChapter: number }
  | { learningExercise: LearningExercise };
export interface MissionDeclinePayload {
  missionId: number;
}
/** MissionAbandon：放弃进行中的任务（按失败处理） */
export interface MissionAbandonPayload {
  missionId: number;
}
/** MissionDeliver：在指定空间站交付（采集交付、交付制造品；运输类放进站内机库即自动完成，也可手动点） */
export interface MissionDeliverPayload {
  missionId: number;
}
/** MissionTrack：在追踪器里显示 / 隐藏 */
export interface MissionTrackPayload {
  missionId: number;
  tracked: boolean;
}
/** MissionDeploy：在太空右键货舱里的套件“部署”（模板 10） */
export interface MissionDeployPayload {
  missionId: number;
  itemId: number;
}
/** GuideAction：指引卡 下一步 / 跳过 / 重看（帮助里重看传 template） */
export interface GuideActionPayload {
  template: MissionTemplateKey;
  action: 'next' | 'skip' | 'replay';
}
/** StorylineQuery：故事线进度（不传 faction = 当前效忠势力） */
export interface StorylineQueryPayload {
  faction?: FactionKey;
}
export interface StoryChapterView {
  chapter: number;
  title: string;
  /** 解锁爵位级（公民 1、勋士 2、男爵 3、子爵 4、伯爵 5） */
  unlockRank: number;
  status: 'locked' | 'available' | 'active' | 'done' | 'later';
  /** 当前任务序号（从 1 起）和总数 */
  index: number;
  total: number;
  branchChoice: string | null;
  titleReward: string;
  earnedTitle?: string;
  agent?: string;
  bonusItems?: { typeKey: string; quantity: number }[];
  current?: { goal: string; line: string };
  retryable?: boolean;
  branch?: { taskIndex: number; options: { key: string; text: string; title?: string; standing: number }[] };
  choices?: { taskIndex: number; key: string; text: string; standing: number }[];
}
export interface StorylineView {
  faction: FactionKey;
  chapters: StoryChapterView[];
  standings?: { key: string; name: string; value: number }[];
}
export interface StoryBranchPayload {
  faction: FactionKey;
  chapter: number;
  /** 当前选择对应的剧本步骤，从 1 起。 */
  taskIndex?: number;
  choice: string;
}

/** TutorialEvent：教程里服务器看不到的界面动作（例如 'openSkills'、'openAssets'、'fitSimulator'），事件名由任务 14 定 */
export interface TutorialEventPayload {
  event: string;
}

/** MissionUpdate 推送（任务进度、追踪器、指引卡变化；只带变化的部分） */
export interface MissionUpdatePayload {
  missions?: MissionView[];
  /** 已结束、从列表移除的任务 */
  removed?: number[];
  daily?: DailyView;
  weekly?: WeeklyView;
  guide?: GuideCardView | null;
  tutorial?: TutorialView | null;
  /** 刚结束的任务（客户端弹结算卡） */
  ended?: { missionId: number; title: string; result: 'completed' | 'failed' | 'abandoned' | 'expired'; rewards: MissionRewards | null }[];
}

// —— 任务配置的共用常量（M4 任务 3 定义，构建工具与服务器共用）——

/** 任务文本（步骤、任务名、开场白、briefing）里允许的占位 */
export const MISSION_PLACEHOLDERS = ['target', 'system', 'station', 'jumps', 'waves', 'count', 'item', 'quantity', 'time', 'agent'] as const;
/** NPC 模板消息里允许的占位（《故事线任务脚本》第 5 章用中文占位） */
export const MESSAGE_PLACEHOLDERS = ['势力名', '编号', '星球名', '玩家名', '星系名', '据点名'] as const;
/** 任务失败条件键 */
export const FAIL_RULES = ['timeout', 'targetEscaped', 'convoyLost', 'beaconLost', 'leftArea', 'cargoLost', 'kitLost', 'containerDestroyed'] as const;
/** 故事线任务的地点类型（生成时按玩家势力的星图挑具体星系，任务 12） */
export const STORY_LOCATIONS = [
  'newbie',
  'newbieAdjacent',
  'core',
  'coreEdge',
  'capital',
  'fief',
  'borderFief',
  'borderGate',
  'borderOutpost',
  'nearWild',
  'deepWild',
  'wanxiang',
  'wanxiangNear',
] as const;
/** 任务中可选的原住威胁势力。 */
export const ENEMY_GROUPS = ['unflagged', 'swarm', 'keeper'] as const;
/** NPC 模板消息的频道 */
export const MESSAGE_CHANNELS = ['local', 'faction', 'private'] as const;
/** 爵位级 n 解锁故事线第 n 章（公民 1 … 伯爵 5，5.1） */
export const STORY_CHAPTER_RANK = [0, 1, 2, 3, 4, 5] as const;
