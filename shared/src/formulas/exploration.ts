import type { CircuitCell, PipeShape, SignalEstimate } from '../exploration/types';
import { add, len, norm, scale, sub, type Vec3 } from '../math/vec3';

/** 1 天文单位（m） */
export const AU_M = 149_597_870_700;

/**
 * 单个探针对信号的贡献（百分比，《成长、探索与 PvE 设计》3.2）：c = 25 × (P ÷ H) × (1 ÷ R) × (1 − 0.5 × (d ÷ R)²) × 频段系数；d > R 时为 0。
 * R、d 用天文单位。
 */
export function probeContribution(o: { factor: number; strength: number; hiddenness: number; radiusAu: number; distanceAu: number; bandMult: number }): number {
  if (o.distanceAu > o.radiusAu) return 0;
  return o.factor * (o.strength / o.hiddenness) * (1 / o.radiusAu) * (1 - 0.5 * (o.distanceAu / o.radiusAu) ** 2) * o.bandMult;
}

/** 信号强度：所有覆盖探针的贡献之和，按覆盖探针数封顶（1 / 2 / 3 / ≥4 个 → 25 / 50 / 75 / 100），保留一位小数 */
export function signalStrength(contribs: number[], capsByProbes: number[]): { strength: number; covering: number } {
  const covering = contribs.filter((c) => c > 0).length;
  if (!covering) return { strength: 0, covering: 0 };
  const cap = capsByProbes[Math.min(covering, capsByProbes.length) - 1];
  const s = Math.min(cap, contribs.reduce((a, b) => a + b, 0));
  return { strength: Math.round(s * 10) / 10, covering };
}

/**
 * 显示给玩家的估计（3.2）：误差半径 e = 覆盖探针中最小的 R × (1 − S ÷ 100)；显示位置 = 真实位置 + 半径 e 内的随机偏移。
 * 覆盖 1 个为球、2 个为环、3 个为两个候选点、≥4 个为一个点。坐标用米。
 */
export function signalEstimate(truePos: Vec3, probes: { pos: Vec3; radiusAu: number }[], strength: number, rng: () => number): SignalEstimate {
  const minR = Math.min(...probes.map((p) => p.radiusAu)) * AU_M;
  const e = minR * (1 - strength / 100);
  const jitter = (r: number): Vec3 => {
    const u = rng() * 2 - 1;
    const t = rng() * Math.PI * 2;
    const k = Math.sqrt(1 - u * u) * r * Math.cbrt(rng());
    return { x: Math.cos(t) * k, y: u * r * Math.cbrt(rng()), z: Math.sin(t) * k };
  };
  const shown = add(truePos, jitter(e));
  if (probes.length === 1) return { shape: 'sphere', center: probes[0].pos, radius: probes[0].radiusAu * AU_M };
  if (probes.length === 2) {
    const axis = sub(probes[1].pos, probes[0].pos);
    const mid = scale(add(probes[0].pos, probes[1].pos), 0.5);
    return { shape: 'ring', center: mid, normal: len(axis) > 0 ? norm(axis) : { x: 0, y: 1, z: 0 }, radius: len(sub(shown, mid)), width: e };
  }
  if (probes.length === 3) {
    const fake = add(shown, jitter(minR * 0.5));
    return { shape: 'points', points: rng() < 0.5 ? [shown, fake] : [fake, shown], radius: e };
  }
  return { shape: 'point', center: shown, radius: e };
}

// —— 频谱解码（3.4）——

/** 一次提交的反馈：位置和符文都对的个数、符文对但位置错的个数 */
export function spectrumFeedback(answer: number[], guess: number[]): { exact: number; partial: number } {
  let exact = 0;
  const a: Record<number, number> = {};
  const g: Record<number, number> = {};
  answer.forEach((v, i) => {
    if (guess[i] === v) exact++;
    else {
      a[v] = (a[v] ?? 0) + 1;
      g[guess[i]] = (g[guess[i]] ?? 0) + 1;
    }
  });
  let partial = 0;
  for (const [k, n] of Object.entries(a)) partial += Math.min(n, g[Number(k)] ?? 0);
  return { exact, partial };
}

// —— 回路复原（3.5）——

/** 导管形状在 rot = 0 时连通的方向（0 北、1 东、2 南、3 西） */
const SHAPE_DIRS: Record<PipeShape, number[]> = { empty: [], straight: [0, 2], bend: [0, 1], tee: [0, 1, 2], cross: [0, 1, 2, 3], end: [0] };
const DX = [0, 1, 0, -1];
const DY = [-1, 0, 1, 0];

/** 某格在当前旋转下连通的方向 */
export function cellDirs(c: Pick<CircuitCell, 'shape' | 'rot'>): number[] {
  return SHAPE_DIRS[c.shape].map((d) => (d + c.rot) % 4);
}

/** 从能源格出发、沿双向连通的导管能到的格子；返回每格是否通电和连通的终端数 */
export function circuitPowered(size: number, cells: CircuitCell[]): { powered: boolean[]; connected: number } {
  const powered = cells.map(() => false);
  const start = cells.findIndex((c) => c.source);
  if (start < 0) return { powered, connected: 0 };
  const stack = [start];
  powered[start] = true;
  while (stack.length) {
    const i = stack.pop()!;
    const x = i % size;
    const y = Math.floor(i / size);
    for (const d of cellDirs(cells[i])) {
      const nx = x + DX[d];
      const ny = y + DY[d];
      if (nx < 0 || ny < 0 || nx >= size || ny >= size) continue;
      const j = ny * size + nx;
      if (powered[j] || !cellDirs(cells[j]).includes((d + 2) % 4)) continue;
      powered[j] = true;
      stack.push(j);
    }
  }
  return { powered, connected: cells.filter((c, i) => c.terminal && powered[i]).length };
}

/** 把一个方向集合还原成形状和旋转 */
function shapeOf(dirs: number[]): { shape: PipeShape; rot: number } {
  const set = new Set(dirs);
  for (const shape of ['end', 'straight', 'bend', 'tee', 'cross'] as PipeShape[]) {
    if (SHAPE_DIRS[shape].length !== set.size) continue;
    for (let rot = 0; rot < 4; rot++) if (SHAPE_DIRS[shape].every((d) => set.has((d + rot) % 4))) return { shape, rot };
  }
  return { shape: 'empty', rot: 0 };
}

/** 从 from 顺时针转到和 target 等价（连通方向相同）的最少步数 */
export function rotateSteps(shape: PipeShape, from: number, target: number): number {
  const want = new Set(SHAPE_DIRS[shape].map((d) => (d + target) % 4));
  for (let k = 0; k < 4; k++) {
    const dirs = SHAPE_DIRS[shape].map((d) => (d + from + k) % 4);
    if (dirs.length === want.size && dirs.every((d) => want.has(d))) return k;
  }
  return 0;
}

/**
 * 生成回路（3.5）：随机生成覆盖全盘的生成树，只保留能源格到各终端的路径，按连接定形状；路径外的格子放随机直管 / 弯管干扰；
 * 再随机旋转（锁死格保持正确朝向），返回盘面、正确朝向（路径外的格子为 -1）和最少步数。
 */
export function generateCircuit(o: { size: number; terminals: number; locked: number; damaged: number }, rng: () => number): { cells: CircuitCell[]; solution: number[]; minSteps: number } {
  const n = o.size * o.size;
  const pick = (k: number) => Math.floor(rng() * k);
  // 随机生成树（随机 DFS）
  const parent = new Array<number>(n).fill(-1);
  const seen = new Array<boolean>(n).fill(false);
  const source = pick(n);
  const stack = [source];
  seen[source] = true;
  while (stack.length) {
    const i = stack[stack.length - 1];
    const x = i % o.size;
    const y = Math.floor(i / o.size);
    const next = [0, 1, 2, 3]
      .map((d) => ({ d, j: (y + DY[d]) * o.size + (x + DX[d]), ok: x + DX[d] >= 0 && y + DY[d] >= 0 && x + DX[d] < o.size && y + DY[d] < o.size }))
      .filter((v) => v.ok && !seen[v.j]);
    if (!next.length) {
      stack.pop();
      continue;
    }
    const v = next[pick(next.length)];
    seen[v.j] = true;
    parent[v.j] = i;
    stack.push(v.j);
  }
  // 终端：随机挑 K 个非能源格；保留它们到能源格的路径
  const others = [...Array(n).keys()].filter((i) => i !== source);
  const terminals: number[] = [];
  while (terminals.length < Math.min(o.terminals, others.length)) {
    const j = others.splice(pick(others.length), 1)[0];
    terminals.push(j);
  }
  const dirs: Set<number>[] = Array.from({ length: n }, () => new Set<number>());
  const onTree = new Set<number>([source]);
  const dirTo = (a: number, b: number) => {
    const ax = a % o.size;
    const ay = Math.floor(a / o.size);
    const bx = b % o.size;
    const by = Math.floor(b / o.size);
    return bx > ax ? 1 : bx < ax ? 3 : by > ay ? 2 : 0;
  };
  for (const t of terminals) {
    let c = t;
    while (c !== source) {
      const p = parent[c];
      onTree.add(c);
      dirs[c].add(dirTo(c, p));
      dirs[p].add(dirTo(p, c));
      c = p;
    }
  }
  const cells: CircuitCell[] = [];
  const solution: number[] = [];
  for (let i = 0; i < n; i++) {
    const s = onTree.has(i) ? shapeOf([...dirs[i]]) : { shape: (rng() < 0.5 ? 'straight' : 'bend') as PipeShape, rot: pick(4) };
    cells.push({ shape: s.shape, rot: s.rot, locked: false, damaged: false, source: i === source || undefined, terminal: terminals.includes(i) || undefined, powered: false });
    // 路径外的干扰格不需要转，正确朝向记 -1
    solution.push(onTree.has(i) ? s.rot : -1);
  }
  // 锁死格、损坏格从路径上的格子里挑（能源格、终端除外）
  const pathCells = [...onTree].filter((i) => i !== source && !terminals.includes(i) && cells[i].shape !== 'cross');
  for (let k = 0; k < o.locked && pathCells.length; k++) cells[pathCells.splice(pick(pathCells.length), 1)[0]].locked = true;
  for (let k = 0; k < o.damaged && pathCells.length; k++) cells[pathCells.splice(pick(pathCells.length), 1)[0]].damaged = true;
  // 打乱：锁死格保持正确朝向
  let minSteps = 0;
  for (let i = 0; i < n; i++) {
    if (cells[i].locked) continue;
    cells[i].rot = pick(4);
    if (onTree.has(i)) minSteps += rotateSteps(cells[i].shape, cells[i].rot, solution[i]);
  }
  // 打乱后碰巧已经全通：再转一个路径格
  if (minSteps === 0) {
    const j = [...onTree].find((i) => !cells[i].locked && cells[i].shape !== 'cross');
    if (j != null) {
      cells[j].rot = (cells[j].rot + 1) % 4;
      minSteps = rotateSteps(cells[j].shape, cells[j].rot, solution[j]);
    }
  }
  const p = circuitPowered(o.size, cells);
  cells.forEach((c, i) => (c.powered = p.powered[i]));
  return { cells, solution, minSteps: Math.max(1, minSteps) };
}
