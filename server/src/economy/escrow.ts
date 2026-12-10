import type { Queryable } from '../db/db';
import { addBalance, lockWallets, walletKeyOf } from '../db/repos/walletRepo';
import type { TransferRefType } from './ledgerCodes';

/**
 * 钱包键（工程决定 10：托管 = 钱包）。买单、合同、悬赏池各有一个钱包：
 * order = 订单号，contract = 合同号，bounty = 对象角色号。
 */
export interface WalletKey {
  ownerType: 'character' | 'order' | 'contract' | 'bounty' | 'bountyCorp' | 'bountyFaction' | 'corp' | 'alliance' | 'playerFaction';
  ownerId: number;
}

export const walletKeyStr = (k: WalletKey): string => walletKeyOf(k.ownerType, k.ownerId);

/**
 * 在两个钱包之间转移 amount 整币（事务内调用）：按钱包键升序加锁，写成对的 T 流水（ref = 关联对象）。
 * 余额不足返回 false，且不做任何改动；amount = 0 直接返回 true、不写流水。
 * at = 流水时间（经济模块传 game.now()）。
 */
export async function moveMoney(
  q: Queryable,
  from: WalletKey,
  to: WalletKey,
  amount: number,
  ref: { type: TransferRefType | string; id: number },
  at?: number,
): Promise<boolean> {
  if (!Number.isSafeInteger(amount) || amount < 0) throw new Error(`转移金额必须是非负整数：${amount}`);
  if (walletKeyStr(from) === walletKeyStr(to)) throw new Error('转出和转入不能是同一个钱包');
  if (amount === 0) return true;
  await lockWallets(q, [from, to]);
  const left = await addBalance(q, from.ownerType, from.ownerId, -amount, 'T', ref, at);
  if (left == null) return false;
  await addBalance(q, to.ownerType, to.ownerId, amount, 'T', ref, at);
  return true;
}
