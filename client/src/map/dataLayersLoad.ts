import type { PriceIndexQueryResult } from '@xj/shared/npcEconomy/types';
import { MsgType } from '@xj/shared/protocol/messages';
import type { WarQueryResult } from '@xj/shared/war/types';
import type { MapStatsView } from '@xj/shared/world/mapStats';
import { loadStarMap, systemGraph } from '@xj/shared/world/starMap';
import * as act from '../game/actions';
import { maxValue, pairsToMap, priceValues, resourceValues, warFrontValues, type ValueLayer } from './dataLayers';
import { useMapUi } from './mapState';
import { refreshTerritoryMap, useTerritoryMap } from './territoryState';

const map = loadStarMap();
let graph: Map<number, number[]> | null = null;

function apply(layer: ValueLayer, values: Map<number, number>): void {
  const st = useMapUi.getState();
  // 拉取途中换了数据层就丢弃
  if (st.layer !== layer) return;
  st.set({ layerValues: values, layerMax: maxValue(values), layerVersion: st.layerVersion + 1 });
}

/** 拉取一个数值数据层的数据并写进地图状态（场景按 layerVersion 重新着色）。 */
export async function loadValueLayer(layer: ValueLayer): Promise<void> {
  if (layer === 'resources') return apply(layer, resourceValues(map));
  if (layer === 'online' || layer === 'kills') {
    const r = await act.conn.request(MsgType.MapStatsQuery);
    if (!r.ok) return apply(layer, new Map());
    const v = r.payload as MapStatsView;
    return apply(layer, pairsToMap(layer === 'online' ? v.online : v.kills));
  }
  if (layer === 'price') {
    const regions = Object.keys(map.regions).map(Number);
    const rs = await Promise.all(regions.map((regionId) => act.conn.request(MsgType.PriceIndexQuery, { regionId, days: 7 })));
    const byRegion = new Map<number, number>();
    rs.forEach((r, i) => {
      const pts = r.ok ? (r.payload as PriceIndexQueryResult).points : [];
      if (pts.length) byRegion.set(regions[i], pts[pts.length - 1].value);
    });
    return apply(layer, priceValues(map, byRegion));
  }
  // 战争前线：战争列表 + 领土控制层
  if (!useTerritoryMap.getState().loaded) await refreshTerritoryMap();
  const r = await act.conn.request(MsgType.WarQuery, {});
  const wars = r.ok ? (r.payload as WarQueryResult).wars : [];
  graph ??= systemGraph(map);
  apply(layer, warFrontValues(graph, wars, useTerritoryMap.getState().control));
}
