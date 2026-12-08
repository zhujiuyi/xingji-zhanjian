import type { Vec3 } from '@xj/shared/math/vec3';
import type { ChokeKind } from '@xj/shared/world/starMap';
import { delaunayEdges, dist3, rotateQ, segmentsCross } from './geom';
import type { MapGenParams, TemplateRole } from './params';
import { shuffle, type Rng } from './rng';
import type { TNode } from './skeleton';

/**
 * 模板象限里的一条星门连线。next = true 表示 b 在顺时针下一象限（跨象限的门）。
 * 四个象限按模板旋转复制，所以每条模板边在全图对应 4 条星门连线。
 */
export interface TEdge {
  a: number;
  b: number;
  next: boolean;
  choke: ChokeKind;
}

export interface Topology {
  nodes: TNode[];
  edges: TEdge[];
  capital: number;
  newbie: number;
  /** 各星域的首府（模板序号） */
  regionCapital: Record<TemplateRole, number>;
}

/** 全图里的一个端点：象限 q 的模板点 idx；万象港 = HUB。 */
const HUB = -1;
const key = (q: number, idx: number): number => (idx === HUB ? HUB : ((q % 4) + 4) % 4 * 1000 + idx);

interface Seg {
  ka: number;
  kb: number;
  p: Vec3;
  q: Vec3;
}

export class TopologyError extends Error {}

/** 连门（6.1 第 4～6 步）。失败抛 TopologyError。 */
export function connectTemplate(params: MapGenParams, nodes: TNode[], rng: Rng): Topology {
  const U = params.universe;
  // 留 0.002 ly 余量：坐标写出时保留 3 位小数
  const lenMin = U.gateLength[0] + 0.002;
  const lenMax = U.gateLength[1] - 0.002;
  const edges: TEdge[] = [];
  const segs: Seg[] = [];
  const pairs = new Set<string>();
  const deg = new Map<number, number>();
  const chokeOf = new Map<number, Set<ChokeKind>>();
  const byRole = (role: TemplateRole | 'outpost'): number[] => nodes.filter((n) => n.role === role).map((n) => n.idx);
  const posOf = (q: number, idx: number): Vec3 => (idx === HUB ? { x: 0, y: 0, z: 0 } : rotateQ(nodes[idx].pos, q));
  const degOf = (idx: number): number => deg.get(idx) ?? 0;

  // 万象港 ↔ 四个外关
  for (let q = 0; q < 4; q++) segs.push({ ka: HUB, kb: key(q, 0), p: posOf(q, HUB), q: posOf(q, 0) });
  deg.set(0, 1);

  const rotations = (e: TEdge): Seg[] => {
    const out: Seg[] = [];
    for (let r = 0; r < 4; r++) {
      const qb = r + (e.next ? 1 : 0);
      out.push({ ka: key(r, e.a), kb: key(qb, e.b), p: posOf(r, e.a), q: posOf(qb, e.b) });
    }
    return out;
  };
  const pairKey = (s: Seg): string => (s.ka < s.kb ? `${s.ka}:${s.kb}` : `${s.kb}:${s.ka}`);
  const length = (e: TEdge): number => dist3(posOf(0, e.a), posOf(e.next ? 1 : 0, e.b));
  const crosses = (cand: Seg[]): boolean => {
    for (let i = 0; i < cand.length; i++) {
      const c = cand[i];
      for (const s of segs) {
        if (s.ka === c.ka || s.ka === c.kb || s.kb === c.ka || s.kb === c.kb) continue;
        if (segmentsCross(c.p, c.q, s.p, s.q)) return true;
      }
      for (let j = i + 1; j < cand.length; j++) {
        const s = cand[j];
        if (s.ka === c.ka || s.ka === c.kb || s.kb === c.ka || s.kb === c.kb) continue;
        if (segmentsCross(c.p, c.q, s.p, s.q)) return true;
      }
    }
    return false;
  };
  /** 全图（含旋转副本和万象港）里从模板点 from 出发到模板象限各点的跳数；extra = 假设再加上的连线。 */
  const hopsFromTemplate = (from: number, extra: readonly Seg[] = []): Map<number, number> => {
    const adj = new Map<number, number[]>();
    const link = (x: number, y: number): void => {
      if (!adj.has(x)) adj.set(x, []);
      if (!adj.has(y)) adj.set(y, []);
      adj.get(x)!.push(y);
      adj.get(y)!.push(x);
    };
    for (const sg of segs) link(sg.ka, sg.kb);
    for (const sg of extra) link(sg.ka, sg.kb);
    const src = key(0, from);
    const d = new Map([[src, 0]]);
    const queue = [src];
    for (let i = 0; i < queue.length; i++) {
      for (const v of adj.get(queue[i]) ?? []) {
        if (!d.has(v)) {
          d.set(v, d.get(queue[i])! + 1);
          queue.push(v);
        }
      }
    }
    const out = new Map<number, number>();
    for (const n of nodes) out.set(n.idx, d.get(key(0, n.idx)) ?? Infinity);
    return out;
  };
  /** 跳数下限（4.4）：from → to 至少 min 跳；新加的门不能打破。 */
  const floors: { from: number; to: number; min: number }[] = [];
  const keepsFloors = (rs: readonly Seg[]): boolean => {
    const cache = new Map<number, Map<number, number>>();
    for (const f of floors) {
      if (!cache.has(f.from)) cache.set(f.from, hopsFromTemplate(f.from, rs));
      if (cache.get(f.from)!.get(f.to)! < f.min) return false;
    }
    return true;
  };
  /** 能否加这条边：不重复、长度合规、不交叉、不打破跳数下限。度数和咽喉限制由调用方检查。 */
  const usable = (e: TEdge): boolean => {
    if (e.a === e.b && !e.next) return false;
    const rs = rotations(e);
    if (rs.some((s) => pairs.has(pairKey(s)))) return false;
    const L = length(e);
    if (L < lenMin || L > lenMax) return false;
    return !crosses(rs) && keepsFloors(rs);
  };
  const add = (e: TEdge): void => {
    edges.push(e);
    for (const s of rotations(e)) {
      segs.push(s);
      pairs.add(pairKey(s));
    }
    deg.set(e.a, degOf(e.a) + 1);
    deg.set(e.b, degOf(e.b) + 1);
    if (e.choke !== 'none') {
      for (const i of [e.a, e.b]) {
        if (!chokeOf.has(i)) chokeOf.set(i, new Set());
        chokeOf.get(i)!.add(e.choke);
      }
    }
  };
  const chokeOk = (idx: number, choke: ChokeKind): boolean => {
    if (choke === 'none') return true;
    const s = chokeOf.get(idx);
    return !s || [...s].every((c) => c === choke);
  };

  /** 星域内连门：Delaunay → 最小生成树 → 按长度补边到目标边数。 */
  const connectInside = (idxs: number[], target: number): void => {
    const cand = new Map<string, TEdge>();
    for (const [i, j] of delaunayEdges(idxs.map((k) => nodes[k].pos))) {
      const a = Math.min(idxs[i], idxs[j]);
      const b = Math.max(idxs[i], idxs[j]);
      cand.set(`${a}:${b}`, { a, b, next: false, choke: 'none' });
    }
    const list = [...cand.values()].filter((e) => {
      const L = length(e);
      return L >= lenMin && L <= lenMax;
    });
    list.sort((x, y) => length(x) - length(y));
    // Kruskal
    const parent = new Map(idxs.map((i) => [i, i]));
    const find = (i: number): number => {
      while (parent.get(i) !== i) i = parent.get(i)!;
      return i;
    };
    let count = 0;
    const used = new Set<TEdge>();
    for (const e of list) {
      const ra = find(e.a);
      const rb = find(e.b);
      if (ra === rb) continue;
      if (degOf(e.a) >= U.intraMaxGates || degOf(e.b) >= U.intraMaxGates) continue;
      if (!usable(e)) continue;
      parent.set(ra, rb);
      add(e);
      used.add(e);
      count++;
    }
    if (count !== idxs.length - 1) throw new TopologyError(`星域 ${nodes[idxs[0]].role} 内无法连通`);
    for (const e of list) {
      if (count >= target) break;
      if (used.has(e)) continue;
      if (degOf(e.a) >= U.intraMaxGates || degOf(e.b) >= U.intraMaxGates) continue;
      if (!usable(e)) continue;
      add(e);
      count++;
    }
  };

  const avgHops = (idxs: number[]): Map<number, number> => {
    const set = new Set(idxs);
    const adj = new Map<number, number[]>(idxs.map((i) => [i, []]));
    for (const e of edges) {
      if (!e.next && set.has(e.a) && set.has(e.b)) {
        adj.get(e.a)!.push(e.b);
        adj.get(e.b)!.push(e.a);
      }
    }
    const out = new Map<number, number>();
    for (const s of idxs) {
      const d = new Map([[s, 0]]);
      const queue = [s];
      while (queue.length) {
        const u = queue.shift()!;
        for (const v of adj.get(u)!) {
          if (!d.has(v)) {
            d.set(v, d.get(u)! + 1);
            queue.push(v);
          }
        }
      }
      let sum = 0;
      for (const v of d.values()) sum += v;
      out.set(s, d.size === idxs.length ? sum / (idxs.length - 1) : Infinity);
    }
    return out;
  };
  // ① 核心星域：从 8 个点里挑新手星系，先对其余 7 个连门；
  // ② 首都 = 离外关 4～10 ly 的星系中平均跳数最小者（相同取星门多的、再取离外关近的），通商门从首都连外关；
  // ③ 新手星系只连到首都邻居中离它最近的一个（4.2：死胡同、离首都 2 跳）。
  //    哪个点做新手星系按随机顺序逐个试，失败就回滚换下一个。
  const intraEdgeTarget = (n: number): number => Math.round((U.intraAvgGates / 2) * n);
  const coreAll = byRole('core');
  const outpostPos = posOf(0, 0);
  let capital = -1;
  let newbie = -1;
  let why = '';
  for (const cand of shuffle(rng, coreAll)) {
    const snap = {
      edges: edges.length,
      segs: segs.length,
      pairs: new Set(pairs),
      deg: new Map(deg),
      choke: new Map([...chokeOf].map(([k, v]) => [k, new Set(v)])),
    };
    try {
      const core = coreAll.filter((i) => i !== cand);
      connectInside(core, intraEdgeTarget(coreAll.length) - 1);
      const hops = avgHops(core);
      const capCands = core
        .filter((i) => {
          const L = dist3(nodes[i].pos, outpostPos);
          return L >= lenMin && L <= lenMax;
        })
        .sort(
          (x, y) =>
            hops.get(x)! - hops.get(y)! ||
            degOf(y) - degOf(x) ||
            dist3(nodes[x].pos, outpostPos) - dist3(nodes[y].pos, outpostPos),
        );
      capital = -1;
      for (const c of capCands) {
        const e: TEdge = { a: c, b: 0, next: false, choke: 'trade' };
        if (degOf(c) < U.maxGates && usable(e)) {
          add(e);
          capital = c;
          break;
        }
      }
      if (capital < 0) throw new TopologyError('找不到能连通商门的首都');
      const near = edges
        .filter((e) => !e.next && e.choke === 'none' && (e.a === capital || e.b === capital))
        .map((e) => (e.a === capital ? e.b : e.a))
        .sort((x, y) => dist3(nodes[x].pos, nodes[cand].pos) - dist3(nodes[y].pos, nodes[cand].pos))[0];
      const e: TEdge = { a: Math.min(near, cand), b: Math.max(near, cand), next: false, choke: 'newbie' };
      if (near === undefined || degOf(near) >= U.intraMaxGates || !chokeOk(near, 'newbie') || !usable(e)) {
        throw new TopologyError('新手星系连不到首都的邻居');
      }
      add(e);
      newbie = cand;
      nodes[cand].newbie = true;
      break;
    } catch (err) {
      if (!(err instanceof TopologyError)) throw err;
      why = err.message;
      edges.length = snap.edges;
      segs.length = snap.segs;
      pairs.clear();
      for (const k of snap.pairs) pairs.add(k);
      deg.clear();
      for (const [k, v] of snap.deg) deg.set(k, v);
      chokeOf.clear();
      for (const [k, v] of snap.choke) chokeOf.set(k, v);
    }
  }
  if (newbie < 0) throw new TopologyError(`核心星域：${why}`);

  // 其余星域内连门
  for (const role of Object.keys(params.skeleton.regions) as TemplateRole[]) {
    if (role !== 'core') connectInside(byRole(role), intraEdgeTarget(byRole(role).length));
  }

  // ④ 星域间连门（4.2 逐条）：候选默认取最短；数量为 2 时第二对两端都不与第一对重复。
  //    为满足 4.4 的路径跳数（首都 → 邻国最近边境星系 6～8、新手星系 → 最近无主星系 8～10）：
  //    - 先连国境门，取两端都尽量靠外（离原点远）的点对，门落在邻境封地远离核心的一端；
  //    - 核心 ↔ 邻境封地的门不从首都连出（否则经万象港绕到邻国首都再出境只要 4 + 1 跳）；
  //    - 边疆门的封地一端离新手星系要有 [下限 − 1, 上限 − 1] 跳；
  //    - 连好的国境门、边疆门记成“跳数下限”，之后每加一条门（含补门）都不能把这些跳数缩短到下限以下。
  const prefMax = (idx: number): number => {
    const r = nodes[idx].role;
    if (idx === capital) return params.content.capital.gates[1];
    if (r === 'core') return params.content.core.gates[1];
    if (r === 'nearA' || r === 'nearB' || r === 'deepA' || r === 'deepB') return params.content.wild.gates[1];
    return params.content.fief.gates[1];
  };
  const borderLo = params.travel.capitalToForeignBorder[0];
  const [wildLo, wildHi] = params.travel.newbieToWild;
  const FIEF = new Set<string>(['heartland', 'cwBorder', 'ccwBorder', 'frontier']);
  const radius = (i: number): number => Math.hypot(nodes[i].pos.x, nodes[i].pos.y);
  for (const rule of [...params.links.filter((r) => r.choke === 'border'), ...params.links.filter((r) => r.choke !== 'border')]) {
    if (rule.b === 'outpost') continue; // 通商门已在 ② 连好
    const toBorderFief = rule.a === 'core' && (rule.b === 'cwBorder' || rule.b === 'ccwBorder');
    const A = byRole(rule.a).filter((i) => i !== newbie && !(toBorderFief && i === capital));
    const B = byRole(rule.b).filter((i) => i !== newbie);
    const usedA = new Set<number>();
    const usedB = new Set<number>();
    for (let k = 0; k < rule.count; k++) {
      const h = rule.choke === 'frontier' ? hopsFromTemplate(newbie) : null;
      const hopsOk = (i: number): boolean =>
        !h || !FIEF.has(nodes[i].role) || (h.get(i)! >= wildLo - 1 && h.get(i)! <= wildHi - 1);
      // 排序键：国境门取 −min(两端半径)（越靠外越好），其余取长度
      const score = (e: TEdge): number => (rule.choke === 'border' ? -Math.min(radius(e.a), radius(e.b)) : length(e));
      let best = null as TEdge | null;
      {
        let bestScore = Infinity;
        for (const a of A) {
          if (usedA.has(a) || !chokeOk(a, rule.choke) || !hopsOk(a)) continue;
          for (const b of B) {
            if (usedB.has(b) || !chokeOk(b, rule.choke) || !hopsOk(b)) continue;
            // 2.2 的星门数上限（首都 4、核心 / 封地 4、无主区 4），比 4.2 的硬上限 5 更严
            if (degOf(a) >= prefMax(a) || degOf(b) >= prefMax(b)) continue;
            const e: TEdge = { a, b, next: rule.next, choke: rule.choke };
            const sc = score(e);
            if (sc >= bestScore || !usable(e)) continue;
            best = e;
            bestScore = sc;
          }
        }
      }
      if (!best) throw new TopologyError(`连不上 ${rule.a} ↔ ${rule.next ? 'next.' : ''}${rule.b}`);
      add(best);
      usedA.add(best.a);
      usedB.add(best.b);
      if (rule.choke === 'border') {
        floors.push({ from: capital, to: best.a, min: borderLo - 1 }, { from: capital, to: best.b, min: borderLo - 1 });
      } else if (rule.choke === 'frontier') {
        for (const i of [best.a, best.b]) if (FIEF.has(nodes[i].role)) floors.push({ from: newbie, to: i, min: wildLo - 1 });
      }
    }
  }

  // ⑤ 补门：2.2 要求至少 2 座星门的星系（核心、封地）只有 1 座时，在本星域内补一条最短的合规边
  for (const n of nodes) {
    if (n.idx === newbie || n.role === 'outpost') continue;
    const wild = n.role === 'nearA' || n.role === 'nearB' || n.role === 'deepA' || n.role === 'deepB';
    const min = wild ? params.content.wild.gates[0] : n.role === 'core' ? params.content.core.gates[0] : params.content.fief.gates[0];
    while (degOf(n.idx) < min) {
      const cands = byRole(n.role)
        .filter((j) => j !== n.idx && j !== newbie && degOf(j) < prefMax(j))
        .map((j): TEdge => ({ a: Math.min(n.idx, j), b: Math.max(n.idx, j), next: false, choke: 'none' }))
        .filter(usable)
        .sort((x, y) => length(x) - length(y));
      if (!cands.length) throw new TopologyError('补门失败');
      add(cands[0]);
    }
  }

  // ⑥ 星域首府（2.3）：星域内平均跳数最小，相同取星门数多的；核心星域固定为首都
  const regionCapital = {} as Record<TemplateRole, number>;
  for (const role of Object.keys(params.skeleton.regions) as TemplateRole[]) {
    if (role === 'core') {
      regionCapital.core = capital;
      continue;
    }
    const idxs = byRole(role);
    const h = avgHops(idxs);
    regionCapital[role] = idxs.slice().sort((x, y) => h.get(x)! - h.get(y)! || degOf(y) - degOf(x) || x - y)[0];
  }

  return { nodes, edges, capital, newbie, regionCapital };
}
