import type { ConfigPack } from '@xj/shared/config/types';
import { wanxiangSystems } from '@xj/shared/formulas/strategic';
import type { ConvoyCargo } from '@xj/shared/npcEconomy/convoy';
import { planRoute } from '@xj/shared/world/route';
import type { StarMap } from '@xj/shared/world/starMap';

/** 商船队有武装护航，和普通战略舰队一样绕开万象；封锁路段另外避开。 */
export function convoyRoute(map: StarMap, from: number, to: number, blockade: ReadonlySet<number>): number[] | null {
  if (from === to || !map.systems[from] || !map.systems[to] || blockade.has(from) || blockade.has(to)) return null;
  const neutral = wanxiangSystems(map);
  if (neutral.has(from) || neutral.has(to)) return null;
  return planRoute(map, from, to, { preference: 'shortest', avoid: [...neutral, ...blockade] });
}

/** 以大类基准价附近的合法货物装船，保持大类单位与物品数量的折算。 */
export function loadConvoyCargo(pack: ConfigPack, category: string, units: number): ConvoyCargo[] {
  const { haulers, haulerType, capacityPerHauler } = pack.npcArmy.convoy;
  const holdVolume = pack.ships[haulerType].attributes.cargo;
  const candidates = Object.entries(pack.npcEconomy.items)
    .filter(([key, item]) => item.category === category && pack.items[key].volume > 0 && pack.items[key].category !== 'blueprint')
    .sort(([a, x], [b, y]) => Number(b === category) - Number(a === category) || Math.abs(Math.log(x.factor)) - Math.abs(Math.log(y.factor)) || a.localeCompare(b));
  for (const [typeKey, item] of candidates) {
    const spec = pack.items[typeKey];
    const perHauler = Math.floor(Math.min(holdVolume / spec.volume, capacityPerHauler / item.factor));
    const quantity = Math.min(Math.floor(units / item.factor), perHauler * haulers.max);
    if (quantity <= 0) continue;
    const count = Math.max(haulers.min, Math.ceil(quantity / perHauler));
    const share = Math.floor(quantity / count);
    return Array.from({ length: count }, (_, i) => {
      const amount = share + Number(i < quantity % count);
      return { typeKey, quantity: amount, depotUnits: amount * item.factor, packaged: spec.category === 'ship' };
    });
  }
  return [];
}
