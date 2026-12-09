import { describe, expect, it } from 'vitest';
import { loadStarMap } from '@xj/shared/world/starMap';
import { LAYER_NONE_COLOR, maxValue, pairsToMap, priceValues, resourceValues, valueLayerColor, valueLayerText, warFrontValues } from './dataLayers';
import { clipOutsideCircle, interiorDisc } from './mapGeom';
import { ringColor } from './mapLogic';
import { escortCandidates } from './strategicState';

const map = loadStarMap();

describe('星图数值数据层', () => {
  it('colors by value and shows hover text', () => {
    expect(valueLayerColor('online', undefined, 5)).toBe(LAYER_NONE_COLOR);
    expect(valueLayerColor('online', 5, 5)).not.toBe(valueLayerColor('online', 1, 5));
    expect(valueLayerColor('price', 85, 0)).not.toBe(valueLayerColor('price', 115, 0));
    expect(valueLayerColor('war', 1, 1)).toMatch(/^#[0-9a-f]{6}$/);
    expect(valueLayerText('kills', 3)).toBe('近 1 小时击毁：3');
    expect(valueLayerText('price', 102.34)).toBe('物价指数：102.3');
    const sys = Object.values(map.systems)[0];
    expect(ringColor(map, sys, 'nav', 'online', 0, { v: 4, max: 4 })).toBe(valueLayerColor('online', 4, 4));
  });

  it('builds resource, price and stats values', () => {
    const res = resourceValues(map);
    const withBelts = Object.values(map.systems).find((s) => s.beltIds.length)!;
    expect(res.get(withBelts.id)).toBe(withBelts.beltIds.length);
    const sys = Object.values(map.systems)[0];
    const price = priceValues(map, new Map([[sys.regionId, 104]]));
    expect(price.get(sys.id)).toBe(104);
    const stats = pairsToMap([
      [1, 3],
      [2, 0],
      [5, 7],
    ]);
    expect([...stats.keys()]).toEqual([1, 5]);
    expect(maxValue(stats)).toBe(7);
  });

  it('war front = own systems adjacent to the enemy', () => {
    const graph = new Map([
      [1, [2]],
      [2, [1, 3]],
      [3, [2, 4]],
      [4, [3]],
    ]);
    const control = new Map([
      [1, { controller: 'xuanqiong' }],
      [2, { controller: 'xuanqiong' }],
      [3, { controller: 'yaoguang' }],
      [4, { controller: 'yaoguang' }],
    ]);
    const front = warFrontValues(graph, [{ a: 'xuanqiong', b: 'yaoguang', status: 'active' }], control);
    expect([...front.keys()].sort()).toEqual([2, 3]);
    expect(warFrontValues(graph, [{ a: 'corp:21', b: 'corp:22', status: 'active', combatSystemIds: [4] }], control).get(4)).toBe(1);
    expect(warFrontValues(graph, [{ a: 'xuanqiong', b: 'yaoguang', status: 'ended' }], control).size).toBe(0);
  });
});

describe('星系内部视图的路线裁剪', () => {
  it('removes the part inside the interior disc', () => {
    const parts = clipOutsideCircle({ ax: 0, ay: 0, bx: 100, by: 0 }, 50, 0, 10);
    expect(parts).toHaveLength(2);
    expect(parts[0].bx).toBeCloseTo(40);
    expect(parts[1].ax).toBeCloseTo(60);
    expect(clipOutsideCircle({ ax: 0, ay: 50, bx: 100, by: 50 }, 50, 0, 10)).toHaveLength(1);
    // 从内部星系出发的一跳：只剩圆外的部分
    const out = clipOutsideCircle({ ax: 50, ay: 0, bx: 150, by: 0 }, 50, 0, 20);
    expect(out).toHaveLength(1);
    expect(out[0].ax).toBeCloseTo(70);
    expect(interiorDisc(0, 0, [{ sx: 30, sy: 40, visible: true }], 10)).toBe(60);
  });
});

describe('护航对象', () => {
  it('lists me, friendly fleet owners and contacts once each', () => {
    const list = escortCandidates(
      7,
      [
        { ownerId: 7, relation: 'own', systemId: 1 },
        { ownerId: 12, relation: 'friendly', systemId: 1 },
        { ownerId: -1_000_000_001, relation: 'friendly', systemId: 1 },
        { ownerId: 30, relation: 'hostile', systemId: 1 },
      ],
      [
        { targetType: 'character', targetId: 12, name: '老王' },
        { targetType: 'character', targetId: 20, name: '小李' },
        { targetType: 'corp', targetId: 99, name: '某军团' },
      ],
      () => '砺锋',
    );
    expect(list.map((c) => c.charId)).toEqual([7, 12, 20]);
    expect(list[0].label).toBe('我本人');
    expect(list[1].label).toBe('老王（友方舰队 · 砺锋）');
    expect(list[2].label).toBe('小李（联系人）');
  });
});
