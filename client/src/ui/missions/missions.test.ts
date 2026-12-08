import { describe, expect, it } from 'vitest';
import { leftText } from './missionsState';
import { rewardText } from './MissionsWindow';

describe('任务界面', () => {
  it('time left and reward texts', () => {
    expect(leftText(null, 0)).toBe('无时限');
    expect(leftText(125_000, 0)).toBe('2:05');
    expect(rewardText({ coins: 5000, contribution: 40, trainingPoints: 600, items: [], deptStanding: 0, factionStanding: 0 })).toBe('5,000 币 · 贡献 40 · 训练点 600');
  });
});
