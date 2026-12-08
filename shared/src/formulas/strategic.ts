import type { StarMap } from '../world/starMap';
import { planRoute } from '../world/route';
import type { RoutePreference } from '../military/types';

/** 战略层推进周期（《服务器架构与验收》第 3 章：每 10 秒）。 */
export const STRATEGIC_TICK_MS = 10_000;
/** 每跳基础用时（《宇宙结构与社交设计》4.4：60 秒 × 最慢舰船系数）。 */
export const HOP_BASE_MS = 60_000;

/** 舰级的行军系数（4.4）：护卫、驱逐 1；巡洋、战巡 1.5；战列 2。旗舰级不过星门（走跳跃行军，M3 没有可雇佣的旗舰）。 */
export function hopFactorOf(shipClass: string): number {
  if (shipClass === 'battleship') return 2;
  if (shipClass === 'cruiser' || shipClass === 'battlecruiser' || shipClass === 'industrial' || shipClass === 'mining') return 1.5;
  return 1;
}

/** 一支舰队每跳用时 = 60 秒 × 最慢舰船系数。 */
export function hopMsOf(shipClasses: string[]): number {
  return HOP_BASE_MS * Math.max(1, ...shipClasses.map(hopFactorOf));
}

const wanxiangCache = new WeakMap<StarMap, Set<number>>();
/** 万象星域的全部星系（军队不能过境，《舰队指挥与战略层设计》第 4 章）。 */
export function wanxiangSystems(map: StarMap): Set<number> {
  let s = wanxiangCache.get(map);
  if (!s) {
    s = new Set();
    for (const r of Object.values(map.regions)) if (r.zone === 'wanxiang') for (const id of r.systemIds) s.add(id);
    wanxiangCache.set(map, s);
  }
  return s;
}

/**
 * 战略层路线：绕开万象星域（目标在万象星域时返回 null）。最快 = 跳数最少；最安全 = 先少走非高安。
 * 返回包含起点和终点的星系序列。
 */
export function strategicRoute(map: StarMap, from: number, to: number, pref: RoutePreference = 'fastest'): number[] | null {
  const wx = wanxiangSystems(map);
  if (wx.has(to) && from !== to) return null;
  const avoid = [...wx].filter((id) => id !== from);
  return planRoute(map, from, to, { preference: pref === 'safest' ? 'safest' : 'shortest', avoid });
}

/** 从一个星系出发、绕开万象星域的跳数（BFS）；走不到的星系不在结果里。 */
export function strategicDistances(map: StarMap, from: number): Map<number, number> {
  const wx = wanxiangSystems(map);
  const adj = new Map<number, number[]>();
  for (const g of Object.values(map.gates)) {
    const list = adj.get(g.systemId) ?? [];
    list.push(g.destSystemId);
    adj.set(g.systemId, list);
  }
  const d = new Map<number, number>([[from, 0]]);
  const queue = [from];
  while (queue.length) {
    const cur = queue.shift()!;
    for (const n of adj.get(cur) ?? []) {
      if (d.has(n) || wx.has(n)) continue;
      d.set(n, d.get(cur)! + 1);
      queue.push(n);
    }
  }
  return d;
}

/** 相邻星系（经星门一跳）。 */
export function neighborsOf(map: StarMap, systemId: number): number[] {
  return map.systems[systemId]?.gateIds.map((g) => map.gates[g].destSystemId) ?? [];
}

/**
 * 预计到达时间：hops 跳、每跳 hopMs；arriveAt（协同到达）晚于正常到达时间时，第一跳延后出发，使最后一跳正好在 arriveAt 到达。
 * 返回第一跳的到达时间和最终到达时间。
 */
export function etaOf(now: number, hops: number, hopMs: number, arriveAt?: number): { firstArrive: number; finalArrive: number } {
  if (hops <= 0) return { firstArrive: now, finalArrive: now };
  const normal = now + hops * hopMs;
  const finalArrive = arriveAt != null && arriveAt > normal ? arriveAt : normal;
  return { firstArrive: finalArrive - (hops - 1) * hopMs, finalArrive };
}
