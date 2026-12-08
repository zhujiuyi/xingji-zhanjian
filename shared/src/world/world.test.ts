import { describe, expect, it } from 'vitest';
import { loadConfigPack } from '../config/pack';
import { dist, norm, sub } from '../math/vec3';
import { jumps, nextGate, planRoute } from './route';
import { loadStarMap, mapDirToLocal, systemGraph } from './starMap';
import { findSystemByName, layoutFromMap, lifengLayout } from './systemLayout';

const map = loadStarMap();
const pack = loadConfigPack();
const lifeng = findSystemByName(map, '砺锋');
const capital = findSystemByName(map, '玄京');
const hub = findSystemByName(map, '万象港');

/** 广度优先求跳数（对照用） */
function bfs(from: number, to: number): number {
  const g = systemGraph(map);
  const d = new Map([[from, 0]]);
  const q = [from];
  while (q.length) {
    const u = q.shift()!;
    for (const v of g.get(u)!) if (!d.has(v)) {
      d.set(v, d.get(u)! + 1);
      q.push(v);
    }
  }
  return d.get(to) ?? Infinity;
}

describe('system layout', () => {
  it('lifeng layout matches its star map entry', () => {
    const l = lifengLayout();
    const count = (k: string) => l.celestials.filter((c) => c.celestial === k).length;
    expect(count('star')).toBe(1);
    expect(count('planet')).toBe(lifeng.planetIds.length);
    expect(count('station')).toBe(lifeng.stationIds.length);
    expect(count('stargate')).toBe(1); // 新手星系是死胡同（4.2）
    expect(l.skybox).toBe('天空盒_玄穹象限');
    expect(l.anomalies).toHaveLength(1);
    for (const c of l.celestials) expect(dist(c.pos, l.anomalies[0].pos) - c.radius).toBeGreaterThanOrEqual(1.495978707e11 - 1);
  });

  it('gate points toward destination system', () => {
    const l = layoutFromMap(map, pack, capital.id);
    for (const g of l.celestials.filter((c) => c.celestial === 'stargate')) {
      const dest = map.systems[g.gateDest!.systemId];
      const dir = norm(mapDirToLocal(sub(dest.pos, capital.pos)));
      const gd = norm(g.pos);
      expect(gd.x * dir.x + gd.y * dir.y + gd.z * dir.z).toBeGreaterThan(0.7);
    }
  });
});

describe('route', () => {
  it('shortest route equals BFS hops', () => {
    for (const [a, b] of [
      [lifeng.id, hub.id],
      [lifeng.id, capital.id],
      [capital.id, findSystemByName(map, '昭明').id],
    ]) {
      expect(jumps(map, a, b)).toBe(bfs(a, b));
    }
    expect(jumps(map, lifeng.id, capital.id)).toBe(2);
    expect(jumps(map, lifeng.id, hub.id)).toBe(4);
  });

  it('safest route prefers highsec', () => {
    const systems = Object.values(map.systems);
    // 找一对：最短路线经过非高安、但存在只走高安的更长路线
    let found = false;
    for (const a of systems.filter((s) => s.band === 'high').slice(0, 40)) {
      for (const b of systems.filter((s) => s.band === 'high')) {
        const short = planRoute(map, a.id, b.id, { preference: 'shortest' })!;
        if (!short.slice(1, -1).some((id) => map.systems[id].band !== 'high')) continue;
        const safe = planRoute(map, a.id, b.id, { preference: 'safest' })!;
        const lowIn = (r: number[]) => r.slice(1, -1).filter((id) => map.systems[id].band !== 'high').length;
        expect(lowIn(safe)).toBeLessThanOrEqual(lowIn(short));
        found = true;
        break;
      }
      if (found) break;
    }
    expect(found).toBe(true);
  });

  it('avoidLowsec returns null when impossible', () => {
    const deep = Object.values(map.systems).find((s) => s.band === 'null')!;
    expect(planRoute(map, lifeng.id, deep.id, { preference: 'avoidLowsec' })).toBeNull();
    expect(planRoute(map, lifeng.id, capital.id, { preference: 'avoidLowsec' })).not.toBeNull();
  });

  it('waypoints visited in order', () => {
    const wp = findSystemByName(map, '昭明').id;
    const r = planRoute(map, lifeng.id, capital.id, { preference: 'shortest', waypoints: [hub.id, wp] })!;
    expect(r[0]).toBe(lifeng.id);
    expect(r.at(-1)).toBe(capital.id);
    expect(r.indexOf(hub.id)).toBeLessThan(r.indexOf(wp));
  });

  it('avoided systems skipped', () => {
    const base = planRoute(map, lifeng.id, hub.id, { preference: 'shortest' })!;
    const mid = base[2];
    const r = planRoute(map, lifeng.id, hub.id, { preference: 'shortest', avoid: [mid] });
    if (r) expect(r).not.toContain(mid);
  });

  it('nextGate links adjacent systems', () => {
    const r = planRoute(map, lifeng.id, hub.id, { preference: 'shortest' })!;
    const g = nextGate(map, r[0], r[1]);
    expect(map.gates[g.destGateId].systemId).toBe(r[1]);
  });
});
