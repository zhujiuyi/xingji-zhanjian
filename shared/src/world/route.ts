import type { GateDef, SecurityBand, StarMap } from './starMap';

/**
 * 路线规划（《操作与界面设计》6.4；M1 计划任务 3）。
 * 最短 = 跳数最少；最安全 = 先少走非高安星系、再少跳数；避开低安 = 除起点终点外只走高安，走不通返回 null。
 */
export interface RouteOptions {
  preference: 'shortest' | 'safest' | 'avoidLowsec';
  /** 不经过的星系（起点终点除外） */
  avoid?: number[];
  /** 按顺序经过的航点星系 */
  waypoints?: number[];
  /**
   * 星系当前的安全档位（M6：按控制者算的安全等级，见 formulas/control 的 securityBandOf(securityForController(...))）。
   * 不给时用星图静态 band（开服归属）。
   */
  bandOf?: (systemId: number) => SecurityBand;
}

const adjCache = new WeakMap<StarMap, Map<number, number[]>>();
function adjacency(map: StarMap): Map<number, number[]> {
  let g = adjCache.get(map);
  if (!g) {
    g = new Map();
    for (const s of Object.values(map.systems)) g.set(s.id, []);
    for (const gate of Object.values(map.gates)) g.get(gate.systemId)!.push(gate.destSystemId);
    adjCache.set(map, g);
  }
  return g;
}

/** 单段规划：Dijkstra（边权按目标星系安全档位）。 */
function leg(map: StarMap, from: number, to: number, opts: RouteOptions, avoid: Set<number>): number[] | null {
  if (from === to) return [from];
  const g = adjacency(map);
  const cost = (sysId: number): number => {
    if (sysId === to) return 1;
    const band = opts.bandOf ? opts.bandOf(sysId) : map.systems[sysId].band;
    if (opts.preference === 'shortest') return 1;
    if (opts.preference === 'safest') return band === 'high' ? 1 : 1_000;
    return band === 'high' ? 1 : Infinity; // avoidLowsec
  };
  const distTo = new Map<number, number>([[from, 0]]);
  const prev = new Map<number, number>();
  const done = new Set<number>();
  // 星系不到 300 个，用简单的线性取最小即可
  const open = new Set<number>([from]);
  while (open.size) {
    let u = -1;
    let best = Infinity;
    for (const x of open) {
      const d = distTo.get(x)!;
      if (d < best || (d === best && x < u)) {
        best = d;
        u = x;
      }
    }
    open.delete(u);
    if (u === to) break;
    done.add(u);
    for (const v of g.get(u) ?? []) {
      if (done.has(v) || (avoid.has(v) && v !== to)) continue;
      const c = cost(v);
      if (!Number.isFinite(c)) continue;
      const nd = best + c;
      if (nd < (distTo.get(v) ?? Infinity)) {
        distTo.set(v, nd);
        prev.set(v, u);
        open.add(v);
      }
    }
  }
  if (!distTo.has(to)) return null;
  const path = [to];
  while (path[0] !== from) path.unshift(prev.get(path[0])!);
  return path;
}

/** 规划路线（含起点和终点）；不可达返回 null。 */
export function planRoute(map: StarMap, from: number, to: number, opts: RouteOptions): number[] | null {
  const stops = [from, ...(opts.waypoints ?? []), to];
  const avoid = new Set(opts.avoid ?? []);
  for (const s of stops) avoid.delete(s);
  const out: number[] = [from];
  for (let i = 0; i < stops.length - 1; i++) {
    const p = leg(map, stops[i], stops[i + 1], opts, avoid);
    if (!p) return null;
    out.push(...p.slice(1));
  }
  return out;
}

/** 从 fromSystem 跳往相邻 toSystem 的星门。 */
export function nextGate(map: StarMap, fromSystem: number, toSystem: number): GateDef {
  const g = map.systems[fromSystem].gateIds.map((id) => map.gates[id]).find((x) => x.destSystemId === toSystem);
  if (!g) throw new Error(`${fromSystem} 与 ${toSystem} 不相邻`);
  return g;
}

/** 两个星系之间的最少跳数（不可达为 Infinity）。 */
export function jumps(map: StarMap, a: number, b: number): number {
  const r = planRoute(map, a, b, { preference: 'shortest' });
  return r ? r.length - 1 : Infinity;
}
