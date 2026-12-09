import type { RoutePreference } from '../military/types';
import type { SecurityBand, StarMap } from '../world/starMap';
import { wanxiangSystems } from '../formulas/strategic';
import { JUMP_BRIDGE_MS, JUMP_TRAVEL_MS, jumpCooldown, systemDistance } from './travel';
import type { CapitalMarchLeg } from './types';

export interface GateBridgeEdge {
  id: number;
  from: number;
  to: number;
}

interface Edge {
  from: number;
  to: number;
  kind: CapitalMarchLeg['kind'];
  duration: number;
  bridgeId?: number;
}

export type MarchLeg = CapitalMarchLeg & { bridgeId?: number };
export interface BeaconWindow { opensAt: number; expiresAt: number }

interface PathNode {
  at: number;
  risk: number;
  path: MarchLeg[];
}

function findPath(from: number, to: number, startAt: number, edges: (systemId: number) => Edge[], danger: (systemId: number) => number): MarchLeg[] | null {
  const paths = new Map<number, PathNode>([[from, { at: startAt, risk: 0, path: [] }]]);
  const pending = new Set([from]);
  const earlier = (a: PathNode, b: PathNode) => a.risk < b.risk || (a.risk === b.risk && a.at < b.at);
  while (pending.size) {
    let here = pending.values().next().value!;
    for (const id of pending) if (earlier(paths.get(id)!, paths.get(here)!)) here = id;
    const best = paths.get(here)!;
    if (here === to) return best.path;
    pending.delete(here);
    for (const e of edges(here)) {
      const at = best.at + e.duration;
      const risk = best.risk + danger(e.to);
      const current = paths.get(e.to);
      if (current && !earlier({ at, risk, path: [] }, current)) continue;
      const leg: MarchLeg = { from: e.from, to: e.to, kind: e.kind, departAt: best.at, arriveAt: at };
      if (e.bridgeId != null) leg.bridgeId = e.bridgeId;
      paths.set(e.to, { at, risk, path: [...best.path, leg] });
      pending.add(e.to);
    }
  }
  return null;
}

export function gateMarch(
  map: StarMap,
  from: number,
  to: number,
  startAt: number,
  hopMs: number,
  preference: RoutePreference,
  bridges: readonly GateBridgeEdge[],
  band: (systemId: number) => SecurityBand,
): MarchLeg[] | null {
  const barred = wanxiangSystems(map);
  return findPath(from, to, startAt, (systemId) => {
    const result: Edge[] = [];
    for (const gateId of map.systems[systemId]?.gateIds ?? []) {
      const to = map.gates[gateId].destSystemId;
      if (!barred.has(to)) result.push({ from: systemId, to, kind: 'gate', duration: hopMs });
    }
    for (const bridge of bridges) {
      if (bridge.from === systemId && !barred.has(bridge.to)) result.push({
        from: bridge.from, to: bridge.to, kind: 'bridge', duration: JUMP_BRIDGE_MS, bridgeId: bridge.id,
      });
    }
    return result;
  }, (systemId) => preference === 'safest' && band(systemId) !== 'high' ? 1 : 0);
}

export function jumpMarch(
  map: StarMap,
  from: number,
  to: number,
  startAt: number,
  rangeLy: number,
  beacons: ReadonlyMap<number, readonly BeaconWindow[]>,
): MarchLeg[] | null {
  if (from === to) return [];
  if (!beacons.has(to)) return null;
  const selected = new Map<number, { at: number; path: MarchLeg[] }>([[from, { at: startAt, path: [] }]]);
  const pending = new Set([from]);
  while (pending.size) {
    let here = pending.values().next().value!;
    for (const id of pending) if (selected.get(id)!.at < selected.get(here)!.at) here = id;
    const best = selected.get(here)!;
    if (here === to) return best.path;
    pending.delete(here);
    for (const [next, windows] of beacons) {
      if (next === here || next === from) continue;
      const ly = systemDistance(map, here, next);
      if (ly > rangeLy || ly <= 0) continue;
      const departAt = windows.reduce((earliest, window) => {
        const at = Math.max(best.at, window.opensAt);
        return at < window.expiresAt ? Math.min(earliest, at) : earliest;
      }, Infinity);
      if (!Number.isFinite(departAt)) continue;
      const arriveAt = departAt + JUMP_TRAVEL_MS;
      const at = next === to ? arriveAt : arriveAt + jumpCooldown(ly);
      const previous = selected.get(next);
      if (previous && previous.at <= at) continue;
      const leg: MarchLeg = { from: here, to: next, kind: 'jump', departAt, arriveAt };
      selected.set(next, { at, path: [...best.path, leg] });
      pending.add(next);
    }
  }
  return null;
}
