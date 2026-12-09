import { FACTIONS, type ConfigPack, type ShipClassKey } from '@xj/shared/config/types';
import { hullCombatOf, npcPackPriceOf, recruitFeeOf, recruitTimeSOf, strengthOf } from '@xj/shared/formulas/military';
import type { ItemView } from '@xj/shared/asset/types';
import type { ProcurementContractView } from '@xj/shared/npcEconomy/types';
import type { TaskBoardEntryView } from '@xj/shared/war/types';

/**
 * 势力窗口补充界面的纯函数（2026-12-09）：船坞招募估价、仿制研发可选舰型与进度、采购合同可交份数、物资交付条目。
 * 规则与服务器一致：military/shipyardService（招募）、nation/replica（仿制）、war/taskBoardDelivery（交付）。
 */

/** 拍板 3：玩家势力暂不开放旗舰级招募（同服务器 CAPITAL_CLASSES） */
const CAPITAL_CLASSES: readonly string[] = ['carrier', 'dreadnought', 'supercarrier', 'titan'];
/** 没有配方的船体按 1 小时制造时间算（同服务器） */
const DEFAULT_BUILD_S = 3600;

/** 能在势力船坞招募的舰型（非 NPC 专用、非旗舰级、有标准装配），按兵力点、名字排序 */
export function recruitableShips(pack: ConfigPack): string[] {
  return Object.values(pack.ships)
    .filter((s) => !s.npcOnly && !CAPITAL_CLASSES.includes(s.class) && !!hullCombatOf(pack, s.key))
    .sort((a, b) => strengthOf(a.class) - strengthOf(b.class) || (pack.names[a.key] ?? a.key).localeCompare(pack.names[b.key] ?? b.key, 'zh-CN'))
    .map((s) => s.key);
}

/** 招募估价：招募费（船体基准价 × feeRate）+ NPC 装配包（× 0.8），用时 = 制造时间 × timeRatio × 艘数；兵力点 */
export function recruitEstimate(pack: ConfigPack, typeKey: string, count: number): { fee: number; packCost: number; total: number; timeS: number; strength: number } | null {
  const ship = pack.ships[typeKey];
  if (!ship || !Number.isInteger(count) || count < 1) return null;
  const fee = recruitFeeOf(ship.basePrice, pack.nation.recruit.feeRate) * count;
  const packCost = npcPackPriceOf(ship.basePrice) * count;
  const timeS = recruitTimeSOf(pack.recipes[typeKey]?.timeS ?? DEFAULT_BUILD_S, count, pack.nation.recruit.timeRatio);
  return { fee, packCost, total: fee + packCost, timeS, strength: strengthOf(ship.class) * count };
}

/** 仿制研发的投入（《经济与产业设计》4.5，同服务器 REPLICA_COST）：研究数据点数、精密仪器件数；超级航母、泰坦不能仿制 */
export const REPLICA_COST: Partial<Record<ShipClassKey, { data: number; instruments: number }>> = {
  frigate: { data: 500, instruments: 20 },
  destroyer: { data: 1_000, instruments: 40 },
  cruiser: { data: 2_000, instruments: 80 },
  battlecruiser: { data: 4_000, instruments: 150 },
  battleship: { data: 8_000, instruments: 300 },
  carrier: { data: 30_000, instruments: 1_000 },
  dreadnought: { data: 30_000, instruments: 1_000 },
};

/** 仿制研发项目（服务器 nation/replica 的 ReplicaProjectView） */
export interface ReplicaProjectView {
  id: number;
  shipType: string;
  sourceFaction: string;
  data: { need: number; have: number };
  instruments: { need: number; have: number };
  status: 'open' | 'done' | 'cancelled';
}

/** 能立项仿制的舰型：NPC 势力专属舰、舰级在投入表里、有蓝图物品 */
export function replicableShips(pack: ConfigPack): string[] {
  const bp = new Set(Object.values(pack.items).map((it) => it.blueprintOf).filter(Boolean));
  return Object.values(pack.ships)
    .filter((s) => !!s.faction && (FACTIONS as readonly string[]).includes(s.faction) && !!REPLICA_COST[s.class] && bp.has(s.key))
    .sort((a, b) => (a.faction ?? '').localeCompare(b.faction ?? '') || strengthOf(a.class) - strengthOf(b.class))
    .map((s) => s.key);
}

/** 仿制进度 0～1（研究数据和精密仪器各占一半） */
export function replicaProgress(p: Pick<ReplicaProjectView, 'data' | 'instruments'>): number {
  const f = (x: { need: number; have: number }) => (x.need > 0 ? Math.min(1, x.have / x.need) : 1);
  return (f(p.data) + f(p.instruments)) / 2;
}

/** 机库里能交给某份采购合同的物品（同大类、未绑定）折算成的大类单位，及最多能交几份 */
export function procurementCapacity(pack: ConfigPack, c: Pick<ProcurementContractView, 'typeKeys' | 'shareQty' | 'sharesLeft'>, hangar: Pick<ItemView, 'typeKey' | 'quantity' | 'bound'>[]): { units: number; shares: number } {
  const keys = new Set(c.typeKeys);
  const units = hangar.filter((it) => keys.has(it.typeKey) && !it.bound).reduce((a, it) => a + it.quantity * (pack.npcEconomy.items[it.typeKey]?.factor ?? 0), 0);
  return { units, shares: Math.max(0, Math.min(c.sharesLeft, Math.floor(units / c.shareQty + 1e-9))) };
}

/** 一份采购合同的报酬：份数 × 每份数量 × 单价（整币） */
export function procurementPay(c: Pick<ProcurementContractView, 'shareQty' | 'unitPrice'>, shares: number): number {
  return Math.round(shares * c.shareQty * c.unitPrice);
}

/** 任务板上的“物资交付”条目（玩家势力系统任务），带物品与还差的数量 */
export function deliverEntries(entries: TaskBoardEntryView[]): { entry: TaskBoardEntryView; typeKey: string; want: number; left: number }[] {
  return entries
    .filter((e) => e.kind === 'nationTask' && e.params?.need === 'deliver' && typeof e.params.typeKey === 'string')
    .map((e) => {
      const want = Number(e.params!.want ?? 0);
      // 条目目标（params.goal）= 建立时的缺口；进度是 0～1 的比例，这里换回还差的件数（服务器以实际缺口为准）
      const goal = Number(e.params!.goal ?? want);
      return { entry: e, typeKey: e.params!.typeKey as string, want, left: Math.max(0, Math.ceil(goal * (1 - e.progress))) };
    });
}
