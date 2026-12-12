import { Document } from '@gltf-transform/core';
import type { Vec3 } from '../modelMath';

export type V = Vec3;
export type Finish = number | 'coat' | 'band' | 'flux' | 'lamp' | 'glass' | 'mineral';
export const TAU = Math.PI * 2;
export const dark = 0x252f3d,
  steel = 0x586978,
  edge = 0x98a6ad,
  ink = 0x101725;
export const add = (a: V, b: V): V => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a: V, b: V): V => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const mul = (p: V, s: number): V => [p[0] * s, p[1] * s, p[2] * s];
const cross = (a: V, b: V): V => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (v: V) => mul(v, 1 / (Math.hypot(...v) || 1));
const dot = (a: V, b: V) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const rgb = (c: number) =>
  [c >> 16, (c >> 8) & 255, c & 255].map((x) => (x <= 10 ? x / 3294.6 : Math.pow((x / 255 + 0.055) / 1.055, 2.4))) as V;
const finishes = {
  alloy: [0xffffff, 0.64, 0.39],
  coat: [0x758191, 0.58, 0.365],
  band: [0xc3562a, 0.54, 0.28],
  glass: [0x112a43, 0.55, 0.155],
  mineral: [0x786e63, 0.05, 0.92],
  flux: [0x51ceff, 0.1, 0.24],
  lamp: [0xffdb9b, 0.08, 0.28],
} as const;
type Slot = keyof typeof finishes;
interface Part {
  pos: number[];
  normals: number[];
  colors: number[];
  indices: number[];
  uv?: number[];
}
export type Section = [z: number, x: number, y: number, halfWidth: number, halfHeight: number];
export const origin: V = [0, 0, 0];
const Y: V = [0, 1, 0],
  X: V = [1, 0, 0],
  Z: V = [0, 0, 1];
const at = (a: V, b: V, t: number) => add(a, mul(sub(b, a), t));

/** Coordinates in design units (a typical ship is 100 long). Starboard +X, bow +Z.
 * Each finish becomes just one draw call, including all the windows and running lights. */
export class Yard {
  private parts = new Map<Slot, Part>();
  private frame: [V, V, V, V] = [origin, X, Y, Z];
  engines: V[] = [];
  constructor(public organic = false) {}
  private point = ([x, y, z]: V): V => {
    const [o, a, b, c] = this.frame;
    return [0, 1, 2].map((i) => o[i] + x * a[i] + y * b[i] + z * c[i]) as V;
  };
  nozzle(p: V) {
    this.engines.push(this.point(p));
  }
  private space(o: V, x: V, y: V, z: V, draw: () => void) {
    const prev = this.frame;
    const axis = (p: V) => sub(this.point(p), prev[0]);
    this.frame = [this.point(o), axis(x), axis(y), axis(z)];
    draw();
    this.frame = prev;
  }
  turn(o: V, axis: 'x' | 'y' | 'z', angle: number, draw: () => void) {
    const a = Math.cos(angle),
      b = Math.sin(angle);
    if (axis === 'y') this.space(o, [a, 0, -b], Y, [b, 0, a], draw);
    if (axis === 'z') this.space(o, [a, b, 0], [-b, a, 0], Z, draw);
    if (axis === 'x') this.space(o, X, [0, a, b], [0, -b, a], draw);
  }
  radial(n: number, draw: (i: number) => void, phase = 0, axis: 'y' | 'z' = 'y') {
    for (let i = 0; i < n; i++) this.turn(origin, axis, phase + (TAU * i) / n, () => draw(i));
  }
  private partFor(finish: Finish) {
    const slot: Slot = typeof finish === 'number' ? 'alloy' : finish;
    let part = this.parts.get(slot);
    if (!part) this.parts.set(slot, (part = { pos: [], normals: [], colors: [], indices: [] }));
    return part;
  }
  /** Periodic section grid. Share a single normal across each station and the
   * angle wrap, including the boundaries of inlaid paint and luminous accents. */
  smooth(rows: V[][], finish: Finish, close = true, relief?: number[][]) {
    const part = this.partFor(finish),
      ring = rows.map((row) => row.map(this.point));
    const last = ring.length - 1,
      n = ring[0].length;
    const color = typeof finish === 'number' ? rgb(finish) : [1, 1, 1];
    const off = part.pos.length / 3;
    // Ore materials are applied by the client. Split the seam only for UVs,
    // computing the normal from wrapped neighbours on both sides.
    const textured = finish === 'mineral';
    const stride = textured ? n + 1 : n;
    if (textured) part.uv ??= [];
    for (let j = 0; j <= last; j++)
      for (let k = 0; k < stride; k++) {
        const i = k % n;
        const a = ring[j],
          next = (i + 1) % n;
        const u = sub(a[next], a[(i + n - 1) % n]);
        const v = sub(ring[Math.min(last, j + 1)][i], ring[Math.max(0, j - 1)][i]);
        const norm = unit(cross(u, v));
        part.pos.push(...a[i]);
        part.normals.push(...norm);
        const light = finish === 'flux' || finish === 'lamp' ? 1 : (0.87 + 0.13 * norm[1]) * (relief?.[j][i] ?? 1);
        part.colors.push(...color.map((c) => Math.round(c * light * 255)));
        if (textured) part.uv!.push(k / n, 1 - j / last);
        if (j < last && k < n) {
          const l = off + j * stride + i,
            r = off + j * stride + (textured ? i + 1 : next);
          part.indices.push(l, r, l + stride, r, r + stride, l + stride);
        }
      }
    if (close) {
      this.face([...rows[0]].reverse(), finish);
      this.face(rows[last], finish);
    }
  }
  private face(points: V[], finish: Finish, shade = 1) {
    const part = this.partFor(finish);
    const p = points.map(this.point);
    const n = unit(cross(sub(p[1], p[0]), sub(p[p.length - 1], p[0])));
    if (!dot(n, n)) return;
    const color = typeof finish === 'number' ? rgb(finish) : [1, 1, 1];
    const offset = part.pos.length / 3;
    // Subtle underside occlusion baked into vertex colour survives instancing and LOD.
    const k = shade * (0.86 + 0.14 * n[1]);
    const c = color.map((f) => Math.max(0, Math.min(255, Math.round(f * k * 255))));
    for (const q of p) {
      part.pos.push(...q);
      part.normals.push(...n);
      part.colors.push(...c);
      if (part.uv) part.uv.push(0.5, q[2] > 0 ? 0 : 1);
    }
    for (let i = 2; i < p.length; i++) part.indices.push(offset, offset + i - 1, offset + i);
  }
  private join(a: V[], b: V[], m: Finish, shade: number) {
    for (let i = 0; i < a.length; i++) {
      const j = (i + 1) % a.length;
      this.face([a[i], a[j], b[j], b[i]], m, shade);
    }
  }
  /** Loft arbitrary offset armour cross sections. End caps have opposing winding. */
  loft(path: Section[], m: Finish, bevel = 0.36, shade = 1, facets = 0) {
    const rings = path.map(([z, x, y, w, h]) => {
      if (facets)
        return Array.from(
          { length: facets },
          (_, i): V => [x + w * Math.cos((TAU * i) / facets), y + h * Math.sin((TAU * i) / facets), z],
        );
      const k = 1 - bevel;
      const poly = bevel
        ? [
            [k, 1],
            [-k, 1],
            [-1, k],
            [-1, -k],
            [-k, -1],
            [k, -1],
            [1, -k],
            [1, k],
          ]
        : [
            [1, 1],
            [-1, 1],
            [-1, -1],
            [1, -1],
          ];
      return poly.map(([u, v]): V => [x + w * u, y + h * v, z]);
    });
    this.face([...rings[0]].reverse(), m, shade);
    for (let i = 1; i < rings.length; i++) this.join(rings[i - 1], rings[i], m, shade);
    this.face(rings[rings.length - 1], m, shade);
  }
  box([x, y, z]: V, [w, h, d]: V, m: Finish, b = 0, shade = 1) {
    this.loft(
      [
        [z - d / 2, x, y, w / 2, h / 2],
        [z + d / 2, x, y, w / 2, h / 2],
      ],
      m,
      b,
      shade,
    );
  }
  beam(a: V, b: V, w: number, h: number, m: Finish, bevel = 0) {
    const z = unit(sub(b, a)),
      x = unit(cross(Math.abs(z[1]) > 0.97 ? Z : Y, z));
    this.space(at(a, b, 0.5), x, cross(z, x), z, () => this.box(origin, [w, h, Math.hypot(...sub(b, a))], m, bevel));
  }
  /** Solid revolved profile, along +Z. */
  lathe([x, y, z]: V, profile: [number, number][], m: Finish, sides = 16) {
    this.loft(
      profile.map(([d, r]) => [d + z, x, y, r, r]),
      m,
      0,
      1,
      sides,
    );
  }
  /** Hollow annular segment around Z. Gaps in an arc receive sealed end plates. */
  arc([x, y, z]: V, r: number, w: number, d: number, m: Finish, n = 32, start = 0, sweep = TAU) {
    const ring = (a: number): V[] =>
      [
        [r + w / 2, -d / 2],
        [r - w / 2, -d / 2],
        [r - w / 2, d / 2],
        [r + w / 2, d / 2],
      ].map(([t, l]) => [x + t * Math.cos(a), y + t * Math.sin(a), z + l]);
    let last = ring(start);
    if (sweep < TAU) this.face([...last].reverse(), m);
    for (let i = 1; i <= n; i++) {
      const next = ring(start + (sweep * i) / n);
      this.join(last, next, m, 1);
      last = next;
    }
    if (sweep < TAU) this.face(last, m);
  }
  document() {
    const doc = new Document(),
      buf = doc.createBuffer(),
      mesh = doc.createMesh('Frame');
    const scene = doc.createScene('Shipyard');
    doc.getRoot().setDefaultScene(scene);
    scene.addChild(doc.createNode('Body').setMesh(mesh));
    for (const [slot, p] of this.parts) {
      const [hex, metal, rough] = finishes[slot];
      const light = slot === 'flux' || slot === 'lamp';
      const mat = doc
        .createMaterial(slot)
        .setBaseColorFactor([...rgb(hex), 1])
        .setMetallicFactor(this.organic && !light ? 0.22 : metal)
        .setRoughnessFactor(rough);
      if (light) mat.setEmissiveFactor(rgb(hex));
      const attr = (type: 'VEC3' | 'VEC2' | 'SCALAR', data: Float32Array | Uint8Array | Uint32Array) =>
        doc.createAccessor().setType(type).setArray(data).setBuffer(buf);
      const prim = doc
        .createPrimitive()
        .setMaterial(mat)
        .setIndices(attr('SCALAR', new Uint32Array(p.indices)))
        .setAttribute('POSITION', attr('VEC3', new Float32Array(p.pos)))
        .setAttribute('NORMAL', attr('VEC3', new Float32Array(p.normals)))
        .setAttribute('COLOR_0', attr('VEC3', new Uint8Array(p.colors)).setNormalized(true));
      if (p.uv) prim.setAttribute('TEXCOORD_0', attr('VEC2', new Float32Array(p.uv)));
      mesh.addPrimitive(prim);
    }
    return doc;
  }
}
