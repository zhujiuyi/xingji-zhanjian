import { describe, expect, it } from 'vitest';
import { npcFactionOfOwner } from '../../map/StrategicPanel';
import { sideOf } from '../faction/WarTab';
import { indexPolyline } from './PriceIndexPanel';

describe('M6 客户端：物价指数、战争、NPC 舰队', () => {
  it('index polyline, war side and npc owner', () => {
    expect(indexPolyline([{ at: 0, value: 100 }], 100, 50)).toBe('');
    const pts = indexPolyline(
      [
        { at: 0, value: 88 },
        { at: 10, value: 112 },
      ],
      100,
      50,
    ).split(' ');
    expect(pts[0]).toBe('0.0,46.4');
    expect(pts[1]).toBe('100.0,3.6');
    expect(sideOf({ a: 'pf:1', b: 'xuanqiong' }, 'xuanqiong')).toBe('b');
    expect(sideOf({ a: 'pf:1', b: 'xuanqiong' }, 'pf:9')).toBeNull();
    expect(npcFactionOfOwner(-1_000_000_001)).toBe('xuanqiong');
    expect(npcFactionOfOwner(-5)).toBeNull();
  });
});
