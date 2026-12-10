/**
 * 流水代码清单（M2 工程决定 11）。钱包流水只用这里列的代码；物品流水在 M1 代码上新增 M2 的 13 个。
 * 中文名和分组在 `@xj/shared/formulas/economy`（客户端钱包窗口共用）。
 */
export { LEDGER_CODE_LABEL, ledgerGroup } from '@xj/shared/formulas/economy';

/**
 * 钱包流水代码：F01 赏金、F03 NPC 收购、F10 管理员发放、S01 交易税、S02 挂单费和改价费、S03 设施费、S04 合同发布费、S07 NPC 出售、
 * S10 雇佣 NPC（M3）、S17 悬赏手续费、S18 修理费、T 转移。
 * M4 追加（《经济与产业设计》9.1、9.2）：F02 任务奖励（代理人任务、势力任务、教程任务）、F06 专属舰收回补偿（离开势力时）、
 * S05 技能书、S06 技能加速（游戏币速训）、S15 服务费（军团创建费、军团办公室租金）。势力商店兑换的游戏币部分记 S07。
 * M5 追加（《经济与产业设计》9.1、9.2；M5 计划工程决定 15）：F07 星球税收（人口开发，进军团主账户）、
 * S12 开发与设施（星球开发的游戏币投入、殖民地指挥中心升级和设施建造费）、S13 出口税（NPC 直辖星球 5%、NPC 贵族封地 10%）。
 * 领主和业主收的附加税、设施费、出口税、办公室租金记 T（ref_type 见下）。
 * M6 追加（《经济与产业设计》9.1、9.2；M6 计划全局约束“货币与贡献守恒”、工程决定 22）：F08 战争收入（NPC 付的和谈赔款、边境战争与防御事件的
 * 奖金、战争贡献的游戏币奖金）、S09 NPC 军队（玩家势力船坞招募费、军饷）、S11 领地维持费（玩家势力每颗星球每天）、
 * S14 战争费用（宣战准备金、免役金、玩家付给 NPC 的赔款）、S16 玩家势力游戏币捐献的回收部分（50%）。军团宣战费记 S15。
 * 玩家之间、玩家势力与成员之间、宗主与附庸势力之间的钱记 T。
 */
export const WALLET_CODES = [
  'F01',
  'F02',
  'F03',
  'F05',
  'F06',
  'F07',
  'F08',
  'F09',
  'F10',
  'S01',
  'S02',
  'S03',
  'S04',
  'S05',
  'S06',
  'S07',
  'S08',
  'S09',
  'S10',
  'S11',
  'S12',
  'S13',
  'S14',
  'S15',
  'S16',
  'S17',
  'S18',
  'S19',
  'T',
] as const;
export type WalletCode = (typeof WALLET_CODES)[number];

/**
 * T 流水的 ref_type（M2 工程决定 11）。M5 追加：fiefTax 领主税（交易附加税、生产税转给星系领主）、exportTax 玩家封地殖民地出口税、
 * structureFee 玩家建筑业主费（工程中心、精炼厂、市场）、officeRent 玩家空间站军团办公室租金。
 * M6 追加（工程决定 22）：treasury 玩家势力金库与成员之间（取款、存款、捐献进金库的一半、兑换的游戏币部分、任务奖励）、
 * vassalTax 封臣贡赋的游戏币部分（封臣军团账户 → 金库）、vassalFaction 附庸势力每周向宗主缴纳、reparation 玩家势力之间的赔款、
 * ransom 附庸势力赎身的赎金。
 */
export const TRANSFER_REF_TYPES = [
  'order',
  'trade',
  'contract',
  'bid',
  'bounty',
  'bountyCorp',
  'bountyFaction',
  'corp',
  'fiefTax',
  'exportTax',
  'structureFee',
  'officeRent',
  'treasury',
  'vassalTax',
  'vassalFaction',
  'reparation',
  'ransom',
  'allianceTreasury',
  'allianceTax',
  'allianceDissolve',
  'tradeTariff',
] as const;
export type TransferRefType = (typeof TRANSFER_REF_TYPES)[number];

/** M1 已有的物品流水代码。 */
export const ITEM_CODES_M1 = ['NEW_CHAR', 'MOVE', 'SPLIT', 'STACK', 'PACK', 'ASSEMBLE', 'TRASH', 'GM', 'CREATE', 'FIT', 'UNFIT', 'DESTROY'] as const;
/** M2 新增的物品流水代码。 */
export const ITEM_CODES_M2 = [
  'MINE',
  'REFINE',
  'BUILD_IN',
  'BUILD_OUT',
  'JOB',
  'ESCROW_IN',
  'ESCROW_OUT',
  'TRADE',
  'NPC_SUPPLY',
  'NPC_BUY',
  'CONTRACT',
  'CRATE_PACK',
  'CRATE_OPEN',
] as const;
/** M4 新增的物品流水代码：任务奖励物品、任务货箱发放和回收 */
export const ITEM_CODES_M4 = ['MISSION', 'MISSION_CARGO', 'CORP_HANGAR', 'CORP_DISBAND', 'EXPLORE'] as const;
/**
 * M5 新增的物品流水代码（工程决定 15）：TRIBUTE 贡赋资源（扣下级、给上级领地仓库）、PLANET_DEV 星球开发物资、UPKEEP 开发维持物资、
 * COLONY 殖民地产出 / 加工 / 进出殖民地仓储、COLONY_XFER 发射台与轨道货站转运、STRUCTURE 建筑套件部署与拆除、FUEL 建筑燃料（加入与燃烧）。
 */
export const ITEM_CODES_M5 = ['TRIBUTE', 'PLANET_DEV', 'UPKEEP', 'COLONY', 'COLONY_XFER', 'STRUCTURE', 'FUEL'] as const;
/**
 * M6 新增的物品流水代码（工程决定 22）：SIEGE 占领装置部署与销毁（含随军装置从机库 / 势力仓库扣出）、SUPPLY 补给扣减（燃料棒、标准弹药箱）、
 * NATION 势力仓库进出（捐献物资、兑换给成员、建国时转入）、RECRUIT 船坞招募消耗船体与装配包。
 */
export const ITEM_CODES_M6 = ['SIEGE', 'SUPPLY', 'NATION', 'RECRUIT'] as const;
export const ITEM_CODES_M7 = ['NPC_LOOT', 'RAID_KEY', 'RAID_LOOT', 'SALVAGE'] as const;
export type ItemLedgerCode =
  | 'BOOSTER'
  | (typeof ITEM_CODES_M1)[number]
  | (typeof ITEM_CODES_M2)[number]
  | (typeof ITEM_CODES_M4)[number]
  | (typeof ITEM_CODES_M5)[number]
  | (typeof ITEM_CODES_M6)[number]
  | (typeof ITEM_CODES_M7)[number];
