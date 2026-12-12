/**
 * 配置表类型（《数据与协议规格》3.2）。键名与《舰船装配与战斗设计》第 2 章一致。
 * 单位：距离 m、速度 m/s、时间 s、质量 t、跃迁速度 AU/s。
 */
import type { SkillCategory } from '../skills/types';
import type { AgentDept } from '../faction/types';
import type { MissionCategory, MissionTemplateKey, MissionTier } from '../missions/types';
import type { MinigameKind, SignalBand, SiteKind } from '../exploration/types';
import type { CorpPermission } from '../corp/types';
import type { PlanetKind, SecurityBand, ZoneKind } from '../world/starMap';
import type { StructureFunction, StructurePlacement, StructureSize } from '../structure/types';
import type { FiefKind } from '../territory/types';
import type { FoundingRoleTier, NationPost } from '../nation/types';
import type { NotifyEventType, NotifyLevel } from '../notify/types';
import type { EconCategoryGroup, EconomyEventKind } from '../npcEconomy/types';
import type { WorldEventConfig } from '../pve/worldEventConfig';
import type { ResourceCatalog } from '../resource/config';
import type { ReactionConfig } from '../resource/reactions';
import type { RaidConfig } from '../pve/raidConfig';
import type { WreckConfig } from '../wreck/config';

export type DamageType = 'kin' | 'therm' | 'exp' | 'cor';
export type DamageVector = Record<DamageType, number>;

/**
 * 舰级。M2 新增 industrial（工业舰）、mining（采矿舰），可装中型模块（M2 工程决定 6）。
 * M4 任务 4 追加：战列巡洋、战列、航母、无畏、超级航母、超级无畏、运输舰、货舰、工业旗舰（矿业母舰）、逃生舱
 * （《舰船装配与战斗设计》1.1；名字与 formulas/military、battle 里已用的写法一致）。
 */
export type ShipClassKey =
  | 'frigate'
  | 'destroyer'
  | 'cruiser'
  | 'industrial'
  | 'mining'
  | 'battlecruiser'
  | 'battleship'
  | 'carrier'
  | 'dreadnought'
  | 'supercarrier'
  | 'titan'
  | 'transport'
  | 'freighter'
  | 'miningCapital'
  | 'capsule';
/**
 * 势力技术路线（M4 任务 4，《舰船装配与战斗设计》4.2），写法与技能表 `route.pilot` 的 when 一致（tools/src/config/skills.ts 的 SKILL_ROUTES）：
 * 玄穹 tiebi 铁壁、yinglei 营垒；曜光 huidun 辉盾、xiangwei 相位；奥瑟里亚 huoti 活体、chongqun 虫群；诺摩斯 qianwang 潜网、zhixie 智械。
 */
export type RouteKey = 'tiebi' | 'yinglei' | 'huidun' | 'xiangwei' | 'huoti' | 'chongqun' | 'qianwang' | 'zhixie';
/** 科技等级（M4 任务 4，《舰船装配与战斗设计》3.7）：标准型、改进型、先进型、远古科技型；faction = 派系装备变体。 */
export type TechGrade = 'std' | 'imp' | 'adv' | 'anc' | 'faction';
/** 技能需求（技能 key + 等级，《技能与配方全表》第 1 章“驾驶要求对照”）。 */
export interface SkillRequirement {
  skill: string;
  level: number;
}
/** 四大势力，按顺时针顺序（《宇宙结构与社交设计》第 0 章）。 */
export type FactionKey = 'xuanqiong' | 'yaoguang' | 'nomos' | 'oseria';
export const FACTIONS: FactionKey[] = ['xuanqiong', 'yaoguang', 'nomos', 'oseria'];
export const FACTION_NAME: Record<FactionKey, string> = {
  xuanqiong: '玄穹',
  yaoguang: '曜光',
  nomos: '诺摩斯',
  oseria: '奥瑟里亚',
};
/**
 * 模块尺寸。U = 通用，任何舰级都能装（M2 工程决定 6）。
 * M4 任务 4 追加 L 大型、XL 旗舰、XXL 超级（《舰船与装备清单》3.1；XL 与技能表 `weaponDamage:XL` 对齐）。
 */
export type ModuleSize = 'S' | 'M' | 'U' | 'L' | 'XL' | 'XXL';
/**
 * 槽位类型。M4 任务 4 追加 rig（改装件，装在改装件槽）、bay（舱位物品：无人机、舰载机、部署件，放在对应舱位，不占槽位）。
 */
export type SlotType = 'weapon' | 'active' | 'passive' | 'rig' | 'bay';

export interface ShipAttributes {
  shieldHp: number;
  shieldRechargeTime: number;
  armorHp: number;
  structureHp: number;
  energyMax: number;
  energyRegen: number;
  maxSpeed: number;
  mass: number;
  agility: number;
  alignTime: number;
  warpSpeed: number;
  lockRange: number;
  lockTimeBase: number;
  maxLocks: number;
  signature: number;
  cpu: number;
  power: number;
  /** 货舱（m³） */
  cargo: number;
  // —— M4 任务 4 追加（《舰船装配与战斗设计》2.4、2.5；没写的按 0）——
  /** 扫描强度（抗锁定干扰和入侵、探测隐身） */
  scanStrength?: number;
  /** 装有隐身装置时，由装置提供的隐身强度。 */
  cloakStrength?: number;
  /** 跃迁稳定度（默认 0） */
  warpStability?: number;
  /** 改装容量（改装件占用点数上限，3.3） */
  rigCapacity?: number;
  /** 无人机舱（m³）与控制带宽（3.4） */
  droneBay?: number;
  droneBandwidth?: number;
  /** 机库：舰载机中队数（旗舰级以上） */
  hangarSlots?: number;
  /** 部署舱（m³，营垒）、孵化舱子舰上限（虫群）、无人舰同时放出上限（智械）——路线专属舱位，第 4 章 */
  deployBay?: number;
  hatchBay?: number;
  uavBay?: number;
  /** 入侵强度（潜网，4.2.7） */
  intrusionStrength?: number;
}

/**
 * 修正器（《舰船装配与战斗设计》5.11 的简化版）。
 * attr 取 ShipAttributes 的键，或武器类：`weaponDamage:S`、`weaponDamage:M`、`weaponTracking:S`、`weaponTracking:M`、
 * 或 `hpAll`（三层血量一起）。
 * op：add 直接相加；pct 按百分比（5 = +5%）。perLevel 为真时乘以技能等级。
 */
export interface Modifier {
  attr: string;
  op: 'add' | 'pct';
  value: number;
  perLevel?: boolean;
}

export interface ShipType {
  tech?: import('../tech/spec').TechSpec;
  key: string;
  class: ShipClassKey;
  slots: { weapon: number; active: number; passive: number; rig: number };
  hardpoints?: { turret: number; missile: number };
  attributes: ShipAttributes;
  bonuses: Modifier[];
  model: string;
  lengthM: number;
  /** 基准价（M1 暂定；M2 起由配方自动算出，《经济与产业设计》第 0 章） */
  basePrice: number;
  /** 绑定角色，不能交易（新手舰「启程」） */
  bound?: boolean;
  /** 按制造地势力的外观模型名 */
  skins?: Partial<Record<FactionKey, string>>;
  /** 专用舱（m³，M2）：ore = 矿舱，只能放矿石；M4 追加 ice 冰舱、gas 气舱、fuel 燃料舱、biomass 生物质舱、transfer 中转舱（矿业母舰） */
  holds?: { ore?: number; ice?: number; gas?: number; fuel?: number; biomass?: number; transfer?: number };
  /** 采集船：武器槽只能装采集器（family = miner，《舰船与装备清单》1.2） */
  harvestOnly?: boolean;
  // —— M4 任务 4 追加 ——
  /** 科技等级（标准型 / 改进型 / 先进型职能变体） */
  grade?: TechGrade;
  /** 驾驶需要的技能（《技能与配方全表》“驾驶要求对照”；任务 8 接入校验） */
  requiredSkills?: SkillRequirement[];
  /** 势力专属舰：所属势力、路线、发放蓝图需要的爵位级（《势力爵位与领地系统》2.3、3.4：公民 1 护卫驱逐、男爵 3 巡洋、子爵 4 战巡战列、侯爵 6 旗舰级、公爵 7 超级旗舰） */
  faction?: FactionKey;
  route?: RouteKey;
  rankRequired?: number;
  /** 职能标签：模块的 requiresRole 按它校验（interdictor 拦截、ewar 电子战、stealth 隐身、explorer 探索、command 指挥、logistics 后勤、siege 无畏、carrier 航母、jump 跳跃引擎…） */
  roles?: string[];
  /** 除舰级默认尺寸外还能装的模块尺寸（巨弩装大型武器、超级旗舰装超级尺寸） */
  moduleSizes?: ModuleSize[];
  /** 不能被玩家驾驶（智械无人舰 NA-U1、NA-U2，4.2.8） */
  npcOnly?: boolean;
  /** 用到的、模拟里还没实现的机制（界面标“后续版本”，任务 4d 补齐） */
  mechanics?: string[];
  /** 机制参数（路线固有机制、子舰、无人舰、部署件上限、跳跃距离等，单位见各配置注释） */
  params?: Record<string, number>;
  /** 改进型、先进型的配方要消耗的低一级成品 key（《技能与配方全表》2.2） */
  upgradeOf?: string;
  /** 攻城主炮、超级主炮的伤害类型跟舰体（《舰船与装备清单》3.2；通用型为动能） */
  weaponDamageType?: DamageType;
}

export interface MissileSpec {
  speed: number;
  flightTime: number;
  explosionRadius: number;
  explosionVelocity: number;
}

/**
 * 模块族。M4 任务 4 追加的族（《舰船与装备清单》3.2、3.3；《舰船装配与战斗设计》3.5）里，现有模拟只认识
 * turret、missile、miner（按 harvest 产量）和“被动在线 / 主动激活期间生效的修正器”；其余族的专门规则在任务 4d 实现，
 * 配置里用 ModuleType.mechanics 标出。
 */
export type ModuleFamily =
  | 'turret'
  | 'missile'
  | 'shieldExtender'
  | 'armorPlate'
  | 'afterburner'
  | 'miner'
  // 防御、推进
  | 'hullReinforcer'
  | 'resistCoating'
  | 'shieldBooster'
  | 'armorRepairer'
  | 'adaptiveHardener'
  | 'damageControl'
  | 'microwarpdrive'
  | 'inertialStabilizer'
  // 电子战、电子支援
  | 'ecm'
  | 'energyNeutralizer'
  | 'energyVampire'
  | 'sensorDampener'
  | 'trackingDisruptor'
  | 'targetPainter'
  | 'webifier'
  | 'warpScrambler'
  | 'warpDisruptor'
  | 'interdictionField'
  | 'sensorBooster'
  | 'trackingComputer'
  | 'eccm'
  | 'warpStabilizer'
  // 工程、伤害增幅、采集、扫描
  | 'remoteShield'
  | 'remoteArmor'
  | 'remoteHull'
  | 'remoteEnergy'
  | 'capBooster'
  | 'commandLink'
  | 'cloak'
  | 'scanPulse'
  | 'tractorBeam'
  | 'salvager'
  | 'jumpDrive'
  | 'jumpBeacon'
  | 'damageAmp'
  | 'miningUpgrade'
  | 'probeLauncher'
  | 'onboardScanner'
  | 'cargoScanner'
  | 'shipScanner'
  | 'hackingModule'
  | 'relicAnalyzer'
  // 改装件、舱位物品
  | 'rig'
  | 'drone'
  | 'fighter'
  | 'deployable'
  // 旗舰级武器、路线专属
  | 'superweapon'
  | 'anchorBrace'
  | 'shieldOvercharger'
  | 'phaseBlink'
  | 'phaseEvade'
  | 'devourer'
  | 'resonanceGland'
  | 'coherentCloak'
  | 'intrusionLink';

export interface ModuleType {
  tech?: import('../tech/spec').TechSpec;
  key: string;
  family: ModuleFamily;
  size: ModuleSize;
  slotType: SlotType;
  cpu: number;
  power: number;
  cycleTime?: number;
  energyCost?: number;
  damage?: DamageVector;
  optimal?: number;
  falloff?: number;
  tracking?: number;
  weaponSig?: number;
  missile?: MissileSpec;
  /** 在线（被动）或激活期间（主动）作用在舰船上的修正器。 */
  modifiers?: Modifier[];
  basePrice: number;
  /**
   * 同类限装 1 个（推进器，《舰船与装备清单》3.1）。M4 追加：隐身装置、损管单元、抑制场发射器、跳跃引擎（3.1 同类限装）。
   * 现有装配校验只认 propulsion，其余由构建校验和任务 4d / 8 接入。
   */
  limitGroup?: 'propulsion' | 'cloak' | 'damageControl' | 'interdictionField' | 'jumpDrive';
  /** 采集器（M2）：每循环基础产量 m³、射程 m；M4 追加 kind（ore 采矿、deep 深层采矿只采稀有矿、ice 采冰、gas 采气，缺省 ore） */
  harvest?: { m3: number; range: number; kind?: 'ore' | 'deep' | 'ice' | 'gas' };
  // —— M4 任务 4 追加 ——
  /** 科技等级 */
  grade?: TechGrade;
  /** 改进型、先进型、远古科技型的配方要消耗的低一级成品 key；派系变体对应的标准型 key */
  upgradeOf?: string;
  /** 装备需要的技能（任务 8 接入装配校验） */
  requiredSkills?: SkillRequirement[];
  /**
   * 装在这些舰型上时不检查 requiredSkills（用户拍板：新手舰「启程」标准装配的小型速射炮免技能，三个背景都能直接开火；
   * 换装其他小型武器、或把小型速射炮装到别的船上仍按 requiredSkills 校验）。任务 8 按它实现。
   */
  skillFreeOn?: string[];
  /** 路线专属装备 / 派系装备变体：限本势力效忠者；rankRequired = 随哪一级专属舰蓝图发放（势力 2.3） */
  faction?: FactionKey;
  route?: RouteKey;
  rankRequired?: number;
  /** 派系装备变体的派系名（《舰船与装备清单》3.5） */
  sect?: string;
  /** 只有带其中某个职能标签（ShipType.roles）的舰体能装：抑制场发射器、隐身装置、指挥链路、攻城主炮等 */
  requiresRole?: string[];
  /** 不能装在这些职能标签的舰体上（锚定支架、相位瞬移器不能装旗舰级：capital） */
  forbidRole?: string[];
  /** 用到的、模拟里还没实现的机制（界面标“后续版本”，任务 4d 补齐） */
  mechanics?: string[];
  /** 机制参数（射程、强度、修复量、持续时间等；单位 m、s、点，见各配置注释） */
  params?: Record<string, number>;
  /** 图标文件名（`素材/图标/装备/`），缺省按中文名推导（configBuilder 的 moduleIconName） */
  icon?: string;
  /** 物品体积（m³），缺省按尺寸（部署件等按 4.2.2 单独写） */
  volume?: number;
  /** 舱位物品（slotType = bay）放在哪个舱：drone 无人机舱、hangar 机库、deploy 部署舱 */
  bay?: 'drone' | 'hangar' | 'deploy';
  /** 改装件占用的改装容量点数（slotType = rig） */
  rigCost?: number;
}

/**
 * M4 追加 skillbook（技能书，任务 2）、implant（植入体，任务 4c）；
 * M5 追加 planetary（行星原料与四级产品，任务 3）、structureKit（建筑套件，任务 4）。燃料棒算 material。
 */
export type ItemCategory =
  | 'ship'
  | 'module'
  | 'ore'
  | 'mineral'
  | 'material'
  | 'blueprint'
  | 'crate'
  | 'skillbook'
  | 'implant'
  | 'planetary'
  | 'structureKit';

/** 物品类型：舰船、模块由构建工具派生；M2 起加入矿石、矿物、可购材料、蓝图原件、密封货箱。 */
export interface ItemType {
  tech?: import('../tech/spec').TechSpec;
  key: string;
  category: ItemCategory;
  /** 体积（m³）。舰船为打包体积 */
  volume: number;
  /** 基准价（整币） */
  basePrice: number;
  stackable: boolean;
  /** 图标文件名（`素材/图标/物品/<icon>.png`，不含扩展名） */
  icon: string;
  /** 矿石：每批单位数和每批产出（矿物 key → 数量，《经济与产业设计》1.3） */
  refine?: { batch: number; outputs: Record<string, number>; fixedRatio?: boolean };
  /** 蓝图原件：对应的产品 key */
  blueprintOf?: string;
  /** NPC 商人：可买可卖 / 只收购 / 不经营（工程决定 15） */
  npcTrade: 'buySell' | 'buyOnly' | 'none';
  /** 能否上市场和合同（绑定物品、密封货箱为 false） */
  tradable: boolean;
  /** 植入体（category = implant，M4 任务 4c） */
  implant?: ImplantSpec;
  /** 只限该势力效忠者持有（专属舰、路线专属装备、派系变体、势力套装植入体，M4 任务 4） */
  faction?: FactionKey;
  /** 行星产品等级 0～3（category = planetary，M5 任务 3） */
  planetaryTier?: number;
  /** 建筑套件对应的建筑类型 key（category = structureKit，M5 任务 4） */
  structureType?: string;
}

/**
 * 植入体（《成长、探索与 PvE 设计》2.1～2.3、《舰船与装备清单》第 4 章；M4 只做学识类效果和死亡丢失规则需要的字段，
 * 其余槽位的效果照实写在 effects 里，等后续接入）。
 */
export interface ImplantSpec {
  /** 槽位 1～6：学识、战斗、操控、专业、指挥、套装核心 */
  slot: number;
  /** 档位：基础 / 精制 / 卓越（套装部件按精制计） */
  grade: 'basic' | 'refined' | 'superior';
  /** 安装需要「神经适配」等级（基础 1、精制 3、卓越 5） */
  neuralLevel: number;
  /** 效果：stat、when 写法同技能效果（学识类 `training.speed`，百分比） */
  effects: { stat: string; value: number; when?: string }[];
  /** 套装 key（2～6 号槽的套装部件） */
  set?: string;
  /** 套装核心：凑齐 setPieces 件（含核心）触发的套装效果 */
  setBonus?: { pieces: number; effects: { stat: string; value: number; when?: string }[] };
  /** 逃生舱在低安及以外被毁时是否销毁（新手套件 false，2.3） */
  lostOnDeath: boolean;
  /** 销毁时完整掉进逃生舱残骸的概率（2.3：20%） */
  dropChance: number;
}

/** 制造配方（《技能与配方全表》2.1、2.2；《经济与产业设计》4.1）。 */
export interface RecipeDef {
  /** 配方 key；约定与产品 key 相同，所以 `pack.recipes[productKey]` 可直接查到 */
  key: string;
  /** 产品物品 key */
  product: string;
  /** 每批材料：物品 key → 数量 */
  inputs: Record<string, number>;
  /** 每批产量 */
  outputQuantity: number;
  /** 每批标准时间（s） */
  timeS: number;
  /** 独立物品配方的单次作业批数上限；舰船、模块、建筑套件沿用品类上限。 */
  maxRuns?: number;
  /** 需要的设施（M5 任务 4：大型建筑套件要船坞；缺省 = 任意工业设施） */
  facility?: 'shipyard';
  /** 需要的技能（M5 任务 4：建筑套件要「建筑制造」；缺省 = 不要求） */
  requiredSkills?: SkillRequirement[];
}

/**
 * 经济常数（`config/economy/constants.yaml`，字段名一一对应）。比例一律写小数（0.03 = 3%），金额为整币。
 * 来源：《经济与产业设计》3.1、4.6、4.7、5.2、5.4、5.6、6.1、6.3、6.5、9.2 S18。
 */
export interface EconomyConstants {
  market: {
    /** 交易税：基础 3%，「税务学」每级 −0.3%，最低 1.5% */
    salesTaxBase: number;
    salesTaxPerLevel: number;
    salesTaxMin: number;
    /** 挂单费：基础 1.5%，「经纪学」每级 −0.09%，费率最低 0.5%，每单至少 100 币 */
    brokerFeeBase: number;
    brokerFeePerLevel: number;
    brokerFeeMinRate: number;
    brokerFeeMinCoins: number;
    /** 改价费：剩余总额 × 0.3%，至少 100 币；冷却 180 s */
    relistFeeRate: number;
    relistFeeMinCoins: number;
    modifyCooldownS: number;
    /** 可选有效期（天） */
    orderDurationsDays: number[];
    /** 订单数上限 = base + 交易学 × trade + 批发 × wholesale + 巨贾 × tycoon */
    orderLimitBase: number;
    orderLimitPerLevel: { trade: number; wholesale: number; tycoon: number };
  };
  industry: {
    /** NPC 工业设施费率（产品基准价 × 批数 × 3%） */
    facilityFeeRate: number;
    /** 「制造学」每级生产时间 −4% */
    timeSkillPerLevel: number;
    /** 蓝图时间效率每级 −2% */
    teStep: number;
    /** 制造线 = base + 制造学等级 */
    linesBase: number;
    /** 「远程管理」0～5 级的开工跳数（0 = 只能在所在空间站；−1 = 全星域） */
    remoteJumpsByLevel: number[];
    /** 单次作业批数上限（4.7 拷贝最大次数）：舰船按舰级，模块统一 */
    maxRuns: { ship: Record<ShipClassKey, number>; module: number };
  };
  refine: {
    /** NPC 空间站基础产率 60% */
    stationYield: number;
    /** 「精炼学」每级 +3% */
    skillPerLevel: number;
    /** 设施费 = 产出矿物基准价合计 × 2% */
    feeRate: number;
  };
  contract: {
    /** 公开合同发布费 = publicFeeBase + 合同金额 × publicFeeRate；指定角色 = privateFee */
    publicFeeBase: number;
    publicFeeRate: number;
    privateFee: number;
    /** 可选有效期（天） */
    durationsDays: number[];
    /** 同时进行的合同数 = base + 合同管理等级 × perLevel */
    limitBase: number;
    limitPerLevel: number;
    /** 运输委托完成期限范围（天） */
    courierDeadlineDays: { min: number; max: number };
  };
  npcFreight: { maxVolume: number; feePerVolumeHop: number; cargoValueRate: number; transitSecondsPerHop: number };
  piracy: { lowChance: number; nullChance: number; minActivity: number; maxActivity: number; largeValue: number; largeMultiplier: number;
    veryLargeValue: number; veryLargeMultiplier: number; blockadeMultiplier: number; ambushSeconds: number };
  auction: {
    /** 最低加价比例（5%） */
    minIncrement: number;
    /** 截止前 extendWindowS 内有新出价，截止时间延后 extendS */
    extendWindowS: number;
    extendS: number;
    /** 停机期间截止的拍卖顺延到开服后多少秒（《系统流程补遗》1.3） */
    downtimeGraceS: number;
  };
  bounty: {
    minAmount: number;
    /** 手续费比例（S17） */
    feeRate: number;
    /** 支付 = 损失价值 × payoutRate */
    payoutRate: number;
    /** 伤害统计窗口（s） */
    damageWindowS: number;
  };
  npc: {
    /** 卖档、买档价格倍数和各档目标量比例（5.6） */
    sellTiers: number[];
    buyTiers: number[];
    tierShares: number[];
    /** 回补周期（s） */
    replenishS: number;
    /** 可购材料（中间材料、行星品）卖价再乘 */
    materialSellMult: number;
    /** 蓝图原件卖价 = 产品基准价 × 倍数 */
    blueprintMult: { ship: number; module: number };
  };
  repair: {
    /** 维修费 = 舰体基准价 × rate ×（装甲损失比例 × armorWeight + 结构损失比例 × structureWeight），向上取整，至少 minCoins */
    rate: number;
    armorWeight: number;
    structureWeight: number;
    minCoins: number;
  };
}

/** NPC 商人经营的物品（`config/npcMarket/*.yaml`，工程决定 15）。 */
export interface NpcMarketEntry {
  typeKey: string;
  /** 目标挂单量 Q */
  quantity: number;
  /** 每次回补比例 ρ */
  rho: number;
  /** 挂单的商行站：all（默认）= 每个有 NPC 商人的星域；core = 只在四个势力首都星域和万象星域（M4 新增蓝图原件，控制开服挂单量） */
  hubs?: 'all' | 'core';
  /** 只挂收购档，不向玩家出售。 */
  buyOnly?: boolean;
}

export type StationService = 'market' | 'fitting' | 'repair' | 'clone' | 'industry' | 'insurance';

export interface StationType {
  key: string;
  owner: 'faction' | 'wanxiang' | 'independent' | 'unflagged';
  model: string;
  radius: number;
  services: StationService[];
  /** 停靠期间使用本站的本地实时指挥终端。 */
  realtimeCommand?: boolean;
}

export interface Fitting {
  key: string;
  shipType: string;
  modules: string[];
  /** 改装件（M4 任务 4；改装件槽，modules 里只放武器、主动、被动） */
  rigs?: string[];
  /** 舱位物品（M4 任务 4）：无人机、舰载机中队、部署件 key → 数量 */
  bays?: Record<string, number>;
}

export type CrewGrade = 'recruit' | 'regular' | 'veteran' | 'elite';

export type NpcGroup = 'unflagged' | 'keeper' | 'swarm';
export type NpcGang = 'redCrow' | 'brokenAnchor' | 'ashBrotherhood';
export type NpcBehavior = 'raider' | 'tackler' | 'brawler' | 'ranged' | 'repair' | 'electronic' | 'summoner' | 'guard';

export interface NpcTactics {
  attackRangeM?: number;
  pursueRangeM?: number;
  /** 总耐久低于此比例时，尝试跃迁撤退。 */
  fleeBelow?: number;
  priority?: 'logistics' | 'miners' | 'warping' | 'small';
  /** 每秒恢复的装甲耐久点数。 */
  armorRegenPerS?: number;
  corrosion?: { damagePerS: number; durationS: number };
  /** 固定间隔或首次降到指定总耐久比例时召出增援。 */
  summon?: { wave: SiteWaveEntry[]; intervalS?: number; hpBelow?: number; limit?: number };
  pulse?: { intervalS: number; radiusM: number; damage: DamageVector; energyDrain?: number };
  alert?: { radiusM: number; threshold: number; wave: SiteWaveEntry[] };
}

export interface NpcLootEntry extends LootEntry {
  minTier?: number;
  maxTier?: number;
}

export interface NpcLootTable {
  rolls: number;
  pool: NpcLootEntry[];
  guaranteed?: Omit<LootEntry, 'weight'>[];
  /** 常规单位每抽的产出概率，由构建按站点 1～5 阶校准。 */
  rollChanceByTier?: number[];
}

export interface NpcType {
  key: string;
  /** 相对于基础舰型的三层耐久倍率，默认 1。 */
  durabilityScale?: number;
  group: NpcGroup;
  gang?: NpcGang;
  kind: 'ship' | 'structure' | 'fighter';
  visual: string;
  fitting: string;
  crewGrade: CrewGrade;
  behavior: NpcBehavior;
  tactics?: NpcTactics;
  /** 参与普通波次时的出现等级。 */
  minTier?: number;
  maxTier?: number;
  boss?: boolean;
  bounty: number;
  loot?: NpcLootTable;
  /** 站点明确标记的末波精英掉落。船员等级本身不会换用这张表。 */
  eliteLoot?: NpcLootTable;
}

export interface SiteWaveEntry {
  npc: string;
  count: number;
  /** 站点明确标记的精英单位，启用精英奖励表。 */
  elite?: boolean;
}

export interface SiteTemplate {
  key: string;
  group: NpcGroup;
  tier: number;
  waves: SiteWaveEntry[][];
  /** 精英判定命中时，将最后一波的这一种 NPC 晋升一艘。 */
  eliteNpc: string;
}

export type AnomalyZone = 'newbie' | ZoneKind;

export interface AnomalyTierReward {
  /** 普通配置波次的名义赏金，区域和指定精英另计。 */
  nominalBounty: number;
  trainingPoints: number;
  contribution: number;
}

export interface AnomalyConfig {
  countByBand: Record<SecurityBand, NumRange>;
  distribution: Record<AnomalyZone, { tiers: Partial<Record<number, number>>; groups: Partial<Record<NpcGroup, number>> }>;
  swarmQuadrantWeightMultiplier: number;
  keeperRelicWeightMultiplier: number;
  waveDelayS: number;
  despawnDelayS: number;
  /** 从清理完毕开始计时，随机选择同一星域的补点时刻。 */
  respawnDelayS: NumRange;
  eliteChance: number;
  clueChance: number;
  /** 下标 0 对应一级。 */
  rewardsByTier: AnomalyTierReward[];
}

/** M3 军队配置（《舰船装配与战斗设计》5.12，M3 拍板 1、2）；数据由任务 2 补齐 */
export interface MilitaryConfig {
  /** 规模上限（M4 改为按爵位） */
  limits: { ships: number; strength: number };
  /** 日租 = 兵力点 × rentPerStrength（《经济与产业设计》9.3） */
  rentPerStrength: number;
  /** 指挥官日薪 = wagePerLevel × 等级 */
  wagePerLevel: number;
  /** 可雇佣的舰型 key */
  hireable: string[];
  /** 指挥官升到 n+1 级所需累计经验（下标 0 = 升 2 级） */
  xpToLevel: number[];
  /** 指挥官特性：key → 中文名和修正器（与舰船修正器同一写法） */
  traits: Record<string, { name: string; lean: 'attack' | 'defense' | 'mobility' | 'logistics'; modifiers: { stat: string; op: 'add' | 'mul'; value: number; when?: string }[] }>;
  /** 每座有船坞的 NPC 空间站每天的待招募指挥官人数 */
  poolPerStation: number;
  /** 指挥官名字池（按势力：姓 / 名） */
  commanderNames: Record<string, { family: string[]; given: string[] }>;
  /** 舰队战术技能冷却（秒） */
  tacticCooldown: Record<string, number>;
}

// ———————————————— M4 势力内容 ————————————————

/**
 * 技能的每级效果（《成长、探索与 PvE 设计》1.3、《技能与配方全表》第 1 章“每级效果”）。实际效果 = value × 技能等级。
 * stat：舰船属性沿用 Modifier.attr 的写法（如 `maxSpeed`、`shieldHp`、`weaponDamage:S`、`hpAll`）；
 * 非舰船效果用 `组.名`（如 `market.orderLimit`、`market.brokerFee`、`industry.time`、`industry.lines`、`scan.strength`、
 * `command.attack`），完整清单由任务 2 写配置时定、构建时校验，任务 8 按 stat 读。
 */
export interface SkillEffect {
  stat: string;
  op: 'add' | 'pct';
  value: number;
  /** 只对某类对象生效（舰级 `frigate`、武器族 `turret`、尺寸 `S` 等），空 = 全部 */
  when?: string;
}

/** 技能（`config/skill/`，任务 2；《技能与配方全表》第 1 章 + 《成长、探索与 PvE 设计》1.3 合起来是完整清单） */
export interface SkillDef {
  key: string;
  /** 中文名 */
  name: string;
  category: SkillCategory;
  /** 难度系数 D，1～16 */
  difficulty: number;
  /** 前置：技能 key + 等级（构建时校验无环、引用存在） */
  prerequisites: { skill: string; level: number }[];
  /** 每级效果修正器 */
  effects: SkillEffect[];
  /** 解锁说明（按等级，界面显示；例如 战术指挥 1 级解锁齐射） */
  unlocks?: { level: number; text: string }[];
  /** 势力路线技能：只有效忠该势力时能注入和训练（1.3 ⑨） */
  faction?: FactionKey;
  /** 注入所需爵位级（路线技能 = 公民 1） */
  minRank?: number;
}

/** 技能书（物品 key → 技能，《成长、探索与 PvE 设计》1.5）；物品本身另在 itemType 里（category = skillbook） */
export interface SkillBookDef {
  /** 物品 key */
  key: string;
  skill: string;
  /** 游戏币（S05）或可用贡献（势力商店） */
  currency: 'coins' | 'contribution';
  price: number;
  /** 出售渠道：各空间站 NPC 商店 / 核心区和万象港 NPC 商店 / 势力商店 / 势力商店或万象港（远古学、遗物逆向学，需勋士） */
  sale: 'anyStation' | 'coreAndWanxiang' | 'factionShop' | 'factionShopOrWanxiang';
  minRank?: number;
}

/** 一种游玩训练点来源的数值（1.7 来源表）：按阶的写 perTier（下标 0 = 一阶），按量的写 per + amount */
export interface TrainingSourceRule {
  /** 固定点数（每日委托 3,000、每周军令 5,000、扫描定位每个 100 等） */
  amount?: number;
  /** 按阶（势力任务、异常空间、探索站点、世界事件的 参与 / 主力 / 首功） */
  perTier?: number[];
  /** 按量：每 per 单位（立方米、工时小时、成交额币）给 amount 点 */
  per?: number;
  /** 范围（运输合同 300～1,500、边境战役 1,500～6,000） */
  range?: { min: number; max: number };
  /** 单项每日上限（没有为空） */
  dailyCap?: number;
}

/** 训练点常数（任务 2；《成长、探索与 PvE 设计》1.2、1.6～1.10、6.1） */
export interface TrainingConstants {
  /** 第 L 级所需 = levelBase × D × levelMult^(L−1)（1,000 × D × 3^(L−1)） */
  levelBase: number;
  levelMult: number;
  /** 现实时间训练速度（点 / 小时） */
  realtimePerHour: number;
  /** 新手加速期：创建后 days 天内，D ≤ maxDifficulty 且目标等级 ≤ maxLevel 的技能 ×mult */
  newbieBoost: { days: number; mult: number; maxDifficulty: number; maxLevel: number };
  /** 闲置时间点最多存多少小时的量 */
  idleCapHours: number;
  queueMax: number;
  /** 储备池上限、游玩积累周上限 */
  reserveCap: number;
  weeklyEarnCap: number;
  /** 速训：周上限、阶梯单价（upTo = 本周已购到这个数为止用 price） */
  purchase: { weeklyCap: number; tiers: { upTo: number; price: number }[] };
  /** 后来者起步点：开服天数 × perServerDay，封顶 cap；只能注入 D ≤ maxDifficulty 且目标等级 ≤ maxLevel */
  starter: { perServerDay: number; cap: number; maxDifficulty: number; maxLevel: number };
  /** 低于全服活跃中位数 medianRatio 时：游玩上限 ×earnCapMult、速训单价 ×priceMult */
  catchup: { medianRatio: number; earnCapMult: number; priceMult: number };
  /** 游玩积累来源（key 用 skills/types 的 TrainingSource） */
  sources: Record<string, TrainingSourceRule>;
  /** 新角色起步技能（6.1）：所有背景共有 + 按背景（military / artisan / wanderer） */
  starterSkills: { common: { skill: string; level: number }[]; byBackground: Record<string, { skill: string; level: number }[]> };
  /** 新角色预填的推荐队列（6.1“技能队列预填一组推荐技能”） */
  starterQueue?: { skill: string; level: number }[];
}

/** 按爵位的 NPC 雇佣档（《经济与产业设计》9.8 NPC 雇佣；M4 工程决定 3） */
export interface HireTier {
  key: 'escort' | 'squadron' | 'fleet' | 'grandFleet';
  minRank: number;
  strengthCap: number;
  contributionPerDay: number;
  coinsPerDay: number;
}

/** 效忠、贡献、爵位、声望常数（《势力爵位与领地系统》3.1～3.5、第 5 章；《成长、探索与 PvE 设计》5.1、5.5、5.6、5.9；《经济与产业设计》9.3、9.8） */
export interface FactionConstants {
  /** 8 级爵位的累计贡献门槛（下标 = 爵位级） */
  rankThresholds: number[];
  /** 各势力的 8 级叫法（《世界观设定》第 3 章） */
  rankNames: Record<FactionKey, string[]>;
  /** 转投 / 重新效忠冷却（天） */
  rejoinCooldownDays: number;
  /** 被剥夺后回归恢复冻结累计贡献的比例（0.5） */
  strippedRestoreRatio: number;
  /** 捐献：每 coinsPerPoint 币估价折 1 点；周上限 = weeklyCapPerRank × (爵位级 + 1)，最多 weeklyCapMax */
  donation: { coinsPerPoint: number; weeklyCapPerRank: number; weeklyCapMax: number };
  /** 部门声望 0～max；每级奖励 +rewardPerLevel；完成任务按阶加 gainByTier；失败扣 failPenalty */
  deptStanding: { max: number; rewardPerLevel: number; gainByTier: number[]; failPenalty: number };
  /** 势力声望（5.9）：初始对出身势力 originInitial；任务按阶加 gainByTier；转投时对原势力 leavePenalty；范围 min～max */
  factionStanding: {
    originInitial: number; gainByTier: number[]; leavePenalty: number; min: number; max: number; dailyRecover: number;
    brokerDiscountPerStanding: number; brokerDiscountCap: number; serviceMin: number; hostileAt: number;
    anomalyGain: number; killPenalty: number; aggressionPenalty: number; declaringWar: number; peaceFloor: number;
  };
  restorationBonus: { rate: number; ageDays: number };
  /** 按爵位的雇佣档；平民、公民按“护卫”档 × commonerRatio（M4 工程决定 3） */
  hireTiers: HireTier[];
  commonerHireRatio: number;
  /** 各爵位的主要解锁（3.4、5.4，势力窗口列出；later = “后续版本”；任务 3 追加） */
  rankUnlocks?: { rank: number; text: string; later?: boolean }[];
}

/** 首次指引卡的一步（《NPC 与任务清单》4.2、4.3 最后一列） */
export interface GuideStepDef {
  text: string;
  /** 高亮的界面元素（客户端约定的元素编号，例如 `tracker.goto`、`overview.tab.combat`） */
  highlight?: string;
  /** 教程链第几步教过（做过就折叠成一行“你在教程里做过”） */
  tutorialStep?: number;
}

/** 任务模板（`config/mission/`，任务 3；《NPC 与任务清单》4.3） */
export interface MissionTemplateDef {
  key: MissionTemplateKey;
  category: MissionCategory;
  /** 可出现的阶 */
  tiers: MissionTier[];
  /** 步骤文本（最多三步，`{target}` 之类的占位由任务 12 填） */
  steps: string[];
  /** 失败条件键：timeout / targetEscaped / convoyLost / beaconLost / leftArea / cargoLost / kitLost / containerDestroyed */
  failRules: string[];
  /** 波次数范围（清剿 2～4、守点 3～5） */
  waves?: { min: number; max: number };
  /** 时限倍数（急件 = 正常路程 × 1.5 另算，写在 params 里） */
  timeLimitMult?: number;
  /** 押金（运输类）：按阶的固定值，或货物价值 × 比例 */
  deposit?: { perTier?: number[]; cargoValueRate?: number };
  /** 名称格式（“动作：对象”，`{target}` 占位） */
  titles: string[];
  /** 第一次的指引卡（3～5 步） */
  guide: GuideStepDef[];
  /** 模板专用参数（护送船队数、守点半径 20 km、离开 60 s、勘测星系数等） */
  params?: Record<string, unknown>;
  /** M4a 还不能正式做（依赖探索，任务 12 说明）：界面标“后续版本”，故事线里用“前往并停留”代替 */
  later?: boolean;
  /** 任务名“动作：对象”里的对象名候选（任务 3 追加） */
  targets?: string[];
  /** 开场白第 2、3 句的候选（交代目标、注意事项，4.5；占位见 tools/src/config/content.ts 的 MISSION_PLACEHOLDERS，任务 3 追加） */
  briefing?: { goal: string[]; caution: string[] };
}

/** 任务通用常数（任务 3；《成长、探索与 PvE 设计》5.1～5.3，《NPC 与任务清单》4.1、4.2） */
export interface MissionConstants {
  /** 时限（秒，下标 0 = 一阶） */
  timeLimitS: number[];
  /** 每阶基础奖励（游戏币、贡献、训练点） */
  rewards: { coins: number; contribution: number; trainingPoints: number }[];
  /** 类型系数（乘在游戏币上） */
  typeMult: Record<MissionCategory, number>;
  /** 限时内完成额外比例（0.1） */
  onTimeBonus: number;
  /** 无主区游戏币、贡献加成 */
  nullsecCoinBonus: number;
  nullsecContributionBonus: number;
  /** 同时最多几个代理人任务（5）、拒绝后换任务冷却（秒）、每段时间第一次拒绝不扣声望的窗口（秒） */
  maxAgentMissions: number;
  declineCooldownS: number;
  freeDeclineWindowS: number;
  /** 第一次做某种模板：额外训练点、时限倍数 */
  firstTime: { trainingPoints: number; timeLimitMult: number };
  /** 每日委托：个数、全完成奖励（训练点；贡献 = contributionPerRank × (爵位级 + 1)） */
  daily: { count: number; trainingPoints: number; contributionPerRank: number };
  /** 每周军令：个数、训练点、按爵位级的贡献（下标 = 爵位级，平民为 0） */
  weekly: { count: number; trainingPoints: number; contributionByRank: number[] };
  /** 距离：一、二阶最多 lowTierJumps 跳，三阶以上最多 highTierJumps 跳 */
  lowTierJumps: number;
  highTierJumps: number;
  /** 能接的代理人阶（下标 = 爵位级，5.4） */
  tiersByRank: MissionTier[][];
}

/** 取名规则（《NPC 与任务清单》3.2）：format 用 `{title}{family}{given}{node}{hive}` 之类的占位 */
export interface NameRule {
  format: string;
  family?: string[];
  given?: string[];
  titles?: string[];
  extra?: Record<string, string[]>;
}

/** 代理人生成规则（任务 3；《NPC 与任务清单》3.1、3.2，《成长、探索与 PvE 设计》5.1、5.4） */
export interface AgentRules {
  /** 每座有任务的空间站几名代理人 */
  perStation: { min: number; max: number };
  /** 按地点类型的代理人阶（新手星系一阶、核心区一～三阶、封地区三～四阶、首都和边境四～五阶） */
  tiersByArea: Record<'newbie' | 'core' | 'fief' | 'capital' | 'border', MissionTier[]>;
  /** 部门权重和各部门会给的模板 */
  deptWeights: Record<AgentDept, number>;
  deptTemplates: Record<AgentDept, MissionTemplateKey[]>;
  /** 按势力的取名规则、开场白口吻模板（4.5，≤ 3 句） */
  names: Record<FactionKey, NameRule>;
  intros: Record<FactionKey, string[]>;
  /** 万象港中立代理人（5.7、5.9）：所有人可接；standingByTier[阶 − 1] = 接该阶需要的万象商会声望 */
  wanxiang: {
    tiers: MissionTier[];
    standingByTier: number[];
    deptWeights: Partial<Record<AgentDept, number>>;
    deptTemplates: Partial<Record<AgentDept, MissionTemplateKey[]>>;
    names: NameRule;
    intros: string[];
  };
}

/** 势力商店的一项（`config/factionShop/`，任务 3；《经济与产业设计》9.3、9.8） */
export interface FactionShopEntry {
  key: string;
  /** 哪个势力的商店；all = 四个势力都有 */
  faction: FactionKey | 'all';
  typeKey: string;
  quantity: number;
  /** 可用贡献价 */
  contribution: number;
  /** 游戏币部分（S07，专属舰 = 基准价 × 1.0） */
  coins: number;
  minRank: number;
  /** 部门商店：要求的部门声望 */
  dept?: AgentDept;
  deptLevel?: number;
}

/** 故事线的一个任务（《故事线任务脚本》） */
export interface StoryTaskDef {
  index: number;
  template: Exclude<MissionTemplateKey, 'story'>;
  /** 目标说明 */
  goal: string;
  /** 地点类型（生成时按玩家势力的星图挑具体星系），如 newbie、newbieAdjacent、coreEdge、capital、borderFief、nearWild */
  location: string;
  /** 开场白第一句（其余两句按模板生成） */
  line: string;
  params?: Record<string, unknown>;
  /** 继续在上一关现场执行，保留已经定位的坐标。 */
  continueAt?: boolean;
  /** 本关采用不同于本章爵位的难度。 */
  tier?: number;
  branch?: { key: string; text: string; title?: string; recipient?: string }[];
  /** M4a 用“前往并停留”代替的探索类目标（任务 12 说明） */
  simplified?: boolean;
  /** simplified 时 M4a 显示的目标文本（带“简化目标”标注）和停留秒数（任务 3 追加） */
  simplifiedGoal?: string;
  simplifiedStayS?: number;
}

/** 故事线的一章（`config/storyline/`，任务 3；key = `${faction}_${chapter}`） */
export interface StoryChapterDef {
  key: string;
  faction: FactionKey;
  chapter: number;
  title: string;
  /** 解锁爵位级（公民 1 … 伯爵 5） */
  unlockRank: number;
  /** 代理人（名字和头衔） */
  agent: string;
  /** 章节称号 */
  titleReward: string;
  bonusItems?: { typeKey: string; quantity: number }[];
  tasks: StoryTaskDef[];
  /** 代理人所在地点类型（同 StoryTaskDef.location，第 1 章都在新手星系；任务 3 追加） */
  agentLocation?: string;
  /** 本阶段不开放（第 2～5 章，界面显示“后续版本”；任务 3 追加） */
  later?: boolean;
}

/** 掉落条目（《技能与配方全表》第 3 章的写法） */
export interface LootEntry {
  typeKey: string;
  weight: number;
  quantity: { min: number; max: number };
  /** 蓝图拷贝每份可用的制造次数。 */
  runs?: number;
}

/** 探索站点模板（`config/site/`，任务 3；《成长、探索与 PvE 设计》3.3～3.5）。异常空间仍用 SiteTemplate */
export interface ExplorationSiteTemplate {
  key: string;
  kind: Exclude<SiteKind, 'anomaly' | 'mission'>;
  tier: number;
  band: SignalBand;
  /** 只在裂隙中生成，常规星系的信号配额不选用。 */
  riftOnly?: boolean;
  /** 容器（数据、遗迹站点） */
  containers?: { count: { min: number; max: number }; minigame: MinigameKind; rolls: number; loot: LootEntry[] };
  /** 守卫波次（个别数据站点、30% 资源点、战斗点 3 波 + 首领） */
  guards?: SiteWaveEntry[][];
  /** 带守卫的概率（资源点 0.3） */
  guardChance?: number;
  /** 资源点的矿种和储量 */
  resources?: { typeKey: string; units: number }[];
  /** 首领掉落、追踪线索概率（战斗点） */
  boss?: { npc: string; loot: LootEntry[]; clueChance: number; escorts?: SiteWaveEntry[] };
  /** 站点显示名候选（定位后显示，如“废弃数据中继”；任务 3 追加） */
  names?: string[];
}

/** 信号刷新与扫描常数（任务 3；《成长、探索与 PvE 设计》3.1、3.2、3.4、3.5，《宇宙结构与社交设计》7.2） */
export interface SignalConstants {
  /** 各级站点的隐匿度 H（下标 0 = 一级）；裂隙入口、漂移出口；裂隙内部 +innerBonus */
  hiddennessByTier: number[];
  riftHiddenness: number;
  riftInnerBonus: number;
  /** 每星系同时存在的隐藏信号数和站点等级（按区域类型） */
  perSystem: Record<'newbie' | 'core' | 'fief' | 'nearWild' | 'deepWild', { min: number; max: number; tiers: number[] }>;
  /** 信号存在时长（小时）、站点完成后消失（秒）、补位等待（小时） */
  lifetimeH: { min: number; max: number };
  completedLingerS: number;
  respawnDelayH: { min: number; max: number };
  scan: {
    /** 舰载全向：耗时、冷却（秒）、初始强度上限（%） */
    systemDurationS: number;
    systemCooldownS: number;
    systemMaxStrength: number;
    /** 探针：一次扫描耗时（秒）、寿命（秒）、最多几个、可选半径（AU） */
    probeScanS: number;
    probeLifetimeS: number;
    maxProbes: number;
    radiiAu: number[];
    /** 探测强度 P = baseStrength × (1 + 技能) × 发射器系数 × 舰船加成 × 植入体 */
    baseStrength: number;
    launcherMult: { standard: number; improved: number; advanced: number };
    /** 单个探针贡献 c = probeFactor × (P ÷ H) × (1 ÷ R) × (1 − 0.5 × (d ÷ R)²) × 频段系数 */
    probeFactor: number;
    bandMult: { wide: number; right: number; wrong: number };
    /** 按覆盖探针数的强度上限（1、2、3、≥4 个） */
    capsByProbes: number[];
    /** 定向扫描：角度、距离范围 */
    directional: { minAngleDeg: number; maxAngleDeg: number; minRangeAu: number; maxRangeAu: number; cooldownS: number };
  };
  minigames: {
    spectrum: { byTier: { length: number; symbols: number }[]; baseAttempts: number; timeS: number; lockS: number; destroyAfterFailures: number };
    circuit: { byTier: { size: number; terminals: number; locked: number; damaged: number }[]; stepMult: number; chargesPerActivation: number };
    /** 容器操作距离（m） */
    containerRangeM: number;
  };
}

/** 军团职位预设（8.2 预设职位；permissions 写 `*` = 除军团长专属外全部） */
export interface CorpRolePreset {
  key: string;
  name: string;
  permissions: (CorpPermission | '*')[];
}

/** 军团常数（任务 3 或 7 写 `config/corp/constants.yaml`；《宇宙结构与社交设计》第 8 章） */
export interface CorpConfig {
  /** 创建费（S15）、最低爵位级、人数上限 */
  createFee: number;
  minRank: number;
  memberMax: number;
  nameLength: { min: number; max: number };
  tickerLength: { min: number; max: number };
  /** NPC 空间站办公室周租（S15） */
  officeRentPerWeek: number;
  /** 退出后多久不能再加入同一军团（秒）、申请过期（秒）、解散冷静期（秒） */
  rejoinCooldownS: number;
  applicationExpireS: number;
  disbandCooldownS: number;
  /** 成员税默认 / 上限，贡献税上限（小数） */
  tax: { default: number; max: number; contributionMax: number };
  /** 军团长未上线多少天后副军团长可接任 */
  leaderInactiveDays: number;
  /** 仓库日志、钱包流水保留天数 */
  hangarLogDays: number;
  walletLogDays: number;
  /** 预设职位（创建军团时生成） */
  roles: CorpRolePreset[];
}

/** 教程链的一步（`config/mission/tutorial.yaml`，任务 3 追加；《成长、探索与 PvE 设计》6.2，M4 拍板 5） */
export interface TutorialStepDef {
  /** 1～22 */
  step: number;
  /** 步骤键（完成条件由任务 14 按 key 判定，如 `wake`、`undock`、`mine`） */
  key: string;
  title: string;
  /** 要做什么 */
  text: string;
  /** 学到什么 */
  learn: string;
  contribution: number;
  trainingPoints: number;
  /** 游戏币奖励（F02） */
  coins?: number;
  /** 物品奖励（bound = 绑定，不能交易；runs = 蓝图拷贝次数，只用于蓝图，不写 = 原件） */
  items?: { typeKey: string; quantity: number; bound?: boolean; runs?: number }[];
  /** 完成后升到的爵位级（第 22 步升公民 1） */
  rankUp?: number;
  /** 完成条件的参数（采集 1,000 m³、击毁 3 个靶机等） */
  params?: Record<string, unknown>;
}

/** NPC 模板消息（`config/agent/messages.yaml`，任务 3 追加；《故事线任务脚本》第 5 章）。占位用中文 `{势力名}{星球名}{玩家名}{星系名}{据点名}{编号}` */
export interface NpcMessageDef {
  event: string;
  /** 频道：local / faction / private */
  channels: string[];
  /** 按说话方：四个势力，或 unflagged（无旗者） */
  lines: Partial<Record<FactionKey | 'unflagged', string[]>>;
}

// —— M5 封地、殖民地、建筑（任务 1 定类型；任务 2 领地与贵族、任务 3 行星产品与殖民地、任务 4 建筑换成真实配置）——

/** 一种封地的数值（《经济与产业设计》9.8；`config/territory/`，任务 2） */
export interface FiefKindConfig {
  /** 竞拍资格：军团长爵位级（男爵 3、伯爵 5、公爵 7） */
  minRank: number;
  /** 起拍价（可用贡献） */
  startPrice: number;
  /** 持有当量（星球 1、星系 5、星域 20） */
  planetEquiv: number;
  /** 每周贡赋：贡献 */
  tributeContribution: number;
  /** 每周贡赋：资源（物品 key → 数量；燃料棒、口粮） */
  tributeResources: Record<string, number>;
  /** 免役金（每次征召，游戏币；征召随 M6，M5 只显示） */
  exemptionFee: number;
}

/** 竞拍参数（拍板 3；工程决定 4） */
export interface AuctionConstants {
  /** 截止：周几（0 周日 … 4 周四）和 UTC 小时（周四 12:00） */
  closeWeekday: number;
  closeHourUtc: number;
  /** 截止前这么多秒内出价，截止推到出价后这么多秒（600） */
  antiSnipeS: number;
  /** 最低加价：当前价 × 比例，至少 minIncrement 点（0.05、100） */
  minIncrementRatio: number;
  minIncrement: number;
  /** 每周批次：未封出封地 × 比例（0.1，离核心近的优先） */
  batchRatio: number;
  /** 停机期间到期的拍卖顺延到开服后这么多秒（1,800，《系统流程补遗》1.3） */
  shutdownGraceS: number;
}

/** 封地常数（`config/territory/constants.yaml`，任务 2；《经济与产业设计》9.8，M5 计划工程决定 3、7、10、11） */
export interface TerritoryConfig {
  fiefs: Record<'planet' | 'system' | 'region', FiefKindConfig>;
  /** 第 n 块的贡赋系数 1 + step × (n − 1)（0.15） */
  nthMultiplierStep: number;
  /** 上级留存比例（0.3），其余上缴 */
  retainRatio: number;
  /** 持有上限的爵位基础：爵位级 → 星球当量（男爵 2、子爵 4、伯爵 10、侯爵 15、公爵 40） */
  holdingCapBase: Record<number, number>;
  /** 近 poolWindowDays 天转入贡献池的量 ÷ poolCapDivisor（向下取整）加到上限（10,000、30） */
  poolCapDivisor: number;
  poolWindowDays: number;
  /** 连续欠缴满这么多周收回（3） */
  revokeOverdueWeeks: number;
  auction: AuctionConstants;
  /** 领主税（工程决定 10）：交易附加税上限 3%；设施费中 1% 转给领主；领主加收生产税上限 5% */
  lordTax: { marketSurchargeMax: number; productionShare: number; productionSurchargeMax: number };
  /** 殖民地出口税（工程决定 11）：NPC 直辖 5%、NPC 贵族封地 10%（暂定）、玩家封地领主设定上限 15% */
  exportTax: { npcDirect: number; nobleFief: number; playerMax: number };
}

/** 星球开发的一级投入（《经济与产业设计》10.1） */
export interface PlanetDevLevelRow {
  /** 目标等级 1～10 */
  level: number;
  /** 方向专用高级品数量 */
  specialQty: number;
  /** 中级品（任选）数量 */
  midQty: number;
  coins: number;
  buildTimeS: number;
}

/** 星球开发（`config/territory/planetDev.yaml`，任务 2；《经济与产业设计》第 10 章，M5 计划工程决定 9、拍板 5） */
export interface PlanetDevConfig {
  /** 下标 0 = 1 级，共 10 级 */
  levels: PlanetDevLevelRow[];
  /** 每个方向的等级上限 = 潜力星级 × capPerStar，最高 maxLevel（2、10） */
  capPerStar: number;
  maxLevel: number;
  /** 方向专用高级品：人口 殖民补给箱、产业 建筑预制模块、科研 精密仪器、防御 防御工事组件（键 pop / ind / res / def） */
  specialItem: Record<'pop' | 'ind' | 'res' | 'def', string>;
  /** 可以充当“中级品（任选）”的物品 key */
  midItems: string[];
  /** 人口税收（每天，按当前等级取总额；下标 0 = 1 级，整币） */
  popTaxPerDay: number[];
  /** 势力兵力上限：每颗星球基础 + 人口等级 × 每级（10、10；M6 玩家势力用） */
  forceBase: number;
  forcePerPopLevel: number;
  /** 维持物资（每级每天，按等级累加）：方向 → 物品 key → 数量 */
  upkeepPerLevel: Record<'pop' | 'ind' | 'res' | 'def', Record<string, number>>;
  /** 产业加成（每级）：殖民地开采 +5%、制造时间 −2%、精炼产率 +0.3%（作用范围按拍板 5） */
  industry: { colonyYield: number; manufactureTime: number; refineYield: number };
  /** 科研加成（每级）：研究 / 发明 / 逆向时间 −3%、发明成功率 +0.5%（绝对值）；每级每天产出通用研究数据 */
  research: { researchTime: number; inventionChance: number; dataPerLevelPerDay: number; dataItem: string };
  /** 连续缺货这么多天降 1 级（7） */
  shortageDemoteDays: number;
  /** 建设时间 × (1 − 每级 × 领地治理等级)（0.04） */
  governanceSkill: string;
  governanceTimeReduction: number;
  /** 开服初始等级 = 上限 × 比例（四舍五入；《战略 AI 与开服状态》第 3 章第 4 条）：核心区（含万象、新手星系）0.6、封地区 0.3、无主区 0 */
  initialRatio: { core: number; fief: number; wild: number };
  /** 星球被攻占时每个方向降 20%（至少 1 级，M6） */
  captureLossRatio: number;
}

/** 防御开发等级表的一行（《舰船装配与战斗设计》9.1，星球系数为 1 时的值） */
export interface DefenseDevRow {
  level: number;
  shieldEhp: number;
  heavyTurrets: number;
  aaTurrets: number;
  /** 驻守舰队上限（战力值） */
  garrisonCap: number;
  /** 占领时长（s，不乘星球系数） */
  captureTimeS: number;
}

/** 防御开发（`config/territory/defense.yaml`，任务 2；星球系数 = 防御基础值 ÷ 100 × 区域系数，《宇宙结构与社交设计》3.2） */
export interface DefenseDevConfig {
  /** 下标 = 等级 0～10 */
  rows: DefenseDevRow[];
  /** 区域系数：首都星系 3、其他核心星系 2、封地区 1、无主区 1（新手星系、万象不计算） */
  zoneCoef: { capital: number; core: number; fief: number; wild: number };
  /** 占领时长加成（s，M6）：势力核心区 +1 h、首都星系 +2 h */
  captureExtraS: { core: number; capital: number };
}

/** NPC 贵族（`config/noble/`，任务 2；《战略 AI 与开服状态》第 2 章，《经济与产业设计》8.5，M5 计划工程决定 5、6，拍板 4） */
export interface NobleConfig {
  /** 每个势力各爵位人数：爵位级 → 人数（公爵 2、侯爵 3、伯爵 6、子爵 9、男爵 20） */
  countByRank: Record<number, number>;
  /** 性格系数区间（出价上限 = 估值 × 性格，0.8～1.2） */
  personality: { min: number; max: number };
  /** 按势力的取名规则 */
  names: Record<FactionKey, NameRule>;
  /** 估值（拍板 4）：星球 = 起拍价 × clamp(潜力星级之和 ÷ potentialDivisor, min, max) × (1 + perDevLevel × 开发等级之和) */
  valuation: { potentialDivisor: number; potentialMin: number; potentialMax: number; perDevLevel: number };
  /** 每件拍品参与的贵族数上限（3） */
  maxBiddersPerLot: number;
  /** 玩家超价后贵族跟价的延迟区间（s，60～600） */
  followDelayS: { min: number; max: number };
  /** 贵族采购单价格 = 常态价 × 1.05～1.15 */
  buyOrderPremium: { min: number; max: number };
  /** 每隔这么多天按持有封地可能升 1 级（60） */
  promoteEveryDays: number;
  /** 开服时封给贵族的封地比例（0.7） */
  worldInitShare: number;
}

/** 行星加工配方（《经济与产业设计》1.6、2.5；`config/colony/`，任务 3）。约定 key = 产品 key */
export interface PlanetaryRecipeDef {
  key: string;
  product: string;
  /** 产品等级 1～3 */
  tier: number;
  /** 每周期投入：物品 key → 数量 */
  inputs: Record<string, number>;
  outputQuantity: number;
  /** 周期（s）：初级 3,600、中级 7,200、高级 14,400 */
  cycleS: number;
  /** 在哪种加工厂里做 */
  facility: 'basicPlant' | 'advancedPlant' | 'highTechPlant';
}

/** 殖民地设施（2.5） */
export interface ColonyFacilityDef {
  /** 占槽 */
  slots: number;
  /** 建造费（整币，S12） */
  cost: number;
  /** 仓储、发射台容量（m³） */
  capacityM3?: number;
}

/** 殖民地常数（`config/colony/constants.yaml`，任务 3；《经济与产业设计》2.5，M5 计划工程决定 11） */
export interface ColonyConfig {
  /** 星球类型 → 可开采原料（物品 key；遗迹星球为空，不能建殖民地） */
  planetResources: Record<PlanetKind, string[]>;
  /** 势力特产（奥瑟里亚领土的类地、海洋星球另可开采孢质，1.9；没有可为空） */
  specialResources: { faction: FactionKey; planetTypes: PlanetKind[]; resource: string }[];
  /** 指挥中心：等级 1～5 的槽位、升级费（下标 0 = 1 级，1 级免费） */
  command: { slotsByLevel: number[]; upgradeCost: number[] };
  facilities: Record<'extractor' | 'basicPlant' | 'advancedPlant' | 'highTechPlant' | 'storage' | 'launchpad', ColonyFacilityDef>;
  /** 开采：基础产量 300 / 小时；程序时长（天）与系数；浓度图格数、开服浓度区间、枯竭 / 恢复（每天，绝对值）、下限 */
  extraction: {
    basePerHour: number;
    programs: { days: number; factor: number }[];
    cells: number;
    initial: { min: number; max: number };
    depletionPerDay: number;
    recoveryPerDay: number;
    floor: number;
  };
  /** 殖民地上限 = base + 技能等级（行星开发） */
  limit: { base: number; skill: string };
  /** 发射台 ↔ 轨道货站转运时间（s，300） */
  transferS: number;
  /** 舰船与轨道货站互转的距离（m，50,000） */
  orbitalRangeM: number;
  /** NPC 空间站“行星加工”设施费（0.02，S03） */
  stationProcessingFee: number;
}

/** 炮台参数（《舰船装配与战斗设计》9.3） */
export interface TurretSpec {
  hp: { shield: number; armor: number; structure: number };
  dps: number;
  optimalM: number;
  falloffM: number;
  tracking: number;
  signatureRes: number;
  /** 每次最多同时打几个目标（重型 1、防空 3） */
  maxTargets: number;
  /** 锁定时间（s，5） */
  lockS: number;
}

/** 建筑类型（`config/structureType/`，任务 4；《经济与产业设计》4.9、《舰船装配与战斗设计》9.6；key 见 structure/types STRUCTURE_TYPE_KEYS） */
export interface StructureTypeDef {
  key: string;
  size: StructureSize;
  /** 造价（基准价，整币） */
  price: number;
  deployTimeS: number;
  fuelPerHour: number;
  placements: StructurePlacement[];
  hp: { shield: number; armor: number; structure: number };
  /** 全部抗性（0.25） */
  resist: number;
  turretSlots: { heavy: number; aa: number };
  functions: StructureFunction[];
  /** 军团办公室上限（小 3、中 10、大不限 = null；没有办公室为 0） */
  officeLimit: number | null;
  /** 建筑套件物品 key */
  kitItem: string;
  /** 独立炮台用哪种炮台参数 */
  turret?: 'heavy' | 'aa';
  /** M5 不做（拍板 6），界面灰色“后续版本” */
  later?: boolean;
  /**
   * 模型和图标的基础名（任务 4 追加）：按业主军团所属势力取 `素材/场景物体/<model>_<势力中文名>.glb`、
   * `素材/图标/建筑/<model>_<势力中文名>.png`（势力中文名见 FACTION_NAME）
   */
  model?: string;
}

/** 建筑常数（`config/structureType/constants.yaml`，任务 4；M5 计划工程决定 12、13） */
export interface StructureConstants {
  /** 设施位：每颗星球 3 个、每颗卫星 1 个 */
  slotsPerPlanet: number;
  slotsPerMoon: number;
  /** 部署、加燃料、取矿、拆除时舰船离星球或卫星的距离上限（m，50,000） */
  rangeM: number;
  /** 部署中血量比例（0.5） */
  deployHpRatio: number;
  /** 部署时间 × (1 − 每级 × 部署工程等级)（0.05） */
  deploySkill: string;
  deploySkillReduction: number;
  /** 拆除读条 = 部署时间 × 比例（0.5） */
  unanchorTimeRatio: number;
  /** 燃料棒物品 key、扣燃料的间隔（s，60）、连续没油自毁天数（7） */
  fuelItem: string;
  fuelTickS: number;
  selfDestructDays: number;
  turrets: { heavy: TurretSpec; aa: TurretSpec };
  /** 炮台把这么多秒内攻击过本建筑或本军团成员的算作攻击者（900） */
  aggressionWindowS: number;
  /** 监听站视野：所在星系及几跳、规模误差（3、0.2） */
  listening: { jumps: number; sizeError: number };
  /** 采矿设施：每小时 m³、设施仓库 m³（100、10,000） */
  mining: { m3PerHour: number; storageM3: number };
  /** 玩家空间站服务（工程决定 13） */
  playerStation: {
    refineBase: number;
    refineBaseLarge: number;
    engineering: { timeReduction: number; materialReduction: number };
    engineeringLarge: { timeReduction: number; materialReduction: number };
    /** 业主费上限：工程中心 10%、精炼厂 5%；市场交易附加税 5%、挂单附加费 3%（归业主） */
    ownerFeeMax: { engineering: number; refinery: number; marketTax: number; brokerFee: number };
    /** 市场系统回收：交易税 0.01（S01）、挂单费 0.005（S02） */
    market: { salesTax: number; brokerFee: number };
    /** 系统回收（0.005，S03） */
    systemFee: number;
  };
  /** 建筑套件体积（m³，按尺寸，工程决定 12：小 5,000、中 20,000、大 80,000） */
  kitVolume: Record<StructureSize, number>;
}

// —— M6 建国与战争（任务 1 定类型；任务 2 建国、攻占、补给、指挥官、通知，任务 3 NPC 军队、战略 AI、经济大类换成真实配置）——

/** 区间（含两端） */
export interface NumRange {
  min: number;
  max: number;
}

/** 玩家势力常数（`config/nation/`，任务 2；《势力爵位与领地系统》第 6、7 章，《宇宙结构与社交设计》9.2，《经济与产业设计》9.4、9.7；工程决定 4～7） */
export interface NationConfig {
  /** 势力核心、超级船坞的建筑类型 key（造价、部署时间、燃料、炮台位在 structureTypes） */
  coreStructureType: string;
  superShipyardStructureType: string;
  /** 建国的军团长最低爵位（男爵 3） */
  minLeaderRank: number;
  /** 建国换算的保底爵位（9.2）：副军团长 5、其他官员 3、成员 2、新成员 1；领袖视为 leaderRank（7） */
  floorRanks: Record<FoundingRoleTier, number>;
  leaderRank: number;
  /** 职务最低爵位（9.2）：军务 4、军需 3、金库 5、外交 5、科技 4 */
  postMinRank: Record<NationPost, number>;
  /** 势力名称、爵位名称长度（爵位名 2～6 字） */
  nameLength: NumRange;
  rankNameLength: NumRange;
  /** 领地维持费 S11（9.4）：每颗星球每天 perPlanet × (1 + growth × (星球数 − 1))（20,000、0.05） */
  upkeep: { perPlanet: number; growth: number };
  /** 军饷 S09（9.4）：每天 = (船体 + 装配包)基准价 × dailyRate × (1 + scalePerPlanet × max(0, 星球数 − scaleFrom))（0.002、0.02、10） */
  wages: { dailyRate: number; scalePerPlanet: number; scaleFrom: number };
  /** 欠饷：低落、崩溃、解散的天数（1、3、7，工程决定 7） */
  arrears: { lowDays: number; brokenDays: number; disbandDays: number };
  /** 船坞招募（9.4）：招募费 = 船体基准价 × feeRate（0.15，S09）；时间 = 制造时间 × timeRatio（0.5） */
  recruit: { feeRate: number; timeRatio: number };
  /** 兵力配额（工程决定 7）：按爵位档可申领的兵力点（minRank 起：勋士 6、子爵 40、伯爵 200、公爵 600）；周价区间（点 / 兵力点 / 周，0～10） */
  quota: { tiers: { minRank: number; points: number }[]; pricePerWeek: NumRange & { default: number } };
  /** 借用势力舰队（9.7）：单价（点 / 兵力点 / 天，0～10，默认 3）；可借规模按同一套爵位档；最长天数 */
  loan: { pricePerDay: NumRange & { default: number }; maxDays: number };
  /** 公共贡献库可选支出：抵扣专属研究数据，缩短直辖工程和超级船坞加装工期 */
  publicProjects: {
    researchDataShare: number;
    pointsPerResearchData: number;
    buildTimeReduction: number;
    pointsPerDevelopmentMaterial: number;
    superShipyardPoints: number;
  };
  /** NPC 势力的“贡献雇佣”（工程决定 7）：10 点 / 兵力点 / 天，最低 100 点 / 天 */
  contributionHire: { perStrengthPerDay: number; minPerDay: number };
  /** 仓库兑换（9.7）：参考价 = 基准价 ÷ coinsPerPoint（7,000）；领袖标价在参考价 × ratio（1～3）之间 */
  exchange: { coinsPerPoint: number; ratio: NumRange };
  /** 捐献游戏币进金库的比例（0.5，其余记 S16） */
  donationTreasuryShare: number;
  /** 玩家势力贡赋（9.7，工程决定 6）：贡献部分 = NPC 标准 × (0.5～2)；游戏币部分 = 该封地星球税收 × (0～0.5)；留存 0.3；收回 24 h 后生效；欠缴 3 周收回 */
  tribute: { contributionMult: NumRange; coinShare: NumRange; retainRatio: number; revokeDelayS: number; overdueRevokeWeeks: number };
  /** 系统势力任务（9.7、PvE 5.8）：每天总数 = base + perMember × 成员数 + perPlanet × 星球数，封顶 cap（10、2、1、80）；奖励比例由领袖设 0～1 */
  tasks: { base: number; perMember: number; perPlanet: number; cap: number; rewardRatio: NumRange };
  /** 禅让确认的有效期（s） */
  abdicateExpireS: number;
}

/** 战争常数（`config/war/`，任务 2；《势力爵位与领地系统》第 8 章、4.9，《经济与产业设计》9.8，《宇宙结构与社交设计》5.2；工程决定 12、17、18、20、21） */
export interface WarConfig {
  /** 宣战：对 NPC（1,000 万 S14、成立满 7 天、准备 24 h）、玩家势力之间（300 万、24 h）、军团宣战（50 万 S15、24 h、持续 7 天） */
  declare: {
    npc: { fee: number; minAgeDays: number; prepareS: number };
    nation: { fee: number; prepareS: number };
    corp: { fee: number; prepareS: number; durationDays: number };
  };
  /** 停战期（天）：对 NPC 14；玩家之间 7～30 协商 */
  truceDays: { npc: number; nation: NumRange };
  /** 战争分数（8.5）：普通星球 10、星系首府 30、星域首府 100；每 killPerPower 战力值 1 分（1,000）；打退讨伐 20 */
  score: { planet: number; systemCapital: number; regionCapital: number; killPerPower: number; punitiveRepelled: number };
  /** 厌战度（8.5）：每损失 1% 国力 +2、每失去一颗星球 +3、每持续 7 天 +5、连续 7 天没有交战 −10；0～100 */
  weariness: { perPowerLossPct: number; perPlanetLost: number; perWeek: number; quietWeek: number; max: number };
  /** 和谈（8.5）：玩家领先且厌战度 ≥ 40 接受；厌战度 ≥ 70 即使玩家落后也接受；提议有效期（s） */
  peace: { acceptWhenLeading: number; acceptAlways: number; proposalExpireS: number };
  /** 和约条款（8.5）：每 10 分 1 颗普通星球、首府 × 3；赔款每分 10 万 */
  treaty: { pointsPerPlanet: number; capitalMult: number; reparationPerPoint: number };
  /** 招安（8.5 细则）：实力评分 ≥ 国力 × 0.3 或分数领先 ≥ 100；领袖爵位下限侯爵 6，持有星域为公爵 7；提议有效期（s） */
  amnesty: { strengthRatio: number; scoreLead: number; leaderRank: number; regionLeaderRank: number; proposalExpireS: number };
  /** 讨伐难度系数（8.3、8.5）：初始 0.8～1.2；玩家每攻占 5 颗星球上下限各 +0.05，最高 1.0～1.5；全面战争另加 fullWarBonus */
  difficulty: { initial: NumRange; stepPlanets: number; step: number; cap: NumRange; fullWarBonus: number };
  /** 讨伐（8.3、工程决定 18）：开战后 24 h 内第一支；之后 3～5 天一支；全面战争 2 天；提前 12～24 h 集结；第 n 支被打退的奖励 × 0.8^(n−1)，下限 0.2 */
  punitive: { firstWithinS: number; intervalDays: NumRange; fullWarIntervalDays: number; musterLeadS: NumRange; rewardDecay: number; rewardFloor: number };
  /** 实力评分（8.4，工程决定 17）：近 7 天平均；领土项每颗星球 100 + 开发等级合计 × 10 */
  strength: { windowDays: number; perPlanet: number; perDevLevel: number };
  /** 征召（4.9，工程决定 21）：提前 24 h；每个封臣 14 天最多 1 次；规模星球 10 / 星系 40 / 星域 150 兵力点；集结后 1 h 内到场、留 2 h；不响应声望 −1 */
  conscription: {
    noticeS: number;
    cooldownDays: number;
    perFief: Record<FiefKind, number>;
    arriveWithinS: number;
    stayS: number;
    standingPenalty: number;
  };
  /** 战争贡献（PvE 5.5，工程决定 20）：击毁敌舰按舰级、据点 3,000、守住 / 夺取星球 3,000、开疆（普通 5,000、富饶 10,000、遗迹 20,000）、响应征召 1,000～5,000；游戏币奖金 200 币 / 点（F08） */
  contribution: {
    killByClass: Partial<Record<ShipClassKey, number>>;
    outpost: number;
    planet: number;
    expansion: { normal: number; rich: number; relic: number };
    conscription: NumRange;
    coinsPerPoint: number;
  };
}

/** 星球攻占常数（`config/siege/`，任务 2；《舰船装配与战斗设计》9.2～9.5，工程决定 8、9；防御开发表与占领时长加成仍在 defenseDev） */
export interface SiegeConfig {
  /** 行星护盾（9.2）：覆盖半径 50 km；四类抗性 20%；10 min 没受伤后每分钟回充 2%；发生器装甲 / 结构 500k；被毁 24 h 重建 */
  shield: { radiusM: number; resist: number; rechargeDelayS: number; rechargePerMin: number; generator: { armor: number; structure: number }; rebuildS: number };
  /** 星球炮台参数（9.3；与 structure.turrets 同一写法，星球的可以单独调） */
  turrets: { heavy: TurretSpec; aa: TurretSpec };
  /** 守方加成（9.4）：己方星球 50 km 内守方三层抗性 +10%、维修量 +20% */
  defenderBonus: { rangeM: number; resistAdd: number; repairMult: number };
  /** 占领装置（9.5）：物品 key、部署距离 30 km、读条 120 s、血量、每 10 s 比较 50 km 内双方战力、被毁后每小时衰减 10% */
  device: {
    item: string;
    deployRangeM: number;
    deployS: number;
    hp: { shield: number; armor: number; structure: number };
    tickS: number;
    compareRangeM: number;
    decayPerHour: number;
  };
  /** 易主时每个开发方向降几级（工程决定 8：1；planetDev.captureLossRatio 是 M5 留下的另一种口径，任务 7 二选一并在报告里说明） */
  captureDevLoss: number;
  /** 无主星球原住守卫（工程决定 9）：站点强度（普通 3、富饶 4、遗迹 = 团队空间档）、清除后 7 天窗口 */
  guards: {
    tier: { normal: number; rich: number; relic: number };
    windowDays: number;
    /** （任务 2 追加）没有对应等级战斗点时（遗迹 = 团队空间档，M6 没有）改用哪一级战斗点的波次、每波数量乘几 */
    relicBase?: { tier: number; countMult: number };
  };
  /** 数值结算里星球防御折算战力值的口径（shared/src/formulas/siege.ts 读，实时与数值共用） */
  powerPerEhp: number;
  powerPerDps: number;
}

/** 补给与士气（`config/war/supply.yaml`，任务 2；《舰船装配与战斗设计》5.13，《舰队指挥与战略层设计》8.1，《经济与产业设计》8.3；工程决定 10） */
export interface SupplyConfig {
  /** 结算间隔（s，600） */
  tickS: number;
  /** 远征扣减：非己方领土交战每分钟 −1%、行军每小时 −2%；否则每小时恢复 20% */
  drain: { combatPerMin: number; marchPerHour: number };
  recoverPerHour: number;
  /** 己方带船坞的玩家空间站多少米内不扣（50 km） */
  shipyardRangeM: number;
  /** 算作“补给舰”的舰型 key（暂定：运输舰、后勤巡洋舰） */
  supplyShipTypes: string[];
  /** 档位（按补给值下限从高到低）：伤害、维修量倍率；断供档每小时减员比例（0.02） */
  bands: { min: number; damage: number; repair: number; attritionPerHour?: number }[];
  /** 士气修正：低落伤害 × 0.9；崩溃伤害 × 0.75、撤退阈值提前 0.2 */
  morale: { low: { damage: number }; broken: { damage: number; retreatShift: number } };
  /** 每兵力点每天的消耗（8.3）：平时燃料棒 2、中型弹药 10 发；交战或远征燃料棒 6、弹药 200 发 */
  consumption: { peace: { fuel: number; ammo: number }; war: { fuel: number; ammo: number } };
  /** 燃料棒、标准弹药箱的物品 key；每箱发数（100） */
  fuelItem: string;
  ammoItem: string;
  ammoPerBox: number;
}

/** 指挥官命运（`config/war/commanderFate.yaml`，任务 2；《舰船装配与战斗设计》8.5，工程决定 11） */
export interface CommanderFateConfig {
  /** 指挥座舰被毁：阵亡 0.4、被俘 0.3、逃脱 0.3 */
  chances: { killed: number; captured: number; escaped: number };
  /** 逃脱后休整（s，24 h） */
  restS: number;
  /** 俘虏自动释放（天，30） */
  autoReleaseDays: number;
  /** 劝降：每 24 h 一次，成功率 = base − perLevel × 等级（0.5、0.04），不低于 min */
  persuade: { intervalS: number; base: number; perLevel: number; min: number };
}

/** 一种通知事件的规则（12.1） */
export interface NotifyEventDef {
  level: NotifyLevel;
  /** 界面名（通知中心类型筛选用） */
  name: string;
  /** 合并键模板（12.3：事件类型 + 星球或舰队编号），例如 `planet:{planetId}`；缺省 = 不合并 */
  mergeKey?: string;
}

/** 通知（`config/notify/`，任务 2；《宇宙结构与社交设计》第 12 章，《操作与界面设计》第 7 章；工程决定 14；只有站内通知） */
export interface NotifyConfig {
  /** 事件类型表（键 = NOTIFY_EVENT_TYPES，构建时校验齐全） */
  events: Record<NotifyEventType, NotifyEventDef>;
  /** 合并窗口（s，600） */
  mergeWindowS: number;
  /** 站内通知保留天数 */
  keepDays: number;
}

/** NPC 部队编制的模板 key（《NPC 与任务清单》2.1、2.2）：巡逻中队 10 艘、标准舰队 30、主力舰队 60、近卫（主力编制，精英船员）、商船队 */
export type NpcFormationKey = 'patrol' | 'standard' | 'main' | 'guard' | 'convoy';

/** NPC 军队（`config/npcArmy/`，任务 3；《NPC 与任务清单》2.1～2.2，《战略 AI 与开服状态》1.4；工程决定 15、拍板 2、3） */
export interface NpcArmyConfig {
  /** 每个势力每种编制的舰型和数量（按势力路线比例换成本势力舰船；旗舰级按拍板 3 换成战列舰） */
  formations: Record<FactionKey, Record<NpcFormationKey, { typeKey: string; count: number }[]>>;
  /** 编制的船员等级 */
  crewGrade: Record<NpcFormationKey, CrewGrade>;
  /** 驻军比例（1.4）：首都星系 0.8、其他核心 0.5、邻境封地 0.5、其他封地 0.3（× 驻守上限） */
  garrisonRatio: { capital: number; core: number; border: number; fief: number };
  /** 驻军船员等级（驻军值参与数值结算时用） */
  garrisonCrewGrade: CrewGrade;
  /** 机动兵力：每势力标准舰队 6、主力舰队 2、首都近卫 1 */
  mobile: { standard: number; main: number; guard: number };
  /** NPC 指挥官：每势力 20 名、等级分布（权重） */
  commanders: { perFaction: number; levels: { level: number; weight: number }[] };
  /** 边境据点（2.5）：守军编制、血量、被毁后重建（s，24 h） */
  outpost: { garrison: NpcFormationKey; hp: { shield: number; armor: number; structure: number }; rebuildS: number };
  /** 商船队（拍板 7）：重装运输舰型 key、数量 2～6、每艘运量（大类单位）、护航编制 */
  convoy: { haulerType: string; haulers: NumRange; capacityPerHauler: number; escort: NpcFormationKey };
}

/** 战略 AI 的行动（《战略 AI 与开服状态》1.3、1.6、1.7） */
export type AiActionKey =
  | 'defend'
  | 'recover'
  | 'replenish'
  | 'borderCampaign'
  | 'punitive'
  | 'clearThreat'
  | 'expand'
  | 'peace'
  | 'amnesty'
  | 'declareWar'
  | 'openFiefs';
/** 领袖性格标签（1.3；《势力爵位与领地系统》2.7）：好战、保守、扩张、多疑、开放、重商 */
export type AiPersonality = 'warlike' | 'conservative' | 'expansive' | 'suspicious' | 'open' | 'mercantile';

/** 战略 AI（`config/strategyAi/`，任务 3；《战略 AI 与开服状态》第 1 章；工程决定 16、17、拍板 5） */
export interface StrategyAiConfig {
  /** 节奏：战略轮 600 s（四个势力错开）、重大决策 6 h */
  roundS: number;
  majorS: number;
  /** 紧迫度：防守固定 10；收复每天 +1 最多 8 */
  urgency: { defend: number; recoverPerDay: number; recoverMax: number };
  /** 星球价值：基础、首府 × 3、首都 × 5 */
  planetValue: { base: number; systemCapitalMult: number; capitalMult: number };
  /** 性格系数：性格 → 行动 → 系数（好战：边境战役、讨伐 1.5，和谈 0.6……） */
  personalities: Record<AiPersonality, Partial<Record<AiActionKey, number>>>;
  /** 派系系数：派系 key → 行动 → 系数 */
  factions: Record<string, Partial<Record<AiActionKey, number>>>;
  /** 开服领袖和当权派系，存库后由议会、派系与继任状态驱动。 */
  leaders: Record<FactionKey, { name: string; personalities: AiPersonality[]; faction: string }>;
  governance: import('../faction/governance').GovernanceConfig;
  /** 兵力分配：派出 = 预估所需 × 1.3；防守取来敌 × 1.2 */
  dispatchMult: number;
  defendMult: number;
  /** 战争储备：每天每颗星球 +50 */
  warReservePerPlanet: number;
  /** 边境战役（2.5）：每 2～3 天一场、6～24 h、目标 1～3 座据点、连续 2 场后可围攻、每条国境每 30 天最多易手 2 颗、开服第一周不打核心区 */
  borderCampaign: {
    firstCampaignDay: number;
    intervalDays: NumRange;
    durationH: NumRange;
    targets: NumRange;
    siegeAfter: number;
    flipLimit: { planets: number; days: number };
    noCoreDays: number;
  };
  /** 势力间关系（1.5）：宿敌两组战役频率 × 1.5、其他 × 0.7；连续 30 天没有战役降一档 */
  rivalry: { rivals: [FactionKey, FactionKey][]; rivalMult: number; otherMult: number; calmDays: number };
  /** 对玩家势力主动宣战（1.6）：威胁度 ≥ 0.15 且占了相邻无主星系 ≥ 3 */
  playerThreat: { ratio: number; adjacentSystems: number };
  /** 开拓无主区（1.7）：一半封贵族、一半进拍卖 */
  expandNobleShare: number;
  /** 经济事件调度（经济 8.6）：同时最多 3 个；事件 → 权重、持续天数 */
  economyEvents: { maxConcurrent: number; kinds: Partial<Record<EconomyEventKind, { weight: number; days: number }>> };
}

/** 一个经济大类（经济 8.1） */
export interface EconCategoryDef {
  key: string;
  name: string;
  group: EconCategoryGroup;
  /** 大类基准价（整币 / 单位） */
  basePrice: number;
  /** 军需大类（舰船、弹药、燃料棒、口粮）：短缺时发采购合同 */
  military?: boolean;
}

/** NPC 经济（`config/npcEconomy/`，任务 3；《经济与产业设计》第 8 章、5.6、11.4；工程决定 19、拍板 7） */
export interface NpcEconomyConfig {
  categories: Record<string, EconCategoryDef>;
  /** 物品 → 大类与折算系数（= 物品基准价 ÷ 大类基准价）；所有可交易物品都要映射（构建校验） */
  items: Record<string, { category: string; factor: number }>;
  /** 目标库存 = 平时日需求 × 30 天；短缺率限制 −0.5～0.8 */
  targetDays: number;
  shortage: NumRange;
  /** 平时产能 = 平时需求 × 1.1；前线星域矿业 × 0.5 */
  capacityMult: number;
  frontlineMiningMult: number;
  /** 消耗基准（8.3）：每级人口每天（大类 → 量：口粮 50、医疗包 20）；建筑每天（小 / 中 / 大 燃料棒 240 / 600 / 1,440）；民用基线（每星域每天，大类 → 量） */
  consumption: {
    perPopLevel: Record<string, number>;
    structure: Record<StructureSize, Record<string, number>>;
    civilPerRegion: Record<string, number>;
  };
  /** 物流（8.4）：过剩 s < −0.2、短缺 s > 0.3 时派商船队 */
  logistics: { surplus: number; shortage: number };
  /** 采购合同（8.4）：军需大类短缺率 > 0.4；价格 × 1.15；每份货值按阶（一阶 5 万、二阶 30 万、三阶 100 万、四阶 300 万）；有效期（s） */
  procurement: { threshold: number; priceMult: number; shareValueByTier: number[]; expireS: number };
  /** 经济事件效果（8.6）：补给危机目标库存 × 2；海盗封锁海盗活跃 × 3 */
  events: { supplyCrisisTargetMult: number; blockadeActivityMult: number };
  /** 物价指数篮子（11.4）：物品 key → 权重 */
  priceIndexBasket: Record<string, number>;
  /** 国力的物资库项 = 物资库总价值 ÷ 10,000 */
  powerDivisor: number;
}

export interface ConfigPack {
  technology?: import('../tech/spec').TechCatalogue;
  version: string;
  ships: Record<string, ShipType>;
  modules: Record<string, ModuleType>;
  fittings: Record<string, Fitting>;
  npcs: Record<string, NpcType>;
  sites: Record<string, SiteTemplate>;
  anomaly: AnomalyConfig;
  worldEvent: WorldEventConfig;
  raid: RaidConfig;
  /** 任务 12 接通后由配置构建工具装入。 */
  resourceCatalog?: ResourceCatalog;
  reactions?: ReactionConfig;
  relic?: import('../formulas/relic').RelicConfig;
  wreck: WreckConfig;
  security: import('../security/types').SecurityConfig;
  /** M7b 的舰体保险与克隆服务配置。 */
  insurance: import('../insurance/types').InsuranceConfig;
  clones: import('../clones/types').CloneConfig;
  items: Record<string, ItemType>;
  stations: Record<string, StationType>;
  names: Record<string, string>;
  /** 制造配方（按 RecipeDef.key，即产品 key） */
  recipes: Record<string, RecipeDef>;
  economy: EconomyConstants;
  /** NPC 商人表（按物品 key） */
  npcMarket: Record<string, NpcMarketEntry>;
  /** M3 军队配置（config/military/constants.yaml） */
  military: MilitaryConfig;
  // —— M4（任务 1 只放空占位，由任务 2、3 换成真实配置）——
  /** 技能（按 key，任务 2） */
  skills: Record<string, SkillDef>;
  /** 技能书（按物品 key，任务 2） */
  skillBooks: Record<string, SkillBookDef>;
  /** 训练点常数（任务 2） */
  training: TrainingConstants;
  boosters: import('../skills/boosters').BoosterConfig;
  /** 任务模板（按模板 key，任务 3） */
  missionTemplates: Record<string, MissionTemplateDef>;
  /** 任务通用常数（任务 3） */
  missionConstants: MissionConstants;
  /** 代理人生成规则（任务 3） */
  agentRules: AgentRules;
  /** 势力商店（按条目 key，任务 3） */
  factionShop: Record<string, FactionShopEntry>;
  /** 效忠、贡献、爵位、声望常数（任务 3，见交接说明） */
  faction: FactionConstants;
  /** 故事线（按 `${faction}_${chapter}`，任务 3） */
  storylines: Record<string, StoryChapterDef>;
  /** 探索站点模板（按 key，任务 3；异常空间仍在 sites） */
  explorationSites: Record<string, ExplorationSiteTemplate>;
  /** 信号刷新与扫描常数（任务 3） */
  signals: SignalConstants;
  /** 军团常数与预设职位 */
  corp: CorpConfig;
  /** 教程链 22 步（任务 3 追加，任务 14 用） */
  tutorial?: TutorialStepDef[];
  /** NPC 模板消息库（任务 3 追加） */
  npcMessages?: NpcMessageDef[];
  // —— M5（任务 1 只放空占位，由任务 2、3、4 换成真实配置）——
  /** 封地常数（任务 2） */
  territory: TerritoryConfig;
  /** 星球开发（任务 2） */
  planetDev: PlanetDevConfig;
  /** 防御开发表与区域系数（任务 2） */
  defenseDev: DefenseDevConfig;
  /** NPC 贵族（任务 2） */
  nobles: NobleConfig;
  /** 行星加工配方（按 key = 产品 key，任务 3） */
  planetaryRecipes: Record<string, PlanetaryRecipeDef>;
  /** 殖民地常数（任务 3） */
  colony: ColonyConfig;
  /** 建筑类型（按 key，任务 4） */
  structureTypes: Record<string, StructureTypeDef>;
  /** 建筑常数（任务 4） */
  structure: StructureConstants;
  // —— M6（任务 1 只放空占位，由任务 2（M6a）、任务 3（M6b）换成真实配置）——
  /** 玩家势力常数（任务 2） */
  nation: NationConfig;
  /** 战争常数（任务 2） */
  war: WarConfig;
  /** M7b 玩家势力仿制装备与融合舰型。 */
  fusion?: import('../nation/fusion').FusionConfig;
  /** 星球攻占常数（任务 2） */
  siege: SiegeConfig;
  /** 补给与士气（任务 2） */
  supply: SupplyConfig;
  /** 指挥官命运（任务 2） */
  commanderFate: CommanderFateConfig;
  /** 通知事件表与合并、限速参数（任务 2） */
  notify: NotifyConfig;
  /** NPC 部队编制、驻军、机动兵力、指挥官、据点、商船队（任务 3） */
  npcArmy: NpcArmyConfig;
  /** 战略 AI 权重与参数（任务 3） */
  strategyAi: StrategyAiConfig;
  /** 经济大类、物品映射、物资库与采购合同、物价指数篮子（任务 3） */
  npcEconomy: NpcEconomyConfig;
  /** 查看信息里的物品功能说明，按物品 key 索引。 */
  itemDescriptions?: Record<string, string>;
  /** 实时战斗容量：单场 NPC 上限、场外排队与战斗降速（《技术方案》3.5） */
  realtime: RealtimeConfig;
  /** 星图版本（星图数据包单独输出，客户端握手时一起比对） */
  mapVersion: string;
}

/** 实时战斗容量（config/realtime/constants.yaml，《技术方案》3.5）。只影响实时模拟的节奏，不改伤害规则。 */
export interface RealtimeConfig {
  /** 单个星系实时模拟里同时在场的 NPC 实体上限（含子舰群、无人舰、部署件）；超出的中队在场外排队 */
  npcEntityCap: number;
  /** 战斗降速（时间膨胀） */
  timeDilation: {
    /** 单个星系单步模拟的耗时预算（毫秒）；平滑后的耗时超过它就降速 */
    stepBudgetMs: number;
    /** 降速下限（模拟时间流速的最小比例） */
    minFactor: number;
    /** 负载回落后每步回升的比例（加到当前系数上，直到 1.0） */
    recoverPerStep: number;
    /** 耗时低于预算的这个比例时才开始回升（防止在预算附近来回抖动） */
    recoverBelow: number;
    /** 单步耗时的指数平滑系数（0～1，越大越跟手） */
    smoothing: number;
  };
}
