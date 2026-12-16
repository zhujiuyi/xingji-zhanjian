import { describe, expect, it } from 'vitest';
import { loadStarMap } from '@xj/shared/world/starMap';
import { applyGroupKey, boxSelect, groupKey, pickMarker, sameTypeOnScreen, toggle, type SquadMarker } from './selection';
import { advanceWaypointQueues, clearWaypointQueue, getWaypointQueue, setWaypointQueue } from './waypoints';
import { exploredProgress, isSystemExplored } from '../map/explorationFog';
import { minimapToOffset, worldToMinimap } from '../ui/command/TacticalMinimap';

const markers: SquadMarker[] = [
  { id: 1, x: 100, y: 100, own: true, shipType: 'axe' },
  { id: 2, x: 150, y: 120, own: true, shipType: 'longji' },
  { id: 3, x: 130, y: 110, own: false, shipType: 'raider' },
  { id: 4, x: 900, y: 500, own: true, shipType: 'axe' },
];

describe('command selection', () => {
  it('box select picks own squadrons only', () => {
    expect(boxSelect(markers, { x0: 200, y0: 200, x1: 50, y1: 50 }).sort()).toEqual([1, 2]);
  });

  it('pick returns nearest marker within radius', () => {
    expect(pickMarker(markers, 128, 108)?.id).toBe(3);
    expect(pickMarker(markers, 400, 400)).toBeNull();
  });

  it('double click selects same type on screen', () => {
    expect(sameTypeOnScreen(markers, markers[0], 1000, 600).sort()).toEqual([1, 4]);
  });

  it('shift toggles membership', () => {
    expect(toggle([1, 2], 2)).toEqual([1]);
    expect(toggle([1], 2)).toEqual([1, 2]);
  });

  it('alt digit stores group and digit recalls it', () => {
    const alive = new Set([1, 2, 4]);
    let s = applyGroupKey(groupKey(1, { alt: true, shift: false }, null, 0), {}, [1, 2], alive);
    expect(s.groups[1]).toEqual([1, 2]);
    s = applyGroupKey(groupKey(1, { alt: false, shift: false }, null, 1000), s.groups, [], alive);
    expect(s.selection).toEqual([1, 2]);
  });

  it('double tap digit asks to focus camera', () => {
    expect(groupKey(2, { alt: false, shift: false }, { digit: 2, at: 1000 }, 1200)).toEqual({ kind: 'select', group: 2, focus: true });
  });

  it('destroyed squadrons drop out of groups', () => {
    const s = applyGroupKey({ kind: 'select', group: 1, focus: false }, { 1: [1, 2] }, [], new Set([2]));
    expect(s.selection).toEqual([2]);
    expect(s.groups[1]).toEqual([2]);
  });

  it('M9b Shift 路径点队列可追加并按抵达推进', () => {
    clearWaypointQueue();
    const r1 = setWaypointQueue([10], { x: 10000, y: 0, z: 0 }, false);
    expect(r1.immediate).toEqual([10]);
    const r2 = setWaypointQueue([10], { x: 25000, y: 0, z: 5000 }, true);
    expect(r2.queued).toEqual([10]);
    expect(getWaypointQueue(10)).toHaveLength(2);

    const next = advanceWaypointQueues(
      [{ id: 10, name: '一队', owner: 1, side: 'player', shipType: 'axe', shipIds: [1], order: { kind: 'moveTo', pos: { x: 10000, y: 0, z: 0 } }, attitude: 'balanced' }],
      () => ({ x: 9500, y: 0, z: 0 }),
    );
    expect(next).toEqual([{ squadId: 10, nextPos: { x: 25000, y: 0, z: 5000 } }]);
    clearWaypointQueue();
  });

  it('M9b 战术小地图坐标换算与星图探索迷雾统计正确', () => {
    const pt = worldToMinimap({ x: 60_000, y: 0, z: -60_000 }, { x: 0, y: 0, z: 0 });
    const off = minimapToOffset(pt.x, pt.y);
    expect(Math.round(off.x)).toBeCloseTo(60_000, -2);
    expect(Math.round(off.z)).toBeCloseTo(-60_000, -2);

    const map = loadStarMap();
    const wild = Object.values(map.systems).find((s) => s.band !== 'high')!;
    const visited = new Set<number>();
    expect(isSystemExplored(map, wild.id, visited)).toBe(false);
    visited.add(wild.id);
    expect(isSystemExplored(map, wild.id, visited)).toBe(true);
    const prog = exploredProgress(map, visited);
    expect(prog.explored).toBeGreaterThan(0);
    expect(prog.wildExplored).toBe(1);
  });
});
