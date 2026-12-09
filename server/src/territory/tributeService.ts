import { FACTIONS, type FactionKey } from "@xj/shared/config/types";
import { isPlayerFactionKey, playerFactionIdOf } from "@xj/shared/nation/types";
import { WEEK_MS, weekStartOf } from "@xj/shared/formulas/faction";
import { nthMultiplier } from "@xj/shared/formulas/territory";
import type { Fail } from "@xj/shared/protocol/errors";
import { MsgType } from "@xj/shared/protocol/messages";
import type {
  FiefHolderType,
  LordType,
  TributeBillView,
  TributePayRequest,
  TributePayResult,
  TributeView,
} from "@xj/shared/territory/types";
import { AssetError, bail } from "../asset/assetService";
import type { Queryable } from "../db/db";
import { ledger, locKey } from "../db/repos/itemRepo";
import { addContribution, contributionKeyOf } from "../faction/factionRepo";
import type { GameServer, Reply } from "../game";
import type { FiefChange, FiefService, TerritoryIndex } from "./fiefService";
import type { FiefRow } from "./repo";
import * as T from "./tributeRepo";

/** 上级链上的一位领主（终点是势力） */
export interface TributeLord {
  type: LordType;
  id: number;
  faction: FactionKey;
}

/** 一次付款（自动扣、手动补缴、贵族出账即缴）实际交出并逐级流转的量 */
export interface TributeFlow {
  billId: number;
  /** 本次缴纳的贡献、资源 */
  contribution: number;
  resources: Record<string, number>;
  /** 各级玩家上级实收（留存）：军团编号 → 贡献、资源（资源没有领地仓库时销毁，不计入） */
  retained: Map<
    number,
    { contribution: number; resources: Record<string, number> }
  >;
  /** 到势力一级（或 NPC 贵族留存、无仓库）销毁的量 */
  destroyed: { contribution: number; resources: Record<string, number> };
  /** 到玩家势力一级进公共贡献库的贡献（M6 任务 6；NPC 势力为 0） */
  pooled: number;
}

/** 一次每周结算的结果 */
export interface TributeWeekReport {
  week: number;
  /** 本次新出的账单（含 NPC 贵族出账即缴的） */
  billIds: number[];
  /** 本次转逾期的账单 */
  overdueBillIds: number[];
  /** 本次欠缴满期收回的封地 */
  revokedFiefIds: number[];
  /** 是否跳过（weekStart 早于已出账单的最晚一周） */
  skipped: boolean;
}

type Ref = { type: "tributeBill"; id: number };
const BILL_REF = (id: number): Ref => ({ type: "tributeBill", id });
const reply = <R>(r: Fail | R): Reply =>
  r &&
  typeof r === "object" &&
  "code" in (r as object) &&
  typeof (r as Fail).code === "string"
    ? { err: r as Fail }
    : { err: null, payload: r ?? {} };

/** 从层级索引取一块封地的整条上级链（同 FiefService.liegeChain，终点是势力） */
export function chainFromIndex(
  idx: TerritoryIndex,
  fief: FiefRow,
): TributeLord[] {
  const out: TributeLord[] = [];
  let cur = fief;
  for (let guard = 0; guard < 4; guard++) {
    const l = idx.liegeOf(cur);
    if (!l) break;
    out.push({
      type: l.holder_type!,
      id: l.holder_id!,
      faction: l.faction_key,
    });
    cur = l;
  }
  out.push({ type: "faction", id: 0, faction: fief.faction_key });
  return out;
}

/**
 * 贡赋、层级与收回（M5 任务 9；工程决定 7，拍板 2）。
 * - 每周一维护后（weekly 事件，或 `settleWeek(weekStart)`）：上周及更早没缴清的账单转逾期，持有者没变时连续欠缴 +1，
 *   满 revokeOverdueWeeks（3）周用 releaseFief(…, 'revoked') 收回、进入下一批拍品；然后给每块 tribute_from ≤ 本周的已封出封地出本周账单
 *   （9.8 贡献与资源 × 第 n 块系数），立即尝试从军团贡献池和领地仓库扣。NPC 贵族的账单出账即缴清（虚拟，不落账）。
 * - 逐级流转：每一级上级（军团 / 贵族）留存 30%、其余 70% 继续上缴，到势力一级销毁。军团上级的贡献留存进军团贡献池
 *   （只加可用贡献，流水 tributeRetain），资源留存进它的领地仓库（物品流水 TRIBUTE；没设仓库时销毁）；贵族上级的留存销毁。
 * - 本周内可以手动补缴（TributePay 476，要 pool.spend）；缴清后连续欠缴清零。上级被收回时下级自动改挂更上一级
 *   （上级链在付款时现算）。
 * 幂等：账单 (fief_id, week) 唯一，只有新出的账单才自动扣；转逾期是 open → overdue 的一次性状态变化。
 */
export class TributeService {
  private readonly weekRuns = new Map<number, Promise<TributeWeekReport>>();

  constructor(
    private readonly game: GameServer,
    private readonly fiefs: FiefService,
  ) {}

  private get t() {
    return this.game.pack.territory;
  }

  /**
   * 一张账单的应缴（9.8 × 第 n 块系数，四舍五入到整数）。玩家势力的封地（M6 任务 6，工程决定 6）：贡献部分取领袖设定的
   * fief.tribute_contribution（没设 = 标准值），不收资源（游戏币部分随税收即时转金库）。
   */
  dueOf(
    kind: FiefRow["kind"],
    multiplier: number,
    fief?: Pick<FiefRow, "faction_key" | "tribute_contribution">,
  ): { contribution: number; resources: T.BillResources } {
    const cfg = this.t.fiefs[kind];
    const resources: T.BillResources = {};
    if (fief && isPlayerFactionKey(fief.faction_key)) {
      return {
        contribution: Math.round(
          (fief.tribute_contribution ?? cfg.tributeContribution) * multiplier,
        ),
        resources,
      };
    }
    for (const [k, qty] of Object.entries(cfg.tributeResources))
      resources[k] = { due: Math.round(qty * multiplier), paid: 0 };
    return {
      contribution: Math.round(cfg.tributeContribution * multiplier),
      resources,
    };
  }

  // ———————————————— 每周结算 ————————————————

  /**
   * 每周结算（weekly 监听调用；任务 6 开本周拍品批次前可以 await 它，让本周收回的封地进本批）。同一个 weekStart 在本进程里只跑一次，
   * 重启后重跑也是幂等的。不能在事务里调用（每个势力一个事务）。
   */
  settleWeek(weekStart: number): Promise<TributeWeekReport> {
    let p = this.weekRuns.get(weekStart);
    if (!p) {
      p = this.runWeek(weekStart).catch((e: unknown) => {
        this.weekRuns.delete(weekStart);
        throw e;
      });
      this.weekRuns.set(weekStart, p);
    }
    return p;
  }

  private async runWeek(week: number): Promise<TributeWeekReport> {
    await this.fiefs.ensureInitialized();
    const report: TributeWeekReport = {
      week,
      billIds: [],
      overdueBillIds: [],
      revokedFiefIds: [],
      skipped: false,
    };
    const latest = await T.latestBillWeek(this.game.db);
    if (latest != null && latest > week) {
      report.skipped = true;
      return report;
    }
    const corps = new Set<number>();
    // 四个 NPC 势力，再加有已封出封地的玩家势力（M6 任务 6）
    const polities = [
      ...FACTIONS,
      ...(await T.playerPolitiesWithHeldFiefs(this.game.db)),
    ] as FactionKey[];
    for (const faction of polities) {
      const changes: FiefChange[] = [];
      await this.game.db.tx(async (q) => {
        const r = await this.settleFaction(q, faction, week, corps, changes);
        report.billIds.push(...r.billIds);
        report.overdueBillIds.push(...r.overdueBillIds);
        report.revokedFiefIds.push(...r.revokedFiefIds);
      });
      this.fiefs.publish(changes);
    }
    for (const c of corps) this.fiefs.pushCorp(c, ["tribute"]);
    if (
      report.billIds.length ||
      report.overdueBillIds.length ||
      report.revokedFiefIds.length
    ) {
      this.game.log(
        `贡赋结算（周 ${new Date(week).toISOString().slice(0, 10)}）：出账单 ${report.billIds.length}、转逾期 ${report.overdueBillIds.length}、收回封地 ${report.revokedFiefIds.length}`,
      );
    }
    void this.game.events.emit("tributeSettled", {
      week,
      billIds: report.billIds,
      revokedFiefIds: report.revokedFiefIds,
    });
    return report;
  }

  /** 一个势力的每周结算（在调用方事务里） */
  private async settleFaction(
    q: Queryable,
    faction: FactionKey,
    week: number,
    corps: Set<number>,
    changes: FiefChange[],
  ): Promise<{
    billIds: number[];
    overdueBillIds: number[];
    revokedFiefIds: number[];
  }> {
    const now = this.game.now();
    const overdueBillIds: number[] = [];
    const revokedFiefIds: number[] = [];
    // ① 上周及更早没缴清的账单转逾期；持有者没变时连续欠缴 +1，满期收回
    for (const b of await T.openBillsBefore(q, faction, week)) {
      await T.setBillStatus(q, b.id, "overdue", now);
      overdueBillIds.push(b.id);
      if (b.holder_type === "corp") corps.add(b.holder_id);
      const n = await T.bumpOverdue(
        q,
        b.fief_id,
        { type: b.holder_type, id: b.holder_id },
        now,
      );
      if (n != null && n >= this.t.revokeOverdueWeeks) {
        changes.push(await this.fiefs.releaseFief(q, b.fief_id, "revoked"));
        revokedFiefIds.push(b.fief_id);
      }
    }

    // ② 本周账单：已封出、tribute_from ≤ 本周的封地；第 n 块按持有方取得先后
    const idx = await this.fiefs.indexOfFaction(q, faction);
    const byHolder = new Map<string, FiefRow[]>();
    for (const r of idx.rows) {
      if (!r.holder_type) continue;
      const k = `${r.holder_type}:${r.holder_id}`;
      const list = byHolder.get(k) ?? [];
      list.push(r);
      byHolder.set(k, list);
    }
    const rows: T.NewBill[] = [];
    for (const list of byHolder.values()) {
      list.sort(
        (a, b) => (a.acquired_at ?? 0) - (b.acquired_at ?? 0) || a.id - b.id,
      );
      list.forEach((f, i) => {
        if (f.tribute_from == null || f.tribute_from > week) return;
        const multiplier = nthMultiplier(i + 1, this.t.nthMultiplierStep);
        const due = this.dueOf(f.kind, multiplier, f);
        const noble = f.holder_type === "noble";
        if (noble) for (const r of Object.values(due.resources)) r.paid = r.due;
        rows.push({
          fiefId: f.id,
          holderType: f.holder_type!,
          holderId: f.holder_id!,
          multiplier,
          contributionDue: due.contribution,
          resources: due.resources,
          paid: noble,
        });
      });
    }
    const created = await T.insertBills(q, week, rows, now);

    // ③ 新账单：贵族的直接按全额上缴；军团的立即尝试从贡献池和领地仓库扣
    const byId = new Map(idx.rows.map((r) => [r.id, r]));
    for (const b of created) {
      const f = byId.get(b.fief_id)!;
      const lords = chainFromIndex(idx, f);
      let flow: TributeFlow;
      if (b.holder_type === "noble") {
        const res: Record<string, number> = {};
        for (const [k, r] of Object.entries(b.resources)) res[k] = r.due;
        flow = await this.flowUp(q, b.id, lords, b.contribution_due, res);
      } else {
        corps.add(b.holder_id);
        flow = await this.collect(q, b, f.faction_key, lords);
      }
      for (const c of flow.retained.keys()) corps.add(c);
    }
    return {
      billIds: created.map((b) => b.id),
      overdueBillIds,
      revokedFiefIds,
    };
  }

  // ———————————————— 扣缴与流转 ————————————————

  /**
   * 从缴纳方军团的贡献池和领地仓库尽量扣这张账单还欠的部分，写回账单（缴清则 paid、连续欠缴清零），并把扣到的量逐级上缴。
   * 在调用方事务里；账单行应已加锁（或刚插入）。lords = 付款时的上级链。
   */
  async collect(
    q: Queryable,
    bill: T.TributeBillRow,
    faction: FactionKey,
    lords: TributeLord[],
  ): Promise<TributeFlow> {
    const now = this.game.now();
    const ref = BILL_REF(bill.id);
    const corpId = bill.holder_id;
    // 贡献：军团贡献池（只减可用贡献，流水 tribute）
    let paidC = 0;
    const owe = bill.contribution_due - bill.contribution_paid;
    if (owe > 0) {
      const take = Math.min(owe, await T.lockPoolAvailable(q, corpId, faction));
      if (take > 0) {
        const r = await addContribution(q, {
          ownerType: "corpPool",
          ownerId: corpId,
          faction,
          deltaCumulative: 0,
          deltaAvailable: -take,
          source: "tribute",
          ref,
          at: now,
        });
        if (r) paidC = take;
      }
    }
    // 资源：领地仓库（物品流水 TRIBUTE）
    const paidR: Record<string, number> = {};
    const wh = Object.values(bill.resources).some((r) => r.paid < r.due)
      ? await this.fiefs.warehouseOf(q, corpId)
      : null;
    if (wh) {
      for (const [key, r] of Object.entries(bill.resources)) {
        let need = r.due - r.paid;
        if (need <= 0) continue;
        for (const it of await T.lockWarehouseItems(
          q,
          corpId,
          wh.hangarDivisionId,
          key,
        )) {
          if (need <= 0) break;
          const take = Math.min(need, it.quantity);
          await this.game.assets.takeFrom(
            q,
            it,
            take,
            "TRIBUTE",
            `tribute:${bill.id}`,
            ref,
          );
          need -= take;
          paidR[key] = (paidR[key] ?? 0) + take;
        }
      }
    }
    bill.contribution_paid += paidC;
    for (const [k, v] of Object.entries(paidR)) bill.resources[k].paid += v;
    if (T.billPaidUp(bill)) {
      bill.status = "paid";
      bill.paid_at = now;
      await T.clearOverdue(
        q,
        bill.fief_id,
        { type: bill.holder_type, id: bill.holder_id },
        now,
      );
    }
    if (paidC > 0 || Object.keys(paidR).length || bill.status === "paid")
      await T.updateBill(q, bill, now);
    return this.flowUp(q, bill.id, lords, paidC, paidR);
  }

  /**
   * 把一次缴纳的贡献和资源沿上级链逐级流转：每一级（军团 / 贵族）留存 30%（四舍五入）、其余继续上缴；到势力一级销毁。
   * 军团上级实收：贡献进军团贡献池（只加可用贡献，tributeRetain），资源进它的领地仓库（TRIBUTE；没设仓库时销毁）。贵族上级的留存销毁。
   */
  async flowUp(
    q: Queryable,
    billId: number,
    lords: TributeLord[],
    contribution: number,
    resources: Record<string, number>,
  ): Promise<TributeFlow> {
    const now = this.game.now();
    const pf = lords.length
      ? playerFactionIdOf(lords[lords.length - 1].faction)
      : null;
    const ratio =
      pf != null
        ? this.game.pack.nation.tribute.retainRatio
        : this.t.retainRatio;
    const ref = BILL_REF(billId);
    const flow: TributeFlow = {
      billId,
      contribution,
      resources: { ...resources },
      retained: new Map(),
      destroyed: { contribution: 0, resources: {} },
      pooled: 0,
    };
    const destroy = (c: number, res: Record<string, number>) => {
      flow.destroyed.contribution += c;
      for (const [k, v] of Object.entries(res))
        if (v > 0)
          flow.destroyed.resources[k] = (flow.destroyed.resources[k] ?? 0) + v;
    };
    let amt = contribution;
    let res = { ...resources };
    for (const lord of lords) {
      if (amt <= 0 && Object.values(res).every((v) => v <= 0)) break;
      if (lord.type === "faction") {
        // 玩家势力：贡献进公共贡献库（累计、可用同加，流水 factionPool），支出时才销毁（9.7）
        if (pf != null && amt > 0) {
          await addContribution(q, {
            ownerType: "factionPool",
            ownerId: pf,
            faction: lord.faction,
            deltaCumulative: amt,
            deltaAvailable: amt,
            source: "factionPool",
            ref,
            at: now,
          });
          flow.pooled += amt;
          amt = 0;
        }
        destroy(amt, res);
        amt = 0;
        res = {};
        break;
      }
      const keepC = Math.round(amt * ratio);
      const keepR: Record<string, number> = {};
      for (const [k, v] of Object.entries(res))
        keepR[k] = Math.round(v * ratio);
      if (lord.type === "corp") {
        const got = {
          contribution: 0,
          resources: {} as Record<string, number>,
        };
        if (keepC > 0) {
          await addContribution(q, {
            ownerType: "corpPool",
            ownerId: lord.id,
            faction: lord.faction,
            deltaCumulative: 0,
            deltaAvailable: keepC,
            source: "tributeRetain",
            ref,
            at: now,
          });
          got.contribution = keepC;
        }
        const wh = Object.values(keepR).some((v) => v > 0)
          ? await this.fiefs.warehouseOf(q, lord.id)
          : null;
        for (const [k, v] of Object.entries(keepR)) {
          if (v <= 0) continue;
          if (!wh) {
            destroy(0, { [k]: v });
            continue;
          }
          await this.deposit(q, lord.id, wh.hangarDivisionId, k, v, billId);
          got.resources[k] = v;
        }
        const prev = flow.retained.get(lord.id);
        if (prev) {
          prev.contribution += got.contribution;
          for (const [k, v] of Object.entries(got.resources))
            prev.resources[k] = (prev.resources[k] ?? 0) + v;
        } else flow.retained.set(lord.id, got);
      } else destroy(keepC, keepR); // NPC 贵族的留存是虚拟的
      amt -= keepC;
      for (const k of Object.keys(res)) res[k] -= keepR[k];
    }
    if (amt > 0 || Object.values(res).some((v) => v > 0)) destroy(amt, res);
    return flow;
  }

  /** 资源放进军团领地仓库（有同类堆叠就合并；物品流水 TRIBUTE） */
  private async deposit(
    q: Queryable,
    corpId: number,
    hid: number,
    typeKey: string,
    qty: number,
    billId: number,
  ): Promise<void> {
    const now = this.game.now();
    const to = locKey("corpHangar", hid);
    const same = await T.stackInWarehouse(q, corpId, hid, typeKey);
    let itemId: number;
    if (same) {
      await T.addItemQuantity(q, same.id, qty, now);
      itemId = same.id;
    } else itemId = await T.insertCorpItem(q, corpId, hid, typeKey, qty, now);
    await ledger(q, {
      itemId,
      typeKey,
      delta: qty,
      ownerId: corpId,
      from: `tribute:${billId}`,
      to,
      code: "TRIBUTE",
      refType: "tributeBill",
      refId: billId,
      at: now,
    });
  }

  // ———————————————— 查询与补缴 ————————————————

  /** 账单视图（fiefs = 封地简况；overdueWeeks 取封地当前值，持有者已变为 0） */
  private async billViews(
    q: Queryable,
    bills: T.TributeBillRow[],
  ): Promise<TributeBillView[]> {
    const briefs = await T.fiefBriefs(q, [
      ...new Set(bills.map((b) => b.fief_id)),
    ]);
    return bills.map((b) => {
      const f = briefs.get(b.fief_id);
      const same =
        f && f.holder_type === b.holder_type && f.holder_id === b.holder_id;
      return {
        id: b.id,
        fiefId: b.fief_id,
        fiefName: f
          ? this.fiefs.fiefName(f.kind, f.target_id)
          : `封地 ${b.fief_id}`,
        kind: f?.kind ?? "planet",
        week: b.week,
        multiplier: b.multiplier,
        contribution: { due: b.contribution_due, paid: b.contribution_paid },
        resources: Object.entries(b.resources).map(([typeKey, r]) => ({
          typeKey,
          due: r.due,
          paid: r.paid,
        })),
        status: b.status,
        overdueWeeks: same ? f.overdue_weeks : 0,
        paidAt: b.paid_at,
      };
    });
  }

  /** 某持有方近几周（含本周）的账单（新的在前） */
  async billsOf(
    q: Queryable,
    holder: { type: FiefHolderType; id: number },
    weeks = 4,
  ): Promise<TributeBillView[]> {
    const since = weekStartOf(this.game.now()) - (weeks - 1) * WEEK_MS;
    return this.billViews(
      q,
      await T.billsOfHolder(q, holder.type, holder.id, since),
    );
  }

  /** TributeQuery（475）：本军团近 4 周的账单 + 本周从下级收到的留存 */
  async view(charId: number): Promise<TributeView> {
    await this.fiefs.ensureInitialized();
    const q = this.game.db;
    const week = weekStartOf(this.game.now());
    const ctx = await this.fiefs.corpCtx(q, charId);
    if (!ctx)
      return { bills: [], received: { week, contribution: 0, resources: {} } };
    const corp = ctx.corp;
    return {
      bills: await this.billsOf(q, { type: "corp", id: corp.id }),
      received: {
        week,
        contribution: await T.retainedContributionSince(
          q,
          contributionKeyOf("corpPool", corp.id, corp.faction_key),
          week,
        ),
        resources: await T.retainedItemsSince(q, corp.id, week),
      },
    };
  }

  /** 已提醒“贡赋余额不足”的军团 → 对应的出账周（每周只提醒一次） */
  private readonly lowWarned = new Map<number, number>();

  /**
   * 贡赋余额不足 3 天提醒（M6 任务 11，fundsLow）：离下一次出账（周一 UTC 05:00）不到 3 天时，
   * 军团贡献池的可用贡献不够付下周全部封地的贡献部分，就给军团发一次提醒。返回提醒的军团数。
   */
  async warnLowPools(now: number): Promise<number> {
    const next = weekStartOf(now) + WEEK_MS;
    if (next - now > 3 * 86_400_000) return 0;
    let n = 0;
    const byCorp = new Map<number, { faction: FactionKey; due: number }>();
    for (const r of await T.heldCorpFiefs(this.game.db)) {
      const list = await this.fiefs.fiefsOfHolder(this.game.db, { type: "corp", id: r.corpId });
      const due = list.reduce((a, f) => a + this.dueOf(f.kind, f.multiplier, f).contribution, 0);
      byCorp.set(r.corpId, { faction: r.faction, due });
    }
    for (const [corpId, x] of byCorp) {
      if (this.lowWarned.get(corpId) === next) continue;
      const have = await T.poolAvailableOf(this.game.db, corpId, x.faction);
      if (have >= x.due) continue;
      this.lowWarned.set(corpId, next);
      n++;
      void this.game.events.emit("notifyEvent", {
        type: "fundsLow",
        recipients: [{ kind: "corp", id: corpId }],
        title: "贡赋余额不足",
        text: `军团贡献池可用 ${have} 点，不够付下周一的贡赋 ${x.due} 点；连续欠缴 ${this.t.revokeOverdueWeeks} 周会被收回封地`,
        goto: "window:territory",
        mergeKey: `tributeLow:${corpId}`,
      });
    }
    return n;
  }

  /** TributePay（476）：手动补缴本周账单（要 pool.spend；从贡献池和领地仓库尽量扣，什么都没扣到回 NOT_ENOUGH_CONTRIBUTION） */
  async pay(charId: number, billId: number): Promise<Fail | TributePayResult> {
    await this.fiefs.ensureInitialized();
    const corps = new Set<number>();
    try {
      const r = await this.game.assets.queue.run(charId, () =>
        this.game.db.tx(async (q) => {
          const ctx = await this.fiefs.corpCtx(q, charId);
          if (!ctx) bail("INVALID_INPUT", { reason: "noCorp" });
          if (!ctx!.perms.has("pool.spend"))
            bail("NO_PERMISSION", { permission: "pool.spend" });
          if (!Number.isSafeInteger(billId))
            bail("INVALID_INPUT", { field: "billId" });
          const bill = await T.billById(q, billId, true);
          const corpId = ctx!.corp.id;
          if (!bill || bill.holder_type !== "corp" || bill.holder_id !== corpId)
            bail("INVALID_INPUT", { field: "billId", reason: "notOwn" });
          if (bill!.status !== "open")
            bail("INVALID_INPUT", { field: "billId", reason: bill!.status });
          if (bill!.week !== weekStartOf(this.game.now()))
            bail("INVALID_INPUT", { field: "billId", reason: "pastWeek" });
          const f = await this.fiefs.fiefById(q, bill!.fief_id, true);
          if (!f || f.holder_type !== "corp" || f.holder_id !== corpId)
            bail("INVALID_INPUT", { field: "billId", reason: "notHeld" });
          const lords: TributeLord[] = (await this.fiefs.liegeChain(q, f!)).map(
            (c) => c.lord,
          );
          const flow = await this.collect(q, bill!, f!.faction_key, lords);
          if (flow.contribution <= 0 && !Object.keys(flow.resources).length)
            bail("NOT_ENOUGH_CONTRIBUTION", { reason: "nothingPaid" });
          corps.add(corpId);
          for (const c of flow.retained.keys()) corps.add(c);
          const [view] = await this.billViews(q, [
            (await T.billById(q, billId))!,
          ]);
          return { bill: view };
        }),
      );
      for (const c of corps) this.fiefs.pushCorp(c, ["tribute"]);
      void this.game.events.emit("tributeSettled", {
        week: r.bill.week,
        billIds: [billId],
        revokedFiefIds: [],
      });
      return r;
    } catch (e) {
      if (e instanceof AssetError) return e.fail;
      throw e;
    }
  }
}

const services = new WeakMap<GameServer, TributeService>();

/** 取贡赋服务（任务 11、14、15、19 用；领地模块登记后可用） */
export function tributeOf(game: GameServer): TributeService {
  const s = services.get(game);
  if (!s) throw new Error("贡赋服务还没有登记");
  return s;
}

/** 登记贡赋（领地模块 register 里调用）：TributeQuery 475、TributePay 476、weekly 每周结算 */
export function registerTribute(
  game: GameServer,
  mod: { fiefs: FiefService; tribute?: TributeService },
): TributeService {
  const svc = new TributeService(game, mod.fiefs);
  services.set(game, svc);
  mod.tribute = svc;
  game.registerHandler(
    MsgType.TributeQuery,
    async (ss) => reply(await svc.view(ss.characterId)),
    { readOnly: true },
  );
  game.registerHandler(MsgType.TributePay, async (ss, p) =>
    reply(
      await svc.pay(
        ss.characterId,
        Number((p as unknown as TributePayRequest)?.billId),
      ),
    ),
  );
  game.events.on("weekly", async ({ weekStart }) => {
    await svc.settleWeek(weekStart);
  });
  game.events.on("daily", async () => {
    await svc.warnLowPools(game.now());
  });
  return svc;
}
