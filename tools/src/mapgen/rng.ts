/** 可复现的随机数（mulberry32）。 */
export type Rng = () => number;

/** 32 位整数散列（把任意整数打散成均匀的种子）。 */
export function hash32(n: number): number {
  let h = Math.floor(n) % 4294967296;
  if (h < 0) h += 4294967296;
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b);
  return (h ^ (h >>> 16)) >>> 0;
}

export function mulberry32(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 由主种子和若干整数派生子随机数（星系内容等），各部分互不影响。 */
export function subRng(...parts: number[]): Rng {
  let h = 0x9e3779b9;
  for (const p of parts) h = hash32(h ^ hash32(p) ^ Math.floor(p / 4294967296));
  return mulberry32(h);
}

export const uniform = (rng: Rng, lo: number, hi: number): number => lo + (hi - lo) * rng();

/** [lo, hi] 内的整数（含两端）。 */
export const randInt = (rng: Rng, lo: number, hi: number): number => lo + Math.floor(rng() * (hi - lo + 1));

export function pick<T>(rng: Rng, arr: readonly T[]): T {
  return arr[Math.floor(rng() * arr.length)];
}

export function shuffle<T>(rng: Rng, arr: readonly T[]): T[] {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** 按权重抽取（权重 ≤ 0 的项不参与）。 */
export function weighted<T>(rng: Rng, items: readonly T[], weight: (t: T) => number): T {
  const total = items.reduce((s, t) => s + Math.max(0, weight(t)), 0);
  let x = rng() * total;
  for (const t of items) {
    const w = Math.max(0, weight(t));
    if (x < w) return t;
    x -= w;
  }
  return items[items.length - 1];
}
