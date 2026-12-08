import { FACTIONS, type FactionKey } from '@xj/shared/config/types';
import type { ChokeKind, GateDef, StarMap, SystemDef } from '@xj/shared/world/starMap';
import { planetResourceValue } from './content';
import { dist3, distXY, segmentsCross } from './geom';
import { hasForbidden } from './naming';
import { TEMPLATE_ROLES, type ContentKind, type MapGenParams } from './params';

/** 从 src 出发的跳数（BFS）。 */
export function hopsFrom(adj: Map<number, number[]>, src: number): Map<number, number> {
  const d = new Map([[src, 0]]);
  const queue = [src];
  for (let i = 0; i < queue.length; i++) {
    const u = queue[i];
    for (const v of adj.get(u) ?? []) {
      if (!d.has(v)) {
        d.set(v, d.get(u)! + 1);
        queue.push(v);
      }
    }
  }
  return d;
}

function adjacency(map: StarMap, filter?: (g: GateDef) => boolean): Map<number, number[]> {
  const adj = new Map<number, number[]>();
  for (const s of Object.values(map.systems)) adj.set(s.id, []);
  for (const g of Object.values(map.gates)) if (!filter || filter(g)) adj.get(g.systemId)?.push(g.destSystemId);
  return adj;
}

/** 星图直径（任意两星系最短跳数的最大值）；不连通返回 Infinity。 */
export function mapDiameter(map: StarMap): number {
  const adj = adjacency(map);
  let max = 0;
  const n = adj.size;
  for (const s of adj.keys()) {
    const d = hopsFrom(adj, s);
    if (d.size < n) return Infinity;
    for (const v of d.values()) max = Math.max(max, v);
  }
  return max;
}

/** 每条星门连线只取一次（编号小的一端）。 */
export function gateEdges(map: StarMap): GateDef[] {
  return Object.values(map.gates).filter((g) => g.id < g.destGateId);
}

/**
 * 6.3 校验清单 + 补充项（M1 计划任务 2）。返回未通过项的说明，空数组 = 通过。
 */
export function validateStarMap(map: StarMap, params: MapGenParams): string[] {
  const errs: string[] = [];
  const U = params.universe;
  const systems = Object.values(map.systems);
  const regions = Object.values(map.regions);
  const zoneOf = (s: SystemDef): string => map.regions[s.regionId]?.zone ?? '?';
  const label = (id: number): string => `${map.systems[id]?.name ?? '?'}(${id})`;

  // ---------- 数量（1.2） ----------
  if (regions.length !== U.regions) errs.push(`星域数 ${regions.length}，应为 ${U.regions}`);
  if (systems.length !== U.systems) errs.push(`星系数 ${systems.length}，应为 ${U.systems}`);
  const hubRegion = regions.find((r) => r.zone === 'wanxiang');
  if (!hubRegion) {
    errs.push('缺少万象星域');
    return errs;
  }
  if (hubRegion.systemIds.length !== 5) errs.push(`万象星域星系数 ${hubRegion.systemIds.length}，应为 5`);
  const hub = hubRegion.capitalSystemId;
  for (const f of FACTIONS) {
    for (const role of TEMPLATE_ROLES) {
      const rs = regions.filter((r) => r.quadrant === f && r.role === role);
      const n = params.skeleton.regions[role].n;
      if (rs.length !== 1) errs.push(`${f} 象限 ${role} 星域有 ${rs.length} 个，应为 1`);
      else if (rs[0].systemIds.length !== n) errs.push(`${rs[0].name} 有 ${rs[0].systemIds.length} 个星系，应为 ${n}`);
    }
  }
  for (const r of regions) {
    for (const id of r.systemIds) if (map.systems[id]?.regionId !== r.id) errs.push(`星域 ${r.name} 的成员 ${id} 不属于它`);
  }

  // ---------- 星门一致性 ----------
  const pairSet = new Set<string>();
  for (const g of Object.values(map.gates)) {
    const back = map.gates[g.destGateId];
    if (!back || back.destGateId !== g.id || back.systemId !== g.destSystemId || back.destSystemId !== g.systemId) {
      errs.push(`星门 ${g.id} 的对端不一致`);
      continue;
    }
    if (back.choke !== g.choke) errs.push(`星门 ${g.id} 两端咽喉类型不同`);
    if (g.systemId === g.destSystemId) errs.push(`星门 ${g.id} 连向自身`);
    if (!map.systems[g.systemId]?.gateIds.includes(g.id)) errs.push(`星门 ${g.id} 不在所在星系的列表里`);
    const k = `${g.systemId}>${g.destSystemId}`;
    if (pairSet.has(k)) errs.push(`${label(g.systemId)} 与 ${label(g.destSystemId)} 之间有重复星门`);
    pairSet.add(k);
  }

  const adj = adjacency(map);
  // ---------- 连通 ----------
  const all = hopsFrom(adj, systems[0].id);
  if (all.size !== systems.length) errs.push(`星图不连通：从 ${label(systems[0].id)} 只能到达 ${all.size} 个星系`);
  for (const r of regions) {
    if (r.zone === 'wanxiang') continue;
    const inside = new Set(r.systemIds);
    const radj = adjacency(map, (g) => inside.has(g.systemId) && inside.has(g.destSystemId));
    const d = hopsFrom(radj, r.systemIds[0]);
    if (r.systemIds.some((id) => !d.has(id))) errs.push(`星域 ${r.name} 内部不连通`);
  }

  // ---------- 数量对等（6.2、6.3） ----------
  const stat = (f: FactionKey): string => {
    const ss = systems.filter((s) => s.faction === f);
    const byType: Record<string, number> = {};
    let belts = 0;
    let stations = 0;
    let gates = 0;
    for (const s of ss) {
      for (const p of s.planetIds) byType[map.planets[p].type] = (byType[map.planets[p].type] ?? 0) + 1;
      belts += s.beltIds.length;
      stations += s.stationIds.length;
      gates += s.gateIds.length;
    }
    const rs = new Set(ss.map((s) => s.regionId)).size;
    const types = Object.keys(byType)
      .sort()
      .map((t) => `${t}=${byType[t]}`)
      .join(',');
    return `星域 ${rs} 星系 ${ss.length} 星球[${types}] 小行星带 ${belts} 空间站 ${stations} 星门 ${gates}`;
  };
  const stats = FACTIONS.map(stat);
  for (let i = 1; i < 4; i++) {
    if (stats[i] !== stats[0]) errs.push(`势力数量不对等：${FACTIONS[0]} ${stats[0]}；${FACTIONS[i]} ${stats[i]}`);
  }

  // ---------- 新手星系与路径（4.2、4.4、6.3） ----------
  const T = params.travel;
  const fromHub = hopsFrom(adj, hub);
  const wildHops: number[] = [];
  const isWild = (s: SystemDef): boolean => zoneOf(s) === 'nearWild' || zoneOf(s) === 'deepWild';
  const isBorderFief = (s: SystemDef): boolean => {
    const role = map.regions[s.regionId]?.role;
    return role === 'cwBorder' || role === 'ccwBorder';
  };
  for (const f of FACTIONS) {
    const nb = systems.filter((s) => s.faction === f && s.isNewbie);
    const cap = systems.filter((s) => s.faction === f && s.isCapital);
    if (nb.length !== 1 || cap.length !== 1) {
      errs.push(`${f} 的新手星系 / 首都数量不是 1`);
      continue;
    }
    const n = nb[0];
    if (n.gateIds.length !== 1) errs.push(`新手星系 ${n.name} 有 ${n.gateIds.length} 座星门，应为 1`);
    if (fromHub.get(n.id) !== T.newbieToHub) errs.push(`新手星系 ${n.name} 到万象港 ${fromHub.get(n.id)} 跳，应为 ${T.newbieToHub}`);
    const d = hopsFrom(adj, n.id);
    if (d.get(cap[0].id) !== T.newbieToCapital) {
      errs.push(`新手星系 ${n.name} 到首都 ${d.get(cap[0].id)} 跳，应为 ${T.newbieToCapital}`);
    }
    let best = Infinity;
    for (const s of systems) if (isWild(s) && d.has(s.id)) best = Math.min(best, d.get(s.id)!);
    wildHops.push(best);
    if (best < T.newbieToWild[0] || best > T.newbieToWild[1]) {
      errs.push(`新手星系 ${n.name} 到最近无主星系 ${best} 跳，4.4 要求 ${T.newbieToWild[0]}～${T.newbieToWild[1]}`);
    }
    // 首都 → 顺邻、逆邻最近的边境星系（对方邻境封地里的星系）
    const dc = hopsFrom(adj, cap[0].id);
    const i = FACTIONS.indexOf(f);
    for (const g of [FACTIONS[(i + 1) % 4], FACTIONS[(i + 3) % 4]]) {
      let near = Infinity;
      for (const s of systems) if (s.faction === g && isBorderFief(s) && dc.has(s.id)) near = Math.min(near, dc.get(s.id)!);
      const [lo, hi] = T.capitalToForeignBorder;
      if (near < lo || near > hi) errs.push(`首都 ${cap[0].name} 到 ${g} 最近的边境星系 ${near} 跳，4.4 要求 ${lo}～${hi}`);
    }
  }
  if (new Set(wildHops).size > 1) errs.push(`新手星系到本势力最近无主星系的跳数不相等：${wildHops.join(' / ')}`);

  // ---------- 咽喉门（4.3） ----------
  const edges = gateEdges(map);
  const chokeCount: Record<string, number> = {};
  const chokeEnds = new Map<number, Set<ChokeKind>>();
  for (const g of edges) {
    if (g.choke === 'none') continue;
    chokeCount[g.choke] = (chokeCount[g.choke] ?? 0) + 1;
    for (const s of [g.systemId, g.destSystemId]) {
      if (!chokeEnds.has(s)) chokeEnds.set(s, new Set());
      chokeEnds.get(s)!.add(g.choke);
    }
  }
  for (const [k, n] of Object.entries(params.choke)) {
    if ((chokeCount[k] ?? 0) !== n) errs.push(`咽喉门 ${k} 有 ${chokeCount[k] ?? 0} 座，应为 ${n}`);
  }
  for (const k of Object.keys(chokeCount)) if (!(k in params.choke)) errs.push(`未知咽喉类型 ${k}`);
  for (const [s, kinds] of chokeEnds) {
    if (kinds.size > 1) errs.push(`${label(s)} 同时是多类咽喉门的端点：${[...kinds].join('、')}`);
  }

  // ---------- 星门上限（4.2）与各类星系的星门数区间（2.2） ----------
  const kindOf = (s: SystemDef): ContentKind => {
    const z = zoneOf(s);
    if (z === 'wanxiang') return s.id === hub ? 'hub' : 'outpost';
    if (s.isNewbie) return 'newbie';
    if (s.isCapital) return 'capital';
    if (z === 'core') return 'core';
    if (z === 'fief') return 'fief';
    return 'wild';
  };
  for (const s of systems) {
    const n = s.gateIds.length;
    if (n > U.maxGates) errs.push(`${label(s.id)} 有 ${n} 座星门，超过 ${U.maxGates}`);
    const [lo, hi] = params.content[kindOf(s)].gates;
    if (n < lo || n > hi) errs.push(`${label(s.id)} 有 ${n} 座星门，2.2 要求 ${lo}～${hi}`);
  }

  // ---------- 门长（4.1）与不交叉（4.2） ----------
  const pos = (id: number) => map.systems[id].pos;
  for (const g of edges) {
    const L = dist3(pos(g.systemId), pos(g.destSystemId));
    if (L < U.gateLength[0] - 1e-6 || L > U.gateLength[1] + 1e-6) {
      errs.push(`${label(g.systemId)} ↔ ${label(g.destSystemId)} 门长 ${L.toFixed(2)} ly，超出 ${U.gateLength[0]}～${U.gateLength[1]}`);
    }
  }
  for (let i = 0; i < edges.length; i++) {
    const a = edges[i];
    for (let j = i + 1; j < edges.length; j++) {
      const b = edges[j];
      if (a.systemId === b.systemId || a.systemId === b.destSystemId || a.destSystemId === b.systemId || a.destSystemId === b.destSystemId) continue;
      if (segmentsCross(pos(a.systemId), pos(a.destSystemId), pos(b.systemId), pos(b.destSystemId))) {
        errs.push(`星门连线交叉：${label(a.systemId)}–${label(a.destSystemId)} 与 ${label(b.systemId)}–${label(b.destSystemId)}`);
      }
    }
  }

  // ---------- 地图直径 ----------
  const diameter = mapDiameter(map);
  if (diameter < U.diameter[0] || diameter > U.diameter[1]) errs.push(`地图直径 ${diameter} 跳，应在 ${U.diameter[0]}～${U.diameter[1]}`);

  // ---------- 对角隔离 ----------
  for (const g of edges) {
    const fa = map.systems[g.systemId].faction;
    const fb = map.systems[g.destSystemId].faction;
    if (fa && fb && Math.abs(FACTIONS.indexOf(fa) - FACTIONS.indexOf(fb)) === 2) {
      errs.push(`对角势力直连：${label(g.systemId)} ↔ ${label(g.destSystemId)}`);
    }
  }

  // ---------- 无主区资源（6.2） ----------
  const wildValue = FACTIONS.map((f) => {
    let v = 0;
    for (const s of systems) {
      const r = map.regions[s.regionId];
      if (r.quadrant === f && (r.zone === 'nearWild' || r.zone === 'deepWild')) {
        for (const p of s.planetIds) v += planetResourceValue(params, map.planets[p].type);
      }
    }
    return v;
  });
  const mean = wildValue.reduce((a, b) => a + b, 0) / 4;
  for (let i = 0; i < 4; i++) {
    const dev = (wildValue[i] - mean) / mean;
    if (Math.abs(dev) > U.wildResourceTolerance + 1e-9) {
      errs.push(`无主区扇区 ${FACTIONS[i]} 资源总值 ${wildValue[i]}，偏离平均 ${mean.toFixed(1)} 达 ${(dev * 100).toFixed(1)}%`);
    }
  }

  // ---------- 星球总数（1.1） ----------
  const planetTotal = Object.keys(map.planets).length;
  if (planetTotal < U.planetTotal[0] || planetTotal > U.planetTotal[1]) {
    errs.push(`星球总数 ${planetTotal}，应在 ${U.planetTotal[0]}～${U.planetTotal[1]}`);
  }

  // ---------- 名称（6.5） ----------
  const names: string[] = [
    ...regions.map((r) => r.name),
    ...systems.map((s) => s.name),
    ...Object.values(map.planets).flatMap((p) => [p.name, ...p.moons.map((m) => m.name)]),
    ...Object.values(map.stations).map((s) => s.name),
    ...Object.values(map.belts).map((b) => b.name),
  ];
  const seen = new Set<string>();
  for (const n of names) {
    if (!n) errs.push('有空名称');
    else if (seen.has(n)) errs.push(`名称重复：${n}`);
    seen.add(n);
    if (hasForbidden(n, params.names.forbidden)) errs.push(`名称含禁用字：${n}`);
  }

  // ---------- 坐标（1.1、6.1） ----------
  const hubPos = map.systems[hub]?.pos;
  if (!hubPos || hubPos.x !== 0 || hubPos.y !== 0 || hubPos.z !== 0) errs.push('万象港不在原点');
  for (const s of systems) if (Math.abs(s.pos.z) > U.zRange + 1e-9) errs.push(`${label(s.id)} 的 Z 坐标超出 ±${U.zRange}`);
  for (let i = 0; i < systems.length; i++) {
    for (let j = i + 1; j < systems.length; j++) {
      if (distXY(systems[i].pos, systems[j].pos) < U.minSpacing - 1e-6) {
        errs.push(`星系间距小于 ${U.minSpacing} ly：${label(systems[i].id)}、${label(systems[j].id)}`);
      }
    }
  }
  return errs;
}
