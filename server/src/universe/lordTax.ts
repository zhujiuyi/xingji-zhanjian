import { rateOf } from '@xj/shared/formulas/market';
import { structureIdOfStation } from '@xj/shared/formulas/structure';
import type { Queryable } from '../db/db';
import { addBalance } from '../db/repos/walletRepo';
import type { GameServer } from '../game';
import { controlOf } from '../territory/control';
import { fiefByTarget, settingsOf } from '../territory/repo';

/**
 * 领主税（M5 任务 12，工程决定 10；《经济与产业设计》4.6、5.4）。
 *
 * - 星系领主 = 该星系的直接持有者：星系封地已封出取其持有者，否则取星域封地的持有者（拍板 2 的层级口径）；
 *   M6 起只认属于星系当前控制者（领土控制层）的封地，星系易主后原势力的封地不再收领主税。
 *   持有者是 NPC 贵族或没有封出时没有领主税（交易税、设施费按原样回收）。
 * - 只对 NPC 空间站：玩家空间站有自己的业主费用。
 * - 交易附加税：卖方在封地 NPC 空间站成交时另付 成交额 × 附加税率（0～3%），T 转给领主军团主账户（ref_type = fiefTax）。
 * - 生产税：封地 NPC 空间站开工时，设施费中 产品基准价 × 1%（productionShare）改由领主收取，领主可另加收 0～5%；
 *   合计 T 转给领主军团主账户，设施费其余部分照旧回收 S03。
 */
export interface SystemLord {
  corpId: number;
  /** 交易附加税率（已按上限截断） */
  marketSurcharge: number;
  /** 生产加收率（已按上限截断） */
  productionSurcharge: number;
}

/** 空间站所在星系的玩家领主；玩家空间站、未知空间站、非玩家领主为 null */
export async function stationLordOf(game: GameServer, q: Queryable, stationId: number): Promise<SystemLord | null> {
  if (structureIdOfStation(stationId) != null) return null;
  const st = game.map.stations[stationId];
  const sys = st ? game.map.systems[st.systemId] : undefined;
  if (!sys) return null;
  let holder: { type: string | null; id: number | null } | null = null;
  // 只认属于星系当前控制者的封地（M6 领土控制层：星系控制者 = 首府星球的控制者）
  const ctl = controlOf(game).systemController(sys.id);
  const sf = await fiefByTarget(q, 'system', sys.id);
  if (sf?.holder_type && sf.faction_key === ctl) holder = { type: sf.holder_type, id: sf.holder_id };
  else if (!sf?.holder_type) {
    const rf = await fiefByTarget(q, 'region', sys.regionId);
    if (rf?.holder_type && rf.faction_key === ctl) holder = { type: rf.holder_type, id: rf.holder_id };
  }
  if (!holder || holder.type !== 'corp' || holder.id == null) return null;
  const s = await settingsOf(q, holder.id);
  const lt = game.pack.territory.lordTax;
  const clamp = (v: number, max: number) => Math.max(0, Math.min(max, Number(v) || 0));
  return { corpId: holder.id, marketSurcharge: clamp(s?.market_surcharge ?? 0, lt.marketSurchargeMax), productionSurcharge: clamp(s?.production_surcharge ?? 0, lt.productionSurchargeMax) };
}

/** 角色付给军团主账户（T，成对流水）。余额不足返回 false（调用方回滚） */
export async function payCorp(q: Queryable, charId: number, corpId: number, amount: number, ref: { type: string; id: number }, now: number): Promise<boolean> {
  if (amount <= 0) return true;
  if ((await addBalance(q, 'character', charId, -amount, 'T', ref, now)) == null) return false;
  await addBalance(q, 'corp', corpId, amount, 'T', ref, now, 1);
  return true;
}

/** 生产税拆分：设施费 fee（按 3% 算好的）里领主份额 = 产品价值 × productionShare，另加收 = 产品价值 × 加收率 */
export function productionTaxSplit(game: GameServer, value: number, fee: number, lord: SystemLord | null): { recycle: number; lord: number } {
  if (!lord) return { recycle: fee, lord: 0 };
  const share = Math.min(fee, rateOf(value, game.pack.territory.lordTax.productionShare));
  return { recycle: fee - share, lord: share + rateOf(value, lord.productionSurcharge) };
}
