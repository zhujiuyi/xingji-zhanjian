import { describe, expect, it } from 'vitest';
import { applyGroupKey, boxSelect, groupKey, pickMarker, sameTypeOnScreen, toggle, type SquadMarker } from './selection';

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
});
