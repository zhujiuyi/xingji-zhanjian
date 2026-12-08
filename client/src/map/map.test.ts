import { describe, expect, it } from 'vitest';
import { loadStarMap, type StarMap } from '@xj/shared/world/starMap';
import { planRoute } from '@xj/shared/world/route';
import { buildSearchIndex, initials, searchMap } from './search';
import {
  distanceForFraction,
  REGION_ENTER_FRACTION,
  REGION_EXIT_FRACTION,
  screenFraction,
  SYSTEM_EXIT_DISTANCE,
  zoomLevel,
} from './levels';
import { bandOf, jumpsPerBand, moveItem } from './mapLogic';

const map = loadStarMap();
const byName = (name: string) => Object.values(map.systems).find((s) => s.name === name)!;

describe('star map ui', () => {
  it('search matches name and pinyin initials', () => {
    const index = buildSearchIndex(map);
    // 拼音首字母：xj → 玄京排第一
    const xj = searchMap(index, 'xj');
    expect(xj[0]).toMatchObject({ kind: 'system', name: '玄京' });
    // 大写也行
    expect(searchMap(index, 'XJ')[0].name).toBe('玄京');
    // 中文名称
    expect(searchMap(index, '砺锋')[0]).toMatchObject({ kind: 'system', name: '砺锋' });
    expect(searchMap(index, '万象港')[0]).toMatchObject({ kind: 'system', name: '万象港' });
    // 星域名和星域的拼音首字母
    expect(searchMap(index, '京畿疆')[0]).toMatchObject({ kind: 'region', name: '京畿疆' });
    expect(searchMap(index, 'jjj').some((e) => e.kind === 'region' && e.name === '京畿疆')).toBe(true);
    // 空间站名（名称包含）和空间站首字母
    const st = searchMap(index, '中枢站');
    expect(st[0]).toMatchObject({ kind: 'station', name: '万象港中枢站' });
    expect(searchMap(index, 'wxgzsz')[0]).toMatchObject({ kind: 'station', name: '万象港中枢站' });
    expect(initials('京畿疆')).toBe('jjj');
    // 空串和不存在的名字
    expect(searchMap(index, '  ')).toEqual([]);
    expect(searchMap(index, '不存在的名字')).toEqual([]);
  });

  it('zoom level thresholds', () => {
    // 星域占画面一半以上 → 星域层
    expect(zoomLevel('universe', REGION_ENTER_FRACTION - 0.01, 100)).toBe('universe');
    expect(zoomLevel('universe', REGION_ENTER_FRACTION, 100)).toBe('region');
    // 回差：星域层要降到退出值以下才回宇宙层
    expect(zoomLevel('region', (REGION_ENTER_FRACTION + REGION_EXIT_FRACTION) / 2, 60)).toBe('region');
    expect(zoomLevel('region', REGION_EXIT_FRACTION - 0.01, 60)).toBe('universe');
    // 星系内部：拉远到阈值以内保持，超过就回星域层（再按比例判定）
    expect(zoomLevel('system', 2, SYSTEM_EXIT_DISTANCE)).toBe('system');
    expect(zoomLevel('system', 2, SYSTEM_EXIT_DISTANCE + 1)).toBe('region');
    expect(zoomLevel('system', 0.1, SYSTEM_EXIT_DISTANCE + 1)).toBe('universe');
    // 滚轮缩放不会直接进入星系内部
    expect(zoomLevel('region', 5, 1)).toBe('region');
    // 距离与比例互逆
    const d = distanceForFraction(30, 0.5);
    expect(screenFraction(30, d)).toBeCloseTo(0.5, 6);
    // 拉近 → 比例变大
    expect(screenFraction(30, d / 2)).toBeGreaterThan(screenFraction(30, d));
  });

  it('route panel counts jumps per band', () => {
    // 小星图：起点 A（万象）→ B 高安 → C 低安 → D 无安 → E 低安
    const fake = {
      regions: {
        1: { zone: 'wanxiang' },
        2: { zone: 'core' },
      },
      systems: {
        10: { id: 10, regionId: 1, band: 'high' },
        11: { id: 11, regionId: 2, band: 'high' },
        12: { id: 12, regionId: 2, band: 'low' },
        13: { id: 13, regionId: 2, band: 'null' },
        14: { id: 14, regionId: 2, band: 'low' },
        15: { id: 15, regionId: 1, band: 'high' },
      },
    } as unknown as StarMap;
    // 起点不算一跳
    expect(jumpsPerBand(fake, [10, 11, 12, 13, 14])).toEqual({ total: 4, high: 1, low: 2, null: 1, neutralPort: 0 });
    // 跳进万象星域算中立港
    expect(jumpsPerBand(fake, [11, 15])).toEqual({ total: 1, high: 0, low: 0, null: 0, neutralPort: 1 });
    expect(jumpsPerBand(fake, [10])).toEqual({ total: 0, high: 0, low: 0, null: 0, neutralPort: 0 });
    expect(jumpsPerBand(fake, [])).toEqual({ total: 0, high: 0, low: 0, null: 0, neutralPort: 0 });

    // 真实星图：各安全区跳数之和等于总跳数，且与逐跳统计一致
    const route = planRoute(map, byName('砺锋').id, byName('万象港').id, { preference: 'shortest' })!;
    const c = jumpsPerBand(map, route);
    expect(c.total).toBe(route.length - 1);
    expect(c.high + c.low + c.null + c.neutralPort).toBe(c.total);
    expect(c.neutralPort).toBe(route.slice(1).filter((id) => bandOf(map, map.systems[id]) === 'neutralPort').length);
    expect(c.neutralPort).toBeGreaterThan(0);

    // 航点拖动排序
    expect(moveItem([1, 2, 3], 0, 2)).toEqual([2, 3, 1]);
    expect(moveItem([1, 2, 3], 2, 0)).toEqual([3, 1, 2]);
  });
});
