import { Yard, TAU, type Finish, type V, type Section } from './mesh';

// [longitudinal position, centre X, centre Y, half beam, half height,
// extra span at the outer chine, vertical sweep of that chine].
export type Profile = [...Section, span?: number, lift?: number];
type Row = [number, number, number, number, number, number, number];

/** Shape-preserving cubic Hermite interpolation. Limiting the slope on either
 * side of an extremum prevents a closed nose or a needle tip from folding back. */
function stations(nodes: Profile[], steps: number) {
  const pts = nodes.map((a) => [...a.slice(0, 5), a[5] ?? 0, a[6] ?? 0] as Row);
  const slopes = pts.map((p, i) =>
    p.map((v, k) => {
      const a = pts[Math.max(0, i - 1)],
        b = pts[Math.min(pts.length - 1, i + 1)];
      const l = (v - a[k]) / (p[0] - a[0]),
        r = (b[k] - v) / (b[0] - p[0]);
      return !i ? r : i === pts.length - 1 ? l : l * r > 0 ? (2 * l * r) / (l + r) : 0;
    }),
  );
  const path: Row[] = [];
  for (let j = 1; j < pts.length; j++) {
    const p = pts[j - 1],
      q = pts[j],
      d = q[0] - p[0];
    for (let i = 0; i < steps; i++) {
      const t = i / steps,
        u = 1 - t;
      path.push(
        p.map((a, k) => a + (3 - 2 * t) * t * t * (q[k] - a) + d * t * u * (u * slopes[j - 1][k] - t * slopes[j][k])) as Row,
      );
    }
  }
  path.push(pts[pts.length - 1]);
  return path;
}
const rounded = (v: number, p: number) => Math.sign(v) * Math.pow(Math.abs(v), p);

export interface Inlay {
  side: number;
  angle: number;
  endAngle?: number;
  from: number;
  to: number;
  width: number;
  color: Finish;
  rise?: number;
}

/** Smooth continuous pressure hull and its swept wings, built together.
 * Inlays follow the very same section samples as the surface below them. */
export function shell(g: Yard, profile: Profile[], m: Finish, n = 24, steps = 4, power = 0.84, trim: Inlay[] = []) {
  const path = stations(profile, steps);
  function pt([z, x, y, w, h, span, lift]: Row, a: number, expand = 0): V {
    const u = rounded(Math.cos(a), power),
      v = rounded(Math.sin(a), power);
    const lobe = Math.pow(Math.abs(u), 6);
    return [x + u * (w + expand + span * lobe), y + v * (h + expand) + lift * lobe, z];
  }
  g.smooth(
    path.map((s) => Array.from({ length: n }, (_, i) => pt(s, (TAU * i) / n))),
    m,
  );
  for (const line of trim) {
    const parts = path.filter((s) => s[0] >= line.from - 0.001 && s[0] <= line.to + 0.001);
    if (parts.length < 2) continue;
    const ribbon = parts.map((s, i) => {
      const f = i / (parts.length - 1),
        a = line.angle + ((line.endAngle ?? line.angle) - line.angle) * f;
      const width = line.width * (0.1 + 0.9 * Math.sin(Math.PI * f) ** 0.62);
      const rad = line.rise ?? 0.09;
      return Array.from({ length: 8 }, (_, j) => {
        const b = (TAU * j) / 8;
        const q = a + Math.sin(b) * width;
        return pt(s, line.side === 1 ? q : Math.PI - q, (0.46 + Math.cos(b) * 0.78 * line.side) * rad);
      });
    });
    g.smooth(ribbon, line.color);
  }
}

export function torus(
  g: Yard,
  [x, y, z]: V,
  r: number,
  width: number,
  height: number,
  m: Finish,
  n = 56,
  k = 8,
  start = 0,
  sweep = TAU,
) {
  const path = Array.from({ length: n + 1 }, (_, i) => {
    const a = start + (i * sweep) / n;
    return Array.from({ length: k }, (_, j): V => {
      const b = (-j * TAU) / k,
        d = r + width * Math.cos(b);
      return [x + d * Math.cos(a), y + d * Math.sin(a), z + height * Math.sin(b)];
    });
  });
  g.smooth(path, m, sweep !== TAU);
}
