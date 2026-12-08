import { FACTIONS } from '@xj/shared/config/types';
import type { StarMap } from '@xj/shared/world/starMap';
import { dist3 } from './geom';
import type { MapGenParams } from './params';
import { planetResourceValue } from './content';
import { gateEdges, hopsFrom, mapDiameter } from './validate';

/** 星图关键统计（gen:map 输出用）。 */
export function describeStarMap(map: StarMap, params: MapGenParams): string {
  const edges = gateEdges(map);
  const lens = edges.map((g) => dist3(map.systems[g.systemId].pos, map.systems[g.destSystemId].pos));
  const choke: Record<string, number> = {};
  for (const g of edges) if (g.choke !== 'none') choke[g.choke] = (choke[g.choke] ?? 0) + 1;
  const adj = new Map<number, number[]>();
  for (const s of Object.values(map.systems)) adj.set(s.id, []);
  for (const g of Object.values(map.gates)) adj.get(g.systemId)!.push(g.destSystemId);
  const systems = Object.values(map.systems);
  const hub = Object.values(map.regions).find((r) => r.zone === 'wanxiang')!.capitalSystemId;
  const lines: string[] = [];
  lines.push(
    `星域 ${Object.keys(map.regions).length}，星系 ${systems.length}，星球 ${Object.keys(map.planets).length}，` +
      `卫星 ${Object.values(map.planets).reduce((s, p) => s + p.moons.length, 0)}，星门 ${Object.keys(map.gates).length}（${edges.length} 条连线），` +
      `空间站 ${Object.keys(map.stations).length}，小行星带 ${Object.keys(map.belts).length}`,
  );
  lines.push(`直径 ${mapDiameter(map)} 跳；门长 ${Math.min(...lens).toFixed(2)}～${Math.max(...lens).toFixed(2)} ly`);
  lines.push(`咽喉门：${Object.entries(choke).map(([k, n]) => `${k} ${n}`).join('，')}`);
  const deg = new Map<number, number>();
  for (const s of systems) deg.set(s.gateIds.length, (deg.get(s.gateIds.length) ?? 0) + 1);
  lines.push(`星门数分布：${[...deg].sort((a, b) => a[0] - b[0]).map(([k, n]) => `${k} 座 ×${n}`).join('，')}`);
  const xq = systems.filter((s) => s.faction === 'xuanqiong');
  lines.push(`每势力：星系 ${xq.length}，星球 ${xq.reduce((s, x) => s + x.planetIds.length, 0)}，空间站 ${xq.reduce((s, x) => s + x.stationIds.length, 0)}`);
  const nb = xq.find((s) => s.isNewbie)!;
  const cap = xq.find((s) => s.isCapital)!;
  const fromNb = hopsFrom(adj, nb.id);
  const fromCap = hopsFrom(adj, cap.id);
  const zone = (id: number): string => map.regions[map.systems[id].regionId].zone;
  const nearestWild = Math.min(...systems.filter((s) => zone(s.id).endsWith('Wild')).map((s) => fromNb.get(s.id)!));
  const nearestForeign = Math.min(...systems.filter((s) => s.faction && s.faction !== 'xuanqiong').map((s) => fromCap.get(s.id)!));
  const border = (f: string): number =>
    Math.min(
      ...systems
        .filter((s) => s.faction === f && ['cwBorder', 'ccwBorder'].includes(map.regions[s.regionId].role))
        .map((s) => fromCap.get(s.id)!),
    );
  lines.push(
    `${nb.name} → ${cap.name} ${fromNb.get(cap.id)} 跳，→ 万象港 ${fromNb.get(hub)} 跳，→ 最近无主星系 ${nearestWild} 跳；` +
      `${cap.name} → 曜光最近边境星系 ${border('yaoguang')} 跳，→ 奥瑟里亚最近边境星系 ${border('oseria')} 跳，` +
      `→ 任意他国星系最近 ${nearestForeign} 跳（经万象港到邻国首都）`,
  );
  const wild = FACTIONS.map((f) =>
    systems
      .filter((s) => map.regions[s.regionId].quadrant === f && zone(s.id).endsWith('Wild'))
      .reduce((sum, s) => sum + s.planetIds.reduce((a, p) => a + planetResourceValue(params, map.planets[p].type), 0), 0),
  );
  lines.push(`无主区资源总值（乾艮巽坤）：${wild.join(' / ')}`);
  const sec: Record<string, number> = {};
  for (const s of systems) sec[s.security.toFixed(1)] = (sec[s.security.toFixed(1)] ?? 0) + 1;
  lines.push(`安全值分布：${Object.entries(sec).sort().map(([k, n]) => `${k} ×${n}`).join('，')}`);
  return lines.join('\n');
}
