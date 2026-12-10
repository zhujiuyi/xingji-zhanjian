import { minNextBid as sharedMinNextBid } from '@xj/shared/formulas/contract';
import { bail } from '../asset/assetService';
import { lockWallets } from '../db/repos/walletRepo';
import { moveMoney } from '../economy/escrow';
import { charWallet, contractWallet, noteContractUpdate, payOutContractWallet, returnEscrow, type Ctx } from './common';
import { insertBid, lockItemsAt, topBid, updateContract, type ContractRow } from './contractRepo';

/**
 * 拍卖（《经济与产业设计》6.3）：
 * - 首次出价 ≥ 起拍价，之后 ≥ 当前价 × (1 + 5%)，向上取整；
 * - 出价从出价者钱包转进合同钱包（T，ref = bid），被超过时立即退回原出价者；
 * - 截止前 10 分钟内有新出价，截止时间 +10 分钟；
 * - 出价 ≥ 一口价立即以一口价成交；
 * - 到期有出价 → 游戏币给发起方、物品归最高出价者（仍在原站机库）；无人出价 → 退回发起方。
 */

/** 下一次出价的最低金额。 */
export function minNextBid(c: Pick<ContractRow, 'start_price'>, top: number | null, minIncrement: number): number {
  return sharedMinNextBid(c.start_price, top, minIncrement);
}

/** 出价（调用方已锁合同行，并校验过状态、权限、冻结）。返回是否以一口价成交。 */
export async function placeBid(ctx: Ctx, c: ContractRow, bidderId: number, amount: number): Promise<{ closed: boolean; price: number }> {
  const k = ctx.game.pack.economy.auction;
  const top = await topBid(ctx.q, c.id);
  const buyNow = c.buyout != null && amount >= c.buyout;
  const price = buyNow ? c.buyout! : amount;
  if (!buyNow) {
    const min = minNextBid(c, top?.amount ?? null, k.minIncrement);
    if (amount < min) bail('INVALID_INPUT', { reason: 'bidTooLow', min });
  }
  const keys = [charWallet(bidderId), contractWallet(c.id)];
  if (top) keys.push(charWallet(top.bidder_id));
  await lockWallets(ctx.q, keys);
  const ref = { type: 'bid', id: c.id };
  if (!(await moveMoney(ctx.q, charWallet(bidderId), contractWallet(c.id), price, ref, ctx.now))) bail('NOT_ENOUGH_MONEY', { need: price });
  if (top) {
    // 退回被超过的出价
    if (!(await moveMoney(ctx.q, contractWallet(c.id), charWallet(top.bidder_id), top.amount, ref, ctx.now))) throw new Error(`拍卖 ${c.id} 退回出价失败`);
    ctx.fx.push(top.bidder_id, 'contracts', 'wallet');
    if (top.bidder_id !== bidderId) ctx.fx.note(top.bidder_id, 'important', `你在拍卖合同 #${c.id} 的出价已被超过，${top.amount} 币已退回`);
  }
  await insertBid(ctx.q, { contract_id: c.id, bidder_id: bidderId, amount: price, bid_at: ctx.now });
  ctx.fx.push(bidderId, 'contracts', 'wallet');
  if (buyNow) {
    await closeAuction(ctx, c, bidderId);
    return { closed: true, price };
  }
  if (c.expires_at - ctx.now <= k.extendWindowS * 1000) {
    await updateContract(ctx.q, c.id, { expires_at: c.expires_at + k.extendS * 1000 });
  }
  ctx.fx.push(c.issuer_id, 'contracts');
  return { closed: false, price };
}

/** 成交：合同钱包里的成交价给发起方，物品归买方（合同空间站机库，流水 CONTRACT）。 */
export async function closeAuction(ctx: Ctx, c: ContractRow, winnerId: number): Promise<void> {
  const paid = await payOutContractWallet(ctx, c, c.issuer_id);
  for (const it of await lockItemsAt(ctx.q, 'contract', c.id)) {
    await ctx.game.assets.releaseFromEscrow(ctx.q, it, it.quantity, { kind: 'hangar', stationId: c.station_id }, winnerId, 'CONTRACT');
  }
  await updateContract(ctx.q, c.id, { status: 'completed', acceptor_id: winnerId, accepted_at: ctx.now, finished_at: ctx.now });
  ctx.fx.push(c.issuer_id, 'contracts', 'wallet');
  ctx.fx.push(winnerId, 'contracts', 'wallet', 'inventory');
  noteContractUpdate(ctx, c.issuer_id, c.id, 'completed', `拍卖合同 #${c.id} 已成交，收入 ${paid} 币`);
  noteContractUpdate(ctx, winnerId, c.id, 'completed', `你赢得了拍卖合同 #${c.id}，物品已放入空间站机库`);
}

/** 到期结算：有出价 → 成交给最高出价者；没有 → 退回发起方（expired）。 */
export async function settleAuction(ctx: Ctx, c: ContractRow): Promise<void> {
  const top = await topBid(ctx.q, c.id);
  if (top) await closeAuction(ctx, c, top.bidder_id);
  else await returnEscrow(ctx, c, 'expired');
}
