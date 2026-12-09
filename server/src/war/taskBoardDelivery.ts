import { isPlayerFactionKey, playerFactionIdOf } from '@xj/shared/nation/types';
import type { Fail } from '@xj/shared/protocol/errors';
import type { TaskBoardDeliverRequest, TaskBoardDeliverResult } from '@xj/shared/war/types';
import { AssetError, bail, whereIs } from '../asset/assetService';
import { Effects } from '../contract/common';
import type { Queryable } from '../db/db';
import { locKey } from '../db/repos/itemRepo';
import { addBalance } from '../db/repos/walletRepo';
import type { ItemRow } from '../db/rows';
import { factionOf } from '../faction/index';
import type { GameServer } from '../game';
import { hangarStacks } from '../military/supplyRepo';
import * as D from '../npcEconomy/depotRepo';
import { TIER_CONTRIBUTION, type TaskBoardService } from './taskBoard';
import * as R from './taskBoardRepo';

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
/** 一次最多交几份 / 几件 */
const MAX_SHARES = 100;
const MAX_QTY = 1_000_000;

/**
 * 交付物资（TaskBoardDeliver 534；2026-12-09 补上 M6 工程决定 30 留到后续的两条交付流程）：
 * - NPC 采购合同（《经济与产业设计》8.4）：停靠在合同所在空间站，从本人机库里取该大类的可交易物品（按 npcEconomy.items 的折算系数换成大类单位）
 *   交满 shares 份；物品进合同所属的 NPC 物资库（虚拟账，流水 NPC_BUY），按 份数 × 每份数量 × 单价 付游戏币（F03 NPC 收购）；
 *   效忠合同所属 NPC 势力时，每份按同阶势力任务发贡献（TIER_CONTRIBUTION，来源 mission）。份数交完合同关闭。
 * - 玩家势力“物资交付”条目（PvE 5.8）：本势力成员停靠在势力核心空间站，从本人机库交该物品进势力仓库（流水 NATION），
 *   推进条目共享进度并记本人份额；满了按份额发贡献和金库游戏币（同任务板其他条目）。
 */
export class TaskBoardDelivery {
  constructor(
    private readonly game: GameServer,
    private readonly board: TaskBoardService,
  ) {}

  async deliver(charId: number, p: TaskBoardDeliverRequest): Promise<Fail | TaskBoardDeliverResult> {
    const fx = new Effects();
    const after: (() => void)[] = [];
    try {
      const r = await this.game.assets.queue.run(charId, () =>
        this.game.db.tx(async (q) => {
          const now = this.game.now();
          if (p?.contractId != null) return this.procurement(q, charId, p.contractId, p.shares ?? 1, now, fx);
          if (p?.entryId != null) return this.nationTask(q, charId, p.entryId, p.quantity, now, fx, after);
          bail('INVALID_INPUT', { field: 'contractId' });
          throw new Error('unreachable');
        }),
      );
      fx.flush(this.game);
      for (const f of after) f();
      return r;
    } catch (e) {
      if (e instanceof AssetError) return e.fail;
      throw e;
    }
  }

  private tradable(it: ItemRow): boolean {
    try {
      this.game.assets.assertTradable(it);
      return true;
    } catch {
      return false;
    }
  }

  /** NPC 采购合同：交 shares 份 */
  private async procurement(q: Queryable, charId: number, contractId: unknown, shares: unknown, now: number, fx: Effects): Promise<TaskBoardDeliverResult> {
    if (!isInt(contractId)) bail('INVALID_INPUT', { field: 'contractId' });
    const c = await D.contractById(q, contractId as number, true);
    if (!c || c.status !== 'open' || c.expires_at <= now) bail('INVALID_INPUT', { reason: 'contractClosed' });
    if (!isInt(shares) || shares < 1 || shares > Math.min(MAX_SHARES, c!.shares_left)) bail('INVALID_INPUT', { field: 'shares', max: c!.shares_left });
    const { docked } = await whereIs(q, charId);
    if (docked !== c!.station_id) bail('NOT_DOCKED', { reason: 'notContractStation', stationId: c!.station_id });
    const items = this.game.pack.npcEconomy.items;
    const keys = Object.entries(items)
      .filter(([, m]) => m.category === c!.category)
      .map(([k]) => k);
    const stacks = (
      await q.query<ItemRow>(
        `select * from item where owner_type = 'character' and owner_id = $1 and location_type = 'hangar' and location_id = $2 and type_key = any($3::text[]) order by id for update`,
        [charId, c!.station_id, keys],
      )
    ).filter((it) => this.tradable(it));
    const need = (shares as number) * c!.share_qty;
    const have = stacks.reduce((a, it) => a + Number(it.quantity) * items[it.type_key].factor, 0);
    if (have + 1e-9 < need) bail('INVALID_INPUT', { reason: 'notEnoughGoods', need, have });
    const ref = { type: 'procurement', id: c!.id };
    let got = 0;
    let qty = 0;
    for (const it of stacks) {
      if (got + 1e-9 >= need) break;
      const f = items[it.type_key].factor;
      const n = Math.min(Number(it.quantity), Math.ceil((need - got) / f - 1e-9));
      await this.game.assets.takeFrom(q, it, n, 'NPC_BUY', locKey('procurement', c!.id), ref);
      got += n * f;
      qty += n;
    }
    // 物品进 NPC 物资库（虚拟账）
    const cell = await D.depotCell(q, c!.owner, c!.region_id, c!.category, true);
    if (cell) await D.saveDepot(q, [{ ...cell, stock: cell.stock + got }], now);
    const left = c!.shares_left - (shares as number);
    await D.setContractSharesLeft(q, c!.id, left);
    const coins = Math.round(need * c!.unit_price);
    await addBalance(q, 'character', charId, coins, 'F03', ref, now);
    let contribution = 0;
    if ((await R.loyaltyOf(q, charId)) === c!.owner) {
      contribution = (TIER_CONTRIBUTION[c!.tier] ?? 0) * (shares as number);
      if (contribution > 0) await factionOf(this.game).service.grantContribution(q, charId, contribution, 'mission', ref);
    }
    fx.push(charId, 'inventory', 'wallet', ...(contribution > 0 ? (['faction'] as const) : []));
    return { kind: 'procurement', quantity: qty, shares: shares as number, coins, contribution, completed: left <= 0 };
  }

  /** 玩家势力“物资交付”条目：交 quantity 件进势力仓库 */
  private async nationTask(q: Queryable, charId: number, entryId: unknown, quantity: unknown, now: number, fx: Effects, after: (() => void)[]): Promise<TaskBoardDeliverResult> {
    if (!isInt(entryId)) bail('INVALID_INPUT', { field: 'entryId' });
    const e = await R.entryById(q, entryId as number, true);
    const typeKey = typeof e?.params.typeKey === 'string' ? e.params.typeKey : null;
    if (!e || e.status !== 'open' || e.kind !== 'nationTask' || e.params.need !== 'deliver' || !typeKey || !isPlayerFactionKey(e.polity)) bail('INVALID_INPUT', { reason: 'entry' });
    if ((await R.loyaltyOf(q, charId)) !== e!.polity) bail('NO_PERMISSION', { reason: 'notMember' });
    const left = Math.max(0, Math.ceil(e!.goal - e!.progress));
    if (!isInt(quantity) || quantity < 1 || quantity > MAX_QTY) bail('INVALID_INPUT', { field: 'quantity' });
    const want = Math.min(quantity as number, left);
    if (want <= 0) bail('INVALID_INPUT', { reason: 'entry' });
    const factionId = playerFactionIdOf(e!.polity)!;
    const { nationOf, FACTION_HANGAR } = await import('../nation/index');
    const { putIntoWarehouse } = await import('../nation/treasuryRepo');
    const N = nationOf(this.game).service;
    const f = N.byId(factionId);
    if (!f || !N.coreIntact(factionId)) bail('NO_PERMISSION', { reason: 'coreDestroyed' });
    const station = N.warehouseStationOf(f!)!;
    const { docked } = await whereIs(q, charId);
    if (docked !== station) bail('NOT_DOCKED', { reason: 'notCoreStation', stationId: station });
    const stacks = (await hangarStacks(q, charId, station, typeKey!)).filter((it) => this.tradable(it));
    const have = stacks.reduce((a, it) => a + Number(it.quantity), 0);
    if (have < want) bail('INVALID_INPUT', { reason: 'notEnoughGoods', need: want, have });
    const ref = { type: 'taskBoard', id: e!.id };
    let n = want;
    for (const it of stacks) {
      if (n <= 0) break;
      const take = Math.min(Number(it.quantity), n);
      await this.game.assets.takeFrom(q, it, take, 'NATION', locKey(FACTION_HANGAR, station), ref);
      await putIntoWarehouse(q, { factionId, stationId: station }, it, take, this.game.assets.stackable(it.type_key), 'NATION', locKey('hangar', station), now);
      n -= take;
    }
    const completed = await this.board.progressIn(q, e!, want, charId, now);
    fx.push(charId, 'inventory', ...(completed ? (['wallet', 'faction'] as const) : []));
    after.push(() => {
      N.push(factionId, ['warehouse', ...(completed ? (['treasury'] as const) : [])]);
      void import('./index').then(({ warOf }) => warOf(this.game).state.pushTo([e!.polity], ['taskBoard'], []));
    });
    return { kind: 'nationTask', quantity: want, completed };
  }
}
