import type { Vec3 } from '@xj/shared/math/vec3';
import { polar } from './geom';
import type { SectorDef, Skeleton, TemplateRole } from './params';
import { uniform, type Rng } from './rng';

/** 模板象限里的一个星系（外关也算，idx = 0）。坐标 ly。 */
export interface TNode {
  idx: number;
  role: TemplateRole | 'outpost';
  pos: Vec3;
  /** 核心星域的第 8 个点 = 新手星系 */
  newbie?: boolean;
}

/** 在环形扇区内按面积均匀取一点（XY）。 */
export function samplePointInSector(s: SectorDef, rng: Rng): { x: number; y: number } {
  const r = Math.sqrt(uniform(rng, s.r[0] ** 2, s.r[1] ** 2));
  return polar(r, uniform(rng, s.a[0], s.a[1]));
}

/**
 * Z 坐标场（6.1 第 10 步）：低频起伏，保证相邻星系 Z 值接近，星门长度才能落在 4～10 ly。
 * 角度方向以 90° 为周期，模板象限两条边界上的 Z 值相同，跨象限的星门也不会被 Z 拉长。
 * 返回值未加抖动、未夹取。
 */
export function makeZField(sk: Skeleton, rng: Rng): (x: number, y: number) => number {
  const { amplitude, wavelength, rampRadius } = sk.zField;
  const waves = [0, 1, 1].map((m) => ({
    m,
    lambda: uniform(rng, wavelength[0], wavelength[1]),
    phase: uniform(rng, 0, Math.PI * 2),
    w: uniform(rng, 0.5, 1),
  }));
  const wsum = waves.reduce((s, w) => s + w.w, 0);
  return (x, y) => {
    const r = Math.hypot(x, y);
    let deg = (Math.atan2(y, x) * 180) / Math.PI;
    if (deg < 0) deg += 360;
    const t = (((deg - 90) % 90) + 90) % 90 / 90;
    let n = 0;
    for (const w of waves) n += w.w * Math.cos((2 * Math.PI * r) / w.lambda + 2 * Math.PI * w.m * t + w.phase);
    return amplitude * Math.min(1, r / rampRadius) * (n / wsum);
  };
}
