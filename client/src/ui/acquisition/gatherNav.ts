import { FACTION_NAME, type ConfigPack } from '@xj/shared/config/types';
import { ORE_MIX, oreBandOf } from '@xj/shared/resource/oreMix';
import { PLANET_KIND_NAME, systemGraph, type SecurityBand, type StarMap, type SystemDef } from '@xj/shared/world/starMap';

export type GatherKind = 'ore' | 'richOre' | 'ice' | 'gas' | 'planet';

export interface GatherSpot {
  kind: GatherKind;
  kindLabel: string;
  systemId: number;
  systemName: string;
  regionName: string;
  security: number;
  band: SecurityBand;
  jumps: number;
  detail: string;
  planetId?: number;
  planetName?: string;
}

const BAND_ORDER: Record<SecurityBand, number> = { high: 0, low: 1, null: 2 };

let cachedGraph: { version: string; adj: Map<number, number[]> } | null = null;
function getGraph(map: StarMap): Map<number, number[]> {
  if (cachedGraph && cachedGraph.version === map.version) return cachedGraph.adj;
  const adj = systemGraph(map);
  cachedGraph = { version: map.version, adj };
  return adj;
}

/**
 * 为任意可采集资源（矿石、富矿变体、冰块、气体、行星原料、势力特产行星原料）
 * 从当前星系出发做 BFS，找到最近的 1~3 个可采集星系与具体目标（小行星带或行星）。
 */
export function findNearestGatherSpots(
  pack: ConfigPack,
  map: StarMap,
  fromSystemId: number | null | undefined,
  itemKey: string,
  limit = 3,
): GatherSpot[] {
  const it = pack.items[itemKey];
  if (!it) return [];

  const catalog = pack.resourceCatalog;
  const ice = catalog?.ice.types[itemKey];
  const gas = catalog?.gas.types[itemKey];
  const richOre = catalog?.oreVariants[itemKey];
  const isNormalOre = it.category === 'ore' && !richOre && Object.values(ORE_MIX).some((mix) => mix[itemKey] > 0);
  const planetKinds = Object.entries(pack.colony.planetResources)
    .filter(([, list]) => list.includes(itemKey))
    .map(([k]) => k);
  const specialPlanet = pack.colony.specialResources.find((r) => r.resource === itemKey);

  if (!ice && !gas && !richOre && !isNormalOre && !planetKinds.length && !specialPlanet) {
    return [];
  }

  // 起点兜底：若角色尚未上报星系，选第一个可用星系
  const startId =
    fromSystemId != null && map.systems[fromSystemId]
      ? fromSystemId
      : Number(Object.keys(map.systems)[0]);
  if (!map.systems[startId]) return [];

  const matchSystem = (sys: SystemDef): Omit<GatherSpot, 'jumps'> | null => {
    const region = map.regions[sys.regionId];
    if (!region) return null;

    if (isNormalOre) {
      if (!sys.beltIds.length) return null;
      const band = oreBandOf(region);
      const pct = ORE_MIX[band][itemKey];
      if (!pct || pct <= 0) return null;
      return {
        kind: 'ore',
        kindLabel: '小行星带采矿',
        systemId: sys.id,
        systemName: sys.name,
        regionName: region.name,
        security: sys.security,
        band: sys.band,
        detail: `${sys.beltIds.length} 处小行星带 · 占比约 ${pct}%`,
      };
    }

    if (richOre) {
      if (!sys.beltIds.length) return null;
      if (sys.band !== 'low' && sys.band !== 'null') return null;
      return {
        kind: 'richOre',
        kindLabel: '富矿带采集',
        systemId: sys.id,
        systemName: sys.name,
        regionName: region.name,
        security: sys.security,
        band: sys.band,
        detail: `${sys.beltIds.length} 处小行星带 · 低安/无安富矿区`,
      };
    }

    if (ice) {
      if (!ice.regions.includes(sys.band)) return null;
      return {
        kind: 'ice',
        kindLabel: '冰带采集',
        systemId: sys.id,
        systemName: sys.name,
        regionName: region.name,
        security: sys.security,
        band: sys.band,
        detail: '含对应安全区冰带信号，需冰矿采集器',
      };
    }

    if (gas) {
      if (!gas.regions.includes(sys.band)) return null;
      return {
        kind: 'gas',
        kindLabel: '气云采集',
        systemId: sys.id,
        systemName: sys.name,
        regionName: region.name,
        security: sys.security,
        band: sys.band,
        detail: '可扫描对应气云信号，需探针与气体采集器',
      };
    }

    if (specialPlanet) {
      if (sys.faction !== specialPlanet.faction) return null;
      const pid = sys.planetIds.find((id) => {
        const pl = map.planets[id];
        return pl && specialPlanet.planetTypes.includes(pl.type);
      });
      if (pid == null) return null;
      const pl = map.planets[pid];
      const kindCn = PLANET_KIND_NAME[pl.type] ?? pl.type;
      return {
        kind: 'planet',
        kindLabel: `${FACTION_NAME[specialPlanet.faction]}特产行星`,
        systemId: sys.id,
        systemName: sys.name,
        regionName: region.name,
        security: sys.security,
        band: sys.band,
        detail: `${pl.name}（${kindCn}行星）`,
        planetId: pl.id,
        planetName: pl.name,
      };
    }

    if (planetKinds.length) {
      const pid = sys.planetIds.find((id) => {
        const pl = map.planets[id];
        return pl && planetKinds.includes(pl.type);
      });
      if (pid == null) return null;
      const pl = map.planets[pid];
      const kindCn = PLANET_KIND_NAME[pl.type] ?? pl.type;
      return {
        kind: 'planet',
        kindLabel: '行星殖民地开采',
        systemId: sys.id,
        systemName: sys.name,
        regionName: region.name,
        security: sys.security,
        band: sys.band,
        detail: `${pl.name}（${kindCn}行星）`,
        planetId: pl.id,
        planetName: pl.name,
      };
    }

    return null;
  };

  // BFS 按跳数逐层查找；每层内优先高安、其次矿石占比高/靠近主干，凑够候选后截断返回
  const adj = getGraph(map);
  const visited = new Set<number>([startId]);
  let frontier: number[] = [startId];
  let jumps = 0;
  const results: GatherSpot[] = [];

  while (frontier.length > 0 && results.length < limit) {
    const layerMatches: GatherSpot[] = [];
    const next: number[] = [];

    for (const sid of frontier) {
      const sys = map.systems[sid];
      if (sys) {
        const hit = matchSystem(sys);
        if (hit) layerMatches.push({ ...hit, jumps });
      }
      for (const nb of adj.get(sid) ?? []) {
        if (!visited.has(nb)) {
          visited.add(nb);
          next.push(nb);
        }
      }
    }

    if (layerMatches.length) {
      layerMatches.sort((a, b) => BAND_ORDER[a.band] - BAND_ORDER[b.band] || b.security - a.security);
      for (const m of layerMatches) {
        results.push(m);
        if (results.length >= limit) break;
      }
    }

    frontier = next;
    jumps += 1;
  }

  return results;
}
