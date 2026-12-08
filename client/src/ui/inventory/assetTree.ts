import type { AssetLocationSummary } from '@xj/shared/asset/types';
import type { StarMap } from '@xj/shared/world/starMap';

/** 资产窗口地点树（《操作与界面设计》3.11：星域 → 星系 → 空间站，带件数，当前所在站置顶）。 */
export interface StationNode {
  id: number;
  name: string;
  items: number;
  ships: number;
  current: boolean;
}
export interface SystemNode {
  id: number;
  name: string;
  py: string;
  items: number;
  ships: number;
  current: boolean;
  stations: StationNode[];
}
export interface RegionNode {
  id: number;
  name: string;
  items: number;
  ships: number;
  current: boolean;
  systems: SystemNode[];
}

export type MapLike = Pick<StarMap, 'regions' | 'systems' | 'stations'>;

const byCurrentThenName = <T extends { current: boolean; name: string; id: number }>(a: T, b: T) =>
  Number(b.current) - Number(a.current) || a.name.localeCompare(b.name, 'zh') || a.id - b.id;

/**
 * 按星域 → 星系 → 空间站分组，件数逐级汇总；含当前所在站的那一支排在最前。
 * 汇总里缺星系或星域编号时按星图补齐；星图里也找不到的放进“未知地点”。
 */
export function buildAssetTree(summary: AssetLocationSummary[], map: MapLike, currentStationId: number | null): RegionNode[] {
  const regions = new Map<number, RegionNode>();
  for (const s of summary) {
    if (s.itemCount + s.shipCount <= 0) continue;
    const st = map.stations[s.stationId];
    const systemId = s.systemId ?? st?.systemId ?? 0;
    const sys = map.systems[systemId];
    const regionId = s.regionId ?? sys?.regionId ?? 0;
    const reg = map.regions[regionId];
    let r = regions.get(regionId);
    if (!r) {
      r = { id: regionId, name: reg?.name ?? '未知地点', items: 0, ships: 0, current: false, systems: [] };
      regions.set(regionId, r);
    }
    let y = r.systems.find((x) => x.id === systemId);
    if (!y) {
      y = { id: systemId, name: sys?.name ?? '未知星系', py: sys?.py ?? '', items: 0, ships: 0, current: false, stations: [] };
      r.systems.push(y);
    }
    const current = s.stationId === currentStationId;
    y.stations.push({ id: s.stationId, name: st?.name ?? `空间站 ${s.stationId}`, items: s.itemCount, ships: s.shipCount, current });
    for (const n of [r, y]) {
      n.items += s.itemCount;
      n.ships += s.shipCount;
      if (current) n.current = true;
    }
  }
  const out = [...regions.values()];
  for (const r of out) {
    for (const y of r.systems) y.stations.sort(byCurrentThenName);
    r.systems.sort(byCurrentThenName);
  }
  return out.sort(byCurrentThenName);
}

/** 按名称（星域、星系、空间站名，或星系拼音首字母）筛选；keepStation 为真的站总是保留（例如物品名命中）。 */
export function filterAssetTree(tree: RegionNode[], q: string, keepStation: (id: number) => boolean = () => false): RegionNode[] {
  const s = q.trim().toLowerCase();
  if (!s) return tree;
  const hit = (name: string) => name.toLowerCase().includes(s);
  const out: RegionNode[] = [];
  for (const r of tree) {
    if (hit(r.name)) {
      out.push(r);
      continue;
    }
    const systems: SystemNode[] = [];
    for (const y of r.systems) {
      if (hit(y.name) || (y.py && y.py.startsWith(s))) systems.push(y);
      else {
        const stations = y.stations.filter((st) => hit(st.name) || keepStation(st.id));
        if (stations.length) systems.push({ ...y, stations });
      }
    }
    if (systems.length) out.push({ ...r, systems });
  }
  return out;
}

/** 地点的显示件数：“N 堆 · M 艘”。 */
export function countText(items: number, ships: number): string {
  const parts: string[] = [];
  if (items) parts.push(`${items} 堆`);
  if (ships) parts.push(`${ships} 艘`);
  return parts.join(' · ') || '空';
}
