import type { DataKind } from '@xj/shared/asset/types';
import type { NotifyPayload } from '@xj/shared/protocol/messages';
import type { Queryable } from '../db/db';
import { currentTxAttempt, onTxRetry } from '../db/txRetry';
import { balanceOf, lockWallets } from '../db/repos/walletRepo';
import { moveMoney } from '../economy/escrow';
import type { GameServer } from '../game';
import { lockItemsAt, updateContract, type ContractRow } from './contractRepo';

/** 一天的毫秒数。 */
export const DAY_MS = 86_400_000;
/** 密封货箱的物品 key（任务 2 派生）。 */
export const COURIER_CRATE = 'courier_crate';

/**
 * 事务提交之后才做的事：通知客户端刷新数据、发通知。事务回滚时整个丢弃（全局约束“事件在提交后发出”）。
 */
export class Effects {
  private readonly pushes = new Map<number, Set<DataKind>>();
  private readonly notes: { charId: number; level: NotifyPayload['level']; text: string }[] = [];
  private readonly afters: (() => void)[] = [];
  /** 最近一次在事务尝试里写入时的尝试标识（工程决定 32：重试前恢复到该次尝试之前） */
  private attempt: object | undefined;

  /** 本次事务尝试里第一次写入：记下当前内容，登记重试前恢复 */
  private touch(): void {
    const a = currentTxAttempt();
    if (!a || a === this.attempt) return;
    this.attempt = a;
    const pushes = [...this.pushes].map(([k, v]) => [k, new Set(v)] as const);
    const notes = this.notes.length;
    const afters = this.afters.length;
    onTxRetry(() => {
      this.pushes.clear();
      for (const [k, v] of pushes) this.pushes.set(k, v);
      this.notes.length = notes;
      this.afters.length = afters;
      this.attempt = undefined;
    });
  }

  push(charId: number, ...kinds: DataKind[]): void {
    this.touch();
    const s = this.pushes.get(charId) ?? new Set<DataKind>();
    for (const k of kinds) s.add(k);
    this.pushes.set(charId, s);
  }

  note(charId: number, level: NotifyPayload['level'], text: string): void {
    this.touch();
    this.notes.push({ charId, level, text });
  }

  /** 提交后执行（例如发事件）。 */
  after(fn: () => void): void {
    this.touch();
    this.afters.push(fn);
  }

  /** 公开合同变动仅使所属星域的列表失效。 */
  publicContractChanged(game: GameServer, contract: Pick<ContractRow, 'visibility' | 'region_id'>): void {
    if (contract.visibility !== 'public') return;
    this.after(() => {
      for (const session of game.sessions.values()) {
        if (game.map.systems[session.systemId]?.regionId !== contract.region_id) continue;
        if (!this.pushes.get(session.characterId)?.has('contracts')) game.push(session.characterId, ['contracts']);
      }
    });
  }

  flush(game: GameServer): void {
    for (const [charId, kinds] of this.pushes) game.push(charId, [...kinds]);
    for (const n of this.notes) game.notify(n.charId, n.level, n.text);
    for (const f of this.afters) f();
  }
}

/** 合同操作的事务上下文。 */
export interface Ctx {
  q: Queryable;
  game: GameServer;
  /** 本次操作的经济时间（game.now()） */
  now: number;
  fx: Effects;
}

/** 保留在线结算提示，并在成功提交后同步写入离线也能查看的站内通知。 */
export function noteContractUpdate(ctx: Ctx, charId: number, contractId: number, status: 'accepted' | 'completed', text: string): void {
  ctx.fx.note(charId, 'normal', text);
  ctx.fx.after(() => void ctx.game.events.emit('notifyEvent', {
    type: 'contractUpdated',
    recipients: [{ kind: 'character', id: charId }],
    title: `合同 #${contractId}${status === 'accepted' ? '已被接受' : '已完成'}`,
    text,
    data: { contractId, status },
    goto: 'window:contracts',
    banner: false,
  }));
}

export const contractWallet = (id: number) => ({ ownerType: 'contract' as const, ownerId: id });
export const charWallet = (id: number) => ({ ownerType: 'character' as const, ownerId: id });

/** 把合同钱包里的全部余额付给某角色（T 流水，ref = contract）。返回付出的金额。 */
export async function payOutContractWallet(ctx: Ctx, c: ContractRow, toCharId: number): Promise<number> {
  await lockWallets(ctx.q, [charWallet(toCharId), contractWallet(c.id)]);
  const bal = await balanceOf(ctx.q, 'contract', c.id);
  if (bal > 0) {
    const ok = await moveMoney(ctx.q, contractWallet(c.id), charWallet(toCharId), bal, { type: 'contract', id: c.id }, ctx.now);
    if (!ok) throw new Error(`合同 ${c.id} 钱包转出失败`);
  }
  return bal;
}

/**
 * 退回托管：合同里的物品回到发起方在合同空间站的机库（ESCROW_OUT），合同钱包余额退给发起方；
 * 状态改为 status（expired / cancelled）。调用方已锁合同行。
 */
export async function returnEscrow(ctx: Ctx, c: ContractRow, status: 'expired' | 'cancelled'): Promise<void> {
  await payOutContractWallet(ctx, c, c.issuer_id);
  for (const it of await lockItemsAt(ctx.q, 'contract', c.id)) {
    await ctx.game.assets.releaseFromEscrow(ctx.q, it, it.quantity, { kind: 'hangar', stationId: c.station_id }, c.issuer_id, 'ESCROW_OUT');
  }
  await updateContract(ctx.q, c.id, { status, finished_at: ctx.now });
  ctx.fx.push(c.issuer_id, 'contracts', 'wallet', 'inventory');
}
