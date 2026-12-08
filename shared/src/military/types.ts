import type { TurretRules } from '../structure/types';

/**
 * M3 舰队与指挥的共享类型（《舰队指挥与战略层设计》第 3～8 章，《舰船装配与战斗设计》5.12、第 7 章，
 * 《数据与协议规格》1.5、2.3、2.4）。消息负载两端共用，字段只追加不改名。
 */

/** 交战态度（《舰船装配与战斗设计》6.4） */
export type Stance = 'aggressive' | 'balanced' | 'cautious';
/** 优先目标（《舰队指挥与战略层设计》第 4 章“战术风格”） */
export type TargetPriority = 'large' | 'small' | 'logistics';
/** 阵型（《舰队指挥与战略层设计》5.2） */
export type Formation = 'line' | 'wedge' | 'sphere' | 'spread';
/** 舰队战术技能（《舰船装配与战斗设计》5.12，按此顺序解锁） */
export type TacticSkill = 'volley' | 'shieldPool' | 'ewSuppress' | 'emergencyWarp';
export const TACTIC_SKILL_ORDER: readonly TacticSkill[] = ['volley', 'shieldPool', 'ewSuppress', 'emergencyWarp'];

/** 战略指令（《舰队指挥与战略层设计》第 4 章；siege 在 M6，M3 返回“后续版本”） */
export type StrategicOrderKind = 'move' | 'attack' | 'siege' | 'garrison' | 'patrol' | 'escort' | 'follow' | 'retreat' | 'scout';
/** 寻路偏好 */
export type RoutePreference = 'fastest' | 'safest';
/** 舰队状态（《数据与协议规格》1.5 fleet.status，M3 增加 docked） */
export type FleetStatus = 'docked' | 'garrison' | 'marching' | 'combat' | 'retreating';

/** 战术风格（每支舰队单独设置） */
export interface FleetTactics {
  stance: Stance;
  /** 损失达到这个比例（0～1）时自动撤退；1 = 死战不退 */
  retreatAt: number;
  priority: TargetPriority;
  formation: Formation;
}

export const DEFAULT_TACTICS: FleetTactics = { stance: 'balanced', retreatAt: 0.4, priority: 'large', formation: 'line' };

/** 一条战略指令（Shift 连续下令时排成队列） */
export interface StrategicOrder {
  kind: StrategicOrderKind;
  /** 目标星系（move / attack / garrison / retreat / scout） */
  systemId?: number;
  /** 巡逻经过的星系（patrol） */
  systemIds?: number[];
  /** 目标舰队（attack）或被跟随、护航的对象角色（follow / escort） */
  targetFleetId?: number;
  targetCharId?: number;
  /** 驻守的 NPC 空间站（garrison，可选） */
  stationId?: number;
  route?: RoutePreference;
  /** 协同到达：约定到达时间（UTC 毫秒），先到的在前一星系等待 */
  arriveAt?: number;
}

/** 中队（同一型号，《舰队指挥与战略层设计》3.1） */
export interface SquadronInfo {
  id: number;
  typeKey: string;
  count: number;
  crewGrade: 'recruit' | 'regular' | 'veteran' | 'elite';
  /** 中队总血量占满血的比例 0～1 */
  hp: number;
}

/** NPC 指挥官（《舰船装配与战斗设计》5.12） */
export interface CommanderInfo {
  id: number;
  name: string;
  level: number;
  xp: number;
  attack: number;
  defense: number;
  mobility: number;
  logistics: number;
  traits: string[];
  /** 在役 / 休整 / 待招募（招募池里） */
  status: 'active' | 'idle' | 'pool';
  fleetId: number | null;
  /** 日薪（游戏币） */
  dailyWage: number;
}

/** 舰队（《数据与协议规格》1.5 fleet） */
export interface FleetInfo {
  id: number;
  ownerId: number;
  name: string;
  systemId: number;
  stationId: number | null;
  status: FleetStatus;
  commanderId: number | null;
  squadrons: SquadronInfo[];
  orders: StrategicOrder[];
  tactics: FleetTactics;
  /** 行军中：下一跳星系和到达时间 */
  nextSystemId: number | null;
  nextArriveAt: number | null;
  /** 补给与士气（M3 恒为 1 / normal，M5、M6 接入） */
  supply: number;
  morale: 'normal' | 'low' | 'broken';
  autoReplenish: boolean;
  ownerOnly: boolean;
  /** 每日租金合计（游戏币） */
  dailyRent: number;
}

/** 编制模板（一键招募补齐） */
export interface FleetTemplate {
  id: number;
  name: string;
  squadrons: { typeKey: string; count: number }[];
}

/** NPC 军队窗口一次查询的结果 */
export interface MilitaryOverview {
  fleets: FleetInfo[];
  commanders: CommanderInfo[];
  templates: FleetTemplate[];
  /** 规模上限（M3 拍板 1：60 艘、兵力点 200） */
  limits: { ships: number; strength: number };
  used: { ships: number; strength: number };
  /** 所有舰船日租 + 指挥官日薪 */
  dailyCost: number;
  /** 停靠空间站的待招募指挥官（不在有船坞的空间站时为空） */
  pool: CommanderInfo[];
}

/** 船坞可雇佣的舰型和价格 */
export interface HireOffer {
  typeKey: string;
  dailyRent: number;
  strength: number;
}

/** 战略地图上一支舰队的可见状态（StrategicUpdate 推送） */
export interface StrategicFleetView {
  fleetId: number;
  ownerId: number;
  /** 关系：自己 / 友方（授权、盟友）/ 敌对 / 中立 */
  relation: 'own' | 'friendly' | 'hostile' | 'neutral';
  systemId: number;
  nextSystemId: number | null;
  nextArriveAt: number | null;
  /** 行军中每跳用时（毫秒），画在两星系之间用 */
  hopMs: number | null;
  status: FleetStatus;
  ships: number;
  strength: number;
  /** 视野外显示的最后已知时间（UTC 毫秒）；在视野内为 null */
  lastSeenAt: number | null;
  /** 只在监听站视野里看到：ships、strength 是 ±20% 的估计值（M5） */
  estimated?: boolean;
}

export interface StrategicUpdatePayload {
  fleets: StrategicFleetView[];
  /** 正在交战的星系 */
  battles: { battleId: number; systemId: number; mode: BattleMode }[];
}

/** 战斗方式（《舰船装配与战斗设计》7.1） */
export type BattleMode = 'numeric' | 'realtime' | 'mixed';

/** 战报（《舰船装配与战斗设计》7.5） */
export interface BattleSideReport {
  label: string;
  ownerIds: number[];
  fleetIds: number[];
  startShips: number;
  endShips: number;
  startStrength: number;
  endStrength: number;
  losses: { typeKey: string; count: number }[];
  commanderXp: { commanderId: number; xp: number }[];
}

export interface BattleReport {
  id: number;
  battleId: number;
  systemId: number;
  mode: BattleMode;
  startedAt: number;
  endedAt: number;
  winner: 'a' | 'b' | 'draw';
  sides: [BattleSideReport, BattleSideReport];
  events: { at: number; text: string }[];
  bounty: number;
  /** 回放帧：每 5 秒一帧，各中队的位置（米，战场平面）和血量比例 */
  replay: { t: number; squads: { side: 'a' | 'b'; typeKey: string; x: number; y: number; hp: number; count: number }[] }[];
}

export interface BattleReportSummary {
  id: number;
  systemId: number;
  endedAt: number;
  mode: BattleMode;
  winner: 'a' | 'b' | 'draw';
  /** 从查询者视角：win / loss / draw */
  outcome: 'win' | 'loss' | 'draw';
  ourLossShips: number;
  theirLossShips: number;
}

/** 战斗进行中推送（BattleUpdate） */
export interface BattleUpdatePayload {
  battleId: number;
  systemId: number;
  mode: BattleMode;
  round: number;
  sides: { label: string; ships: number; strength: number }[];
}

/** 防御预案（M3 拍板 4：挂在驻守点；《舰队指挥与战略层设计》7.1） */
export interface DefensePlan {
  id: number;
  ownerId: number;
  systemId: number;
  stationId: number | null;
  garrisonFleetIds: number[];
  /** 受到攻击时从哪些舰队调兵增援 */
  reinforceFleetIds: number[];
  /** 打不过时：死守 / 保存兵力撤退 */
  retreat: 'holdOut' | 'preserve';
  /** 优先保护目标（M3：舰队编号；M5 起可以是星球、建筑） */
  protectFleetIds: number[];
  /** 挂在本军团封地星球上（M5 工程决定 14；驻军总战力不超过该星球的驻守上限）；没挂为 null */
  planetId?: number | null;
}

/**
 * 授权的权限项（《宇宙结构与社交设计》11.3 的子集：补员生产随船坞在 M6 加入）。
 * vision 共享视野；viewPlans 查看预案；editPlans 编辑预案；defense 防御指令（驻守、巡逻、撤退、移动）；attack 进攻指令；realtime 实时指挥；
 * structure 建筑操作（M5：替授权人设置其军团建筑的炮台交战规则；开关行星护盾随 M6）。
 */
export type DelegationPermission = 'vision' | 'viewPlans' | 'editPlans' | 'defense' | 'attack' | 'realtime' | 'structure';
/** 预设模板（11.3）：观察员、守备官（默认推荐）、全权指挥 */
export type DelegationPreset = 'observer' | 'guard' | 'full';
export const DELEGATION_PRESETS: Record<DelegationPreset, DelegationPermission[]> = {
  observer: ['vision', 'viewPlans'],
  guard: ['vision', 'viewPlans', 'editPlans', 'defense', 'realtime', 'structure'],
  full: ['vision', 'viewPlans', 'editPlans', 'defense', 'realtime', 'attack', 'structure'],
};
/** 截止时间可选：8 小时、24 小时、7 天，或直到撤销（null） */
export const DELEGATION_DURATIONS_MS = [8 * 3_600_000, 24 * 3_600_000, 7 * 86_400_000] as const;

export interface Delegation {
  id: number;
  grantorId: number;
  grantorName: string;
  granteeId: number;
  granteeName: string;
  /** 空 = 授权人的全部舰队 */
  fleetIds: number[];
  preset: DelegationPreset;
  permissions: DelegationPermission[];
  /** 仅在授权人离线时生效 */
  onlyOffline: boolean;
  expiresAt: number | null;
}

// —— 消息负载（M3 任务 3） ——

/** FleetRecruit：在停靠的 NPC 空间站船坞雇佣舰船。fleetId 为空时新建舰队（name 为舰队名）。 */
export interface FleetRecruitPayload {
  typeKey: string;
  count: number;
  fleetId?: number | null;
  name?: string;
}

/** FleetDismiss：解雇整支舰队，或某个中队里的若干艘（不退租金）。 */
export interface FleetDismissPayload {
  fleetId: number;
  squadronId?: number;
  count?: number;
}

/** FleetOrganize：编制操作（只能在同一星系、双方都不在行军或交战时进行）。 */
export type FleetOrganizePayload =
  | { op: 'rename'; fleetId: number; name: string }
  | { op: 'moveShips'; fromSquadronId: number; toFleetId: number; count: number }
  | { op: 'newFleet'; fromSquadronId: number; count: number; name: string };

export interface FleetTemplateSavePayload {
  name: string;
  squadrons: { typeKey: string; count: number }[];
  /** 传了就覆盖这份模板 */
  templateId?: number;
}

/** FleetTemplateApply：按模板把舰队补齐（缺多少雇多少，扣首日租金），并记住模板供自动补员用。 */
export interface FleetTemplateApplyPayload {
  fleetId: number;
  templateId: number;
}

/** FleetTactics：战术风格和自动补员开关。 */
export interface FleetTacticsPayload {
  fleetId: number;
  tactics?: Partial<FleetTactics>;
  autoReplenish?: boolean;
  /** 仅本人指挥：临时屏蔽所有授权（《宇宙结构与社交设计》11.5） */
  ownerOnly?: boolean;
}

// —— 消息负载（M3 任务 4） ——

/** CommanderHire：雇佣停靠空间站招募池里的指挥官（付首日日薪）。 */
export interface CommanderHirePayload {
  commanderId: number;
}

/** CommanderAssign：派到舰队（fleetId 为 null 时摘下）；dismiss 为真时解雇（不退日薪）。 */
export interface CommanderAssignPayload {
  commanderId: number;
  fleetId?: number | null;
  dismiss?: boolean;
}

// —— 消息负载（M3 任务 5） ——

/** StrategicOrderSet：给一支或多支舰队下战略指令；append 为真时排在队尾（Shift 连续下令）。 */
export interface StrategicOrderSetPayload {
  fleetIds: number[];
  order: StrategicOrder;
  append?: boolean;
}

/** StrategicOrderCancel：清空指令队列；行军中的舰队到达下一个星系后停下。 */
export interface StrategicOrderCancelPayload {
  fleetIds: number[];
}

/** RoutePreview：下令前预览路线和到达时间。 */
export interface RoutePreviewPayload {
  fleetId: number;
  order: StrategicOrder;
}

export interface RoutePreviewResult {
  path: number[];
  hops: number;
  hopMs: number;
  /** 预计到达时间（UTC 毫秒） */
  eta: number;
}

// —— 消息负载（M3 任务 8） ——

/** DefensePlanSave：保存预案（同一星系一份，覆盖）；ownerId 为被授权人替授权人编辑时填授权人。 */
export interface DefensePlanSavePayload {
  ownerId?: number;
  systemId: number;
  stationId?: number | null;
  garrisonFleetIds: number[];
  reinforceFleetIds: number[];
  retreat: 'holdOut' | 'preserve';
  protectFleetIds: number[];
  /** 挂到本军团封地星球（M5）：要该星球的直接持有军团的 fief.defense 权限，驻军总战力 ≤ 驻守上限；星球须在 systemId 星系 */
  planetId?: number | null;
}

/** DelegationStructureRules（396，M5）：被授权人凭“建筑操作”授权替授权人设置其军团建筑的炮台交战规则 */
export interface DelegationStructureRulesPayload {
  structureId: number;
  turretRules: Partial<TurretRules>;
}

export interface DefensePlanDeletePayload {
  planId: number;
}

/** DelegationGrant：按模板授权；fleetIds 为空 = 全部舰队；durationMs 取 DELEGATION_DURATIONS_MS 之一或 null（直到撤销）。 */
export interface DelegationGrantPayload {
  granteeName: string;
  preset: DelegationPreset;
  fleetIds?: number[];
  onlyOffline?: boolean;
  durationMs?: number | null;
}

/** DelegationRevoke：授权人撤销，或被授权人放弃。 */
export interface DelegationRevokePayload {
  delegationId: number;
}

export interface DelegationOverview {
  given: Delegation[];
  received: Delegation[];
  /** 离线期间别人用授权做的事（11.6，最近 50 条） */
  log: { at: number; granteeName: string; fleetId: number | null; action: string }[];
}
