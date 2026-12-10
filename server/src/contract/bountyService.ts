import type { BountyTargetType, BountyView } from '@xj/shared/econ/types';
import { isPlayerFactionKey, playerFactionIdOf } from '@xj/shared/nation/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { AssetError, bail } from '../asset/assetService';
import { characterParties } from '../alliance/repo';
import type { Queryable } from '../db/db';
import { addBalance, balanceOf, lockWallets } from '../db/repos/walletRepo';
import { moveMoney } from '../economy/escrow';
import { assertNotFrozen } from '../economy/frozen';
import type { GameServer } from '../game';
import type { M2Events } from '../services';
import { charWallet, Effects } from './common';
import { bountyPools, bountyTargetId, bountyWalletType, insertBounty, insertBountyPayout } from './contractRepo';

const targetTypes: readonly BountyTargetType[] = ['character', 'corp', 'faction'];
const poolWallet = (type: BountyTargetType, targetId: number) => ({ ownerType: bountyWalletType(type), ownerId: targetId });

type BountyPerson = Awaited<ReturnType<typeof characterParties>>[number];
const targetOf = (person: BountyPerson, type: BountyTargetType): number | null => type === 'character' ? person.id
  : type === 'corp' ? person.corp_id : playerFactionIdOf(person.loyalty);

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

  async place(charId: number, targetName: string, amount: number, type: BountyTargetType = 'character'): Promise<Fail | BountyView> {
    if (!targetTypes.includes(type)) return { code: 'INVALID_INPUT', params: { field: 'targetType' } };
    if (typeof targetName !== 'string' || !targetName) return { code: 'INVALID_INPUT', params: { field: 'targetName' } };
    if (typeof amount !== 'number' || !Number.isSafeInteger(amount)) return { code: 'INVALID_INPUT', params: { field: 'amount' } };
    const k = this.game.pack.economy.bounty;
    if (amount < k.minAmount) return { code: 'INVALID_INPUT', params: { field: 'amount', min: k.minAmount } };
    const fx = new Effects();
    try {
      const r = await this.game.assets.queue.run(charId, () =>
        this.game.db.tx(async (q) => {
          const now = this.game.now();
          const targetId = await bountyTargetId(q, type, targetName);
          if (targetId == null) bail('INVALID_INPUT', { field: 'targetName' });
          const [caller] = await characterParties(q, [charId], now);
          if (caller && targetId === targetOf(caller, type)) bail('INVALID_INPUT', { reason: 'self' });
          await assertNotFrozen(q, charId);
          const fee = this.fee(amount);
          const pool = poolWallet(type, targetId!);
          await lockWallets(q, [charWallet(charId), pool]);
          await insertBounty(q, { targetType: type, targetId: targetId!, createdBy: charId, amount, fee, at: now });
          const ref = { type: pool.ownerType, id: targetId! };
          if ((await addBalance(q, 'character', charId, -fee, 'S17', ref, now)) == null) bail('NOT_ENOUGH_MONEY', { need: amount + fee });
          if (!(await moveMoney(q, charWallet(charId), pool, amount, ref, now))) bail('NOT_ENOUGH_MONEY', { need: amount + fee });
          fx.push(charId, 'wallet');
          return { targetId: targetId!, targetName, ...(type === 'character' ? {} : { targetType: type }), pool: await balanceOf(q, pool.ownerType, targetId!) };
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
    const k = this.game.pack.economy.bounty;
    const attackers = e.attackers.filter((a) => a.charId !== e.ownerId && a.damage > 0);
    if (!attackers.length) return 0;
    const loss = this.lossValue(e);
    const fx = new Effects();
    const paid = await this.game.db.tx(async (q) => {
      const now = this.game.now();
      const people = await characterParties(q, [e.ownerId, ...attackers.map((actor) => actor.charId)], now);
      const target = people.find((person) => Number(person.id) === e.ownerId);
      if (!target) return 0;
      const byId = new Map(people.map((p) => [Number(p.id), p]));
      const group = this.game.universe.playerGroupOf?.(e.ownerId);
      const eligible = attackers.filter(({ charId }) => {
        const person = byId.get(charId);
        return person && !(target.corp_id != null && target.corp_id === person.corp_id)
          && !(target.alliance_id != null && target.alliance_id === person.alliance_id)
          && !(isPlayerFactionKey(target.loyalty) && target.loyalty === person.loyalty)
          && !(group != null && group === this.game.universe.playerGroupOf?.(charId));
      });
      if (!eligible.length) return 0;
      const pools = targetTypes.flatMap((targetType) => {
        const targetId = targetOf(target, targetType);
        return targetId == null ? [] : [{ targetType, targetId, wallet: poolWallet(targetType, targetId) }];
      });
      if (!(await Promise.all(pools.map(({ targetId, wallet }) => balanceOf(q, wallet.ownerType, targetId)))).some((balance) => balance > 0)) return 0;
      const [claim] = await q.query(`insert into bounty_ship_claim (ship_id) values ($1) on conflict do nothing returning ship_id`, [e.shipId]);
      if (!claim) return 0;
      await lockWallets(q, [...pools.map(({ wallet }) => wallet), ...eligible.map((a) => charWallet(a.charId))]);
      const cap = Math.floor(loss * k.payoutRate);
      let sum = 0;
      for (const { targetType, targetId, wallet } of pools) {
        const total = Math.min(cap - sum, await balanceOf(q, wallet.ownerType, targetId));
        for (const s of splitByDamage(total, eligible)) {
          const ok = await moveMoney(q, wallet, charWallet(s.charId), s.amount, { type: wallet.ownerType, id: targetId }, now);
          if (!ok) throw new Error(`悬赏池 ${targetId} 余额不足`);
          await insertBountyPayout(q, { targetType, targetId, killerId: s.charId, shipId: e.shipId, lossValue: loss, amount: s.amount, at: now });
          fx.push(s.charId, 'wallet');
          fx.note(s.charId, 'normal', `获得悬赏 ${s.amount} 币`);
          sum += s.amount;
        }
      }
      return sum;
    });
    fx.flush(this.game);
    return paid;
  }

  async totalFor(q: Queryable, charId: number): Promise<number> {
    const [person] = await characterParties(q, [charId], this.game.now());
    if (!person) return 0;
    const amounts = await Promise.all(targetTypes.map((type) => {
      const id = targetOf(person, type);
      return id == null ? 0 : balanceOf(q, bountyWalletType(type), id);
    }));
    return amounts.reduce((sum, amount) => sum + amount, 0);
  }

  async query(targetName?: string | null, type: BountyTargetType = 'character'): Promise<Fail | BountyView[]> {
    if (!targetTypes.includes(type)) return { code: 'INVALID_INPUT', params: { field: 'targetType' } };
    let targetId: number | null = null;
    if (targetName != null) {
      if (typeof targetName !== 'string') return { code: 'INVALID_INPUT', params: { field: 'targetName' } };
      targetId = await bountyTargetId(this.game.db, type, targetName);
      if (targetId == null) return [];
    }
    const rows = await bountyPools(this.game.db, targetId, type);
    return rows.map((r) => ({ targetId: r.targetId, targetName: r.name, pool: r.pool, ...(type === 'character' ? {} : { targetType: type }) }));
  }
}
