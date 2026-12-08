import type { EconomyConstants, ShipType } from '../config/types';
import type { LedgerGroup } from '../econ/types';
import type { LayerHp } from './combat';

/**
 * 经济公式（M2 任务 3）。服务器和客户端共用，只写一份。
 * 金额口径（“已拍板的问题”2）：单价以 0.01 币为单位存整数；总额、税费四舍五入到整币；钱包为整币。
 */

/** 单价精度：库里的单价 = 币 × 100。 */
export const PRICE_SCALE = 100;

/** 单价（0.01 币）× 数量 → 整币，四舍五入（用整数运算，避免浮点误差）。 */
export function coinsOf(pricePer: number, qty: number): number {
  const t = pricePer * qty;
  if (t < 0) return -coinsOf(-pricePer, qty);
  const r = t % PRICE_SCALE;
  return (t - r) / PRICE_SCALE + (r * 2 >= PRICE_SCALE ? 1 : 0);
}

/** 修理费常数的默认值（“已拍板的问题”1；配置缺失时兜底）。 */
export const DEFAULT_REPAIR: EconomyConstants['repair'] = { rate: 0.02, armorWeight: 0.5, structureWeight: 0.5, minCoins: 100 };

const lossRatio = (cur: number, max: number): number => (max > 0 ? Math.min(1, Math.max(0, 1 - cur / max)) : 0);

/**
 * 维修费（S18，《经济与产业设计》9.2）：
 * 舰体基准价 × 2% ×（装甲损失比例 × 0.5 + 结构损失比例 × 0.5），向上取整；装甲或结构有损伤时至少 100 币。
 * 护盾不收费，模块不计价（但血量上限含模块加成）。装甲、结构都满时为 0。
 */
export function repairCost(ship: ShipType, hp: LayerHp, hpMax: LayerHp, k: Pick<EconomyConstants, 'repair'>): number {
  const r = k.repair ?? DEFAULT_REPAIR;
  const f = lossRatio(hp.armor, hpMax.armor) * r.armorWeight + lossRatio(hp.structure, hpMax.structure) * r.structureWeight;
  if (f <= 1e-9) return 0;
  const raw = ship.basePrice * r.rate * f;
  return Math.max(r.minCoins, Math.ceil(raw - 1e-9));
}

/** 钱包流水代码的中文名（《经济与产业设计》9.1、9.2；T = 转移）。 */
export const LEDGER_CODE_LABEL: Record<string, string> = {
  F01: 'NPC 赏金',
  F02: '任务奖励',
  F03: 'NPC 收购',
  F04: 'NPC 运输委托报酬',
  F05: '保险赔付',
  F06: '专属舰收回补偿',
  F07: '星球税收',
  F08: '战争收入',
  F09: '世界事件奖励',
  F10: '管理员发放',
  S01: '交易税',
  S02: '挂单费、改价费',
  S03: '设施费',
  S04: '合同发布费',
  S05: '技能书',
  S06: '技能加速',
  S07: 'NPC 出售',
  S08: '保险费',
  S09: 'NPC 军队',
  S10: '雇佣 NPC',
  S11: '领地维持费',
  S12: '开发与设施',
  S13: '出口税',
  S14: '战争费用',
  S15: '服务费',
  S16: '势力捐献',
  S17: '悬赏手续费',
  S18: '修理费',
  S19: '任务押金没收',
  T: '转移',
};

/** 流水分组：F 开头 = 收入，S 开头 = 支出，T = 转移（托管进出、玩家之间）。 */
export function ledgerGroup(code: string): LedgerGroup {
  if (code === 'T') return 'transfer';
  if (code.startsWith('S')) return 'expense';
  return 'income';
}
