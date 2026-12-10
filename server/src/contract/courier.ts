import type { LocationRef } from '@xj/shared/asset/types';
import { planRoute } from '@xj/shared/world/route';
import { AssetError, bail } from '../asset/assetService';
import { lockItems } from '../db/repos/itemRepo';
import { lockWallets } from '../db/repos/walletRepo';
import type { ItemRow } from '../db/rows';
import { moveMoney } from '../economy/escrow';
import { recordRookieActivity } from '../missions/rookieRoutes';
import { skillsOf } from '../skills/index';
import { controlOf } from '../territory/control';
import { charWallet, contractWallet, COURIER_CRATE, DAY_MS, noteContractUpdate, payOutContractWallet, type Ctx } from './common';
import { lockItemsAt, updateContract, type ContractRow } from './contractRepo';

/**
 * 运输委托（《经济与产业设计》6.4，M2 工程决定 21）：
 * - 接单：承运方付押金进合同钱包；货物打包成一个密封货箱（courier_crate，不可堆叠、不可拆、不可交易），
 *   货箱放在承运方起点站机库，货物移到 location_type = 'crate'（owner 仍是委托方）；期限 = 接单后 deadlineDays 天。
 * - 完成：货箱在终点站承运方机库 → 货物交给委托方（终点站机库），报酬和押金付给承运方，货箱删除。
 * - 超期：委托方宣告失败 → 报酬和押金归委托方，货箱就地拆开、货物归承运方。
 * - 货箱被毁（随舰被毁或被销毁）：合同失败，报酬和押金归委托方，货物记 DESTROY。
 *
 * 货箱的实际体积 = 货物总体积（details.volume）。配置里货箱体积为 0，资产模块的舱位计算需要按 crateVolume 计入。
 */

/** 货物总体积（m³）。 */
export function goodsVolume(unitVolume: (typeKey: string) => number, items: { typeKey: string; quantity: number }[]): number {
  return Math.round(items.reduce((s, i) => s + i.quantity * unitVolume(i.typeKey), 0) * 1e6) / 1e6;
}

/** 接单（调用方已锁合同行，并校验过状态、权限、冻结）。 */
export async function acceptCourier(ctx: Ctx, c: ContractRow, carrierId: number): Promise<void> {
  const collateral = c.collateral ?? 0;
  await lockWallets(ctx.q, [charWallet(carrierId), contractWallet(c.id)]);
  if (!(await moveMoney(ctx.q, charWallet(carrierId), contractWallet(c.id), collateral, { type: 'contract', id: c.id }, ctx.now))) {
    bail('NOT_ENOUGH_MONEY', { need: collateral });
  }
  const assets = ctx.game.assets;
  const crateId = await assets.putInto(
    ctx.q,
    carrierId,
    { type_key: COURIER_CRATE, packaged: false, bound: false },
    1,
    { kind: 'hangar', stationId: c.station_id },
    'CRATE_PACK',
    `contract:${c.id}`,
  );
  for (const it of await lockItemsAt(ctx.q, 'contract', c.id)) {
    await assets.lockToEscrow(ctx.q, it, it.quantity, { type: 'crate', id: crateId });
  }
  const dueAt = ctx.now + (c.details.deadlineDays ?? 1) * DAY_MS;
  await updateContract(ctx.q, c.id, { status: 'accepted', acceptor_id: carrierId, crate_item_id: crateId, accepted_at: ctx.now, due_at: dueAt });
  ctx.fx.push(carrierId, 'contracts', 'wallet', 'inventory');
  ctx.fx.push(c.issuer_id, 'contracts');
  noteContractUpdate(ctx, c.issuer_id, c.id, 'accepted', `运输委托 #${c.id} 已被接单`);
}

/** 完成（承运方）：货箱必须在终点站、承运方的机库里。 */
export async function completeCourier(ctx: Ctx, c: ContractRow, carrierId: number): Promise<void> {
  if (c.acceptor_id !== carrierId) bail('NO_PERMISSION');
  await lockWallets(ctx.q, [charWallet(c.issuer_id), charWallet(carrierId), contractWallet(c.id)]);
  const [crate] = await lockItems(ctx.q, [c.crate_item_id!]);
  if (!crate) bail('INVALID_INPUT', { reason: 'crateLost' });
  const atDest = crate!.owner_type === 'character' && crate!.owner_id === carrierId && crate!.location_type === 'hangar' && crate!.location_id === c.end_station_id;
  if (!atDest) bail('INVALID_INPUT', { reason: 'crateNotAtDestination' });
  for (const it of await lockItemsAt(ctx.q, 'crate', crate!.id)) {
    await ctx.game.assets.releaseFromEscrow(ctx.q, it, it.quantity, { kind: 'hangar', stationId: c.end_station_id! }, c.issuer_id, 'CRATE_OPEN');
  }
  await ctx.game.assets.takeFrom(ctx.q, crate!, crate!.quantity, 'CRATE_OPEN', null, { type: 'contract', id: c.id });
  const paid = await payOutContractWallet(ctx, c, carrierId);
  await updateContract(ctx.q, c.id, { status: 'completed', finished_at: ctx.now });
  const points = courierTrainingPoints(ctx, c);
  if (await recordRookieActivity(ctx.game, ctx.q, carrierId, 'courier', `contract:${c.id}`)) ctx.fx.push(carrierId, 'missions', 'inventory');
  if (await skillsOf(ctx.game).grantPoints(ctx.q, carrierId, points, 'courier', { type: 'contract', id: c.id }) > 0) {
    ctx.fx.push(carrierId, 'skills');
  }
  ctx.fx.push(carrierId, 'contracts', 'wallet', 'inventory');
  ctx.fx.push(c.issuer_id, 'contracts', 'inventory');
  noteContractUpdate(ctx, c.issuer_id, c.id, 'completed', `运输委托 #${c.id} 已送达`);
  noteContractUpdate(ctx, carrierId, c.id, 'completed', `运输委托 #${c.id} 已完成，收到报酬和押金 ${paid} 币`);
}

/** 用最少星门的基准航路定档，每跳 50 点，沿途每个低安加 50、无主星系加 100。 */
function courierTrainingPoints({ game, now }: Ctx, c: ContractRow): number {
  const range = game.pack.training.sources.courier?.range;
  if (!range) return 0;
  const from = game.map.stations[c.station_id]?.systemId;
  const to = c.end_station_id == null ? null : game.map.stations[c.end_station_id]?.systemId;
  const route = from != null && to != null ? planRoute(game.map, from, to, { preference: 'shortest' }) : null;
  if (!route) return range.min;
  const control = controlOf(game);
  const risk = route.reduce((points, systemId) => {
    const band = control.securityInfo(systemId, now).band;
    return points + (band === 'null' ? 100 : band === 'low' ? 50 : 0);
  }, 0);
  return Math.min(range.max, range.min + 50 * (route.length - 1) + risk);
}

/** 超期失败（委托方宣告）：报酬和押金归委托方；货箱就地拆开，货物归承运方。 */
export async function failCourier(ctx: Ctx, c: ContractRow, issuerId: number): Promise<void> {
  if (c.issuer_id !== issuerId) bail('NO_PERMISSION');
  if (c.due_at == null || ctx.now <= c.due_at) bail('INVALID_INPUT', { reason: 'notOverdue', dueAt: c.due_at });
  const carrierId = c.acceptor_id!;
  await lockWallets(ctx.q, [charWallet(issuerId), charWallet(carrierId), contractWallet(c.id)]);
  const [crate] = await lockItems(ctx.q, [c.crate_item_id!]);
  const goods = await lockItemsAt(ctx.q, 'crate', c.crate_item_id!);
  if (!crate) {
    await destroyGoods(ctx, c, goods);
  } else {
    await ctx.game.assets.takeFrom(ctx.q, crate, crate.quantity, 'CRATE_OPEN', null, { type: 'contract', id: c.id });
    const here = ctx.game.assets.locOfItem(crate);
    for (const it of goods) await unpackTo(ctx, c, it, here, carrierId);
  }
  await payOutContractWallet(ctx, c, issuerId);
  await updateContract(ctx.q, c.id, { status: 'failed', finished_at: ctx.now, details: { ...c.details, failReason: 'overdue' } });
  ctx.fx.push(issuerId, 'contracts', 'wallet');
  ctx.fx.push(carrierId, 'contracts', 'inventory');
  ctx.fx.note(carrierId, 'important', `运输委托 #${c.id} 超期，委托方已宣告失败，押金归委托方`);
}

/** 货箱就地拆开：货物放到货箱原来的位置；那里放不下（舱位不足）或位置无效时放进起点站机库。 */
async function unpackTo(ctx: Ctx, c: ContractRow, it: ItemRow, here: LocationRef | null, carrierId: number): Promise<void> {
  const assets = ctx.game.assets;
  const fallback: LocationRef = { kind: 'hangar', stationId: c.station_id };
  if (here && here.kind !== 'hangar') {
    try {
      await assets.releaseFromEscrow(ctx.q, it, it.quantity, here, carrierId, 'CRATE_OPEN');
      return;
    } catch (e) {
      // 舱位校验在写库之前，失败时事务里还没有改动，可以改放机库
      if (!(e instanceof AssetError)) throw e;
    }
  }
  await assets.releaseFromEscrow(ctx.q, it, it.quantity, here?.kind === 'hangar' ? here : fallback, carrierId, 'CRATE_OPEN');
}

async function destroyGoods(ctx: Ctx, c: ContractRow, goods: ItemRow[]): Promise<void> {
  for (const it of goods) await ctx.game.assets.takeFrom(ctx.q, it, it.quantity, 'DESTROY', null, { type: 'contract', id: c.id });
}

/** 货箱已不存在（随舰被毁或被销毁）：合同失败，报酬和押金归委托方，货物记 DESTROY。调用方已锁合同行。 */
export async function crateLost(ctx: Ctx, c: ContractRow): Promise<void> {
  const carrierId = c.acceptor_id!;
  await lockWallets(ctx.q, [charWallet(c.issuer_id), contractWallet(c.id)]);
  await destroyGoods(ctx, c, await lockItemsAt(ctx.q, 'crate', c.crate_item_id!));
  await payOutContractWallet(ctx, c, c.issuer_id);
  await updateContract(ctx.q, c.id, { status: 'failed', finished_at: ctx.now, details: { ...c.details, failReason: 'crateLost' } });
  ctx.fx.push(c.issuer_id, 'contracts', 'wallet');
  ctx.fx.push(carrierId, 'contracts');
  ctx.fx.note(c.issuer_id, 'important', `运输委托 #${c.id} 的货箱被毁，合同失败，押金归你`);
  ctx.fx.note(carrierId, 'important', `运输委托 #${c.id} 的货箱被毁，合同失败，押金归委托方`);
}
