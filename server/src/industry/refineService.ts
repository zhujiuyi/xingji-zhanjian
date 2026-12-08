import type { RefineQuoteView } from '@xj/shared/econ/types';
import { refineFee, refineOutputs, refineYield, sumOutputs } from '@xj/shared/formulas/industry';
import type { Fail } from '@xj/shared/protocol/errors';
import { bail } from '../asset/assetService';
import type { Queryable } from '../db/db';
import { lockItems, locKey } from '../db/repos/itemRepo';
import { addBalance, lockWallets } from '../db/repos/walletRepo';
import type { ItemRow } from '../db/rows';
import type { GameServer } from '../game';
import { skillsOf } from '../skills/index';

/** 一次最多精炼多少堆。 */
export const REFINE_MAX_STACKS = 200;

/** 空间站是否提供“工业”服务（精炼也归入工业服务，工程决定 20）。 */
export function hasIndustry(game: GameServer, stationId: number): boolean {
  const st = game.map.stations[stationId];
  const type = st ? game.pack.stations[st.stationType] : undefined;
  return !!type?.services.includes('industry');
}

interface RefinePlan {
  view: RefineQuoteView;
  /** 每堆要消耗的单位数 */
  take: { item: ItemRow; units: number }[];
}

/**
 * 精炼（《经济与产业设计》3.1，工程决定 20）：在带“工业”服务的空间站停靠，选本站机库里的矿石堆，即时完成。
 * 同种矿石的多堆合起来按批计算（编号小的堆先用），不足一批的留在原堆；每种矿石的产出单独向下取整；
 * 设施费 = 产出矿物基准价合计 × 2%（S03），钱不够整笔拒绝；矿物放进本站机库（流水 REFINE）。
 */
export class RefineService {
  constructor(private readonly game: GameServer) {}

  /** 预览：产率、设施费、产出、每堆留下的数量。不改库。 */
  quote(charId: number, itemIds: number[]): Promise<Fail | RefineQuoteView> {
    return this.game.assets.runOp(charId, async (q, here) => (await this.plan(q, charId, here, itemIds)).view);
  }

  /** 执行精炼。产出为空（每种都不足一批）回 INVALID_INPUT {reason: 'tooFew'}；余额不足回 NOT_ENOUGH_MONEY {need}。 */
  refine(charId: number, itemIds: number[]): Promise<Fail | RefineQuoteView> {
    return this.game.assets.runOp(charId, async (q, here) => {
      const { view, take } = await this.plan(q, charId, here, itemIds);
      if (!Object.keys(view.outputs).length) bail('INVALID_INPUT', { reason: 'tooFew' });
      if (view.fee > 0) {
        const left = await addBalance(q, 'character', charId, -view.fee, 'S03', { type: 'refine', id: take[0].item.id }, this.game.now());
        if (left == null) bail('NOT_ENOUGH_MONEY', { need: view.fee });
      }
      const hangar = { kind: 'hangar' as const, stationId: here };
      for (const t of take) await this.game.assets.takeFrom(q, t.item, t.units, 'REFINE', null, { type: 'refine', id: t.item.id });
      const from = locKey('hangar', here);
      for (const [mineral, n] of Object.entries(view.outputs)) {
        await this.game.assets.putInto(q, charId, { type_key: mineral, packaged: false, bound: false }, n, hangar, 'REFINE', from);
      }
      return view;
    });
  }

  private async plan(q: Queryable, charId: number, here: number, itemIds: number[]): Promise<RefinePlan> {
    if (!hasIndustry(this.game, here)) bail('INVALID_INPUT', { reason: 'noIndustry' });
    const ids = [...new Set(itemIds)];
    if (!ids.length || ids.length > REFINE_MAX_STACKS) bail('INVALID_INPUT', { field: 'itemIds' });
    // 加锁顺序：钱包 → 物品（M2 全局约束“串行”）
    await lockWallets(q, [{ ownerType: 'character', ownerId: charId }]);
    const rows = await lockItems(q, ids);
    if (rows.length !== ids.length) bail('INVALID_INPUT', { field: 'itemIds' });
    const byOre = new Map<string, ItemRow[]>();
    for (const it of rows) {
      if (it.owner_type !== 'character' || it.owner_id !== charId) bail('NO_PERMISSION');
      if (it.location_type !== 'hangar' || it.location_id !== here) bail('INVALID_INPUT', { reason: 'notInHangar', itemId: it.id });
      if (this.game.pack.items[it.type_key]?.category !== 'ore') bail('INVALID_INPUT', { reason: 'notOre', itemId: it.id });
      const list = byOre.get(it.type_key) ?? [];
      list.push(it);
      byOre.set(it.type_key, list);
    }
    const rate = refineYield(this.game.pack.economy, await skillsOf(this.game).levelOf(charId, 'refining', q));
    const perOre: Record<string, number>[] = [];
    const take: RefinePlan['take'] = [];
    const leftovers: RefineQuoteView['leftovers'] = [];
    for (const [oreKey, stacks] of byOre) {
      const ore = this.game.pack.items[oreKey];
      const total = stacks.reduce((s, it) => s + it.quantity, 0);
      const r = refineOutputs(ore, total, rate);
      perOre.push(r.outputs);
      // 编号小的堆先用，不足一批的留在最后被用到的堆（以及没用到的堆）里
      let need = total - r.leftover;
      for (const it of stacks) {
        const n = Math.min(need, it.quantity);
        need -= n;
        if (n > 0) take.push({ item: it, units: n });
        if (it.quantity - n > 0) leftovers.push({ itemId: it.id, units: it.quantity - n });
      }
    }
    const outputs = sumOutputs(perOre);
    return { view: { rate, fee: refineFee(outputs, this.game.pack, this.game.pack.economy), outputs, leftovers }, take };
  }
}
