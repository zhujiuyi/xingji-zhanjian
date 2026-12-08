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
 */
export const WALLET_CODES = ['F01', 'F02', 'F03', 'F06', 'F10', 'S01', 'S02', 'S03', 'S04', 'S05', 'S06', 'S07', 'S10', 'S15', 'S17', 'S18', 'S19', 'T'] as const;
export type WalletCode = (typeof WALLET_CODES)[number];

/** T 流水的 ref_type（工程决定 11）。 */
export const TRANSFER_REF_TYPES = ['order', 'trade', 'contract', 'bid', 'bounty', 'corp'] as const;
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
export type ItemLedgerCode = (typeof ITEM_CODES_M1)[number] | (typeof ITEM_CODES_M2)[number] | (typeof ITEM_CODES_M4)[number];
