import Delaunator from 'delaunator';
import type { Vec3 } from '@xj/shared/math/vec3';

/** 绕原点顺时针旋转 90° × q（q = 象限序号：0 西北、1 东北、2 东南、3 西南），Z 不变。 */
export function rotateQ(p: Vec3, q: number): Vec3 {
  switch (((q % 4) + 4) % 4) {
    case 0:
      return { x: p.x, y: p.y, z: p.z };
    case 1:
      return { x: p.y, y: -p.x, z: p.z };
    case 2:
      return { x: -p.x, y: -p.y, z: p.z };
    default:
      return { x: -p.y, y: p.x, z: p.z };
  }
}

export const distXY = (a: Vec3, b: Vec3): number => Math.hypot(a.x - b.x, a.y - b.y);
export const dist3 = (a: Vec3, b: Vec3): number => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

const orient = (a: Vec3, b: Vec3, c: Vec3): number => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);

/**
 * 两条线段在 XY 投影上是否交叉（不含共享端点的情况；调用方负责排除共端点的线段）。
 * 共线重叠也算交叉。
 */
export function segmentsCross(a: Vec3, b: Vec3, c: Vec3, d: Vec3): boolean {
  const eps = 1e-9;
  const o1 = orient(a, b, c);
  const o2 = orient(a, b, d);
  const o3 = orient(c, d, a);
  const o4 = orient(c, d, b);
  if (((o1 > eps && o2 < -eps) || (o1 < -eps && o2 > eps)) && ((o3 > eps && o4 < -eps) || (o3 < -eps && o4 > eps))) {
    return true;
  }
  const onSeg = (p: Vec3, q: Vec3, r: Vec3): boolean =>
    Math.min(p.x, q.x) - eps <= r.x &&
    r.x <= Math.max(p.x, q.x) + eps &&
    Math.min(p.y, q.y) - eps <= r.y &&
    r.y <= Math.max(p.y, q.y) + eps;
  if (Math.abs(o1) <= eps && onSeg(a, b, c)) return true;
  if (Math.abs(o2) <= eps && onSeg(a, b, d)) return true;
  if (Math.abs(o3) <= eps && onSeg(c, d, a)) return true;
  if (Math.abs(o4) <= eps && onSeg(c, d, b)) return true;
  return false;
}

/** 极坐标（度）→ XY。 */
export function polar(r: number, deg: number): { x: number; y: number } {
  const t = (deg * Math.PI) / 180;
  return { x: r * Math.cos(t), y: r * Math.sin(t) };
}

/** XY 投影上的 Delaunay 三角剖分边（点序号对，i < j，去重）。 */
export function delaunayEdges(pts: readonly Vec3[]): [number, number][] {
  if (pts.length < 2) return [];
  if (pts.length === 2) return [[0, 1]];
  const tri = Delaunator.from(pts.map((p) => [p.x, p.y]));
  const seen = new Set<string>();
  const out: [number, number][] = [];
  for (let t = 0; t < tri.triangles.length; t += 3) {
    for (let k = 0; k < 3; k++) {
      const i = tri.triangles[t + k];
      const j = tri.triangles[t + ((k + 1) % 3)];
      const a = Math.min(i, j);
      const b = Math.max(i, j);
      if (!seen.has(`${a}:${b}`)) {
        seen.add(`${a}:${b}`);
        out.push([a, b]);
      }
    }
  }
  return out;
}

/** 只用长度在 [lo, hi]（三维）的 Delaunay 边能否连通全部点。 */
export function delaunayConnected(pts: readonly Vec3[], lo: number, hi: number): boolean {
  const parent = pts.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  let comps = pts.length;
  for (const [a, b] of delaunayEdges(pts)) {
    const L = dist3(pts[a], pts[b]);
    if (L < lo || L > hi) continue;
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) {
      parent[ra] = rb;
      comps--;
    }
  }
  return comps === 1;
}
