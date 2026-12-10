import { coinsOf } from '@xj/shared/formulas/economy';
import type { Db, Queryable } from '../db/db';
import { freightCargoMatches } from '../contract/npcFreightRepo';
import { setTradeFrozen } from '../economy/frozen';
import { checkContributionLedger } from '../faction/audit';
import { checkTrainingLedger } from '../skills/audit';
import { escrowMismatches as auctionEscrowMismatches } from '../territory/auctionRepo';
import {
  activeJobs,
  bountyMismatches,
  contractEscrowItems,
  contractsToCheck,
  countTouchedItems,
  countTransferGroups,
  countWalletKeys,
  commitWatermark,
  highWater,
  industryItems,
  insertAuditAlert,
  insertAuditRun,
  itemSumMismatches,
  itemTypesOf,
  lastAuditRun,
  nonPositiveItems,
  openPlayerBuyOrders,
  orphanContractWallets,
  sellOrderMismatches,
  strayOrderItems,
  strayOrderWallets,
  transferImbalances,
  walletLastMismatches,
  walletOwnerChar,
  walletSumMismatches,
  type ContractCheckRow,
  type StrayItemRow,
  type WalletCheckRow,
} from './auditRepo';

export type AuditAlertKind = 'walletMismatch' | 'itemMismatch' | 'negativeItem' | 'escrowMismatch' | 'transferUnbalanced' | 'trainingMismatch' | 'contributionMismatch';

/** 一条审计告警。target 形如 `wallet:character:5:1`、`item:123`、`order:7`、`contract:3`、`job:4`、`bounty:9`、`transfer:trade:12`。 */
export interface AuditAlert {
  kind: AuditAlertKind;
  target: string;
  /** 核对出的数值；chars = 因此被冻结交易的角色 */
  details: Record<string, unknown> & { chars: number[] };
}

export interface AuditResult {
  ok: boolean;
  /** 本次从这些流水编号之后开始核对（不含） */
  checkedFrom: { wallet: number; item: number };
  /** 本次核对到的流水编号（含），下次从这里之后开始 */
  checkedTo: { wallet: number; item: number };
  /** 本次增量核对的钱包键、物品编号、转移组的个数 */
  counts: { wallets: number; items: number; transfers: number };
  alerts: AuditAlert[];
  /** 本次被冻结交易的角色 */
  frozen: number[];
  runId: number;
}

/** 同一个数据库上的审计串行执行（GM 命令和每日维护可能同时触发）。 */
const chains = new WeakMap<Db, Promise<unknown>>();

/**
 * 经济审计（M2 工程决定 25，《系统流程补遗》1.4；算法为工程方案，见 M2 计划任务 9）。
 *
 * 从上次 audit_run 记录的流水编号之后开始（增量）：
 * ① 钱包：本段流水涉及的每个钱包，余额 = 该键全部流水之和 = 最后一条 balance_after；另外全部钱包核对
 *    “余额 = 最后一条 balance_after”（每个钱包一次索引查找，能抓到没有留下流水的直接改库）。
 * ② 转移：本段 T 流水涉及的 (ref_type, ref_id) 组，组内全部 T 流水合计 = 0。
 * ③ 物品：本段流水涉及的物品编号和上次之后新建的物品行，现存行数量 = 流水之和，已删除的流水之和 = 0；全表无数量 ≤ 0。
 * ④ 托管（全量，只看进行中的对象）：玩家买单托管钱包 = coinsOf(价格, 剩余)；卖单托管物品 = 剩余数量；
 *    合同钱包与托管物品和合同字段一致；悬赏池 = 累计发布 − 累计支付；进行中作业的托管 = 材料 + 蓝图；
 *    已结束的订单、合同钱包为 0，订单、合同、货箱、工业位置上没有不属于进行中对象的物品。
 *
 * 核对在一个可重复读事务里做（同一快照）；之后另开事务写 audit_run、audit_alert，并冻结相关角色的市场、合同操作。
 */
export class AuditService {
  constructor(
    private readonly db: Db,
    private readonly log: (m: string) => void = () => {},
  ) {}

  run(now: number): Promise<AuditResult> {
    const prev = chains.get(this.db) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(() => this.runOnce(now));
    chains.set(this.db, next);
    return next;
  }

  private async runOnce(now: number): Promise<AuditResult> {
    const checked = await this.db.tx(async (q) => {
      await q.query('set transaction isolation level repeatable read');
      return this.check(q);
    });
    const ok = checked.alerts.length === 0;
    const frozen = [...new Set(checked.alerts.flatMap((a) => a.details.chars))].filter((c) => c > 0).sort((a, b) => a - b);
    const runId = await this.db.tx(async (q) => {
      const id = await insertAuditRun(q, {
        at: now,
        ok,
        walletTo: checked.to.wallet,
        itemTo: checked.to.item,
        details: { itemIdTo: checked.itemIdTo, counts: checked.counts, alerts: checked.alerts.length },
      });
      for (const a of checked.alerts) await insertAuditAlert(q, id, a);
      for (const c of frozen) await setTradeFrozen(q, c, now);
      return id;
    });
    if (!ok) this.log(`审计发现 ${checked.alerts.length} 项异常，已冻结角色 ${frozen.join(', ') || '（无）'} 的市场、合同操作`);
    return { ok, checkedFrom: checked.from, checkedTo: checked.to, counts: checked.counts, alerts: checked.alerts, frozen, runId };
  }

  private async check(q: Queryable) {
    const last = await lastAuditRun(q);
    const from = { wallet: last ? Number(last.wallet_ledger_to) : 0, item: last ? Number(last.item_ledger_to) : 0 };
    const idFrom = last ? Number(last.details?.itemIdTo ?? 0) : 0;
    // 提交水位（工程决定 23）：只核对水位之前的流水，晚提交的留到下一轮
    const hw = await highWater(q, await commitWatermark(q));
    const to = { wallet: Math.max(hw.wallet, from.wallet), item: Math.max(hw.item, from.item) };
    const itemIdTo = Math.max(hw.itemId, idFrom);
    const alerts: AuditAlert[] = [];

    // ① 钱包
    const byKey = new Map<string, WalletCheckRow>();
    for (const r of [...(await walletSumMismatches(q, from.wallet, to.wallet)), ...(await walletLastMismatches(q))]) {
      if (!byKey.has(r.wallet_key)) byKey.set(r.wallet_key, r);
    }
    for (const r of byKey.values()) {
      alerts.push({
        kind: 'walletMismatch',
        target: `wallet:${r.wallet_key}`,
        details: {
          balance: num(r.balance),
          ledgerSum: num(r.total),
          lastBalanceAfter: num(r.last),
          chars: await this.walletChars(q, r.wallet_key),
        },
      });
    }

    // ② 转移
    for (const r of await transferImbalances(q, from.wallet, to.wallet)) {
      const chars = (r.wallet_keys ?? []).filter((k) => k.startsWith('character:')).map((k) => Number(k.split(':')[1]));
      alerts.push({
        kind: 'transferUnbalanced',
        target: `transfer:${r.ref_type ?? '-'}:${r.ref_id ?? '-'}`,
        details: { total: Number(r.total), wallets: r.wallet_keys, chars },
      });
    }

    // ③ 物品
    for (const r of await itemSumMismatches(q, from.item, to.item, idFrom, itemIdTo)) {
      const owner = r.quantity != null ? (r.owner_type === 'character' ? num(r.owner_id) : null) : num(r.ledger_owner);
      alerts.push({
        kind: 'itemMismatch',
        target: `item:${r.item_id}`,
        details: { typeKey: r.type_key ?? r.ledger_type, quantity: num(r.quantity), ledgerSum: Number(r.total), chars: owner ? [owner] : [] },
      });
    }
    for (const r of await nonPositiveItems(q)) {
      alerts.push({
        kind: 'negativeItem',
        target: `item:${r.id}`,
        details: { typeKey: r.type_key, quantity: Number(r.quantity), chars: r.owner_type === 'character' ? [Number(r.owner_id)] : [] },
      });
    }

    // ④ 托管
    alerts.push(...(await this.checkMarket(q)), ...(await this.checkContracts(q)), ...(await this.checkIndustry(q)), ...(await this.checkFreight(q)));
    // ⑤ 训练点和贡献账本（M4 全局约束：余额 = 流水之和）
    alerts.push(...(await checkTrainingLedger(q)), ...(await checkContributionLedger(q)));
    // M5 竞拍托管：托管账户余额 = 进行中拍品的玩家领先价，已结束为 0
    for (const m of await auctionEscrowMismatches(q))
      alerts.push({ kind: 'escrowMismatch', target: `fiefAuction:${m.auction_id}`, details: { available: m.available, expected: m.expected, status: m.status, chars: [] } } as (typeof alerts)[number]);

    const counts = {
      wallets: await countWalletKeys(q, from.wallet, to.wallet),
      items: await countTouchedItems(q, from.item, to.item, idFrom, itemIdTo),
      transfers: await countTransferGroups(q, from.wallet, to.wallet),
    };
    return { from, to, itemIdTo, counts, alerts };
  }

  /** 钱包键涉及的角色：角色钱包本人；订单钱包的挂单人；合同钱包的发起方。悬赏池不冻结任何人。 */
  private async walletChars(q: Queryable, walletKey: string): Promise<number[]> {
    const [type, idStr] = walletKey.split(':');
    const c = await walletOwnerChar(q, type, Number(idStr));
    return c != null ? [c] : [];
  }

  private async checkMarket(q: Queryable): Promise<AuditAlert[]> {
    const out: AuditAlert[] = [];
    for (const o of await openPlayerBuyOrders(q)) {
      const want = coinsOf(Number(o.price), Number(o.qty_left));
      if (Number(o.balance) !== want) {
        out.push(escrow(`order:${o.id}`, { balance: Number(o.balance), expected: want, qtyLeft: Number(o.qty_left) }, [o.character_id]));
      }
    }
    for (const w of await strayOrderWallets(q)) {
      out.push(escrow(`order:${w.id}`, { balance: Number(w.balance), expected: 0, state: w.state }, [w.character_id]));
    }
    for (const o of await sellOrderMismatches(q)) {
      out.push(escrow(`order:${o.id}`, { typeKey: o.type_key, qtyLeft: Number(o.qty_left), held: Number(o.held) }, [o.character_id]));
    }
    for (const it of await strayOrderItems(q)) out.push(strayItem(it));
    return out;
  }

  private async checkContracts(q: Queryable): Promise<AuditAlert[]> {
    const out: AuditAlert[] = [];
    const contracts = await contractsToCheck(q);
    // 托管物品按位置汇总
    const held = new Map<string, Map<string, number>>();
    const items = await contractEscrowItems(q);
    for (const it of items) {
      const k = `${it.location_type}:${it.location_id}`;
      const m = held.get(k) ?? new Map<string, number>();
      m.set(it.type_key, (m.get(it.type_key) ?? 0) + Number(it.quantity));
      held.set(k, m);
    }
    const expectedLocs = new Set<string>();
    for (const c of contracts) {
      const want = expectedBalance(c);
      if (Number(c.balance) !== want) {
        out.push(escrow(`contract:${c.id}`, { type: c.type, status: c.status, balance: Number(c.balance), expected: want }, [c.issuer_id]));
      }
      const active = c.status === 'open' || c.status === 'accepted';
      if (!active) continue;
      const loc = c.type === 'courier' && c.status === 'accepted' ? `crate:${c.crate_item_id}` : `contract:${c.id}`;
      expectedLocs.add(loc);
      const expect = new Map<string, number>();
      for (const i of c.details?.items ?? []) expect.set(i.typeKey, (expect.get(i.typeKey) ?? 0) + i.quantity);
      const have = held.get(loc) ?? new Map<string, number>();
      if (!sameCounts(expect, have)) {
        out.push(escrow(`contract:${c.id}`, { type: c.type, status: c.status, location: loc, items: obj(have), expectedItems: obj(expect) }, [c.issuer_id]));
      }
    }
    for (const w of await orphanContractWallets(q)) out.push(escrow(`contract:${w.id}`, { balance: Number(w.balance), expected: 0, missing: true }, []));
    for (const it of items) if (!expectedLocs.has(`${it.location_type}:${it.location_id}`)) out.push(strayItem(it));
    for (const b of await bountyMismatches(q)) {
      out.push(
        escrow(`${b.owner_type}:${b.target_id}`, { balance: Number(b.balance), placed: Number(b.placed), paid: Number(b.paid), expected: Number(b.placed) - Number(b.paid) }, []),
      );
    }
    return out;
  }

  private async checkIndustry(q: Queryable): Promise<AuditAlert[]> {
    const out: AuditAlert[] = [];
    const jobs = await activeJobs(q);
    const items = await industryItems(q);
    const bpTypes = await itemTypesOf(q, jobs.map((j) => Number(j.blueprint_item_id)));
    const byJob = new Map<number, StrayItemRow[]>();
    for (const it of items) {
      const list = byJob.get(Number(it.location_id)) ?? [];
      list.push(it);
      byJob.set(Number(it.location_id), list);
    }
    const jobIds = new Set<number>();
    for (const j of jobs) {
      jobIds.add(Number(j.id));
      const list = byJob.get(Number(j.id)) ?? [];
      const expect = new Map<string, number>(Object.entries(j.materials ?? {}).map(([k, n]) => [k, Number(n)]));
      const bpType = bpTypes.get(Number(j.blueprint_item_id));
      if (bpType) expect.set(bpType, (expect.get(bpType) ?? 0) + 1);
      const have = new Map<string, number>();
      for (const it of list) have.set(it.type_key, (have.get(it.type_key) ?? 0) + Number(it.quantity));
      const bpHere = list.some((it) => Number(it.id) === Number(j.blueprint_item_id));
      if (!bpType || !bpHere || !sameCounts(expect, have)) {
        out.push(
          escrow(`job:${j.id}`, { items: obj(have), expectedItems: obj(expect), blueprintItemId: Number(j.blueprint_item_id), blueprintHere: bpHere }, [
            j.character_id,
          ]),
        );
      }
    }
    for (const it of items) if (!jobIds.has(Number(it.location_id))) out.push(strayItem(it));
    return out;
  }

  private async checkFreight(q: Queryable): Promise<AuditAlert[]> {
    const orders = await q.query<{ id: number; character_id: number; items: Record<string, number> }>(
      `select id, character_id, items from npc_freight_order where delivered_at is null`,
    );
    const items = await q.query<StrayItemRow>(`select id,type_key,quantity,owner_type,owner_id,location_type,location_id from item where location_type='npcFreight'`);
    const byOrder = new Map<number, StrayItemRow[]>();
    for (const it of items) {
      const id = Number(it.location_id);
      const rows = byOrder.get(id) ?? [];
      rows.push(it);
      byOrder.set(id, rows);
    }
    const alerts: AuditAlert[] = [];
    for (const order of orders) {
      const id = Number(order.id);
      if (!freightCargoMatches(order.items, byOrder.get(id) ?? [], order.character_id)) {
        alerts.push(escrow(`npcFreight:${id}`, { expectedItems: order.items }, [Number(order.character_id)]));
      }
      byOrder.delete(id);
    }
    for (const rows of byOrder.values()) for (const item of rows) alerts.push(strayItem(item));
    return alerts;
  }
}

/** 合同钱包应有的余额（任务 8 的约定）。 */
function expectedBalance(c: ContractCheckRow): number {
  if (c.type === 'employment' && (c.status === 'open' || c.status === 'accepted')) return Number(c.reward ?? 0);
  if (c.status === 'open') {
    if (c.type === 'exchange') return Number(c.give_coins);
    if (c.type === 'auction') return Number(c.top_bid ?? 0);
    if (c.type === 'courier') return Number(c.reward ?? 0);
  }
  if (c.status === 'accepted' && c.type === 'courier') return Number(c.reward ?? 0) + Number(c.collateral ?? 0);
  return 0;
}

const num = (v: number | null | undefined): number | null => (v == null ? null : Number(v));

const chars = (ids: (number | null | undefined)[]): number[] => ids.filter((x): x is number => x != null).map(Number);

function escrow(target: string, details: Record<string, unknown>, who: (number | null | undefined)[]): AuditAlert {
  return { kind: 'escrowMismatch', target, details: { ...details, chars: chars(who) } };
}

/** 放在托管位置、却不属于任何进行中对象的物品。 */
function strayItem(it: StrayItemRow): AuditAlert {
  return escrow(
    `item:${it.id}`,
    { stray: true, typeKey: it.type_key, quantity: Number(it.quantity), location: `${it.location_type}:${it.location_id}` },
    it.owner_type === 'character' ? [Number(it.owner_id)] : [],
  );
}

function sameCounts(a: Map<string, number>, b: Map<string, number>): boolean {
  const keys = new Set([...a.keys(), ...b.keys()]);
  for (const k of keys) if ((a.get(k) ?? 0) !== (b.get(k) ?? 0)) return false;
  return true;
}

const obj = (m: Map<string, number>): Record<string, number> => Object.fromEntries([...m.entries()].sort());
