import type { Vec3 } from '../math/vec3';
import type { LayerHp } from '../formulas/combat';
import type { StructureEntityInfo } from '../structure/types';
import type { NpcGroup } from '../config/types';
import type { WreckEntityInfo } from '../wreck/types';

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
  StationCommand = 145,
  // 资产（M1）
  InventoryQuery = 300,
  AssetsQuery = 301,
  ItemMove = 302,
  ItemSplit = 303,
  ItemStack = 304,
  ItemRepackage = 305,
  ShipAssemble = 306,
  ItemTrash = 307,
  /** 军团仓库存取（M4 任务 7，负载 CorpHangarMovePayload，corp/types） */
  CorpHangarMove = 308,
  /** 查询本人已有库存和各站有效卖单，供物品获取面板使用。 */
  ItemSourcesQuery = 309,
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
  TechPurchase = 327,
  /** 星际跑商套利雷达（只读，M9c-2） */
  TradeRadarQuery = 328,
  /** 银河新闻简报（只读，M9c-3） */
  GalaxyNewsQuery = 329,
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
  /** 被授权人凭“建筑操作”授权设置炮台交战规则（M5 任务 13，负载 DelegationStructureRulesPayload，military/types） */
  DelegationStructureRules = 396,
  // 技能与训练点（M4，400～409；负载见 skills/types）
  SkillsQuery = 400,
  SkillInject = 401,
  SkillQueueEdit = 402,
  SkillQueuePause = 403,
  TrainingPointsApply = 404,
  TrainingPurchase = 405,
  SkillBookBuy = 406,
  TrainingLedgerQuery = 407,
  ImplantInstall = 408,
  // 效忠、贡献、爵位、商店、捐献（M4，410～419；负载见 faction/types）
  FactionQuery = 410,
  ContributionLedgerQuery = 411,
  FactionShopQuery = 412,
  FactionShopBuy = 413,
  FactionDonateQuote = 414,
  FactionDonate = 415,
  FactionJoin = 416,
  FactionLeave = 417,
  // 任务、代理人、指引、故事线、教程（M4，420～439；负载见 missions/types）
  MissionsQuery = 420,
  AgentsQuery = 421,
  MissionAccept = 422,
  MissionDecline = 423,
  MissionAbandon = 424,
  MissionDeliver = 425,
  MissionTrack = 426,
  MissionDeploy = 427,
  GuideAction = 428,
  StorylineQuery = 429,
  StoryBranch = 430,
  /** 教程里服务器看不到的界面动作（打开某窗口、用装配模拟器等），负载 { event: string } */
  TutorialEvent = 431,
  MissionFleet = 432,
  // 探索（M4，440～449；负载见 exploration/types）
  ScanSystem = 440,
  ScanDirectional = 441,
  ProbeLaunch = 442,
  ProbeMove = 443,
  ScanProbes = 444,
  ProbeRecall = 445,
  SignalsQuery = 446,
  MinigameStart = 447,
  MinigameStep = 448,
  MinigameQuit = 449,
  // 军团（M4，450～459；负载见 corp/types）
  CorpQuery = 450,
  CorpCreate = 451,
  CorpApply = 452,
  CorpRecruit = 453,
  CorpMemberAction = 454,
  CorpRoleEdit = 455,
  CorpWalletTransfer = 456,
  CorpPoolTransfer = 457,
  CorpSettings = 458,
  CorpDisband = 459,
  // 通讯录与声望标记（M4，460～469；负载见 social/types）
  ContactsQuery = 460,
  ContactEdit = 461,
  ContactBlock = 462,
  ContactSearch = 463,
  // 封地、竞拍、贡赋（M5，470～479；负载见 territory/types）
  TerritoryQuery = 470,
  PlanetInfoQuery = 471,
  TerritoryMapQuery = 472,
  AuctionQuery = 473,
  AuctionBid = 474,
  TributeQuery = 475,
  TributePay = 476,
  FiefReturn = 477,
  TerritorySettings = 478,
  // 星球开发与殖民地（M5，480～489；负载见 territory/types、colony/types）
  PlanetDevQuery = 480,
  PlanetDevelop = 481,
  ColonyQuery = 482,
  ColonyEdit = 483,
  ColonyScan = 484,
  ColonyTransfer = 485,
  OrbitalQuery = 486,
  OrbitalMove = 487,
  // 玩家建筑（M5，490～499；负载见 structure/types）
  StructureQuery = 490,
  StructureSlotsQuery = 491,
  StructureDeploy = 492,
  StructureManage = 493,
  StructureFuel = 494,
  StructureUnanchor = 495,
  StructureTransfer = 496,
  StructureMiningTake = 497,
  // 征召（M5 预留的 479，M6 任务 19；负载见 war/types）
  ConscriptionRespond = 479,
  // 玩家势力（M6，500～509；负载见 nation/types）
  NationQuery = 500,
  NationFoundPreview = 501,
  /** 沿用规格名（《数据与协议规格》2.3）：分封、收回、任命职务、设定贡赋、改爵位名、禅让、解散 */
  PlayerFactionAction = 502,
  NationMembership = 503,
  NationTreasury = 504,
  NationWarehouse = 505,
  ForceQuotaApply = 506,
  FleetLoan = 507,
  // 外交与战争（M6，510～519；负载见 war/types）
  DiplomacyQuery = 510,
  /** 沿用规格名（《数据与协议规格》2.3）：宣战、和谈、结盟、附庸 */
  DiplomacyAction = 511,
  WarQuery = 512,
  AmnestyRespond = 513,
  CorpWarAction = 514,
  // 攻占、补给、指挥官、征召（M6，520～529；负载见 siege/types、military/types、war/types）
  SiegeQuery = 520,
  CaptureDeviceDeploy = 521,
  SupplySettings = 522,
  CaptiveAction = 523,
  ShipyardRecruit = 524,
  ConscriptionQuery = 525,
  /** 开关行星护盾（M6 任务 11，负载 PlanetShieldTogglePayload，military/types；本人或凭“建筑操作”授权） */
  PlanetShieldToggle = 526,
  // 势力任务板与 NPC 经济（M6，530～539；负载见 war/types、npcEconomy/types）
  TaskBoardQuery = 530,
  TaskBoardJoin = 531,
  PriceIndexQuery = 532,
  ProcurementQuery = 533,
  /** 交付物资（2026-12-09 补）：NPC 采购合同（交到合同空间站，按份付 F03）或玩家势力“物资交付”任务板条目（交进势力仓库）；负载 TaskBoardDeliverRequest，war/types */
  TaskBoardDeliver = 534,
  // 通知（M6，540～549；负载见 notify/types）
  NotificationQuery = 540,
  NotificationMark = 541,
  // 542～545 已停用（原 NotificationSettings、PushSubscribe、PushUnsubscribe、NotificationTest；2026-12-09 去掉邮件和浏览器推送），不要复用
  OfflineSummaryQuery = 546,
  // 星图数据层（550～559；负载见 world/mapStats）
  /** 各星系在线玩家数、近 1 小时击毁数（星图“在线玩家”“近 1 小时击毁”数据层） */
  MapStatsQuery = 550,
  // 威胁（M7，560～569；负载见 pve/types）
  ThreatQuery = 560,
  ThreatLootClaim = 561,
  // 异常空间（M7，570～579；负载见 pve/types）
  AnomalyQuery = 570,
  ExplorationIntelQuery = 571,
  AnomalyFleet = 572,
  // 世界事件（M7，580～589；负载见 pve/types）
  WorldEventQuery = 580,
  RiftQuery = 581,
  RiftTraverse = 582,
  WorldEventUpdate = 583,
  // 团队空间（M7，590～599；负载见 pve/raidTypes）
  RaidQuery = 590,
  RaidOpen = 591,
  RaidJoin = 592,
  RaidTraverse = 593,
  RaidClaim = 594,
  RaidUpdate = 595,
  // 残骸与打捞（M7b，600～609；负载见 wreck/types）
  WreckQuery = 600,
  WreckTake = 601,
  // 舰体保险（M7b，610～619；负载见 insurance/types）
  InsuranceQuery = 610,
  InsuranceBuy = 611,
  // 克隆（M7b，620～629；负载见 clones/types）
  CloneQuery = 620,
  CloneBaseSet = 621,
  JumpCloneInstall = 622,
  JumpCloneSwitch = 623,
  // 资源与反应（M7b，650～659；负载见 resource/reactions）
  ReactionQuery = 650,
  ReactionQuote = 651,
  ReactionStart = 652,
  ReactionCancel = 653,
  ResourceReserve = 654,
  // 治安与执法（M7b，660～669；负载见 security/types）
  SecurityQuery = 660,
  SecuritySafetySet = 661,
  SecurityUpdate = 662,
  // 旗舰航行与跳跃建筑（M7c，670～679；负载见 capital/types）
  JumpQuery = 670,
  JumpBeaconDeploy = 671,
  JumpDrive = 672,
  JumpBridgeCross = 673,
  JumpStructureSettings = 674,
  JumpBridgePair = 675,
  JumpBridgeFuel = 676,
  // 舰载战斗单位和路线能力（M7c，680～689；负载见 combatSystems/types）
  CraftQuery = 680,
  CraftOrder = 681,
  RouteAbility = 682,
  // NPC 势力议会与派系（M7c）
  GovernanceQuery = 690,
  CouncilVote = 691,
  FactionJoinSide = 692,
  FactionPoliticalTask = 693,
  FactionPoliticalBuy = 694,
  // 游戏内聊天与邮件（M7c，负载见 social/chat、social/mail）
  ChatSend = 700,
  ChatJoin = 701,
  ChatLeave = 702,
  ChatQuery = 703,
  ChatReport = 704,
  ChatMessage = 705,
  ChatRosterChanged = 706,
  MailSend = 710,
  MailMark = 711,
  MailQuery = 712,
  MailRead = 713,
  MailArrived = 714,
  // 军团联盟与玩家势力贸易协定（M7c，720～739；负载见 alliance/types）
  AllianceQuery = 720,
  AllianceAction = 721,
  TradeAgreementQuery = 722,
  TradeAgreementAction = 723,
  AllianceWarAction = 724,
  // 外观、竞技场与档案（M7c，740～759）
  AppearanceQuery = 740,
  SkinBuy = 741,
  SkinRedeem = 742,
  SkinApply = 743,
  PortraitChange = 744,
  ArenaQuery = 745,
  ArenaQueue = 746,
  ArenaUpdate = 747,
  ArenaReplay = 748,
  ProfileQuery = 749,
  ProfileSettings = 750,
  LeaderboardQuery = 751,
  // 设置（760～769）：键位按账号保存（《操作与界面设计》第 9 章，input/keybinds）
  /** 请求体为空；回应 KeybindsView */
  KeybindsQuery = 760,
  /** 请求 { overrides: KeybindOverrides }（整组替换，只含与默认不同的项）；回应 KeybindsView */
  SaveKeybinds = 761,
  /** 模块超载，请求 { slot, enabled }，从下一个周期起生效。 */
  ModuleOverload = 770,
  /** 用货舱内的维修膏修复装配模块，请求 { slot }。 */
  ModuleHeatRepair = 771,
  /** 无畏舰展开或收起炮击姿态，请求 { enabled }。 */
  SiegeStance = 772,
  /** 切换太空中的已装模块在线状态，请求 { slot, online }。 */
  ModuleOnline = 773,
  /** 设置舰队船坞自动补员模板，请求 { fleetId, templateId: number | null }。 */
  ShipyardAutoReplenish = 774,
  FleetGroupQuery = 800,
  FleetGroupInvite = 801,
  FleetGroupAction = 802,
  FleetGroupUpdate = 803,
  BoosterQuery = 804,
  BoosterUse = 805,
  InterfaceQuery = 830,
  SaveInterface = 831,
  OverviewDetails = 832,
  MarketFeeQuery = 833,
  PublicDataSettings = 834,
  PublicDataAction = 835,
  ServerNotice = 836,
  InterfaceContext = 837,
  RackCommand = 838,
  SelfDestruct = 839,
  FleetGroupsQuery = 840,
  FleetGroupEdit = 841,

  BookmarkQuery = 780,
  BookmarkSave = 781,
  BookmarkDelete = 782,
  BookmarkNavigate = 783,

  NpcFreightQuery = 790,
  NpcFreightQuote = 791,
  NpcFreightStart = 792,
  LearningQuery = 793,
  LearningAction = 794,
  RookieTravelPrompt = 795,
  SignalShare = 796,
  SystemDiscoveriesQuery = 797,
  EmploymentCreate = 798,

  CorpBoardQuery = 810,
  CorpBoardAction = 811,
  CommunicationGroupsQuery = 812,
  CommunicationGroupAction = 813,
  FittingShare = 814,
  FittingShareQuery = 815,
  GatePassagesQuery = 816,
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
  StationCommandState = 211,
  /** 战略地图上的舰队与交战（M3，负载 StrategicUpdatePayload） */
  StrategicUpdate = 220,
  /** 战斗进行中的双方兵力（M3，负载 BattleUpdatePayload） */
  BattleUpdate = 221,
  /** 任务进度、追踪器、指引卡、每日 / 每周变化（M4，负载 MissionUpdatePayload，missions/types） */
  MissionUpdate = 230,
  /** 信号、探针扫描结果、探针变化（M4，负载 SignalUpdatePayload，exploration/types） */
  SignalUpdate = 231,
  /** 技能训练完成、队首变化、训练点账户变化（M4，负载 SkillUpdatePayload，skills/types） */
  SkillUpdate = 232,
  /** 封地、拍品、贡赋账单、星球开发、领地设置变化（M5，负载 TerritoryUpdatePayload，territory/types） */
  TerritoryUpdate = 240,
  /** 本军团建筑的状态、燃料、血量、设置变化（M5，负载 StructureUpdatePayload，structure/types） */
  StructureUpdate = 241,
  /** 殖民地产出结算、设施变化、转运到达（M5，负载 ColonyUpdatePayload，colony/types） */
  ColonyUpdate = 242,
  /** 玩家势力的组织、金库、仓库、分封、配额、借用、核心、状态变化（M6，负载 NationUpdatePayload，nation/types） */
  NationUpdate = 250,
  /** 外交关系、战争分数与厌战度、和约、讨伐预警、征召令、任务板变化（M6，负载 WarUpdatePayload，war/types） */
  WarUpdate = 251,
  /** 行星护盾、炮台、攻占进度、占领装置、控制者变化（M6，负载 SiegeUpdatePayload，siege/types） */
  SiegeUpdate = 252,
  /** 通知中心未读数和列表变化（M6，负载 NotificationUpdatePayload，notify/types；横幅仍用 Notify 206） */
  NotificationUpdate = 253,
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
type NavigationTarget = { target: number } | { bookmark: { id: number; pos: Vec3; radius: number } };

export type MoveCmd =
  | { kind: 'stop' }
  | { kind: 'direction'; dir: Vec3 }
  | { kind: 'approach'; target: number }
  | { kind: 'orbit'; target: number; radius: number }
  | { kind: 'keepRange'; target: number; range: number }
  | ({ kind: 'align' } & NavigationTarget)
  | ({ kind: 'warp'; landing: number } & NavigationTarget)
  | { kind: 'moveTo'; pos: Vec3 }
  | { kind: 'jump'; gate: number }
  | { kind: 'dock'; station: number };

/** M5 追加 structure（玩家建筑，structure/types）。 */
export type EntityKind = 'ship' | 'celestial' | 'beacon' | 'wreck' | 'asteroid' | 'structure';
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
  piloted?: boolean;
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
  /** 玩家建筑（kind = structure，M5）：类型、状态、业主军团 */
  structure?: StructureEntityInfo;
  wreck?: WreckEntityInfo;
}

export interface ModuleState {
  range?:{optimal:number;maximum:number};
  key: string;
  slot: number;
  active: boolean;
  online?: boolean;
  stopping: boolean;
  /** 本周期开始时刻和周期长度（星系时间 s） */
  cycleStart: number;
  cycleTime: number;
  targetId: number | null;
  overloadRequested?: boolean;
  overloaded?: boolean;
  heatDamage?: number;
  heatRepairAt?: number | null;
  superReadyAt?: number;
}

export interface LockState {
  targetId: number;
  /** 0～1，1 = 已锁定 */
  progress: number;
  doneAt: number;
}

/** 自己舰船的详细状态（每步推送）。 */
export interface ShipStatePayload {
  selfDestructAt?:number;
  lockRange?:number;
  shipId: number;
  time: number;
  hp: LayerHp;
  hpMax: LayerHp;
  energy: number;
  energyMax: number;
  maxSpeed: number;
  speedFrac: number;
  modules: ModuleState[];
  rackHeat?: { weapon: number; active: number };
  offlineSlots?: import('../formulas/fitting').SlotRef[];
  locks: LockState[];
  activeTarget: number | null;
  /** 当前星系内正在锁定或已锁定我方座舰的舰船数量（M9a 告警用） */
  lockedByCount?: number;
  wallet: number;
  maxLocks: number;
  /** 抵达或离站保护（M1 任务 9） */
  protection: { kind: 'arrival' | 'undock' | 'ejection'; until: number } | null;
  /** 交战计时结束时间 */
  combatTimerUntil: number | null;
  autopilot: boolean;
  tactical?: import('../combatSystems/types').TacticalShipState;
  securityMarks?: Record<number, import('../security/types').SecurityMark>;
  /** 舱位用量（m³）。只有装有对应专用舱的舰船才有容量。 */
  holds: {
    cargo: { used: number; cap: number };
    ore: { used: number; cap: number } | null;
    ice?: { used: number; cap: number } | null;
    gas?: { used: number; cap: number } | null;
    fuel?: { used: number; cap: number } | null;
    deploy?: { used: number; cap: number } | null;
  };
}

export type CombatEvent =
  | { kind: 'fire'; src: number; dst: number; weapon: string; hit: boolean; dmg: number }
  | { kind: 'missileVolley'; src: number; dst: number; count: number; arriveAt: number }
  | { kind: 'missileHit'; src: number; dst: number; dmg: number }
  | { kind: 'hp'; id: number; hp: LayerHp }
  | { kind: 'explode'; id: number }
  | { kind: 'bounty'; shipId: number; amount: number; charId?: number; victimId?: number }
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
  canCommand?: boolean;
  side: 'player' | 'rival' | NpcGroup;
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
  /** 同一页面跨重连保持不变；与指令序号一起识别断线后重发的同一条指令 */
  clientId?: string;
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
  rift?: boolean;
  raid?: boolean;
  systemName: string;
  regionName: string;
  security: number;
  band: 'high' | 'low' | 'null';
  /** 停靠中的空间站（停靠时 entities 为空） */
  dockedStationId: number | null;
  forwardDockName?: string;
  stationCommandAvailable?: boolean;
  /** 当前座舰（没有为 null） */
  shipId: number | null;
  wallet: number;
  skybox: string;
  /** 本星系的模拟时间（降速过的星系会慢于宇宙时钟） */
  time: number;
  /** 本星系当前的降速系数（模拟时间流速，0～1）；缺省 = 1，没有降速 */
  dilation?: number;
  entities: EntitySnapshot[];
}
export interface StationCommandStatePayload {
  stationId: number;
  available: boolean;
  active: boolean;
  /** 已部署的第一个可指挥中队提供初始镜头位置。 */
  anchor?: Vec3;
  reason?: 'noFleet' | 'facilityUnavailable';
}
export interface MotionUpdatePayload {
  time: number;
  motions: EntityMotion[];
  /**
   * 战斗降速（《技术方案》3.5）：本星系的模拟时间流速（0～1），算不过来时整个星系按比例放慢。
   * 缺省 = 1（没有降速）；客户端据此放慢本地推算，并在界面上提示「星系降速」。
   */
  dilation?: number;
}
export interface CombatEventsPayload {
  time: number;
  events: CombatEvent[];
}
export interface NotifyPayload {
  level: 'urgent' | 'important' | 'normal';
  text: string;
  /** M6 追加（通知服务发出的横幅 / 卡片才有）：事件类型（notify/types NotifyEventType） */
  type?: string;
  /** M6 追加：“前往”跳转目标（notify/types NotifyGoto，如 `system:30000001`） */
  goto?: string;
  /** M6 追加：对应的站内通知编号（点开后标为已读） */
  id?: number;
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
