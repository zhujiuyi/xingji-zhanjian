/**
 * 配置表类型（《数据与协议规格》3.2）。键名与《舰船装配与战斗设计》第 2 章一致。
 * 单位：距离 m、速度 m/s、时间 s、质量 t、跃迁速度 AU/s。
 */

export type DamageType = 'kin' | 'therm' | 'exp' | 'cor';
export type DamageVector = Record<DamageType, number>;

/** 舰级。M2 新增 industrial（工业舰）、mining（采矿舰），可装中型模块（M2 工程决定 6）。 */
export type ShipClassKey = 'frigate' | 'destroyer' | 'cruiser' | 'industrial' | 'mining';
/** 四大势力，按顺时针顺序（《宇宙结构与社交设计》第 0 章）。 */
export type FactionKey = 'xuanqiong' | 'yaoguang' | 'nomos' | 'oseria';
export const FACTIONS: FactionKey[] = ['xuanqiong', 'yaoguang', 'nomos', 'oseria'];
export const FACTION_NAME: Record<FactionKey, string> = {
  xuanqiong: '玄穹',
  yaoguang: '曜光',
  nomos: '诺摩斯',
  oseria: '奥瑟里亚',
};
/** 模块尺寸。U = 通用，任何舰级都能装（M2 工程决定 6）。 */
export type ModuleSize = 'S' | 'M' | 'U';
export type SlotType = 'weapon' | 'active' | 'passive';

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
  key: string;
  class: ShipClassKey;
  slots: { weapon: number; active: number; passive: number; rig: number };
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
  /** 专用舱（m³，M2）：ore = 矿舱，只能放矿石 */
  holds?: { ore?: number };
  /** 采集船：武器槽只能装采集器（family = miner，《舰船与装备清单》1.2） */
  harvestOnly?: boolean;
}

export interface MissileSpec {
  speed: number;
  flightTime: number;
  explosionRadius: number;
  explosionVelocity: number;
}

export type ModuleFamily = 'turret' | 'missile' | 'shieldExtender' | 'armorPlate' | 'afterburner' | 'miner';

export interface ModuleType {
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
  /** 同类限装 1 个（推进器，《舰船与装备清单》3.1） */
  limitGroup?: 'propulsion';
  /** 采集器（M2）：每循环基础产量 m³、射程 m */
  harvest?: { m3: number; range: number };
}

export type ItemCategory = 'ship' | 'module' | 'ore' | 'mineral' | 'material' | 'blueprint' | 'crate';

/** 物品类型：舰船、模块由构建工具派生；M2 起加入矿石、矿物、可购材料、蓝图原件、密封货箱。 */
export interface ItemType {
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
  refine?: { batch: number; outputs: Record<string, number> };
  /** 蓝图原件：对应的产品 key */
  blueprintOf?: string;
  /** NPC 商人：可买可卖 / 只收购 / 不经营（工程决定 15） */
  npcTrade: 'buySell' | 'buyOnly' | 'none';
  /** 能否上市场和合同（绑定物品、密封货箱为 false） */
  tradable: boolean;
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
}

export type StationService = 'market' | 'fitting' | 'repair' | 'clone' | 'industry' | 'insurance';

export interface StationType {
  key: string;
  owner: 'faction' | 'wanxiang' | 'independent';
  model: string;
  radius: number;
  services: StationService[];
}

export interface Fitting {
  key: string;
  shipType: string;
  modules: string[];
}

export type CrewGrade = 'recruit' | 'regular' | 'veteran' | 'elite';

export interface NpcType {
  key: string;
  group: 'unflagged';
  fitting: string;
  crewGrade: CrewGrade;
  /** 行为标签：raider 贴身环绕、低血逃跑；tackler 贴近拦截；brawler 普通近战。 */
  behavior: 'raider' | 'tackler' | 'brawler';
  bounty: number;
}

export interface SiteWaveEntry {
  npc: string;
  count: number;
}

export interface SiteTemplate {
  key: string;
  tier: number;
  waves: SiteWaveEntry[][];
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

export interface ConfigPack {
  version: string;
  ships: Record<string, ShipType>;
  modules: Record<string, ModuleType>;
  fittings: Record<string, Fitting>;
  npcs: Record<string, NpcType>;
  sites: Record<string, SiteTemplate>;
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
  /** 星图版本（星图数据包单独输出，客户端握手时一起比对） */
  mapVersion: string;
}
