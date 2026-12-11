import type { DamageVector, MissileSpec, Modifier, ModuleType, NpcGroup, ShipType, TurretSpec } from '@xj/shared/config/types';
import type { ThreatState } from './threats';
import type { StructureState, TurretRules } from '@xj/shared/structure/types';
import type { FittedShip } from '@xj/shared/formulas/fitting';
import type { LayerHp } from '@xj/shared/formulas/combat';
import type { Vec3 } from '@xj/shared/math/vec3';
import type { WreckEntityInfo } from '@xj/shared/wreck/types';
import { cloaked } from './cloak';
import type {
  CelestialKind,
  EntityKind,
  FlightState,
  MoveCmd,
} from '@xj/shared/protocol/messages';

/** 阵营：玩家一方（玩家和玩家的 NPC）与无旗者互为敌对。M0 只有这两方。 */
/** 阵营：player = 玩家和玩家的 NPC 舰队；unflagged = 无旗者；rival = 实时舰队战里防守方的玩家 NPC 舰队（M3 工程决定 22） */
export type Side = 'player' | 'rival' | NpcGroup;

export interface BaseEntity {
  id: number;
  kind: EntityKind;
  name: string;
  typeKey: string;
  radius: number;
  visual: string;
  pos: Vec3;
  vel: Vec3;
  /** 只对这个角色可见（任务地点信标，M4 任务 12）；null / 不填 = 所有人可见 */
  privateTo?: number;
  /** 扫描定位后可见的角色。 */
  revealedTo?: ReadonlySet<number>;
}

export interface CelestialEntity extends BaseEntity {
  kind: 'celestial';
  celestial: CelestialKind;
  /** 星图静态编号（恒星为 null） */
  staticId: number | null;
  gateDest?: { systemId: number; gateId: number; systemName: string };
  stationType?: string;
  exitDir?: Vec3;
  dockAccess?: (ship: ShipEntity) => boolean;
}

export interface BeaconEntity extends BaseEntity {
  kind: 'beacon';
  siteId: number;
}

/** 小行星（M2，由 mining 模块生成和维护）。 */
export interface AsteroidEntity extends BaseEntity {
  kind: 'asteroid';
  /** 所属小行星带的星图编号和带内序号 */
  beltId: number;
  idx: number;
  /** 矿石物品 key */
  ore: string;
  /** 剩余储量（单位） */
  remaining: number;
  /** 隐藏资源点结点；公开小行星继续使用带编号。 */
  deposit?: { signalId: number; expiresAt: number; yieldMultiplier?: number };
}

export interface WreckEntity extends BaseEntity, WreckEntityInfo {
  kind: 'wreck';
  wreckId: number;
  npcDevourFrom?: number;
}

export interface InstalledModule {
  key: string;
  itemId: number;
  index: number;
  slotType: 'weapon' | 'active' | 'passive' | 'rig';
  online: boolean;
  heatDamage: number;
  heatDamageDirty?: boolean;
  superReadyAt?: number;
  superReadyWallAt: number;
  superCooldownDirty?: boolean;
}

export interface ModuleRuntime {
  type: ModuleType;
  /** 未应用炮程或导弹装配倍率的武器规格。 */
  unfittedWeapon?: ModuleType;
  slot: number;
  rackIndex?: number;
  mount?: InstalledModule;
  heatDamage?: number;
  overloadRequested?: boolean;
  overloaded?: boolean;
  heatRepairAt?: number;
  superReadyAt?: number;
  pendingRemoteRepair?: { layer: 'armor' | 'structure'; amount: number };
  active: boolean;
  /** 本轮结束后停止 */
  stopping: boolean;
  cycleStart: number;
  /** 下一次周期结算的时刻 */
  nextCycleAt: number;
  targetId: number | null;
  /** 只激活一轮（自动循环关闭） */
  once: boolean;
}

export interface LockRuntime {
  targetId: number;
  startedAt: number;
  doneAt: number;
  sharedFrom?: number;
  ownDoneAt?: number;
}

export interface WarpRuntime {
  from: Vec3;
  to: Vec3;
  start: number;
  duration: number;
}

export interface PendingMissile {
  src: number;
  ownerId: number | null;
  dst: number;
  arriveAt: number;
  count: number;
  spec: MissileSpec;
  /** 发射时的伤害，命中时再按目标尺寸和速度折算。 */
  damage: DamageVector;
}

export interface ShipEntity extends BaseEntity {
  battleSquadId?:number;
  /** 正式战斗中 NPC 驾驶员的单场发挥系数，乘在舰载武器伤害上（见 pilotPerformance） */
  pilotPerformance?: number;
  selfDestructAt?:number;
  kind: 'ship';
  side: Side;
  /** 角色编号（玩家的座舰和僚舰），NPC 为 null */
  owner: number | null;
  isPlayerShip: boolean;
  npcKey: string | null;
  threat?: ThreatState;
  webbed?: { until: number; factor: number };
  bounty: number;
  squadronId: number | null;
  shipType: ShipType;
  modulesFitted: ModuleType[];
  installedModules?: InstalledModule[];
  forwardDockOnline?: boolean;
  battleTotals?: {
    dealt: number;
    taken: number;
    repaired: number;
    attackerOwnerId?: number | null;
    wreckId?: number;
    characterDamage?: Record<string, number>;
  };
  fitted: FittedShip;
  /** 基础质量（未装配），用于 τ 的质量比 */
  baseMass: number;
  tau: number;
  hp: LayerHp;
  hpMax: LayerHp;
  /** 首领阶段的剩余总血量下限。阶段机制解除后清空。 */
  damageFloor?: number;
  damageFloorReached?: boolean;
  /** 舰队战术技能的临时效果（星系时间，秒；M3）：齐射到 damageUntil 前伤害 +15%；紧急跃迁撤离到 alignUntil 前对准时间 −50% */
  buffs?: { damageUntil?: number; alignUntil?: number; ewUntil?: number };
  /** 被跃迁扰断（M4 任务 4d）：截止星系时间和扰断点数；点数大于 0 时不能进入跃迁 */
  scrambled?: { until: number; points: number };
  energy: number;
  cmd: MoveCmd;
  state: FlightState;
  speedFrac: number;
  warp: WarpRuntime | null;
  /** 跃迁准备：上一步已满足条件，本步进入跃迁 */
  warpReady: boolean;
  /** 编队长给此次跃迁确定的共同落点；新的移动指令会清除。 */
  groupWarpLanding?: Vec3;
  /** 跃迁落地后接着执行的指令（远距离跳门、停靠先跃迁至 0 km） */
  afterWarp: MoveCmd | null;
  /** 跳门、停靠过程：readyAt 到了就产生过境事件 */
  transit: { kind: 'jump' | 'dock'; targetId: number; readyAt: number } | null;
  /** 抵达、离站或逃生舱弹出保护。 */
  protection: { kind: 'arrival' | 'undock' | 'ejection'; until: number } | null;
  /** 交战计时结束时间（主动攻击其他玩家的舰船后 60 s，《操作与界面设计》1.4） */
  combatTimerUntil: number;
  locks: LockRuntime[];
  activeTarget: number | null;
  modules: ModuleRuntime[];
  /** 最近一次受到伤害的时刻和伤害来源（用于赏金归属、AI 反击） */
  lastDamagedBy: number | null;
  /** 最近一次参与战斗（开火或受到伤害）的星系时间，用于下线停留 15 分钟的判断 */
  lastCombatAt: number;
  /** 船员技能等效等级（玩家 M0 按 3 级） */
  skillLevel: number;
  crewService?: number;
  /** 驾驶员技能给的属性修正器（M4 任务 8；NPC 为空） */
  skillMods: Modifier[];
  groupLinkMods?: Modifier[];
  /** M6 任务 8：补给不足时的维修量倍率（NPC 舰队实时落地时设置；缺省 1，5.13） */
  supplyRepairMult?: number;
  fleetCommand?: import('@xj/shared/formulas/military').FleetCommandMods;
  destroyed: boolean;
  /**
   * 玩家角色造成的伤害（M2，悬赏按伤害比例分配）：攻击方角色编号 → 累计伤害和最近一次的星系时间（s）。
   * 只记玩家座舰造成的伤害（NPC、僚舰不算），超过 15 分钟的记录丢弃。
   */
  damageBy: Map<number, { damage: number; at: number }>;
  wreckDamage?: Map<number, { damage: number; at: number }>;
  wreckFleetId?: number;
  wreckSquadronId?: number;
  /** 不留残骸（剧情护送船等任务用船，防止反复击毁打捞刷材料）。 */
  noWreck?: boolean;
  /** 探索战斗点首领，其伤害记录包含玩家雇佣的 NPC。 */
  explorationBoss?: boolean;
  securityOfficer?: boolean;
  /** 实时巡逻舰、据点守军的所属 NPC 势力。 */
  npcFaction?: import('@xj/shared/config/types').FactionKey;
  /** 舱位用量（m³，M2）：上舰时从库读，采矿时同步更新 */
  holdUsed: { cargo: number; ore: number; ice?: number; gas?: number; fuel?: number; deploy?: number };
}

/**
 * 玩家建筑（M5 任务 8，由 structure 模块在星系激活时摆放；实体编号 = 2e12 + 建筑编号）。
 * 血量以模拟为准（受击后标 dirty，structure 模块定期写库）；炮台由 StructureSim 自动交战。
 */
export interface StructureEntity extends BaseEntity {
  kind: 'structure';
  structureId: number;
  ownerCorpId: number;
  ownerTicker: string;
  state: StructureState;
  /** 部署 / 拆除读条结束时刻（UTC 毫秒） */
  timerEndsAt: number | null;
  hp: LayerHp;
  hpMax: LayerHp;
  /** 全部抗性（0.25） */
  resist: number;
  /** 信号半径（锁定时间、命中率用） */
  signature: number;
  turrets: StructureTurretRuntime[];
  rules: TurretRules;
  /** 攻击过本建筑的角色 → 最近一次的星系时间（s） */
  aggressors: Map<number, number>;
  /** 最近一次受到伤害的星系时间（s） */
  lastDamagedAt: number;
  /** 血量变化后还没写库 */
  dirty: boolean;
  destroyed: boolean;
  threat?: ThreatState;
  /** M6 任务 7：行星护盾发生器、轨道炮台、占领装置（不是玩家建筑；由 space/siegeSim.ts 管理，structure 模块不处理） */
  siege?: SiegeEntityTag;
}

/** 星球防御与占领装置实体的标记（M6 任务 7） */
export interface SiegeEntityTag {
  role: 'generator' | 'turret' | 'device';
  planetId: number;
  /** 炮台序号（role = turret） */
  index?: number;
  /** 星球控制者（发生器、炮台）或攻方势力键（装置）；无主为 null */
  polity: string | null;
}

/** 建筑上的一门炮台（空间站炮台位或独立炮台） */
export interface StructureTurretRuntime {
  kind: 'heavy' | 'aa';
  spec: TurretSpec;
  /** 当前目标 → 锁定完成的星系时间（s） */
  locks: Map<number, number>;
  nextFireAt: number;
}

export type Entity = CelestialEntity | BeaconEntity | ShipEntity | AsteroidEntity | StructureEntity | WreckEntity;

export const isShip = (e: Entity | undefined): e is ShipEntity => !!e && e.kind === 'ship';
export const isStructure = (e: Entity | undefined): e is StructureEntity => !!e && e.kind === 'structure';
export const isWreck = (e: Entity | undefined): e is WreckEntity => !!e && e.kind === 'wreck';
export const canSeeEntity = (entity: Entity, characterId: number | null): boolean =>
  (entity.privateTo == null || entity.privateTo === characterId) &&
  (entity.revealedTo == null || (characterId != null && entity.revealedTo.has(characterId))) &&
  (!isShip(entity) || !cloaked(entity) || (characterId != null && entity.owner === characterId));
