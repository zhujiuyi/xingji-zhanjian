import type { Vec3 } from '../math/vec3';
import type { LayerHp } from '../formulas/combat';

/** 消息类型（帧头 uint16，《数据与协议规格》2.2～2.4）。数值一旦发布不再改动。 */
export enum MsgType {
  // 通用
  Ok = 1,
  Error = 2,
  Hello = 3,
  Welcome = 4,
  Ping = 5,
  Pong = 6,
  // 客户端 → 服务器：飞行
  MoveDirection = 100,
  Approach = 101,
  Orbit = 102,
  KeepRange = 103,
  Align = 104,
  WarpTo = 105,
  Stop = 106,
  SetSpeed = 107,
  Dock = 108,
  Undock = 109,
  JumpGate = 110,
  AutopilotToggle = 111,
  SetDestination = 112,
  // 战斗
  Lock = 120,
  Unlock = 121,
  SetActiveTarget = 122,
  ModuleActivate = 123,
  ModuleDeactivate = 124,
  // 指挥
  FleetQuickOrder = 140,
  CommandOrder = 141,
  SquadronStance = 142,
  /** 舰队战术技能（M3，《舰船装配与战斗设计》5.12） */
  TacticSkillUse = 143,
  /** 中队阵型（M3，《舰队指挥与战略层设计》5.2） */
  SquadronFormation = 144,
  // 资产（M1）
  InventoryQuery = 300,
  AssetsQuery = 301,
  ItemMove = 302,
  ItemSplit = 303,
  ItemStack = 304,
  ItemRepackage = 305,
  ShipAssemble = 306,
  ItemTrash = 307,
  // 装配（M1）
  FitModule = 310,
  UnfitModule = 311,
  SaveFitting = 312,
  DeleteFitting = 313,
  FittingsQuery = 314,
  ApplyFitting = 315,
  BoardShip = 316,
  RepairShip = 317,
  // 市场（M2，320～329）
  MarketQuery = 320,
  MarketMyOrders = 321,
  PlaceOrder = 322,
  ModifyOrder = 323,
  CancelOrder = 324,
  InstantTrade = 325,
  PriceHistoryQuery = 326,
  // 合同与悬赏（M2，330～339）
  ContractQuery = 330,
  ContractCreate = 331,
  ContractAccept = 332,
  ContractBid = 333,
  ContractComplete = 334,
  ContractCancel = 335,
  ContractFail = 336,
  BountyPlace = 337,
  BountyQuery = 338,
  // 工业（M2，340～349）
  IndustryQuery = 340,
  IndustryStart = 341,
  IndustryCancel = 342,
  RefineQuote = 343,
  RefineItems = 344,
  // 钱包与服务（M2，350～359）
  WalletQuery = 350,
  RepairQuote = 351,
  // 军队（M3，360～369）
  MilitaryQuery = 360,
  FleetRecruit = 361,
  FleetDismiss = 362,
  FleetOrganize = 363,
  FleetTemplateSave = 364,
  FleetTemplateApply = 365,
  CommanderHire = 366,
  CommanderAssign = 367,
  FleetTactics = 368,
  HireOffersQuery = 369,
  // 战略（M3，370～379）
  StrategicOrderSet = 370,
  StrategicOrderCancel = 371,
  StrategicQuery = 372,
  RoutePreview = 373,
  // 战报（M3，380～389）
  BattleReportList = 380,
  BattleReportGet = 381,
  // 防御预案与授权（M3，390～399）
  DefensePlanSave = 390,
  DefensePlanDelete = 391,
  DefensePlanQuery = 392,
  DelegationGrant = 393,
  DelegationRevoke = 394,
  DelegationQuery = 395,
  // 开发
  DevCommand = 190,
  // 服务器 → 客户端
  SystemEnter = 200,
  EntitySpawn = 201,
  EntityDespawn = 202,
  MotionUpdate = 203,
  CombatEvents = 204,
  ShipState = 205,
  Notify = 206,
  SquadronState = 207,
  /** 资产、钱包、装配方案、路线等数据变化，客户端按需重新拉取（《数据与协议规格》2.4） */
  DataChanged = 208,
  /** 路线和自动驾驶状态 */
  RouteState = 209,
  /** 小行星储量变化（M2，负载 AsteroidUpdatePayload） */
  AsteroidUpdate = 210,
  /** 战略地图上的舰队与交战（M3，负载 StrategicUpdatePayload） */
  StrategicUpdate = 220,
  /** 战斗进行中的双方兵力（M3，负载 BattleUpdatePayload） */
  BattleUpdate = 221,
}

/** 飞行状态（《操作与界面设计》1.7 中 M0 用到的部分）。 */
export type FlightState =
  | 'idle'
  | 'direction'
  | 'approach'
  | 'orbit'
  | 'keepRange'
  | 'align'
  | 'warpPrep'
  | 'warping'
  | 'gateApproach'
  | 'jumping'
  | 'dockApproach'
  | 'docking';

/** 当前移动指令（服务器下发给客户端用于推算）。 */
export type MoveCmd =
  | { kind: 'stop' }
  | { kind: 'direction'; dir: Vec3 }
  | { kind: 'approach'; target: number }
  | { kind: 'orbit'; target: number; radius: number }
  | { kind: 'keepRange'; target: number; range: number }
  | { kind: 'align'; target: number }
  | { kind: 'warp'; target: number; landing: number }
  | { kind: 'moveTo'; pos: Vec3 }
  | { kind: 'jump'; gate: number }
  | { kind: 'dock'; station: number };

export type EntityKind = 'ship' | 'celestial' | 'beacon' | 'wreck' | 'asteroid';
export type CelestialKind = 'star' | 'planet' | 'stargate' | 'asteroidBelt' | 'station';
/** 关系（决定颜色，《操作与界面设计》3.2）：自己、自己的 NPC、敌对、中立。 */
export type Standing = 'self' | 'own' | 'hostile' | 'neutral' | 'player';

export interface EntityMotion {
  id: number;
  pos: Vec3;
  vel: Vec3;
  cmd: MoveCmd;
  state: FlightState;
  /** 速度设定（0～1），推算时作为上限。 */
  speedFrac: number;
  /** 当前最大速度和运动时间常数（含推进器等修正），客户端推算用 */
  maxSpeed: number;
  tau: number;
  /** 跃迁中：起点、终点和开始时刻（服务器星系时间），客户端据此插值。 */
  warp?: { from: Vec3; to: Vec3; start: number; duration: number };
}

/** 进入同步范围时的完整快照。 */
export interface EntitySnapshot {
  id: number;
  kind: EntityKind;
  name: string;
  /** 舰船：shipType key；天体：天体类型；信标：site key。 */
  typeKey: string;
  celestial?: CelestialKind;
  /** 半径（m）：天体用于渲染和接近距离，舰船为长度的一半。 */
  radius: number;
  /** 贴图或模型名（素材文件名，不含扩展名）。 */
  visual: string;
  owner: number | null;
  standing: Standing;
  squadronId?: number;
  /** 天体的星图静态编号（星门、空间站、行星、小行星带） */
  staticId?: number;
  /** 星门的目标星系 */
  gateDest?: { systemId: number; name: string };
  motion: EntityMotion;
  hp?: LayerHp;
  hpMax?: LayerHp;
  /** 小行星：矿石物品 key 和剩余储量（单位，M2） */
  ore?: string;
  remaining?: number;
}

export interface ModuleState {
  key: string;
  slot: number;
  active: boolean;
  stopping: boolean;
  /** 本周期开始时刻和周期长度（星系时间 s） */
  cycleStart: number;
  cycleTime: number;
  targetId: number | null;
}

export interface LockState {
  targetId: number;
  /** 0～1，1 = 已锁定 */
  progress: number;
  doneAt: number;
}

/** 自己舰船的详细状态（每步推送）。 */
export interface ShipStatePayload {
  shipId: number;
  time: number;
  hp: LayerHp;
  hpMax: LayerHp;
  energy: number;
  energyMax: number;
  maxSpeed: number;
  speedFrac: number;
  modules: ModuleState[];
  locks: LockState[];
  activeTarget: number | null;
  wallet: number;
  maxLocks: number;
  /** 抵达或离站保护（M1 任务 9） */
  protection: { kind: 'arrival' | 'undock'; until: number } | null;
  /** 交战计时结束时间 */
  combatTimerUntil: number | null;
  autopilot: boolean;
  /** 舱位用量（m³，M2）：货舱；矿舱（没有矿舱的船为 null） */
  holds: { cargo: { used: number; cap: number }; ore: { used: number; cap: number } | null };
}

export type CombatEvent =
  | { kind: 'fire'; src: number; dst: number; weapon: string; hit: boolean; dmg: number }
  | { kind: 'missileVolley'; src: number; dst: number; count: number; arriveAt: number }
  | { kind: 'missileHit'; src: number; dst: number; dmg: number }
  | { kind: 'hp'; id: number; hp: LayerHp }
  | { kind: 'explode'; id: number }
  | { kind: 'bounty'; shipId: number; amount: number }
  | { kind: 'siteCleared'; siteId: number; bountyTotal: number };

export type SquadronOrder =
  | { kind: 'idle' }
  | { kind: 'moveTo'; pos: Vec3 }
  | { kind: 'attack'; targetId: number }
  | { kind: 'follow'; shipId: number }
  | { kind: 'retreat' };

export type Attitude = 'aggressive' | 'balanced' | 'cautious';

export interface SquadronInfo {
  id: number;
  name: string;
  owner: number | null;
  side: 'player' | 'unflagged' | 'rival';
  shipType: string;
  shipIds: number[];
  order: SquadronOrder;
  attitude: Attitude;
  /** 阵型（M3） */
  formation?: 'line' | 'wedge' | 'sphere' | 'spread';
}

/** 舰队战术技能的可用状态（M3）：readyAt 为星系时间（秒），到了才能再用。 */
export interface TacticSkillState {
  skill: 'volley' | 'shieldPool' | 'ewSuppress' | 'emergencyWarp';
  available: boolean;
  readyAt: number;
  /** 生效中的截止时间（星系时间），没有生效为 null */
  activeUntil: number | null;
}

export interface SquadronStatePayload {
  squadrons: SquadronInfo[];
  /** 本人能用的战术技能和冷却（M3） */
  skills?: TacticSkillState[];
  /** 星系时间（秒） */
  time?: number;
}

// —— 负载类型 ——

export interface HelloPayload {
  protocol: number;
  configVersion: string;
}
export interface WelcomePayload {
  characterId: number;
  characterName: string;
  /** 当前座舰（没有座舰时为 null） */
  shipId: number | null;
  systemId: number;
  /** 停靠中的空间站（在太空中为 null） */
  dockedStationId: number | null;
  time: number;
  tickInterval: number;
}
export interface ErrorPayload {
  code: string;
  params?: Record<string, unknown>;
}
export interface SystemEnterPayload {
  systemId: number;
  systemName: string;
  regionName: string;
  security: number;
  band: 'high' | 'low' | 'null';
  /** 停靠中的空间站（停靠时 entities 为空） */
  dockedStationId: number | null;
  /** 当前座舰（没有为 null） */
  shipId: number | null;
  wallet: number;
  skybox: string;
  time: number;
  entities: EntitySnapshot[];
}
export interface MotionUpdatePayload {
  time: number;
  motions: EntityMotion[];
}
export interface CombatEventsPayload {
  time: number;
  events: CombatEvent[];
}
export interface NotifyPayload {
  level: 'urgent' | 'important' | 'normal';
  text: string;
}

export interface FleetQuickOrderPayload {
  kind: 'focusMyTarget' | 'followMe' | 'retreat';
}
export interface CommandOrderPayload {
  squadronIds: number[];
  order: SquadronOrder;
}
export interface SquadronStancePayload {
  squadronIds: number[];
  attitude: Attitude;
}
export interface TacticSkillUsePayload {
  squadronIds: number[];
  skill: TacticSkillState['skill'];
}
export interface SquadronFormationPayload {
  squadronIds: number[];
  formation: NonNullable<SquadronInfo['formation']>;
}
export type DevCommandPayload =
  | { kind: 'spawnWingmen' }
  | { kind: 'spawnSite' }
  | { kind: 'spawnBattle'; perSide: number }
  | { kind: 'clearNpcs' };

export interface DataChangedPayload {
  kinds: import('../asset/types').DataKind[];
  locations?: import('../asset/types').LocationRef[];
  /** kinds 含 wallet 时附带最新余额（M2，停靠中没有 ShipState 也能刷新显示） */
  wallet?: number;
}

/** 小行星储量变化（M2，每步只发有变化的；采空另发 EntityDespawn）。 */
export interface AsteroidUpdatePayload {
  updates: { id: number; remaining: number }[];
}
