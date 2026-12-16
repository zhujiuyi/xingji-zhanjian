import type { Document } from '@gltf-transform/core';
import type { Livery } from '@xj/shared/assetManifest';
import sharp from 'sharp';
import type { V } from './mesh';

// Orthographic thumbnails at build time. The Docker build doesn't need a browser,
// a GPU, Blender or a second set of hand-maintained previews.
const N = 768;
const dot = (a: V, b: V) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const right: V = [0.6, 0, -0.8],
  up: V = [-0.384, 0.87727, -0.288],
  view: V = [0.70182, 0.48, 0.52636];
type PixelVertex = { x: number; y: number; z: number; light: number; highlight: number; color: V };
type Projected = { vertices: PixelVertex[]; indices: ArrayLike<number>; slot: string; base: V };

export function project(doc: Document) {
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  const parts: Projected[] = [];
  for (const p of doc.getRoot().listMeshes()[0].listPrimitives()) {
    const pos = p.getAttribute('POSITION')!,
      norm = p.getAttribute('NORMAL')!,
      colors = p.getAttribute('COLOR_0')!;
    const mat = p.getMaterial()!,
      slot = mat.getName();
    const vertices: PixelVertex[] = [];
    for (let i = 0; i < pos.getCount(); i++) {
      const a = pos.getElement(i, [0, 0, 0] as V),
        n = norm.getElement(i, [0, 0, 0] as V);
      const x = dot(a, right),
        y = -dot(a, up),
        z = dot(a, view);
      x0 = Math.min(x, x0);
      y0 = Math.min(y, y0);
      x1 = Math.max(x, x1);
      y1 = Math.max(y, y1);
      const key = Math.max(0, dot(n, [0.47, 0.81, 0.35]));
      const rim = (1 - Math.max(0, dot(n, view))) ** 3;
      const spec = Math.max(0, dot(n, [0.54, 0.792, 0.283])) ** 32;
      const highlight = 0.47 * spec + rim * 0.42;
      const light = 0.27 + 0.92 * key;
      const color = colors.getElement(i, []).map((c) => Math.sqrt(c)) as V;
      vertices.push({ x, y, z, light, highlight, color });
    }
    parts.push({
      vertices,
      slot,
      indices: p.getIndices()!.getArray()!,
      base: mat
        .getBaseColorFactor()
        .slice(0, 3)
        .map((v) => Math.sqrt(v) * 255) as V,
    });
  }
  const k = (N * 0.93) / Math.max(x1 - x0, y1 - y0);
  for (const { vertices } of parts)
    for (const p of vertices) {
      p.x = (p.x - (x0 + x1) / 2) * k + N / 2;
      p.y = (p.y - (y0 + y1) / 2) * k + N / 2;
    }
  return async (paint: Livery) => {
    const depth = new Float32Array(N * N).fill(-Infinity);
    const rgba = Buffer.alloc(N * N * 4);
    for (const { vertices: v, slot, indices, base } of parts) {
      const hex = paint[slot as keyof Livery];
      const dye = hex == null ? base : [hex >> 16, (hex >> 8) & 255, hex & 255];
      const light = slot === 'flux' || slot === 'lamp';
      const lit = v.map((p) =>
        p.color.map((c, j) =>
          Math.min(
            255,
            light ? dye[j] * 1.22 + 35 : dye[j] * c * p.light + p.highlight * (j === 2 ? 255 : j === 1 ? 211 : 170),
          ),
        ),
      );
      for (let i = 0; i < indices.length; i += 3) {
        const u = indices[i],
          q = indices[i + 1],
          t = indices[i + 2];
        const a = v[u],
          b = v[q],
          c = v[t];
        const abx = b.x - a.x,
          aby = b.y - a.y,
          acx = c.x - a.x,
          acy = c.y - a.y;
        const det = abx * acy - aby * acx;
        if (det >= -1e-6) continue;
        const xmin = Math.ceil(Math.min(a.x, b.x, c.x)),
          xmax = Math.floor(Math.max(a.x, b.x, c.x));
        const ymin = Math.ceil(Math.min(a.y, b.y, c.y)),
          ymax = Math.floor(Math.max(a.y, b.y, c.y));
        for (let y = ymin; y <= ymax; y++)
          for (let x = xmin; x <= xmax; x++) {
            const l = ((x - a.x) * acy - (y - a.y) * acx) / det;
            const r = ((y - a.y) * abx - (x - a.x) * aby) / det;
            if (l < 0 || r < 0 || r + l > 1) continue;
            const s = 1 - r - l,
              z = s * a.z + l * b.z + r * c.z,
              idx = y * N + x;
            if (z <= depth[idx]) continue;
            depth[idx] = z;
            for (let j = 0; j < 3; j++) rgba[idx * 4 + j] = Math.round(s * lit[u][j] + l * lit[q][j] + r * lit[t][j]);
            rgba[idx * 4 + 3] = 255;
          }
      }
    }
    return sharp(rgba, { raw: { width: N, height: N, channels: 4 } })
      .resize(160, 160)
      .webp({ quality: 84 })
      .toBuffer();
  };
}
