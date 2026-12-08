import type { BountyView } from '@xj/shared/econ/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { AssetError, bail } from '../asset/assetService';
import { addBalance, balanceOf, lockWallets } from '../db/repos/walletRepo';
import { moveMoney } from '../economy/escrow';
import { assertNotFrozen } from '../economy/frozen';
import type { GameServer } from '../game';
import type { M2Events } from '../services';
import { charWallet, Effects } from './common';
import { bountyPools, characterIdByName, insertBounty, insertBountyPayout } from './contractRepo';

const poolWallet = (targetId: number) => ({ ownerType: 'bounty' as const, ownerId: targetId });

/**
 * 按伤害比例把 total 分给各方（最大余数法，合计恰好 = total）。damage ≤ 0 的不参与。
 * 返回 [角色, 金额]，金额为 0 的不返回。
 */
export function splitByDamage(total: number, attackers: { charId: number; damage: number }[]): { charId: number; amount: number }[] {
  const list = attackers.filter((a) => a.damage > 0);
  const sum = list.reduce((s, a) => s + a.damage, 0);
  if (total <= 0 || sum <= 0) return [];
  const parts = list.map((a) => {
    const exact = (total * a.damage) / sum;
    return { charId: a.charId, amount: Math.floor(exact), frac: exact - Math.floor(exact), damage: a.damage };
  });
  let left = total - parts.reduce((s, p) => s + p.amount, 0);
  const order = [...parts].sort((a, b) => b.frac - a.frac || b.damage - a.damage || a.charId - b.charId);
  for (const p of order) {
    if (left <= 0) break;
    p.amount++;
    left--;
  }
  return parts.filter((p) => p.amount > 0).map((p) => ({ charId: p.charId, amount: p.amount }));
}

/**
 * 悬赏（《经济与产业设计》6.5，M2 工程决定 22）：
 * - 对象只能是角色；最低 100 万，另收 5% 手续费（S17）；资金进对象的悬赏池钱包 (bounty, 对象角色号)，不能撤回。
 * - 对象的舰船被击毁：损失价值 = 舰体基准价 + 全部已装配模块基准价（M1 击毁规则装配全部销毁）；
 *   支付 = 损失价值 × 50%，按 attackers（最近 15 分钟的玩家伤害）的伤害比例分给击毁方，排除对象本人，直到池子用完。
 * - 每笔记 bounty_payout 和 T 流水（ref = bounty / 对象角色号）。
 */
export class BountyService {
  constructor(private readonly game: GameServer) {}

  /** 发布费 = round(amount × 5%)。 */
  fee(amount: number): number {
    return Math.round(amount * this.game.pack.economy.bounty.feeRate);
  }

  async place(charId: number, targetName: string, amount: number): Promise<Fail | BountyView> {
    if (typeof targetName !== 'string' || !targetName) return { code: 'INVALID_INPUT', params: { field: 'targetName' } };
    if (typeof amount !== 'number' || !Number.isSafeInteger(amount)) return { code: 'INVALID_INPUT', params: { field: 'amount' } };
    const k = this.game.pack.economy.bounty;
    if (amount < k.minAmount) return { code: 'INVALID_INPUT', params: { field: 'amount', min: k.minAmount } };
    const fx = new Effects();
    try {
      const r = await this.game.assets.queue.run(charId, () =>
        this.game.db.tx(async (q) => {
          const now = this.game.now();
          const targetId = await characterIdByName(q, targetName);
          if (targetId == null) bail('INVALID_INPUT', { field: 'targetName' });
          if (targetId === charId) bail('INVALID_INPUT', { reason: 'self' });
          await assertNotFrozen(q, charId);
          const fee = this.fee(amount);
          await lockWallets(q, [charWallet(charId), poolWallet(targetId!)]);
          await insertBounty(q, { targetId: targetId!, createdBy: charId, amount, fee, at: now });
          const ref = { type: 'bounty', id: targetId! };
          if ((await addBalance(q, 'character', charId, -fee, 'S17', ref, now)) == null) bail('NOT_ENOUGH_MONEY', { need: amount + fee });
          if (!(await moveMoney(q, charWallet(charId), poolWallet(targetId!), amount, ref, now))) bail('NOT_ENOUGH_MONEY', { need: amount + fee });
          fx.push(charId, 'wallet');
          return { targetId: targetId!, targetName, pool: await balanceOf(q, 'bounty', targetId!) };
        }),
      );
      fx.flush(this.game);
      return r;
    } catch (e) {
      if (e instanceof AssetError) return e.fail;
      throw e;
    }
  }

  /** 损失价值 = 舰体基准价 + 全部已装配模块基准价。 */
  lossValue(e: Pick<M2Events['shipDestroyed'], 'typeKey' | 'fitted'>): number {
    const price = (k: string) => this.game.pack.items[k]?.basePrice ?? this.game.pack.ships[k]?.basePrice ?? this.game.pack.modules[k]?.basePrice ?? 0;
    return price(e.typeKey) + e.fitted.reduce((s, k) => s + price(k), 0);
  }

  /** shipDestroyed 的监听：对象有悬赏池时按伤害比例支付。返回付出的总额。 */
  async onShipDestroyed(e: M2Events['shipDestroyed']): Promise<number> {
    const targetId = e.ownerId;
    const k = this.game.pack.economy.bounty;
    const attackers = e.attackers.filter((a) => a.charId !== targetId && a.damage > 0);
    if (!attackers.length) return 0;
    if ((await balanceOf(this.game.db, 'bounty', targetId)) <= 0) return 0;
    const loss = this.lossValue(e);
    const fx = new Effects();
    const paid = await this.game.db.tx(async (q) => {
      const now = this.game.now();
      await lockWallets(q, [poolWallet(targetId), ...attackers.map((a) => charWallet(a.charId))]);
      const pool = await balanceOf(q, 'bounty', targetId);
      const total = Math.min(pool, Math.floor(loss * k.payoutRate));
      let sum = 0;
      for (const s of splitByDamage(total, attackers)) {
        const ok = await moveMoney(q, poolWallet(targetId), charWallet(s.charId), s.amount, { type: 'bounty', id: targetId }, now);
        if (!ok) throw new Error(`悬赏池 ${targetId} 余额不足`);
        await insertBountyPayout(q, { targetId, killerId: s.charId, shipId: e.shipId, lossValue: loss, amount: s.amount, at: now });
        fx.push(s.charId, 'wallet');
        fx.note(s.charId, 'normal', `获得悬赏 ${s.amount} 币`);
        sum += s.amount;
      }
      return sum;
    });
    fx.flush(this.game);
    return paid;
  }

  async query(targetName?: string | null): Promise<Fail | BountyView[]> {
    let targetId: number | null = null;
    if (targetName != null) {
      if (typeof targetName !== 'string') return { code: 'INVALID_INPUT', params: { field: 'targetName' } };
      targetId = await characterIdByName(this.game.db, targetName);
      if (targetId == null) return [];
    }
    const rows = await bountyPools(this.game.db, targetId);
    return rows.map((r) => ({ targetId: r.targetId, targetName: r.name, pool: r.pool }));
  }
}
