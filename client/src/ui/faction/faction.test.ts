import { describe, expect, it } from 'vitest';
import { rankProgress } from './FactionWindow';

describe('势力窗口', () => {
  it('rank progress between thresholds', () => {
    const t = [0, 1000, 5000, 20000];
    expect(rankProgress(500, t, 0)).toBe(0.5);
    expect(rankProgress(3000, t, 1)).toBe(0.5);
    expect(rankProgress(30000, t, 3)).toBe(1);
  });
});
