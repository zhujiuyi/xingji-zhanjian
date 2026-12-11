import { describe, expect, it } from 'vitest';
import { virtualRange } from './virtualRows';

describe('长列表虚拟滚动', () => {
  it('顶部只渲染可见行和下方缓冲行', () => {
    const r = virtualRange(0, 240, 1000, 24, 5);
    expect(r.start).toBe(0);
    expect(r.end).toBe(16); // 10 行可见 + 1 + 5 行缓冲
    expect(r.padTop).toBe(0);
    expect(r.padBottom).toBe((1000 - 16) * 24);
  });

  it('滚到中间时上下都留占位，总高度不变', () => {
    const r = virtualRange(24 * 500, 240, 1000, 24, 5);
    expect(r.start).toBe(495);
    expect(r.end).toBe(516);
    expect(r.padTop + (r.end - r.start) * 24 + r.padBottom).toBe(1000 * 24);
  });

  it('行数少于一屏时全部渲染', () => {
    expect(virtualRange(0, 600, 7, 24)).toEqual({ start: 0, end: 7, padTop: 0, padBottom: 0 });
  });
});
