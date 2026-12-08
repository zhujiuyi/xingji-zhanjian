import type { LedgerEntryView, LedgerGroup, WalletView } from '@xj/shared/econ/types';
import { LEDGER_CODE_LABEL, ledgerGroup } from '@xj/shared/formulas/economy';
import type { Db, Queryable } from '../db/db';
import { balanceOf, ledgerPage, walletKeyOf } from '../db/repos/walletRepo';

/** 钱包流水每页条数（M2 任务 3）。 */
export const WALLET_PAGE = 50;

/** 托管金额的类别：买单、合同（交换给出的币、运输报酬与押金）、拍卖出价。 */
export type EscrowKind = keyof WalletView['escrow'];
/** 某类托管里，某角色名下的金额合计（整币）。由市场、合同模块登记。 */
export type EscrowSource = (q: Queryable, charId: number) => Promise<number>;

/**
 * 钱包查询（WalletQuery = 350）：本人钱包余额、本人名下托管金额汇总、流水按编号倒序分页（每页 50 条）。
 * 托管金额由各模块登记来源（订单表、合同表在任务 6、8 建），没登记的类别为 0。
 */
export class WalletService {
  private readonly sources = new Map<EscrowKind, EscrowSource[]>();

  constructor(private readonly db: Db) {}

  /** 登记一个托管金额来源（同一类别可登记多个，结果相加）。 */
  addEscrowSource(kind: EscrowKind, fn: EscrowSource): void {
    const list = this.sources.get(kind) ?? [];
    list.push(fn);
    this.sources.set(kind, list);
  }

  async escrowOf(charId: number, q: Queryable = this.db): Promise<WalletView['escrow']> {
    const sum = async (kind: EscrowKind) => {
      let t = 0;
      for (const fn of this.sources.get(kind) ?? []) t += await fn(q, charId);
      return t;
    };
    return { orders: await sum('orders'), contracts: await sum('contracts'), bids: await sum('bids') };
  }

  async view(charId: number, opts: { before?: number | null; group?: LedgerGroup | null } = {}): Promise<WalletView> {
    const rows = await ledgerPage(this.db, walletKeyOf('character', charId), {
      before: opts.before ?? null,
      group: opts.group ?? null,
      limit: WALLET_PAGE + 1,
    });
    const page = rows.slice(0, WALLET_PAGE);
    const entries: LedgerEntryView[] = page.map((r) => ({
      id: r.id,
      at: r.at,
      amount: r.amount,
      balanceAfter: r.balance_after,
      code: r.code,
      label: LEDGER_CODE_LABEL[r.code] ?? r.code,
      group: ledgerGroup(r.code),
      refType: r.ref_type,
      refId: r.ref_id,
    }));
    return {
      balance: await balanceOf(this.db, 'character', charId),
      escrow: await this.escrowOf(charId),
      entries,
      nextBefore: rows.length > WALLET_PAGE ? page[page.length - 1].id : null,
    };
  }
}
