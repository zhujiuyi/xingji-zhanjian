/**
 * 流水代码清单（M2 工程决定 11）。钱包流水只用这里列的代码；物品流水在 M1 代码上新增 M2 的 13 个。
 * 中文名和分组在 `@xj/shared/formulas/economy`（客户端钱包窗口共用）。
 */
export { LEDGER_CODE_LABEL, ledgerGroup } from '@xj/shared/formulas/economy';

/** 钱包流水代码：F01 赏金、F03 NPC 收购、F10 管理员发放、S01 交易税、S02 挂单费和改价费、S03 设施费、S04 合同发布费、S07 NPC 出售、S10 雇佣 NPC（M3）、S17 悬赏手续费、S18 修理费、T 转移。 */
export const WALLET_CODES = ['F01', 'F03', 'F10', 'S01', 'S02', 'S03', 'S04', 'S07', 'S10', 'S17', 'S18', 'T'] as const;
export type WalletCode = (typeof WALLET_CODES)[number];

/** T 流水的 ref_type（工程决定 11）。 */
export const TRANSFER_REF_TYPES = ['order', 'trade', 'contract', 'bid', 'bounty'] as const;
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
export type ItemLedgerCode = (typeof ITEM_CODES_M1)[number] | (typeof ITEM_CODES_M2)[number];
