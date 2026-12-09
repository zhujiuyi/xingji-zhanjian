/**
 * M6 星球攻占（行星护盾与发生器、轨道炮台、占领装置、攻占进度、原住守卫、领土控制）的共享类型
 * （《舰船装配与战斗设计》9.1～9.5；《势力爵位与领地系统》4.8、6.4、8.1；《宇宙结构与社交设计》5.6；《数据与协议规格》1.4 capture_progress；
 * M6 计划工程决定 3、8、9）。消息负载两端共用，字段只追加不改名。血量、EHP 为整数；进度 0～1；时间一律 UTC 毫秒。
 */
import type { PolityKey } from '../nation/types';

// ———————————————— 领土控制（工程决定 3，任务 4） ————————————————

/** 控制层级：星球、星系（= 首府星球的控制者）、星域（= 首府星系的控制者） */
export type ControlLevel = 'planet' | 'system' | 'region';
/** 控制者变化的原因 */
export type ControlChangeReason = 'worldInit' | 'capture' | 'founding' | 'treaty' | 'amnesty' | 'collapse' | 'expansion' | 'borderCampaign' | 'invasion' | 'gm';
/** 一颗星球 / 星系 / 星域的控制者（null = 无主） */
export interface ControlInfo {
  level: ControlLevel;
  targetId: number;
  controller: PolityKey | null;
  /** 取得控制的时刻（开服补写为开服时刻） */
  since: number;
  /** 开服归属（map.systems[].faction；无主区为 null），判断“原势力”“核心区 / 封地区”用 */
  origin: PolityKey | null;
}

// ———————————————— 星球防御（9.1～9.4） ————————————————

/** 炮台种类：重型轨道炮台、防空炮台 */
export type PlanetTurretKind = 'heavy' | 'aa';
export interface PlanetTurretState {
  index: number;
  kind: PlanetTurretKind;
  hp: { shield: number; armor: number; structure: number };
  destroyed: boolean;
}
/** 一颗星球的轨道防御状态（planet_defense） */
export interface PlanetDefenseView {
  planetId: number;
  /** 防御开发等级 0～10 */
  level: number;
  /** 行星护盾（发生器的护盾层）当前 / 上限；没有护盾（0 级、无主星球）为 0 / 0 */
  shield: { hp: number; max: number };
  /** 发生器的装甲、结构；被毁时为 null，rebuildAt = 重建完成时刻 */
  generator: { armor: number; structure: number } | null;
  rebuildAt: number | null;
  turrets: PlanetTurretState[];
  /** 最近受伤时刻（10 min 没受伤开始回充） */
  lastDamagedAt: number | null;
  /** 控制方手动关闭了护盾（PlanetShieldToggle 526；2026-12-09 追加，开着时省略） */
  shieldOff?: boolean;
}

/** 无主星球的原住守卫状态（工程决定 9：清除后 7 天窗口内可以占领 / 建国） */
export interface PlanetGuardView {
  planetId: number;
  present: boolean;
  /** 站点强度档（普通 3、富饶 4、遗迹 = 团队空间） */
  tier: number;
  clearedAt: number | null;
  /** 守卫刷回的时刻（clearedAt + 7 天） */
  respawnAt: number | null;
}

// ———————————————— 攻占进度（9.5） ————————————————

/** 攻占状态：推进中、暂停（守方战力占优）、衰减（装置被毁）、完成 */
export type CaptureState = 'advancing' | 'paused' | 'decaying' | 'completed';
export interface CaptureProgressView {
  planetId: number;
  attacker: PolityKey;
  /** 进度 0～1 */
  progress: number;
  /** 本星球占领总时长（s，含核心区 / 首都加成） */
  durationS: number;
  state: CaptureState;
  /** 在场的占领装置（实体编号）；被毁为 null */
  deviceEntityId: number | null;
  deviceHp: { shield: number; armor: number; structure: number } | null;
  /** 最近一轮（10 s）比较的双方战力值 */
  power: { attacker: number; defender: number } | null;
  /** 按当前速度预计完成的时刻（暂停或衰减时为 null） */
  etaAt: number | null;
  updatedAt: number;
}

/** SiegeQuery（520）：查某颗星球或某个星系全部星球的防御与攻占状态 */
export interface SiegeQueryRequest {
  planetId?: number;
  systemId?: number;
}
export interface SiegePlanetView {
  planetId: number;
  control: ControlInfo;
  defense: PlanetDefenseView | null;
  guard: PlanetGuardView | null;
  capture: CaptureProgressView | null;
  /** 星球驻军值（NPC 势力星球，兵力点与战力值；拍板 2） */
  garrison: { strength: number; power: number } | null;
}
export interface SiegeQueryResult {
  planets: SiegePlanetView[];
}

/** CaptureDeviceDeploy（521）：在星球 30 km 内部署占领装置（护盾已消失；读条 120 s） */
export interface CaptureDeviceDeployRequest {
  planetId: number;
  /** 货舱里的占领装置物品 */
  itemId: number;
}

/** 占领装置部署不了的原因（ILLEGAL_TARGET 的 reason） */
export type CaptureBlock = 'notAtWar' | 'shieldUp' | 'outOfRange' | 'guardsPresent' | 'protectedZone' | 'coreNotAdjacent' | 'alreadyCapturing' | 'ownPlanet';

/** SiegeUpdate（252）：护盾、炮台、攻占进度、装置、控制者变化（战略地图进度环和星球详情据此刷新） */
export type SiegeChange = 'shield' | 'turrets' | 'capture' | 'device' | 'control' | 'guard' | 'garrison';
export interface SiegeUpdatePayload {
  planetIds: number[];
  changed: SiegeChange[];
  /** 进度类变化直接带上最新视图，免得再拉 */
  captures?: CaptureProgressView[];
}
