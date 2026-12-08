import type { ConfigPack } from '@xj/shared/config/types';
import type { StarMap } from '@xj/shared/world/starMap';

/**
 * 市场区域（M2 工程决定 13、14）。
 * - 市场区域 = 星域；万象星域（万象港 + 四个外关）算一个区域。
 * - NPC 商行站：只在 NPC 势力或万象商会控制的星域（核心、封地、万象），= 星域首府星系里编号最小、带市场服务、
 *   归势力或万象商会所有的空间站；无主区（含独立空间站）没有 NPC 商人。
 */

/** 空间站所在的市场区域（星域编号）；未知空间站为 null。 */
export function marketRegionOf(map: StarMap, stationId: number): number | null {
  const st = map.stations[stationId];
  if (!st) return null;
  return map.systems[st.systemId]?.regionId ?? null;
}

/** 空间站是否有市场服务。 */
export function hasMarket(map: StarMap, pack: ConfigPack, stationId: number): boolean {
  const st = map.stations[stationId];
  return !!st && !!pack.stations[st.stationType]?.services.includes('market');
}

const hubCache = new WeakMap<StarMap, Map<number, number | null>>();

/** 星域的 NPC 商行站；没有 NPC 商人的星域为 null（工程决定 14）。 */
export function tradeHubOf(map: StarMap, pack: ConfigPack, regionId: number): number | null {
  let cache = hubCache.get(map);
  if (!cache) {
    cache = new Map();
    hubCache.set(map, cache);
  }
  if (cache.has(regionId)) return cache.get(regionId)!;
  let hub: number | null = null;
  const r = map.regions[regionId];
  if (r && (r.zone === 'core' || r.zone === 'fief' || r.zone === 'wanxiang')) {
    const cap = map.systems[r.capitalSystemId];
    const ids = [...(cap?.stationIds ?? [])].sort((a, b) => a - b);
    for (const id of ids) {
      const type = pack.stations[map.stations[id].stationType];
      if (type && type.owner !== 'independent' && type.services.includes('market')) {
        hub = id;
        break;
      }
    }
  }
  cache.set(regionId, hub);
  return hub;
}

/** 核心商行星域：四个势力首都所在的星域和万象星域（`NpcMarketEntry.hubs = 'core'` 的物品只在这里挂单）。 */
export function isCoreHubRegion(map: StarMap, regionId: number): boolean {
  const r = map.regions[regionId];
  if (!r) return false;
  return r.zone === 'wanxiang' || !!map.systems[r.capitalSystemId]?.isCapital;
}

/** 所有有 NPC 商行站的星域：[星域编号, 商行站]（按星域编号）。 */
export function tradeHubs(map: StarMap, pack: ConfigPack): [number, number][] {
  const out: [number, number][] = [];
  for (const r of Object.values(map.regions).sort((a, b) => a.id - b.id)) {
    const hub = tradeHubOf(map, pack, r.id);
    if (hub != null) out.push([r.id, hub]);
  }
  return out;
}
