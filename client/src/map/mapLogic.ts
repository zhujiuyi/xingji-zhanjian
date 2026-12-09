import type { FactionKey } from '@xj/shared/config/types';
import type { SecurityBand, StarKind, StarMap, SystemDef } from '@xj/shared/world/starMap';
import { valueLayerColor, isValueLayer, type ValueLayer } from './dataLayers';

/**
 * 地图的纯逻辑：颜色、归属、跳数统计、星域几何。不依赖 DOM 和渲染器，测试直接用。
 * 颜色取《系统流程补遗》4.2 与 M1 工程决定 20。
 */

export type BandKey = SecurityBand | 'neutralPort';
export type OwnerKey = FactionKey | 'wanxiang' | 'none';
/** territory：封地领主（M5 任务 18，按封地持有方着色） */
export type DataLayer = 'security' | 'sovereignty' | 'assets' | 'territory' | ValueLayer;
export type MapViewMode = 'nav' | 'strategic';

export const BAND_COLORS: Record<BandKey, string> = {
  high: '#30A46C',
  low: '#F5A524',
  null: '#E5484D',
  neutralPort: '#D4A64A',
};
export const BAND_LABEL: Record<BandKey, string> = { high: '高安', low: '低安', null: '无安', neutralPort: '中立港' };

export const OWNER_COLORS: Record<OwnerKey, string> = {
  xuanqiong: '#B23A3A',
  yaoguang: '#6FB7FF',
  oseria: '#8E6CFF',
  nomos: '#DDE3EA',
  wanxiang: '#D4A64A',
  none: '#8B8D98',
};
export const OWNER_LABEL: Record<OwnerKey, string> = {
  xuanqiong: '玄穹帝国',
  yaoguang: '曜光联邦',
  nomos: '诺摩斯共识体',
  oseria: '奥瑟里亚群落',
  wanxiang: '万象商会',
  none: '无主',
};

/** 恒星类型的节点内核颜色（6.2：节点颜色按恒星类型）。 */
export const STAR_COLORS: Record<StarKind, string> = {
  yellowDwarf: '#FFD36B',
  orangeDwarf: '#FFA45C',
  redDwarf: '#FF6B5A',
  whiteDwarf: '#E8F0FF',
  redGiant: '#FF4A3A',
  binary: '#FFE9A8',
  blueGiant: '#7FB2FF',
  neutron: '#B4F0FF',
  blackHole: '#9B6CFF',
};

/** 资产数据层：有资产高亮、没有资产暗。 */
export const ASSET_COLOR = '#3E8ED0';
export const NO_ASSET_COLOR = '#2A313B';

export function isWanxiang(map: Pick<StarMap, 'regions'>, sys: Pick<SystemDef, 'regionId'>): boolean {
  return map.regions[sys.regionId]?.zone === 'wanxiang';
}

/** 星系的安全区分档：万象星域算中立港。 */
export function bandOf(map: Pick<StarMap, 'regions'>, sys: Pick<SystemDef, 'regionId' | 'band'>): BandKey {
  return isWanxiang(map, sys) ? 'neutralPort' : sys.band;
}

/** 星系的领土归属（开服归属；M1 没有玩家势力）。 */
export function ownerOf(map: Pick<StarMap, 'regions'>, sys: Pick<SystemDef, 'regionId' | 'faction'>): OwnerKey {
  if (isWanxiang(map, sys)) return 'wanxiang';
  return sys.faction ?? 'none';
}

export interface BandJumps {
  total: number;
  high: number;
  low: number;
  null: number;
  neutralPort: number;
}

/**
 * 路线面板的跳数统计（6.4：总跳数、经过的各安全区跳数）。
 * systems 是从起点（当前星系）开始的星系序列；每一跳按“跳进去的那个星系”的安全区计。
 */
export function jumpsPerBand(map: Pick<StarMap, 'regions' | 'systems'>, systems: number[]): BandJumps {
  const out: BandJumps = { total: 0, high: 0, low: 0, null: 0, neutralPort: 0 };
  for (let i = 1; i < systems.length; i++) {
    const s = map.systems[systems[i]];
    if (!s) continue;
    out.total++;
    out[bandOf(map, s)]++;
  }
  return out;
}

/** 节点外圈颜色：导航模式按数据层，战略模式按领土归属。 */
export function ringColor(
  map: Pick<StarMap, 'regions'>,
  sys: SystemDef,
  mode: MapViewMode,
  layer: DataLayer,
  assetCount: number,
  /** 数值层（dataLayers.ts）：该星系的数值与全图最大值 */
  value?: { v: number | undefined; max: number },
): string {
  if (mode === 'strategic') return OWNER_COLORS[ownerOf(map, sys)];
  if (isValueLayer(layer)) return valueLayerColor(layer, value?.v, value?.max ?? 0);
  if (layer === 'sovereignty') return OWNER_COLORS[ownerOf(map, sys)];
  if (layer === 'assets') return assetCount > 0 ? ASSET_COLOR : NO_ASSET_COLOR;
  return BAND_COLORS[bandOf(map, sys)];
}

export interface RegionShape {
  id: number;
  /** 中心（ly，X 东 Y 北 Z 上） */
  cx: number;
  cy: number;
  cz: number;
  /** 包住全部星系的半径（ly） */
  radius: number;
  /** 多数星系的安全区、多数星系的归属 */
  band: BandKey;
  owner: OwnerKey;
}

function majority<T extends string>(xs: T[]): T {
  const n = new Map<T, number>();
  for (const x of xs) n.set(x, (n.get(x) ?? 0) + 1);
  let best = xs[0];
  for (const [k, v] of n) if (v > (n.get(best) ?? 0)) best = k;
  return best;
}

export function regionShapes(map: StarMap): RegionShape[] {
  return Object.values(map.regions).map((r) => {
    const ss = r.systemIds.map((id) => map.systems[id]).filter(Boolean);
    const cx = ss.reduce((a, s) => a + s.pos.x, 0) / ss.length;
    const cy = ss.reduce((a, s) => a + s.pos.y, 0) / ss.length;
    const cz = ss.reduce((a, s) => a + s.pos.z, 0) / ss.length;
    const radius = Math.max(4, ...ss.map((s) => Math.hypot(s.pos.x - cx, s.pos.y - cy) + 2));
    return { id: r.id, cx, cy, cz, radius, band: majority(ss.map((s) => bandOf(map, s))), owner: majority(ss.map((s) => ownerOf(map, s))) };
  });
}

/** 离 (x, y) 最近的星域（按中心点）。 */
export function nearestRegion(shapes: RegionShape[], x: number, y: number): RegionShape | null {
  let best: RegionShape | null = null;
  let bd = Infinity;
  for (const r of shapes) {
    const d = Math.hypot(r.cx - x, r.cy - y);
    if (d < bd) {
      bd = d;
      best = r;
    }
  }
  return best;
}

/**
 * 势力边界（6.2 宇宙层）：把万象星域以外的星系按方位角排序，相邻两个星系所属象限不同处画一条射线。
 * 返回射线的方位角（弧度）以及内外半径。
 */
export function factionBorders(map: StarMap): { angles: number[]; inner: number; outer: number } {
  const pts: { a: number; q: string }[] = [];
  let inner = 0;
  let outer = 0;
  for (const s of Object.values(map.systems)) {
    const r = Math.hypot(s.pos.x, s.pos.y);
    const region = map.regions[s.regionId];
    if (region?.zone === 'wanxiang') {
      inner = Math.max(inner, r);
      continue;
    }
    outer = Math.max(outer, r);
    pts.push({ a: Math.atan2(s.pos.y, s.pos.x), q: region?.quadrant ?? 'none' });
  }
  pts.sort((a, b) => a.a - b.a);
  const angles: number[] = [];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    if (a.q === b.q) continue;
    let mid = (a.a + (b.a < a.a ? b.a + Math.PI * 2 : b.a)) / 2;
    if (mid > Math.PI) mid -= Math.PI * 2;
    angles.push(mid);
  }
  return { angles, inner: inner + 3, outer: outer + 4 };
}

/** 资产汇总 → 每个星系的件数（物品件数 + 舰船数）。 */
export function assetCountsBySystem(
  map: Pick<StarMap, 'stations'>,
  rows: { systemId: number | null; stationId: number; itemCount: number; shipCount: number }[],
): Map<number, number> {
  const m = new Map<number, number>();
  for (const r of rows) {
    const sys = r.systemId ?? map.stations[r.stationId]?.systemId;
    if (sys == null) continue;
    m.set(sys, (m.get(sys) ?? 0) + r.itemCount + r.shipCount);
  }
  return m;
}

export type RoutePreference = 'shortest' | 'safest' | 'avoidLowsec';
export const PREFERENCE_LABEL: Record<RoutePreference, string> = { shortest: '最短', safest: '最安全', avoidLowsec: '避开低安及以下' };

/** 目的地（星系或空间站编号）所在的星系。 */
export function destinationSystem(map: Pick<StarMap, 'systems' | 'stations'>, dest: number | null): number | null {
  if (dest == null) return null;
  if (map.systems[dest]) return dest;
  return map.stations[dest]?.systemId ?? null;
}

/** 航点列表里把第 from 项移到第 to 项的位置（路线面板拖动排序）。 */
export function moveItem<T>(list: T[], from: number, to: number): T[] {
  if (from === to || from < 0 || from >= list.length) return list.slice();
  const out = list.slice();
  const [x] = out.splice(from, 1);
  out.splice(Math.max(0, Math.min(out.length, to)), 0, x);
  return out;
}
