import type { LocationRef } from '@xj/shared/asset/types';

/**
 * 物品右键“修理”的目标舰船（服务器的收费维修只修舰船结构和装甲，模块与普通物品没有耐久）：
 * 物品在某艘船的货舱 / 矿舱里 → 修理那艘船；在机库里 → 修理停在本站的当前舰船。
 * 不在空间站时不能修理（RepairShip 要求停靠）。
 */
export function itemRepairTarget(
  loc: LocationRef,
  docked: boolean,
  activeShipHere: number | null,
): { shipId: number; label: string } | { disabled: string } {
  if (!docked) return { disabled: '停靠在有维修服务的空间站才能修理' };
  if (loc.kind === 'cargo' || loc.kind === 'oreHold') return { shipId: loc.shipId, label: '修理所在舰船' };
  if (activeShipHere != null) return { shipId: activeShipHere, label: '修理当前舰船' };
  return { disabled: '当前舰船不在这个空间站' };
}
