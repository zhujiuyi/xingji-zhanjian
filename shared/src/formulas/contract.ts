import type { EconomyConstants } from '../config/types';
import type { ContractCreatePayload, ContractVisibility } from '../econ/types';

/**
 * 合同公式（M2 任务 8、13）。服务器和客户端共用，只写一份。
 */

/** 合同金额（工程决定 21）：交换 = 双方游戏币之和；拍卖 = 一口价（没有则起拍价）；运输 = 报酬。 */
export function contractAmount(p: ContractCreatePayload): number {
  if (p.type === 'exchange') return p.giveCoins + p.wantCoins;
  if (p.type === 'auction') return p.buyout ?? p.startPrice;
  return p.reward;
}

/**
 * 发布费（《经济与产业设计》6.1，S04）：公开 = 10,000 + 合同金额 × 0.3%（四舍五入到整币），指定角色 = 2,000。不退。
 */
export function contractFee(
  k: Pick<EconomyConstants['contract'], 'publicFeeBase' | 'publicFeeRate' | 'privateFee'>,
  visibility: ContractVisibility,
  amount: number,
): number {
  if (visibility === 'private') return k.privateFee;
  return k.publicFeeBase + Math.round(amount * k.publicFeeRate);
}

/**
 * 拍卖的下一次最低出价：没有出价 = 起拍价；之后 = 当前价 ×（1 + 最低加价比例）向上取整，至少 +1。
 * 先按 1e-6 精度取整再向上取整，避免 1000 × 1.05 = 1050.0000000000002 被取成 1051。
 */
export function minNextBid(startPrice: number | null, topBid: number | null, minIncrement: number): number {
  if (topBid == null) return startPrice ?? 1;
  return Math.max(topBid + 1, Math.ceil(Math.round(topBid * (1 + minIncrement) * 1e6) / 1e6));
}
