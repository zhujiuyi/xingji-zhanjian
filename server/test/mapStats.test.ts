import { describe, expect, it } from 'vitest';
import { KillLog, onlineCounts } from '../src/mapStats/index';

describe('星图统计数据层', () => {
  it('counts online players per system and kills in the last hour', () => {
    expect(onlineCounts([1, 1, 2, 0])).toEqual([
      [1, 2],
      [2, 1],
    ]);
    const k = new KillLog();
    k.add(5, 0);
    k.add(5, 3_000_000);
    k.add(6, 3_500_000);
    expect(k.counts(3_600_000)).toEqual([
      [5, 2],
      [6, 1],
    ]);
    expect(k.counts(4_000_000)).toEqual([
      [5, 1],
      [6, 1],
    ]);
  });
});
