import type { Vec3 } from '@xj/shared/math/vec3';
import { delaunayConnected, dist3, distXY, polar, rotateQ } from './geom';
import { TEMPLATE_ROLES, type MapGenParams, type SectorDef, type TemplateRole } from './params';
import { makeZField, samplePointInSector, type TNode } from './skeleton';
import { uniform, type Rng } from './rng';

const ORIGIN: Vec3 = { x: 0, y: 0, z: 0 };
const BEST_CANDIDATES = 12;

/** 点 p 与已放下的模板点（含它们旋转到其他三个象限的副本）及万象港的 XY 间距都 ≥ minSpacing。 */
export function canPlace(p: Vec3, nodes: readonly TNode[], minSpacing: number): boolean {
  if (distXY(p, ORIGIN) < minSpacing) return false;
  // |p − R(n)| = |R⁻¹(p) − n|：只旋转 p，不必逐个旋转已放的点
  const rots = [0, 1, 2, 3].map((q) => rotateQ(p, -q));
  for (let q = 1; q < 4; q++) if (distXY(p, rots[q]) < minSpacing) return false;
  const m2 = minSpacing * minSpacing;
  for (const n of nodes) {
    for (const r of rots) {
      const dx = r.x - n.pos.x;
      const dy = r.y - n.pos.y;
      if (dx * dx + dy * dy < m2) return false;
    }
  }
  return true;
}

export interface Placer {
  /** 给 (x, y) 算 Z（含抖动、夹在 ±zRange） */
  z(x: number, y: number): number;
  /**
   * 在扇区内找一个满足间距的点；找不到返回 null。
   * 给了 own（本星域已放的点）时用“最佳候选”采样：取若干合规候选里离 own 最远的一个，
   * 让点铺得更均匀、贴近各条边界，相邻星域之间更容易找到 4～10 ly 的点对。
   */
  sample(sector: SectorDef, nodes: readonly TNode[], own?: readonly Vec3[]): Vec3 | null;
}

export function makePlacer(params: MapGenParams, rng: Rng): Placer {
  const field = makeZField(params.skeleton, rng);
  const { zRange, minSpacing } = params.universe;
  const jitter = params.skeleton.zField.jitter;
  const z = (x: number, y: number): number =>
    Math.max(-zRange, Math.min(zRange, field(x, y) + uniform(rng, -jitter, jitter)));
  return {
    z,
    sample(sector, nodes, own) {
      const want = own && own.length ? BEST_CANDIDATES : 1;
      let best: Vec3 | null = null;
      let bestD = -1;
      let found = 0;
      for (let i = 0; i < 3000 && found < want; i++) {
        const { x, y } = samplePointInSector(sector, rng);
        const p = { x, y, z: 0 };
        // 留 0.002 ly 余量：坐标写出时保留 3 位小数
        if (!canPlace(p, nodes, minSpacing + 0.002)) continue;
        found++;
        const d = own && own.length ? Math.min(...own.map((o) => distXY(o, p))) : 0;
        if (d > bestD) {
          best = p;
          bestD = d;
        }
      }
      if (best) best.z = z(best.x, best.y);
      return best;
    },
  };
}

/** 二分图最大匹配（Kuhn），用于判断两组点之间能否连出 count 座端点互不相同的星门。 */
function maxMatching(pairs: [number, number][]): number {
  const adj = new Map<number, number[]>();
  for (const [a, b] of pairs) {
    if (!adj.has(a)) adj.set(a, []);
    adj.get(a)!.push(b);
  }
  const matchB = new Map<number, number>();
  const tryA = (a: number, seen: Set<number>): boolean => {
    for (const b of adj.get(a) ?? []) {
      if (seen.has(b)) continue;
      seen.add(b);
      const cur = matchB.get(b);
      if (cur === undefined || tryA(cur, seen)) {
        matchB.set(b, a);
        return true;
      }
    }
    return false;
  };
  let n = 0;
  for (const a of adj.keys()) if (tryA(a, new Set())) n++;
  return n;
}

/**
 * 刚撒完的星域 role 与已撒好的星域之间，4.2 表要求的每条连接是否在几何上可行：
 * 存在 count 对端点互不相同、三维距离在 [lo, hi] 的点对（跨象限的按旋转副本算）。
 * 交叉、度数等其余约束留给连门阶段。
 */
function linksFeasible(params: MapGenParams, nodes: readonly TNode[], role: TemplateRole, lo: number, hi: number): boolean {
  const members = (r: string): TNode[] => nodes.filter((n) => n.role === r);
  for (const rule of params.links) {
    if (rule.a !== role && rule.b !== role) continue;
    const A = members(rule.a);
    const B = members(rule.b);
    if (!A.length || !B.length) continue;
    const pairs: [number, number][] = [];
    for (const a of A) {
      for (const b of B) {
        const L = dist3(a.pos, rotateQ(b.pos, rule.next ? 1 : 0));
        if (L >= lo && L <= hi) pairs.push([a.idx, b.idx]);
      }
    }
    if (maxMatching(pairs) < rule.count) {
      return false;
    }
  }
  return true;
}

/**
 * 撒点（6.1 第 3 步）：外关（idx 0）+ 各星域按骨架顺序采样，全局最小间距 minSpacing（含旋转副本）。
 * 核心星域放满 8 个点，连门时从中挑新手星系（connect.ts）。失败返回 null。
 */
export function sampleTemplate(params: MapGenParams, placer: Placer): TNode[] | null {
  const sk = params.skeleton;
  const lo = params.universe.gateLength[0] + 0.002;
  const hi = params.universe.gateLength[1] - 0.002;
  const o = polar(sk.outpost.at[0], sk.outpost.at[1]);
  const nodes: TNode[] = [{ idx: 0, role: 'outpost', pos: { x: o.x, y: o.y, z: placer.z(o.x, o.y) } }];
  // 逐个星域撒点；某个星域重撒多次仍不行，就退回上一个星域一起重撒（最多回退 60 次）
  const starts: number[] = [];
  let backtracks = 0;
  for (let ri = 0; ri < TEMPLATE_ROLES.length; ) {
    const role = TEMPLATE_ROLES[ri];
    const sector = sk.regions[role];
    const n = sector.n;
    const base = nodes.length;
    // 整个星域重撒，直到只用合规长度的三角剖分边就能连通、且与已撒星域的 4.2 连接在几何上可行
    let ok = false;
    for (let t = 0; t < 60 && !ok; t++) {
      for (let i = 0; i < n; i++) {
        const p = placer.sample(sector, nodes, nodes.slice(base).map((x) => x.pos));
        if (!p) break;
        nodes.push({ idx: nodes.length, role, pos: p });
      }
      const pts = nodes.slice(base).map((x) => x.pos);
      ok = pts.length === n && delaunayConnected(pts, lo, hi) && linksFeasible(params, nodes, role, lo, hi);
      if (!ok) nodes.length = base;
    }
    if (ok) {
      starts[ri] = base;
      ri++;
      continue;
    }
    if (ri === 0 || ++backtracks > 60) return null;
    ri--;
    nodes.length = starts[ri];
  }
  return nodes;
}
