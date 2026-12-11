import { describe, expect, it } from 'vitest';
import { lodLevel, nearestLoaded } from './lod';

describe('LOD 选择', () => {
  it('有两级低模时按屏幕大小逐级切换，最远只显示图标', () => {
    expect(lodLevel(300, 3)).toBe(0);
    expect(lodLevel(80, 3)).toBe(1);
    expect(lodLevel(20, 3)).toBe(2);
    expect(lodLevel(2, 3)).toBe(-1);
  });

  it('没有低模时只有原模型和图标两级', () => {
    expect(lodLevel(20, 1)).toBe(0);
    expect(lodLevel(2, 1)).toBe(-1);
  });

  it('低画质阈值放大，更早换低模', () => {
    expect(lodLevel(150, 3, 1)).toBe(0);
    expect(lodLevel(150, 3, 2)).toBe(1);
  });

  it('目标级别还没加载时用最近的已加载级别', () => {
    expect(nearestLoaded(2, [true, false, false])).toBe(0);
    expect(nearestLoaded(1, [false, true, true])).toBe(1);
    expect(nearestLoaded(0, [false, false, false])).toBe(-1);
  });
});
