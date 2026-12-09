/**
 * M5 玩家建筑的共享类型（《经济与产业设计》4.9；《舰船装配与战斗设计》9.3、9.6；《数据与协议规格》1.4 structure、3.2 structureType；
 * M5 计划工程决定 12、13，拍板 6）。消息负载两端共用，字段只追加不改名。时间一律 UTC 毫秒。
 */
import type { LayerHp } from '../formulas/combat';

/** 建筑尺寸（4.9）：小、中、大 */
export type StructureSize = 'S' | 'M' | 'L';

/**
 * 建筑类型 key（配置 structureType 的 key，任务 4 照此命名）。拍板 6：M5 做三种空间站、采矿设施、监听站、两种独立炮台；
 * 势力核心、超级船坞、跳跃桥、信标塔保留 key、配置标 later，界面灰色“后续版本”。
 */
export const STRUCTURE_TYPE_KEYS = [
  'stationSmall',
  'stationMedium',
  'stationLarge',
  'miningFacility',
  'listeningPost',
  'heavyTurret',
  'aaTurret',
  'factionCore',
  'superShipyard',
  'jumpBridge',
  'beaconTower',
] as const;
export type StructureTypeKey = (typeof STRUCTURE_TYPE_KEYS)[number];
/** M6 任务 2 开放势力核心、超级船坞（建国），只剩跳跃桥、信标塔是后续版本 */
export const STRUCTURE_LATER_KEYS: readonly StructureTypeKey[] = ['jumpBridge', 'beaconTower'];

/** 建筑功能（4.9、工程决定 13） */
export type StructureFunction =
  | 'dock'
  | 'repair'
  | 'clone'
  | 'office'
  | 'market'
  | 'engineering'
  | 'refinery'
  | 'shipyard'
  | 'turret'
  | 'listening'
  | 'mining'
  | 'factionCore'
  | 'superShipyard'
  | 'jumpBridge'
  | 'beacon';

/** 安放位置：星球设施位（3 个）、卫星设施位（1 个）、星门 50 km 内（炮台等，M5 未开放） */
export type StructurePlacement = 'planet' | 'moon' | 'gate';

/**
 * 建筑状态（structure.state）：部署中、运行、低功率（没油）、拆除中。
 * “被攻击”不是状态，用 underAttack 标记；被毁的建筑删除行（物品流水 DESTROY）。
 */
export type StructureState = 'deploying' | 'online' | 'lowPower' | 'unanchoring';
export const STRUCTURE_STATE_NAME: Record<StructureState, string> = { deploying: '部署中', online: '运行', lowPower: '低功率', unanchoring: '拆除中' };

/** 停靠权限（工程决定 13）：本军团 / 加友好 / 同势力 / 所有人 */
export type DockAccess = 'corp' | 'corpFriendly' | 'faction' | 'all';

/** 炮台交战规则（工程决定 13；授权“建筑操作”可代管） */
export interface TurretRules {
  /** 攻击 15 分钟内攻击过本建筑或本军团成员的 */
  aggressors: boolean;
  /** 攻击被本军团标为敌对（−5 / −10）的 */
  hostileTagged: boolean;
  /** 攻击进入射程的敌对 NPC */
  hostileNpc: boolean;
}

/** 建筑设置（structure.settings JSON；设置要 structure.manage） */
export interface StructureSettings {
  name: string;
  dockAccess: DockAccess;
  /** 军团办公室每周租金（整币，T） */
  officeRent: number;
  /** 工程中心业主费 0～10%（另 0.5% 回收 S03） */
  engineeringFee: number;
  /** 精炼厂业主费 0～5%（3.1，另 0.5% 回收 S03） */
  refineryFee: number;
  /** 市场交易附加税 0～5%（卖方付，归业主；另 1% 回收 S01）；旧数据没有时为 0 */
  marketTax?: number;
  /** 市场挂单附加费 0～3%（挂单方付，归业主；另 0.5% 回收 S02）；旧数据没有时为 0 */
  brokerFee?: number;
  turretRules: TurretRules;
}

/** 太空实体快照里的建筑信息（EntitySnapshot.structure） */
export interface StructureEntityInfo {
  structureId: number;
  typeKey: string;
  state: StructureState;
  ownerCorpId: number;
  ownerTicker: string;
  /** 部署 / 拆除读条结束时刻 */
  timerEndsAt: number | null;
}

/** 一座建筑（建筑管理窗口、军团建筑列表） */
export interface StructureView {
  id: number;
  typeKey: string;
  name: string;
  ownerCorpId: number;
  ownerName: string;
  systemId: number;
  planetId: number;
  /** 卫星序号（PlanetDef.moons 下标）；星球设施位为 null */
  moonIndex: number | null;
  /** 设施位序号（星球 0～2，卫星 0） */
  slot: number;
  state: StructureState;
  underAttack: boolean;
  deployEndsAt: number | null;
  unanchorEndsAt: number | null;
  fuel: {
    /** 燃料仓里的燃料棒数 */
    rods: number;
    perHour: number;
    /** 按当前耗量还能烧多少小时 */
    hoursLeft: number;
    /** 断油开始时刻（连续 7 天自毁）；有油为 null */
    emptySince: number | null;
  };
  hp: LayerHp;
  hpMax: LayerHp;
  settings: StructureSettings;
  /** 空间站类：在空间站表里的编号（61,000,000 + 建筑编号，工程决定 13）；其他为 null */
  stationId: number | null;
  /** 实时模拟里的实体编号（2e12 起）；不在模拟里为 null */
  entityId: number | null;
  /** 采矿设施：矿种和仓库 */
  mining?: { oreKey: string; storedM3: number; capM3: number };
  /** 本人权限 */
  can: { manage: boolean; fuel: boolean };
}

/** StructureQuery（490）请求：带 structureId 查一座；不带列出本军团全部建筑 */
export interface StructureQueryRequest {
  structureId?: number;
  /** 用生效中的“建筑操作”授权查看该授权人管理的军团建筑。 */
  grantorId?: number;
}

export interface DelegatedStructureList {
  structures: { id: number; typeKey: string; name: string; systemId: number; ticker: string }[];
}

export interface StructureListView {
  structures: StructureView[];
}

/** StructureSlotsQuery（491）请求：一颗星球（及卫星）的设施位占用（部署选位用） */
export interface StructureSlotsQueryRequest {
  planetId: number;
}

export interface StructureSlotsView {
  planetId: number;
  /** 能否在这里部署（本军团封地、非高安）；不能时给原因 */
  blocked: 'notOwnFief' | 'highSec' | 'noCorp' | 'permission' | null;
  slots: { moonIndex: number | null; slot: number; structureId: number | null; typeKey: string | null }[];
}

/** StructureDeploy（492）请求：套件在座舰货舱、舰船在目标星球或卫星 50 km 内 */
export interface StructureDeployRequest {
  /** 货舱里的建筑套件物品编号 */
  itemId: number;
  planetId: number;
  moonIndex: number | null;
  slot: number;
  name?: string;
}

/** StructureManage（493）请求：改设置（只改给出的字段） */
export interface StructureManageRequest {
  structureId: number;
  settings: Partial<StructureSettings>;
}

/** StructureFuel（494）请求：从座舰货舱往燃料仓加燃料棒（要 structure.fuel，50 km 内） */
export interface StructureFuelRequest {
  structureId: number;
  itemId: number;
  quantity: number;
}

/** StructureUnanchor（495）请求：拆除（读条 = 部署时间一半；套件和剩余燃料进执行者座舰货舱） */
export interface StructureUnanchorRequest {
  structureId: number;
}

/** StructureTransfer（496）请求：转让给同势力军团 */
export interface StructureTransferRequest {
  structureId: number;
  toCorpId: number;
}

/** StructureMiningTake（497）请求：采矿设施取矿进座舰（50 km 内，要 structure.manage）；缺省数量 = 尽量装 */
export interface StructureMiningTakeRequest {
  structureId: number;
  quantity?: number;
}

/** StructureResult：部署、设置、加燃料、拆除、转让、取矿的通用回应 */
export interface StructureResult {
  /** 转让后不再归本军团时为 null */
  structure: StructureView | null;
}

/** StructureUpdate（241）负载 */
export interface StructureUpdatePayload {
  structures?: StructureView[];
  /** 被毁、自毁、拆除完成、转让出去的建筑 */
  removed?: number[];
}
