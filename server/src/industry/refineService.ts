import type { RefineQuoteView } from '@xj/shared/econ/types';
import { refineFee, refineOutputs, refineYield, sumOutputs } from '@xj/shared/formulas/industry';
import { rateOf } from '@xj/shared/formulas/market';
import type { Fail } from '@xj/shared/protocol/errors';
import { isRareOre } from '@xj/shared/resource/config';
import { bail } from '../asset/assetService';
import type { Queryable } from '../db/db';
import { lockItems, locKey } from '../db/repos/itemRepo';
import { addBalance, lockWallets } from '../db/repos/walletRepo';
import type { ItemRow } from '../db/rows';
import type { GameServer } from '../game';
import { recordRookieActivity } from '../missions/rookieRoutes';
import { skillsOf } from '../skills/index';
import { territoryOf } from '../territory/index';
import { payCorp } from '../universe/lordTax';
import { playerStationAt, stationHas } from '../universe/playerStations';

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
  /** 设施费拆分：回收（S03）和玩家精炼厂业主费（T 给业主军团） */
  recycle: number;
  owner: { corpId: number; amount: number } | null;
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
      const { view, take, recycle, owner } = await this.plan(q, charId, here, itemIds);
      if (!Object.keys(view.outputs).length) bail('INVALID_INPUT', { reason: 'tooFew' });
      if (recycle > 0) {
        const left = await addBalance(q, 'character', charId, -recycle, 'S03', { type: 'refine', id: take[0].item.id }, this.game.now());
        if (left == null) bail('NOT_ENOUGH_MONEY', { need: view.fee });
      }
      if (owner && !(await payCorp(q, charId, owner.corpId, owner.amount, { type: 'structureFee', id: take[0].item.id }, this.game.now()))) {
        bail('NOT_ENOUGH_MONEY', { need: view.fee });
      }
      const hangar = { kind: 'hangar' as const, stationId: here };
      for (const t of take) await this.game.assets.takeFrom(q, t.item, t.units, 'REFINE', null, { type: 'refine', id: t.item.id });
      const from = locKey('hangar', here);
      for (const [mineral, n] of Object.entries(view.outputs)) {
        await this.game.assets.putInto(q, charId, { type_key: mineral, packaged: false, bound: false }, n, hangar, 'REFINE', from);
      }
      const catalog = this.game.pack.resourceCatalog;
      if (catalog && take.some((stack) => isRareOre(catalog, stack.item.type_key))) {
        await recordRookieActivity(this.game, q, charId, 'refine', take[0].item.id);
      }
      return view;
    });
  }

  private async plan(q: Queryable, charId: number, here: number, itemIds: number[]): Promise<RefinePlan> {
    if (!hasIndustry(this.game, here)) bail('INVALID_INPUT', { reason: 'noIndustry' });
    // 玩家空间站要运行中的精炼厂（M5 任务 12）
    const ps = playerStationAt(this.game, here);
    if (ps && !stationHas(ps, 'refinery')) bail('INVALID_INPUT', { reason: 'noRefinery' });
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
      if (!this.game.pack.items[it.type_key]?.refine) bail('INVALID_INPUT', { reason: 'notOre', itemId: it.id });
      const list = byOre.get(it.type_key) ?? [];
      list.push(it);
      byOre.set(it.type_key, list);
    }
    const rate = await this.rateAt(q, here, await skillsOf(this.game).levelOf(charId, 'refining', q));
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
    if (!ps) {
      const fee = refineFee(outputs, this.game.pack, this.game.pack.economy);
      return { view: { rate, fee, outputs, leftovers }, take, recycle: fee, owner: null };
    }
    // 玩家精炼厂（3.1）：业主费 0～5%（T 给业主军团）+ 0.5% 系统回收（S03），都按产出矿物基准价合计
    let value = 0;
    for (const [key, n] of Object.entries(outputs)) value += (this.game.pack.items[key]?.basePrice ?? 0) * n;
    const k = this.game.pack.structure.playerStation;
    const recycle = rateOf(value, k.systemFee);
    const ownerFee = rateOf(value, Math.max(0, Math.min(k.ownerFeeMax.refinery, ps.settings.refineryFee ?? 0)));
    return { view: { rate, fee: recycle + ownerFee, outputs, leftovers }, take, recycle, owner: ownerFee > 0 ? { corpId: ps.ownerCorpId, amount: ownerFee } : null };
  }

  /**
   * 精炼产率（3.1）= 设施基础产率 ×（1 + 精炼学加成）×（1 + 星球产业加成）。
   * NPC 空间站基础 60%、不吃星球加成（拍板 5）；玩家精炼厂基础 66%（大型 70%），吃所在星球的产业加成（每级 +0.3%）。
   */
  async rateAt(q: Queryable, stationId: number, skillLevel: number): Promise<number> {
    const econ = this.game.pack.economy;
    const ps = playerStationAt(this.game, stationId);
    if (!ps) return refineYield(econ, skillLevel);
    const k = this.game.pack.structure.playerStation;
    const base = ps.size === 'L' ? k.refineBaseLarge : k.refineBase;
    const planet = (await territoryOf(this.game).planetDev?.industryBonus(q, ps.planetId))?.refineYield ?? 0;
    const r = refineYield({ refine: { ...econ.refine, stationYield: base } }, skillLevel) * (1 + planet);
    return Math.round(r * 1e6) / 1e6;
  }
}
