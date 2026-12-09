/** 地图叠加层的平面几何（纯函数，测试直接用）。 */

export interface Seg {
  ax: number;
  ay: number;
  bx: number;
  by: number;
}

/**
 * 线段去掉落在圆内的部分（星系内部视图：路线不穿过内部图面）。返回 0～2 段。
 */
export function clipOutsideCircle(s: Seg, cx: number, cy: number, r: number): Seg[] {
  if (r <= 0) return [s];
  const dx = s.bx - s.ax;
  const dy = s.by - s.ay;
  const fx = s.ax - cx;
  const fy = s.ay - cy;
  const a = dx * dx + dy * dy;
  const c = fx * fx + fy * fy - r * r;
  if (a === 0) return c > 0 ? [s] : [];
  const b = 2 * (fx * dx + fy * dy);
  const disc = b * b - 4 * a * c;
  if (disc <= 0) return [s];
  const q = Math.sqrt(disc);
  const t1 = Math.max(0, (-b - q) / (2 * a));
  const t2 = Math.min(1, (-b + q) / (2 * a));
  if (t1 >= t2) return [s];
  const at = (t: number) => ({ x: s.ax + dx * t, y: s.ay + dy * t });
  const out: Seg[] = [];
  if (t1 > 0) {
    const p = at(t1);
    out.push({ ax: s.ax, ay: s.ay, bx: p.x, by: p.y });
  }
  if (t2 < 1) {
    const p = at(t2);
    out.push({ ax: p.x, ay: p.y, bx: s.bx, by: s.by });
  }
  return out;
}

/** 星系内部图面在屏幕上的圆：中心 = 该星系的投影点，半径 = 最远可见天体的距离 + 边距。 */
export function interiorDisc(cx: number, cy: number, objs: { sx: number; sy: number; visible: boolean }[], margin = 24): number {
  let r = 0;
  for (const o of objs) if (o.visible) r = Math.max(r, Math.hypot(o.sx - cx, o.sy - cy));
  return r > 0 ? r + margin : 0;
}
