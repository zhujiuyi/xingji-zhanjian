import { describe, expect, it } from 'vitest';
import { frameAt, replayLength, summaryText } from './battleLogic';

const replay = [
  { t: 10, squads: [{ side: 'a' as const, typeKey: 'shuttle_spear', x: -20_000, y: 0, hp: 1, count: 10 }] },
  { t: 20, squads: [{ side: 'a' as const, typeKey: 'shuttle_spear', x: -10_000, y: 0, hp: 0.5, count: 8 }] },
];

describe('战报回放', () => {
  it('replay interpolates between frames', () => {
    expect(replayLength(replay)).toBe(20);
    expect(frameAt(replay, 0)!.squads[0].x).toBe(-20_000);
    const mid = frameAt(replay, 15)!;
    expect(mid.squads[0].x).toBe(-15_000);
    expect(mid.squads[0].hp).toBeCloseTo(0.75);
    expect(mid.squads[0].count).toBe(10);
    expect(frameAt(replay, 99)!.squads[0].count).toBe(8);
    expect(frameAt([], 5)).toBeNull();
  });

  it('summary text', () => {
    expect(summaryText({ id: 1, systemId: 1, endedAt: 0, mode: 'numeric', winner: 'a', outcome: 'win', ourLossShips: 2, theirLossShips: 10 })).toBe('胜利 · 我方损失 2 艘 · 敌方损失 10 艘');
  });
});
