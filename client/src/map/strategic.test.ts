import { describe, expect, it } from 'vitest';
import { agoText, buildOrder, markerT } from './strategicState';

describe('战略地图指令', () => {
  it('build orders for each command', () => {
    expect(buildOrder('move', { systemId: 5, route: 'fastest' })).toEqual({ kind: 'move', route: 'fastest', systemId: 5 });
    expect(buildOrder('attack', { systemId: 5, route: 'safest', arriveAt: 1000 })).toEqual({ kind: 'attack', route: 'safest', systemId: 5, arriveAt: 1000 });
    expect(buildOrder('patrol', { systemIds: [1, 2, 3], route: 'fastest' })).toEqual({ kind: 'patrol', route: 'fastest', systemIds: [1, 2, 3] });
    expect(buildOrder('follow', { route: 'fastest', charId: 9, arriveAt: 5 })).toEqual({ kind: 'follow', route: 'fastest', targetCharId: 9 });
    expect(buildOrder('retreat', { systemId: 5, route: 'fastest' })).toEqual({ kind: 'retreat', route: 'fastest' });
  });

  it('marching marker interpolates between systems', () => {
    expect(markerT({ nextSystemId: null, nextArriveAt: null, hopMs: null }, 0)).toBe(0);
    expect(markerT({ nextSystemId: 2, nextArriveAt: 90_000, hopMs: 90_000 }, 45_000)).toBeCloseTo(0.5);
    expect(markerT({ nextSystemId: 2, nextArriveAt: 90_000, hopMs: 90_000 }, 100_000)).toBe(1);
    expect(agoText(0, 30_000)).toBe('30 秒前');
    expect(agoText(0, 600_000)).toBe('10 分钟前');
  });
});
