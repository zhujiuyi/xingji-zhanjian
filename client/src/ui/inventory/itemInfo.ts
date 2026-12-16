import { techText } from '@xj/shared/tech/spec';
import { statLine } from '@xj/shared/tech/display';
import type { ShipMountedItemView } from '@xj/shared/asset/types';
import type { ConfigPack, Modifier, ModuleType, ShipAttributes, ShipType } from '@xj/shared/config/types';
import { FACTION_NAME } from '@xj/shared/config/types';
import { depositKind } from '@xj/shared/resource/config';
import { ORE_MIX, type OreBand } from '@xj/shared/resource/oreMix';

/**
 * “查看信息”窗口的内容（《操作与界面设计》3.7、3.11 查看信息）：按页签分组的属性表，纯函数，测试直接用。
 * 类型配置与可见的实例数据一起生成页签，保证每一件舰船、装备、材料和植入体都有完整清晰的中文说明与属性。
 */

export interface InfoSection {
  key: string;
  title: string;
  rows: [string, string][];
}

type Pack = Pick<ConfigPack, 'items' | 'modules' | 'ships' | 'names' | 'recipes' | 'skills' | 'fusion' | 'resourceCatalog'> &
  Partial<Pick<ConfigPack, 'skillBooks' | 'itemDescriptions' | 'colony' | 'planetaryRecipes' | 'reactions' | 'boosters' | 'relic' | 'wreck'>>;

export interface ItemInfoInstance {
  ownerName?: string;
  createdAt?: number;
  bound?: boolean;
  mounted?: readonly ShipMountedItemView[];
}

export const CATEGORY_NAME: Record<string, string> = {
  ship: '舰船',
  module: '模块',
  ore: '矿石',
  mineral: '矿物',
  material: '材料',
  blueprint: '蓝图原件',
  crate: '密封货箱',
  skillbook: '技能书',
  implant: '植入体',
  planetary: '行星产品',
  structureKit: '建筑套件',
};

export function rawResourceLabel(typeKey: string, p: Pick<ConfigPack, 'resourceCatalog'>): string | undefined {
  if (!p.resourceCatalog) return undefined;
  const kind = depositKind(p.resourceCatalog, typeKey);
  if (kind === 'ice') return '冰块';
  if (kind === 'gas') return '气体';
  return undefined;
}

export const SHIP_CLASS_NAME: Record<string, string> = {
  frigate: '护卫舰',
  destroyer: '驱逐舰',
  cruiser: '巡洋舰',
  industrial: '工业舰',
  mining: '采矿舰',
  battlecruiser: '战列巡洋舰',
  battleship: '战列舰',
  carrier: '航母',
  dreadnought: '无畏舰',
  supercarrier: '超级航母',
  titan: '超级无畏舰',
  transport: '运输舰',
  freighter: '货舰',
  miningCapital: '矿业母舰',
  capsule: '逃生舱',
};

export const SLOT_TYPE_NAME: Record<string, string> = { weapon: '武器槽', active: '主动槽', passive: '被动槽', rig: '改装件槽', bay: '舱位' };
export const GRADE_NAME: Record<string, string> = { std: '标准型', imp: '改进型', adv: '先进型', anc: '远古科技型', faction: '派系型' };
const NPC_TRADE: Record<string, string> = { buySell: 'NPC 可买可卖', buyOnly: 'NPC 只收购', none: 'NPC 不经营' };
const SIZE_LABEL: Record<string, string> = { S: '小型 (S)', M: '中型 (M)', L: '大型 (L)', XL: '旗舰级 (XL)', XXL: '超旗级 (XXL)' };
const DAMAGE_TYPE_NAME: Record<string, string> = { kin: '动能', therm: '热能', exp: '爆炸', cor: '腐蚀' };
const PLANET_NAME: Record<string, string> = {
  terran: '类地',
  ocean: '海洋',
  desert: '荒漠',
  rock: '岩石',
  ice: '冰封',
  lava: '熔岩',
  gas: '气态',
  storm: '风暴',
};
const BAND_NAME: Record<string, string> = { high: '高安', low: '低安', null: '无安', rift: '裂隙', nearWild: '近荒', deepWild: '深荒' };

const ROUTE_NAME: Record<string, string> = {
  tiebi: '铁壁路线',
  yinglei: '营垒路线',
  huidun: '辉盾路线',
  xiangwei: '相位路线',
  qianwang: '潜网路线',
  zhixie: '智械路线',
  huoti: '活体路线',
  chongqun: '虫群路线',
  ironwall: '铁壁重甲',
  prism: '棱镜护盾',
  phase: '相位机动',
  swarm: '虫群生态',
  uav: '智械无人舰',
  xuanqiong: '玄穹路线',
  yaoguang: '曜光路线',
  oseria: '奥瑟里亚路线',
  nomos: '诺摩斯路线',
};

const IMPLANT_GRADE_NAME: Record<string, string> = {
  basic: '基础',
  refined: '精制',
  superior: '卓越',
};

const IMPLANT_SLOT_NAME: Record<number, string> = {
  1: '1 号 · 学识槽',
  2: '2 号 · 战斗槽',
  3: '3 号 · 操控槽',
  4: '4 号 · 专业槽',
  5: '5 号 · 指挥槽',
  6: '6 号 · 套装核心槽',
};

/** 舰船属性：键 → [名称, 单位] */
export const SHIP_ATTR: [keyof ShipAttributes, string, string][] = [
  ['shieldHp', '护盾', 'HP'],
  ['shieldRechargeTime', '护盾回充时间', 's'],
  ['armorHp', '装甲', 'HP'],
  ['structureHp', '结构', 'HP'],
  ['energyMax', '能量容量', ''],
  ['energyRegen', '能量回充', '/s'],
  ['maxSpeed', '最大速度', 'm/s'],
  ['mass', '质量', 'kg'],
  ['agility', '灵活度', ''],
  ['alignTime', '对准时间', 's'],
  ['warpSpeed', '跃迁速度', 'AU/s'],
  ['lockRange', '锁定距离', 'm'],
  ['lockTimeBase', '基础锁定时间', 's'],
  ['maxLocks', '最大锁定数', ''],
  ['signature', '信号半径', 'm'],
  ['cpu', 'CPU', ''],
  ['power', '能源', ''],
  ['cargo', '货舱', 'm³'],
  ['scanStrength', '扫描强度', ''],
  ['warpStability', '跃迁稳定度', ''],
  ['rigCapacity', '改装容量', ''],
  ['droneBay', '无人机舱', 'm³'],
  ['droneBandwidth', '无人机带宽', ''],
  ['hangarSlots', '舰载机中队', ''],
  ['deployBay', '部署舱', 'm³'],
  ['hatchBay', '孵化舱', ''],
  ['uavBay', '无人舰上限', ''],
  ['intrusionStrength', '入侵强度', ''],
];

const HOLD_NAME: Record<string, string> = { ore: '矿舱', ice: '冰舱', gas: '气舱', fuel: '燃料舱', biomass: '生物质舱', transfer: '中转舱' };

const num = (n: number): string => (Number.isInteger(n) ? n.toLocaleString('en-US') : (Math.round(n * 100) / 100).toLocaleString('en-US'));
const withUnit = (n: number, unit: string): string => (unit ? `${num(n)} ${unit}` : num(n));
const km = (m: number): string => `${(m / 1000).toFixed(1)} km`;

/** 舰体加成与模块修正器属性名完整中文映射（消除所有英文内部字段名） */
const ATTR_LABEL: Record<string, string> = {
  ...Object.fromEntries(SHIP_ATTR.map(([k, n]) => [k, n])),
  hpAll: '三层血量',
  resistAll: '全抗性',
  resistAllLayers: '三层全抗性',
  shieldResist: '护盾抗性',
  armorResist: '装甲抗性',
  structureResist: '结构抗性',
  shieldRepair: '护盾维修量',
  armorRepair: '装甲维修量',
  hullRepair: '结构维修量',
  harvestYield: '采集产量',
  harvestCycle: '采集周期',
  fleetHarvestBonus: '舰队采集光环',
  salvageChance: '打捞成功率',
  jumpFuel: '跳跃燃料消耗',
  warpDisruptRange: '反跃迁作用距离',
  ewarStrength: '电子战强度',
  ewarRange: '电子战射程',
  cloakSpeedPenalty: '隐身速度惩罚',
  cloakStrength: '隐身强度',
  probeStrength: '探针扫描强度',
  probeScanTime: '探针扫描用时',
  bubbleRadius: '拦截力场半径',
  commandLinkEffect: '指挥链路效果',
  commandLinkCost: '指挥链路能耗',
  remoteRepairAmount: '远程维修量',
  remoteRepairCost: '远程维修能耗',
  remoteArmorAmount: '远程装甲维修量',
  remoteShieldAmount: '远程护盾回充量',
  fighterDamage: '舰载机伤害',
  fighterHp: '舰载机血量',
  siegeDamage: '攻城武器伤害',
  siegeToggleTime: '攻城模式切换时间',
  superweaponCooldown: '超级主炮冷却',
  missileDamage: '导弹伤害',
  missileFlightTime: '导弹飞行时间',
  missileExplosionVelocity: '导弹爆炸速度',
  missileExplosionRadius: '导弹爆炸半径',
  droneDamage: '无人机伤害',
  droneHp: '无人机血量',
  weaponDamage: '武器伤害',
  weaponRange: '武器射程',
  weaponTracking: '武器跟踪速度',
  weaponRateOfFire: '武器射速',
  energyWeaponCost: '能量武器耗电',
  regenRate: '生物组织自愈速率',
  subcraftDamage: '孵化子舰伤害',
  hatchInterval: '子舰孵化间隔',
  deployTime: '部署件展开时间',
  deployHp: '部署件血量',
  phaseCooldown: '相位跃闪冷却',
  shieldCapacity: '护盾上限',
  armorCapacity: '装甲上限',
  capacitor: '能量容量',
  capRecharge: '能量回充',
  scanResolution: '锁定解析度',
};

/** 舰船特殊机制中文映射 */
const MECHANIC_NAME: Record<string, string> = {
  harvestKind: '多介质采集',
  harvestCycle: '高效采集循环',
  fleetHarvestBonus: '舰队采集光环',
  salvage: '战场打捞增幅',
  tractor: '远距牵引回收',
  resist: '强化防御抗性',
  cloak: '隐形力场',
  cloakWarp: '隐身跃迁',
  warpDisrupt: '跃迁干扰',
  jumpDrive: '跨星系跳跃引擎',
  escapePod: '紧急逃生舱',
  ewar: '电子对抗专精',
  probes: '深空探针扫描',
  commandLink: '舰队指挥链路',
  remoteRepair: '远程舰队支援',
  fighters: '舰载机联队',
  siege: '攻城模式主炮',
  supercapitalOwnership: '超旗归属权限',
  superweapon: '战略超级主炮',
  intrusion: '智械协议入侵',
  homologousProtocol: '同源智械协议',
  uav: '伴飞无人舰编队',
  distributedSensing: '分布式态势感知',
  regen: '生物组织再生',
  traumaSuppression: '创伤抑制护体',
  xenoTissue: '异星活性甲壳',
  subcraft: '孵化生物子舰',
  regenTransfer: '活性再生传导',
  compoundArmor: '复合重装装甲',
  anchor: '阵地锚定展开',
  deploy: '便携设施部署',
  forwardDock: '前进锚泊补给',
  prismShield: '棱镜折射护盾',
  phaseShift: '相位瞬移闪避',
};

/** 舰体职能 & 模块职能限制中文映射 */
const ROLE_NAME: Record<string, string> = {
  stealth: '隐身特勤',
  transport: '特种运输',
  jump: '跳跃旗舰',
  capital: '旗舰级',
  tackle: '抓捕拦截',
  ewar: '电子战',
  explorer: '深空探索',
  interdictor: '力场拦截',
  command: '舰队指挥',
  logistics: '后勤支援',
  carrier: '航母作战',
  siege: '攻城无畏',
  supercapital: '超级旗舰',
  titan: '超级无畏',
  uav: '伴飞无人舰',
  uavControl: '无人舰控制',
  dock: '前进锚泊',
};

/** 植入体属性效果中文映射（以及是否按百分比显示） */
const IMPLANT_STAT_META: Record<string, { label: string; pct?: boolean; unit?: string }> = {
  'training.speed': { label: '技能训练速度', pct: true },
  'implant.weaponTracking': { label: '武器跟踪速度', pct: true },
  'implant.weaponRateOfFire': { label: '武器射速', pct: true },
  'implant.weaponDamage': { label: '武器伤害', pct: true },
  'mining.yield': { label: '采矿产量', pct: true },
  'industry.time': { label: '工业制造用时', pct: true },
  'scan.strength': { label: '探针扫描强度', pct: true },
  'hacking.timeLimit': { label: '站点破解时限', pct: true },
  'market.salesTax': { label: '市场交易税率', pct: true },
  'command.linkBonus': { label: '指挥链路效果', pct: true },
  'command.attack': { label: '指挥攻击光环', pct: true },
  'command.mobility': { label: '指挥机动光环', pct: true },
  'command.logistics': { label: '指挥后勤光环', pct: true },
  'command.defense': { label: '指挥防御光环', pct: true },
  'command.info': { label: '指挥信息光环', pct: true },
  maxSpeed: { label: '最大航速', pct: true },
  agility: { label: '舰船灵活度', pct: true },
  armorHp: { label: '装甲上限', pct: true },
  shieldHp: { label: '护盾上限', pct: true },
  armorResist: { label: '装甲抗性', pct: true },
  shieldResist: { label: '护盾抗性', pct: true },
  armorRepair: { label: '装甲维修量', pct: true },
  shieldRepair: { label: '护盾回充量', pct: true },
  lockTimeBase: { label: '目标锁定时间', pct: true },
  alignTime: { label: '起跳对准时间', pct: true },
  energyRegen: { label: '能量回充速度', pct: true },
  energyMax: { label: '能量上限', pct: true },
  signature: { label: '信号半径', pct: true },
};

/** 模块家族中文介绍模板（覆盖全部 56 种模块类型） */
const MODULE_FAMILY_DESC: Record<string, string> = {
  turret: '舰载炮台武器模块，装入武器槽后可对锁定目标进行持续火力打击，射程与命中率受跟踪速度与最佳射程影响。',
  missile: '导弹发射系统，发射自动制导导弹攻击锁定目标，无视炮台跟踪角速度，实际伤害取决于目标信号半径与航速。',
  shieldExtender: '被动护盾扩容模块，在线期间直接提升舰船最大护盾容量，是护盾防御流派的核心组件。',
  armorPlate: '重型装甲附板，在线期间大幅提高舰船装甲总量，同时会略微增加舰体质量。',
  hullReinforcer: '结构舱壁强化件，加固舰船内部龙骨与结构血量，提供危急时刻的最终生存保障。',
  resistCoating: '被动抗性镀膜，按比例降低护盾或装甲所受的对应属性伤害，且不消耗电容能量。',
  shieldBooster: '主动护盾回充装置，消耗舰船能量按周期快速恢复护盾值，适合中近距离持续对抗。',
  armorRepairer: '主动装甲维修装置，消耗能量在每个循环结束时修复受损装甲，兼顾耐打与续航。',
  adaptiveHardener: '主动自适应抗性力场，激活期间全面提升多维伤害抗性，大幅提高有效血量。',
  damageControl: '损伤控制核心，全面增强护盾、装甲与结构全抗性，每艘舰船限装 1 个。',
  afterburner: '常规推进加力燃烧器，开启后稳定提升舰船最大航速且不放大信号半径，适合环绕与风筝战术。',
  microwarpdrive: '微型跃迁推进器，以较高能耗和信号放大为代价，爆发性拉高亚光速飞行速度，便于快速切入或拉开距离。',
  inertialStabilizer: '惯性稳定器，提升舰船转向灵活度并缩短跃迁起跳对准时间，便于跑商与快速脱战。',
  ecm: '电子对抗干扰仪，压制敌舰传感器锁定系统，迫使目标中断锁定并丧失火力输出窗口。',
  energyNeutralizer: '能量中和器，远程抽取并瓦解敌舰电容储备，使其主动维修、推进和能量武器瘫痪。',
  energyVampire: '能量吸取装置，持续将目标舰船的电容能量转化为己方能量补给。',
  sensorDampener: '传感器抑阻器，大幅削减敌方最大锁定距离或拖慢其锁定速度，压制远程狙击单位。',
  trackingDisruptor: '炮台跟踪干扰器，削弱敌舰炮台的射程或跟踪速度，有效克制近战与远狙炮舰。',
  targetPainter: '目标标记照射装置，放大目标舰船的雷达信号半径，显著提升友军炮台与导弹命中伤害。',
  webifier: '停滞缠绕光束，大幅降低敌舰飞行速度，使其难以拉开距离并更容易被重火力命中。',
  warpScrambler: '近距跃迁扰频器，强力封锁敌舰跃迁引擎并压制微曲推进，是近战抓人的关键装备。',
  warpDisruptor: '远距跃迁干扰器，在较远距离阻断目标启动跃迁引擎，防止猎物脱离战场。',
  interdictionField: '范围跃迁抑制力场，在星域空间展开拦截泡泡，阻止范围内所有舰船起跳，每舰限装 1 个。',
  sensorBooster: '传感器增强器，提升本舰锁定距离与锁定解析速度，并增强抗电子干扰能力。',
  trackingComputer: '炮台跟踪计算机，提高炮台最佳射程、失准距离与跟踪速度。',
  eccm: '反电子对抗模块，大幅提升舰船传感器强度，抵御敌方电子干扰与扫描探测。',
  warpStabilizer: '跃迁核心稳定器，增加跃迁稳定度以抵消敌方反跃迁压制，帮助运输与工业舰安全撤离。',
  remoteShield: '远程护盾传输装置，为锁定中的友军舰船持续补充护盾值，是后勤护盾舰队核心装备。',
  remoteArmor: '远程装甲维修装置，远程修复友军舰船受损装甲，维持重甲编队战线。',
  remoteHull: '远程结构维修装置，用于战后或危急时刻修补友军舰船的内部结构损伤。',
  remoteEnergy: '远程电容传输装置，向友军舰船输送能量以维持后勤链或高耗能武器运转。',
  capBooster: '电容注入装置，消耗能量电池瞬间补充大量电容，用于应对敌方中和压制或高强度维修。',
  commandLink: '舰队指挥链路装置，向同星系舰队成员广播防御、机动或火力增益光环。',
  cloak: '光学隐形装置，激活后隐匿舰船信号避开敌方锁定，每艘舰船限装 1 个。',
  scanPulse: '定向脉冲扫描仪，探测周围深空微弱信号与隐匿单位。',
  tractorBeam: '牵引光束发射器，将远处的战场残骸与战利品货箱拉近至回收范围内。',
  salvager: '残骸打捞器，拆解战斗遗留残骸以回收改装件材料与珍稀研究数据。',
  jumpDrive: '旗舰级跨星系跳跃引擎，消耗燃料直接跨越星域跃迁至友方诱导信标，每舰限装 1 个。',
  jumpBeacon: '诱导跳跃信标装置，在当前星系点亮跨星系诱导信号，引导友军旗舰编队投送进场。',
  damageAmp: '武器伤害增幅模块，被动提升对应类型舰载武器的单发伤害与输出效率。',
  miningUpgrade: '采矿增效改装模块，提升舰船采集器的每循环矿石产出效率。',
  probeLauncher: '深空探针发射器，配合扫描探针定位隐藏的数据遗址、遗迹站点、气云与裂隙入口。',
  onboardScanner: '星系内置扫描仪，用于快速侦察星系内未知宇宙信号特征。',
  cargoScanner: '货舱扫描仪，远程窥探目标舰船货舱内携带的物品清单。',
  shipScanner: '舰船装配扫描仪，侦测目标舰船的当前装配与剩余护盾装甲状态。',
  hackingModule: '数据破译分析仪，在探索数据站点时用于破解加密节点、获取蓝图与研究材料。',
  relicAnalyzer: '遗迹考古分析仪，在远古遗迹站点安全拆解古老容器，发掘远古遗物与珍贵零件。',
  rig: '舰船永久改装件，装入改装件槽后提供专精属性加成，拆下通常会损毁。',
  drone: '舰载作战或辅助无人机，存放于无人机舱内，释放后自动协助输出、维修或采集。',
  fighter: '航母舰载机中队，由航母或超级航母释放，可执行高强度远程精确打击。',
  deployable: '太空便携部署装备，在太空释放后展开为临时补给、干扰或防御设施。',
  superweapon: '超级旗舰战略主炮，拥有毁天灭地的单发战略打击威力，需要较长冷却与充能时间。',
  anchorBrace: '玄穹铁壁路线专属锚定装置，展开后牺牲机动性换取极高的防御抗性与火力稳定度。',
  shieldOvercharger: '曜光棱镜路线专属护盾超载器，短时间大幅抬升护盾效能与能量转化效率。',
  phaseBlink: '诺摩斯相位路线专属短距跃闪装置，瞬间向前方空间闪现一段距离以规避集火或贴身抓捕。',
  phaseEvade: '诺摩斯相位路线专属相位闪避装置，短暂进入相位态大幅降低敌方命中与伤害。',
  devourer: '奥瑟里亚生态路线专属生物吞噬装置，吸收战场残骸或敌方装甲生物质来反哺自身。',
  resonanceGland: '奥瑟里亚生态路线专属共鸣腺体，激活后强化虫群子舰与生物组织的协同再生。',
  coherentCloak: '特种相干隐身装置，在极高隐匿强度下维持更佳的机动或战术切入能力。',
  intrusionLink: '诺摩斯智械路线专属协议入侵链路，远程干扰敌方系统并强化伴飞无人舰协同作战。',
};

/** 特殊命名材料、消耗品、凭证与研究物资的精准中文介绍 */
const SPECIAL_ITEM_DESC: Record<string, string> = {
  xuantie_ingot: '玄穹帝国特产的高密度精炼合金锭，广泛用于玄穹系列重甲舰船、大口径实弹武器与高阶军工制造。',
  huineng_grain: '曜光联邦特产的高纯度结晶能量粒，是曜光护盾系统、激光武器与能源核心制造的关键原料。',
  active_spore: '奥瑟里亚特产的活性生物孢质加工品，用于培育虫群生态舰体、生物再生模块与特种生化装备。',
  woven_silicon_wafer: '诺摩斯教团特产的精密织构硅基晶片，用于制造相位机动系统、电子战设备与智械无人舰控制核心。',
  calibration_plate: '标准化工业精密校准基板，用于各级别舰船与装备的进阶发明及高级制造流程。',
  resonant_array: '多频段谐振阵列组件，用于中高端科技舰船、护盾与电子战系统的核心发明与组装。',
  datum_core: '高精度基准算力核心，是顶级科技模块、旗舰系统与高阶蓝图研发不可或缺的高级材料。',
  fuel_rod: '标准核聚变燃料棒，为玩家建筑设施运行与旗舰级跳跃引擎提供持续能源供应。',
  energy_cell: '高密度一次性电容能量电池，供电容注入装置消耗以在战斗中瞬间回充舰船能量。',
  repair_paste: '纳米结构修复膏，可在太空直接修补因超载过热受损的舰载模块。',
  scan_probe: '深空全向探测探针，装入探针发射器后用于定位星系内的隐藏数据点、遗迹、气云与裂隙信号。',
  capture_device: '特种任务捕获装置，用于部分代理人与势力任务中回收或俘获指定太空目标。',
  standard_ammo_box: '制式军用弹药补给箱，用于满足舰队补给、军需任务或特定火力系统的物资需求。',
  relic_parts: '从远古遗迹中回收的精密未知合金零件，用于制造远古科技型模块与高阶特种装备。',
  courier_crate: '运输合同专用密封货箱，承接运输合同时自动生成，需完好送达指定目的空间站方可交付结算。',
  raid_appearance: '高难度团队副本专属外观凭证，可在外观界面解锁稀有舰船涂装或纪念装饰。',
  paint_voucher_xuanqiong: '玄穹帝国官方舰船涂装兑换券，使用后可在外观界面解锁玄穹主题涂装，亦可在市场交易。',
  paint_voucher_yaoguang: '曜光联邦官方舰船涂装兑换券，使用后可在外观界面解锁曜光主题涂装，亦可在市场交易。',
  paint_voucher_nomos: '诺摩斯教团官方舰船涂装兑换券，使用后可在外观界面解锁诺摩斯主题涂装，亦可在市场交易。',
  paint_voucher_oseria: '奥瑟里亚官方舰船涂装兑换券，使用后可在外观界面解锁奥瑟里亚主题涂装，亦可在市场交易。',
  escape_pod: '舰长紧急维生逃生舱，座舰被击毁时自动弹出；停靠空间站后可免费补领初始舰或在机库换乘其他舰船。',
  qicheng: '星际航行学院配发的新手多功能护卫舰「启程」，兼顾基础采矿与防卫能力，在无其他可用舰船时进站可免费补领。',
};

/** 修正器 → “护盾 +5%（每级技能）” */
export function modifierText(m: Modifier): string {
  let attr: string;
  if (m.attr.startsWith('weaponDamage:')) {
    const k = m.attr.slice(13);
    attr = `${SIZE_LABEL[k] ?? DAMAGE_TYPE_NAME[k] ?? k} 武器伤害`;
  } else if (m.attr.startsWith('weaponTracking:')) {
    const k = m.attr.slice(15);
    attr = `${SIZE_LABEL[k] ?? k} 武器跟踪速度`;
  } else if (m.attr.startsWith('weaponRange:')) {
    const k = m.attr.slice(12);
    attr = `${SIZE_LABEL[k] ?? k} 武器射程`;
  } else if (m.attr.startsWith('weaponDamageType:')) {
    const k = m.attr.slice(17);
    attr = `${DAMAGE_TYPE_NAME[k] ?? k}伤害`;
  } else {
    attr = ATTR_LABEL[m.attr] ?? m.attr;
  }
  const v = m.op === 'pct' ? `${m.value > 0 ? '+' : ''}${num(m.value)}%` : `${m.value >= 0 ? '+' : ''}${num(m.value)}`;
  return `${attr} ${v}${m.perLevel ? '（每级技能）' : ''}`;
}

function formatImplantEffect(e: { stat: string; value: number; when?: string }): string {
  const meta = IMPLANT_STAT_META[e.stat];
  const label = meta?.label ?? ATTR_LABEL[e.stat] ?? e.stat;
  const sign = e.value > 0 ? '+' : '';
  const suffix = meta?.pct ? '%' : (meta?.unit ? ` ${meta.unit}` : '');
  return `${label} ${sign}${num(e.value)}${suffix}`;
}

/** 将模块的 params 键值对翻译为直观可读的中文属性行 */
function moduleParamRows(m: ModuleType): [string, string][] {
  const p = m.params;
  if (!p) return [];
  const rows: [string, string][] = [];
  const add = (label: string, val: string) => rows.push([label, val]);
  const pct = (v: number) => `${v > 0 ? '+' : ''}${num(v)}%`;
  const distM = (v: number) => (v >= 1000 ? km(v) : `${num(v)} m`);

  if (p.shieldRepair != null) add('每循环护盾修量', `${num(p.shieldRepair)} HP`);
  if (p.armorRepair != null) add('每循环装甲修量', `${num(p.armorRepair)} HP`);
  if (p.hullRepair != null) add('每循环结构修量', `${num(p.hullRepair)} HP`);
  if (p.energyTransfer != null) add('每循环传输能量', num(p.energyTransfer));
  if (p.energy != null) add('单次注入能量', num(p.energy));
  if (p.drain != null) add('每循环中和能量', num(p.drain));
  if (p.transfer != null) add('每循环吸取能量', num(p.transfer));
  if (p.resistAll != null) add('全抗性加成', pct(p.resistAll));
  if (p.resistAllLayers != null) add('三层全抗性加成', pct(p.resistAllLayers));
  if (p.shieldResist != null) add('护盾全抗性', pct(p.shieldResist));
  if (p.armorResist != null) add('装甲全抗性', pct(p.armorResist));
  if (p.structureResist != null) add('结构全抗性', pct(p.structureResist));
  for (const [dk, dn] of Object.entries(DAMAGE_TYPE_NAME)) {
    if (p[`resist_${dk}`] != null) add(`${dn}抗性`, pct(p[`resist_${dk}`]));
  }
  if (p.range != null && m.optimal == null) add('作用距离', distM(p.range));
  if (p.rangeKm != null) add('跃闪/作用距离', `${num(p.rangeKm)} km`);
  if (p.radius != null) add('作用半径', distM(p.radius));
  if (p.strength != null) add('反跃迁/干扰强度', num(p.strength));
  if (p.jamStrength != null) add('电子干扰强度', num(p.jamStrength));
  if (p.cloakStrength != null) add('隐身强度', num(p.cloakStrength));
  if (p.maxSpeed != null) add('目标航速影响', pct(p.maxSpeed));
  if (p.signature != null) add('目标信号放大', pct(p.signature));
  if (p.durationS != null) add('持续时间', `${num(p.durationS)} s`);
  if (p.cooldownS != null) add('冷却时间', `${num(p.cooldownS)} s`);
  if (p.capPct != null) add('电容消耗比例', `${num(p.capPct)}%`);
  if (p.damageMult != null) add('伤害倍率', `${num(p.damageMult)}×`);
  if (p.dps != null) add('基础秒伤', num(p.dps));
  if (p.alpha != null) add('单发爆发伤害', num(p.alpha));
  if (p.hp != null) add('耐久/血量', `${num(p.hp)} HP`);
  if (p.bandwidth != null) add('占用带宽', num(p.bandwidth));
  if (p.uniqueResistAllPct != null) add('远古唯一特效', `额外全抗性 ${pct(p.uniqueResistAllPct)}`);
  if (p.uniqueRepairBonusPct != null) add('远古唯一特效', `维修效率 ${pct(p.uniqueRepairBonusPct)}`);
  if (p.uniqueDoubleEvery != null) add('远古唯一特效', `每 ${num(p.uniqueDoubleEvery)} 次循环触发双倍效果`);
  return rows;
}

/** 为任意物品/舰船/模块/材料生成清晰自然的中文介绍（确保 100% 覆盖无空白） */
function describeItem(typeKey: string, p: Pack): string | null {
  const it = p.items[typeKey];
  const m = p.modules[typeKey];
  const s = p.ships[typeKey];
  const book = p.skillBooks?.[typeKey];

  // 1. 显式配置文本优先（同时兼容分级设计系列键）
  const configured =
    p.itemDescriptions?.[typeKey] ?? (it?.tech?.series ? p.itemDescriptions?.[it.tech.series] : undefined);
  if (configured) return configured;

  // 2. 精选命名道具/材料字典
  if (SPECIAL_ITEM_DESC[typeKey]) return SPECIAL_ITEM_DESC[typeKey];

  const name = p.names[typeKey] ?? typeKey;

  // 3. 蓝图 / 技能书 / 建筑套件 / 逆向档案 / 解码器 / 研究数据 / 遗物
  if (it?.blueprintOf) {
    const prodName = p.names[it.blueprintOf] ?? it.blueprintOf;
    const prodTech = p.items[it.blueprintOf]?.tech;
    return prodTech
      ? `T${prodTech.tier} 级工业蓝图，可在空间站工业设施中制造「${prodName}」，支持自选工艺品质。`
      : `工业制造蓝图，在空间站工业设施中配合对应材料即可制造「${prodName}」。`;
  }
  if (book) {
    const sk = p.skills[book.skill];
    return `技能训练教材，购买并注入后即可开始学习「${sk?.name ?? book.skill}」技能以解锁对应舰船、装备或工业加成。`;
  }
  if (it?.structureType || it?.category === 'structureKit') {
    const stName = (it.structureType && p.names[it.structureType]) || name.replace(/套件$/, '');
    return `太空建筑部署套件，运送至目标星系并在太空部署展开后可建成「${stName}」，建成后需补充燃料棒维持运行。`;
  }
  if (typeKey.startsWith('archive_')) {
    return '远古遗物逆向研究产出的核心技术档案，是发明 T5 顶级科技蓝图的关键前置凭证。';
  }
  if (typeKey.startsWith('decryptor_')) {
    return '工业发明辅助解码器，在发明高阶蓝图时投入使用，可优化发明成功率、产出次数或材料消耗。';
  }
  if (typeKey.startsWith('research_data')) {
    return '从高价值残骸或探索站点中提取的前沿科研数据，用于工业发明研究与势力技术突破。';
  }
  if (typeKey.startsWith('relic_') || p.relic?.grades && Object.values(p.relic.grades).some((g) => Object.values(g.identified).includes(typeKey))) {
    return '从深空远古遗迹发掘的古老遗物，可在工业窗口进行鉴定与逆向分析，有机会解锁稀有远古科技蓝图。';
  }
  if (typeKey.startsWith('mission_')) {
    return '代理人或剧情任务专用物资，请按照任务面板指引送达指定空间站或目标地点。';
  }

  // 4. 舰船介绍
  if (s) {
    return describeShip(s, p);
  }

  // 5. 模块介绍
  if (m) {
    const sizeText = SIZE_LABEL[m.size] ?? m.size;
    const slotText = SLOT_TYPE_NAME[m.slotType] ?? m.slotType;
    const baseDesc = MODULE_FAMILY_DESC[m.family] ?? `${sizeText}${slotText}舰载装备模块，装入对应槽位以强化舰船作战或作业能力。`;
    const prefixParts: string[] = [];
    if (m.faction) prefixParts.push(`${FACTION_NAME[m.faction] ?? m.faction}专属`);
    if (m.sect) prefixParts.push(`${m.sect}派系定制`);
    if (it?.tech) prefixParts.push(`T${it.tech.tier} 级`);
    else if (m.grade && m.grade !== 'std') prefixParts.push(GRADE_NAME[m.grade] ?? m.grade);
    const prefix = prefixParts.length ? `【${prefixParts.join(' · ')}】` : '';
    return `${prefix}${sizeText}${slotText}装备。${baseDesc}`;
  }

  // 6. 植入体介绍
  if (it?.implant) {
    const imp = it.implant;
    const slotDesc = IMPLANT_SLOT_NAME[imp.slot] ?? `${imp.slot} 号槽`;
    const gradeDesc = IMPLANT_GRADE_NAME[imp.grade] ?? imp.grade;
    const effectSummary = imp.effects.slice(0, 2).map(formatImplantEffect).join('、');
    const deathNote = imp.lostOnDeath ? '停靠空间站后可在医疗中心植入，低安及无主区逃生舱被毁时会随之损失。' : '新手绑定型号，停靠空间站即可植入使用。';
    const setNote = imp.set ? '属于成套战斗植入体组件，集齐同套部件配合 6 号套装核心可激活额外套装加成。' : '';
    return `${gradeDesc}品质神经植入体（${slotDesc}，需神经适配 ${imp.neuralLevel} 级）。核心效果：${effectSummary}。${setNote}${deathNote}`;
  }

  // 7. 冰块 / 气体 / 矿石 / 富矿
  if (it) {
    const rawKind = rawResourceLabel(typeKey, p);
    const refineOut = it.refine
      ? Object.keys(it.refine.outputs)
          .map((k) => p.names[k] ?? k)
          .join('、')
      : '';
    if (rawKind === '冰块') {
      const regions = p.resourceCatalog?.ice.types[typeKey]?.regions.map((r) => BAND_NAME[r] ?? r).join('、');
      return `分布在${regions || '各星域'}冰带的星际冰矿，使用冰矿采集器开采后运回空间站精炼${refineOut ? `，可提炼出${refineOut}` : ''}，用于燃料与高级工业生产。`;
    }
    if (rawKind === '气体') {
      const regions = p.resourceCatalog?.gas.types[typeKey]?.regions.map((r) => BAND_NAME[r] ?? r).join('、');
      return `漂浮在${regions || '深空'}气云中的稀有星际气体，需探针定位并使用气体采集器收集，是工业反应与高级增效材料的核心原料。`;
    }
    if (it.category === 'ore') {
      const rich = p.resourceCatalog?.oreVariants[typeKey];
      const zones = (Object.keys(ORE_MIX) as OreBand[])
        .filter((b) => ORE_MIX[b][typeKey] > 0)
        .map((b) => BAND_NAME[b])
        .join('、');
      return rich
        ? `稀有富矿变体，产自低安、无安及裂隙的富矿带，精炼产量高于普通矿石${refineOut ? `，可提炼出${refineOut}` : ''}。`
        : `常见太空小行星带矿石，主要分布于${zones || '各星系'}小行星带。使用采矿器开采并运回空间站精炼${refineOut ? `，可产出${refineOut}` : ''}。`;
    }

    // 8. 矿物
    if (it.category === 'mineral') {
      const sources = Object.values(p.items)
        .filter((src) => src.refine?.outputs[typeKey] && !p.resourceCatalog?.oreVariants[src.key])
        .slice(0, 4)
        .map((src) => p.names[src.key] ?? src.key)
        .join('、');
      return `工业制造基础精炼矿物，广泛用于各类舰船船体、武器与装备生产。${sources ? `可通过精炼${sources}等矿石获得。` : '可在工业精炼设施提炼或从区域市场采购。'}`;
    }

    // 9. 行星资源与行星加工品
    if (it.category === 'planetary' || it.planetaryTier != null) {
      const tier = it.planetaryTier ?? 0;
      const planets = Object.entries(p.colony?.planetResources ?? {})
        .filter(([, list]) => list.includes(typeKey))
        .map(([k]) => PLANET_NAME[k] ?? k);
      const special = p.colony?.specialResources?.find((r) => r.resource === typeKey);
      if (special) {
        return `${FACTION_NAME[special.faction] ?? special.faction}疆域特有的稀有行星原料（P0），仅可在该势力${special.planetTypes.map((t) => PLANET_NAME[t] ?? t).join('、')}行星建立殖民地开采。`;
      }
      if (tier === 0 || planets.length) {
        return `行星表层开采原料（P${tier}），可在${planets.length ? planets.join('、') : '对应类型'}行星建立殖民地开采，供行星工厂逐级加工为高价值工业组件。`;
      }
      return `P${tier} 级行星工业加工产品，由殖民地工厂逐级加工合成，广泛用于高阶舰船装备制造、建筑维护与星际贸易。`;
    }

    // 10. 反应材料 / 残骸打捞 / 增效剂 / 其他材料
    if (p.reactions?.recipes[typeKey]) {
      return `高级工业化学反应产物，通过建筑反应设施将气体与基础原料复合反应制得，用于高阶科技船体与尖端装备制造。`;
    }
    if (
      p.wreck &&
      (p.wreck.commonSalvage.some((w) => w.typeKey === typeKey) ||
        Object.values(p.wreck.specialtySalvage).includes(typeKey) ||
        Object.values(p.wreck.nativeSalvage).some((t) => t.pool.some((x) => x.typeKey === typeKey)))
    ) {
      return '战场残骸打捞回收的稀有工业组件，使用打捞器拆解战后残骸获取，主要用于制造舰船改装件与特种装备。';
    }
    if (p.boosters?.types && Object.hasOwn(p.boosters.types, typeKey)) {
      return '舰长神经战斗增效剂，使用后可在一段时间内临时强化舰船战斗或作业属性，适合高强度会战与副本攻坚。';
    }
    if (it.category === 'material') {
      return `星际工业与军工特种材料「${name}」，用于舰船、装备制造或高级科技研发，可通过工业加工、探索打捞或区域市场获取。`;
    }
  }

  return `星际物资「${name}」，可在查看获取途径面板中了解详细产地、配方与市场在售信息。`;
}

function describeShip(s: ShipType, p: Pack): string {
  const cls = SHIP_CLASS_NAME[s.class] ?? s.class;
  if (s.npcOnly) {
    return `非玩家专属${cls}单位，仅由原住民、海盗或特种智械编队操控，无法由舰长直接驾驶或常规制造。`;
  }
  const parts: string[] = [];
  if (s.faction) parts.push(FACTION_NAME[s.faction] ?? s.faction);
  if (s.route) parts.push(ROUTE_NAME[s.route] ?? s.route);
  const tier = p.items[s.key]?.tech?.tier;
  if (tier) parts.push(`T${tier} 级`);
  else if (s.grade && s.grade !== 'std') parts.push(GRADE_NAME[s.grade] ?? s.grade);

  const prefix = parts.length ? `${parts.join(' · ')}` : '通用制式';
  const slotSummary = `配备 ${s.slots.weapon} 武器槽、${s.slots.active} 主动槽、${s.slots.passive} 被动槽与 ${s.slots.rig} 改装槽`;
  const roleSummary = s.roles?.length
    ? `，专精${s.roles.map((r) => ROLE_NAME[r] ?? r).join('、')}职能`
    : s.harvestOnly
      ? '，专精太空矿石、冰带或气云采集作业'
      : s.class === 'industrial' || s.class === 'transport' || s.class === 'freighter'
        ? '，具备宽敞货舱，专精星际物流运输与物资转运'
        : '';
  const bonusSummary = s.bonuses?.length ? `。核心舰体特性：${s.bonuses.slice(0, 2).map(modifierText).join('；')}。` : '。';
  return `${prefix}${cls}，${slotSummary}${roleSummary}${bonusSummary}`;
}

const skillText = (p: Pack, reqs: { skill: string; level: number }[] | undefined): [string, string][] =>
  (reqs ?? []).map((r) => ['技能', `${p.skills?.[r.skill]?.name ?? p.names[r.skill] ?? r.skill} ${r.level} 级`]);

/** 生成“查看信息”的各页签。 */
export function itemInfoSections(typeKey: string, p: Pack, instance?: ItemInfoInstance): InfoSection[] {
  const it = p.items[typeKey];
  const m = p.modules[typeKey];
  const s = p.ships[typeKey];
  const out: InfoSection[] = [];
  const desc = describeItem(typeKey, p);
  if (desc) out.push({ key: 'description', title: '描述', rows: [['介绍', desc]] });

  // —— 概况 ——
  const basic: [string, string][] = [];
  if (it) {
    basic.push(['类别', rawResourceLabel(typeKey, p) ?? CATEGORY_NAME[it.category] ?? it.category]);
    basic.push(['单件体积', `${num(it.volume)} m³${it.category === 'ship' ? '（打包）' : ''}`]);
    basic.push(['基准价', `${num(it.basePrice)} 币`]);
    basic.push(['可堆叠', it.stackable ? '是' : '否']);
    basic.push(['交易', it.tradable ? `可上市场和合同 · ${NPC_TRADE[it.npcTrade] ?? ''}` : '不能交易（绑定）']);
  }
  const grade = s?.grade ?? m?.grade;
  if (it?.tech) {
    const t = it.tech;
    basic.unshift(
      ['等级与品质', techText(t)],
      ['主属性', statLine(p, typeKey)],
      ['装配限制', s ? '最高可装 T' + t.tier + ' 模块' : '需要 T' + t.tier + ' 或更高级舰船'],
    );
    if (t.serial) basic.push(['生产来源', (t.serial[0] === 'j' ? '工业工单 ' : '商行批次 ') + t.serial.slice(1)]);
    if (m?.sect) basic.push(['所属派系', m.sect]);
  } else if (it?.blueprintOf && p.items[it.blueprintOf]?.tech) {
    basic.unshift(['生产等级', 'T' + p.items[it.blueprintOf].tech!.tier + ' · 可选全部五种品质']);
  } else if (grade) {
    basic.push(['科技等级', GRADE_NAME[grade] ?? grade]);
  }
  const up = it?.tech ? undefined : (s?.upgradeOf ?? m?.upgradeOf);
  if (basic.length) out.push({ key: 'basic', title: '概况', rows: basic });

  // —— 舰船 ——
  if (s) {
    const attrs: [string, string][] = [['舰级', SHIP_CLASS_NAME[s.class] ?? s.class]];
    if (s.route) attrs.push(['战术路线', ROUTE_NAME[s.route] ?? s.route]);
    for (const [k, name, unit] of SHIP_ATTR) {
      const v = s.attributes[k];
      if (v == null || (v === 0 && !['shieldHp', 'armorHp', 'structureHp', 'cargo', 'cpu', 'power'].includes(k))) continue;
      attrs.push([name, k === 'lockRange' ? km(v) : withUnit(v, unit)]);
    }
    for (const [k, v] of Object.entries(s.holds ?? {})) if (v) attrs.push([HOLD_NAME[k] ?? k, `${num(v)} m³`]);
    attrs.push(['舰长', `${num(s.lengthM)} m`]);
    out.push({ key: 'attrs', title: '属性', rows: attrs });

    const fit: [string, string][] = [['槽位', `武器 ${s.slots.weapon} · 主动 ${s.slots.active} · 被动 ${s.slots.passive} · 改装件 ${s.slots.rig}`]];
    if (s.harvestOnly) fit.push(['武器槽', '只能装采集器']);
    if (s.moduleSizes?.length) fit.push(['额外可装尺寸', s.moduleSizes.map((sz) => SIZE_LABEL[sz] ?? sz).join('、')]);
    for (const b of s.bonuses ?? []) fit.push(['舰体加成', modifierText(b)]);
    if (s.mechanics?.length) fit.push(['特殊机制', s.mechanics.map((mc) => MECHANIC_NAME[mc] ?? mc).join('、')]);
    for (const mounted of instance?.mounted ?? []) {
      fit.push([`${SLOT_TYPE_NAME[mounted.slot] ?? mounted.slot} ${mounted.index + 1}`, p.names[mounted.typeKey] ?? mounted.typeKey]);
    }
    out.push({ key: 'fit', title: '装配', rows: fit });

    const req: [string, string][] = skillText(p, s.requiredSkills);
    if (s.roles?.length) req.push(['职能', s.roles.map((r) => ROLE_NAME[r] ?? r).join('、')]);
    if (s.faction) req.push(['势力专属', `${FACTION_NAME[s.faction] ?? s.faction}${s.rankRequired ? ` · 爵位 ${s.rankRequired} 级发放蓝图` : ''}`]);
    if (s.npcOnly) req.push(['驾驶', '不能被玩家驾驶']);
    if (req.length) out.push({ key: 'req', title: '需求', rows: req });
  }

  // —— 模块 ——
  if (m) {
    const a: [string, string][] = [
      ['槽位', SLOT_TYPE_NAME[m.slotType] ?? m.slotType],
      ['尺寸', SIZE_LABEL[m.size] ?? m.size],
      ['CPU / 能源', `${num(m.cpu)} / ${num(m.power)}`],
    ];
    if (m.cycleTime) a.push(['循环时间', `${num(m.cycleTime)} s`]);
    if (m.energyCost) a.push(['每周期能耗', num(m.energyCost)]);
    if (m.damage) {
      const d = m.damage;
      const total = d.kin + d.therm + d.exp + d.cor;
      a.push(['每发伤害', `${num(total)}（动能 ${num(d.kin)} · 热能 ${num(d.therm)} · 爆炸 ${num(d.exp)} · 腐蚀 ${num(d.cor)}）`]);
      if (m.cycleTime) a.push(['每秒伤害', num(total / m.cycleTime)]);
    }
    if (m.optimal != null) a.push(['最佳射程', km(m.optimal)]);
    if (m.falloff != null) a.push(['失准距离', km(m.falloff)]);
    if (m.tracking != null) a.push(['跟踪速度', num(m.tracking)]);
    if (m.weaponSig != null) a.push(['武器信号分辨率', `${num(m.weaponSig)} m`]);
    if (m.missile) {
      a.push(['导弹速度 / 飞行时间', `${num(m.missile.speed)} m/s / ${num(m.missile.flightTime)} s`]);
      a.push(['射程（约）', km(m.missile.speed * m.missile.flightTime)]);
      a.push(['爆炸半径 / 爆炸速度', `${num(m.missile.explosionRadius)} m / ${num(m.missile.explosionVelocity)} m/s`]);
    }
    if (m.harvest) {
      a.push(['每循环产量', `${num(m.harvest.m3)} m³`]);
      a.push(['采集距离', km(m.harvest.range)]);
      if (m.harvest.kind && m.harvest.kind !== 'ore') a.push(['采集对象', { deep: '稀有矿', ice: '冰块', gas: '气体' }[m.harvest.kind] ?? m.harvest.kind]);
    }
    for (const x of m.modifiers ?? []) a.push(['效果', modifierText(x)]);
    a.push(...moduleParamRows(m));
    if (m.limitGroup) a.push(['限装', '同类只能装 1 个']);
    out.push({ key: 'attrs', title: '属性', rows: a });

    const req: [string, string][] = skillText(p, m.requiredSkills);
    if (m.requiresRole?.length) req.push(['舰体职能', m.requiresRole.map((r) => ROLE_NAME[r] ?? r).join(' 或 ')]);
    if (m.faction) req.push(['势力专属', `${FACTION_NAME[m.faction] ?? m.faction}${m.rankRequired ? ` · 爵位 ${m.rankRequired} 级` : ''}`]);
    if (m.sect) req.push(['派系', m.sect]);
    if (req.length) out.push({ key: 'req', title: '需求', rows: req });
  }

  // —— 其他物品 ——
  if (it?.refine) {
    out.push({
      key: 'refine',
      title: '精炼',
      rows: [['每批', `${num(it.refine.batch)} 单位`], ...Object.entries(it.refine.outputs).map(([k, n]): [string, string] => [p.names[k] ?? k, num(n)])],
    });
  }
  const extra: [string, string][] = [];
  if (it?.blueprintOf) extra.push(['产品', p.names[it.blueprintOf] ?? it.blueprintOf]);
  if (it?.implant) {
    extra.push(
      ['植入槽位', IMPLANT_SLOT_NAME[it.implant.slot] ?? `${it.implant.slot} 号`],
      ['品质档位', IMPLANT_GRADE_NAME[it.implant.grade] ?? it.implant.grade],
      ['神经适配', `${it.implant.neuralLevel} 级`],
    );
    for (const e of it.implant.effects) extra.push(['效果', formatImplantEffect(e)]);
    if (it.implant.setBonus) {
      extra.push([
        `套装加成 (${it.implant.setBonus.pieces} 件)`,
        it.implant.setBonus.effects.map(formatImplantEffect).join('；'),
      ]);
    }
    extra.push(['死亡规则', it.implant.lostOnDeath ? '低安/无安逃生舱被毁时损毁' : '逃生舱被毁时不损失']);
  }
  if (it?.planetaryTier != null) extra.push(['行星产品等级', `P${it.planetaryTier}`]);
  if (it?.structureType) extra.push(['建筑', p.names[it.structureType] ?? it.structureType]);
  if (extra.length) out.push({ key: 'extra', title: '用途', rows: extra });

  // —— 制造 ——
  const r = p.recipes[typeKey];
  if (r) {
    const rows: [string, string][] = [
      ['每批产量', num(r.outputQuantity)],
      ['标准时间', r.timeS >= 3600 ? `${(r.timeS / 3600).toFixed(1)} 小时` : `${Math.round(r.timeS / 60)} 分钟`],
      ...Object.entries(r.inputs).map(([k, n]): [string, string] => [p.names[k] ?? k, num(n)]),
    ];
    if (r.facility === 'shipyard') rows.push(['设施', '船坞']);
    rows.push(...skillText(p, r.requiredSkills));
    out.push({ key: 'recipe', title: '制造', rows });
  }

  const ownership: [string, string][] = [];
  if (instance?.ownerName) ownership.push(['持有者', instance.ownerName]);
  const faction = it?.faction ?? s?.faction ?? m?.faction;
  if (faction) ownership.push(['专属势力', FACTION_NAME[faction] ?? faction]);
  if (it?.faction) ownership.push(['持有限制', '须效忠该势力']);
  if (instance?.bound) ownership.push(['绑定状态', '已绑定']);
  if (ownership.length) out.push({ key: 'ownership', title: '归属', rows: ownership });

  const history: [string, string][] = [];
  if (instance?.createdAt != null && Number.isFinite(instance.createdAt)) {
    history.push([instance.mounted ? '舰船组装' : '物品建立', new Date(instance.createdAt).toLocaleString('zh-CN')]);
  }
  if (up) history.push(['改进自', p.names[up] ?? up]);
  const nextTypes = it?.tech ? [] : Object.values(s ? p.ships : m ? p.modules : {}).filter((type) => type.upgradeOf === typeKey);
  for (const next of nextTypes) history.push(['衍生型号', p.names[next.key] ?? next.key]);
  for (const { hull } of p.fusion?.designs[typeKey]?.components ?? []) history.push(['融合来源', p.names[hull] ?? hull]);
  if (history.length) out.push({ key: 'history', title: '历史', rows: history });
  return out;
}
