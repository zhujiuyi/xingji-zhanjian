import { describe, expect, it } from 'vitest';
import { loadConfigPack } from '@xj/shared/config/pack';
import { leftText } from './missionsState';
import { rewardText } from './MissionsWindow';
import { describeTutorialAction } from './missionNav';

describe('任务界面', () => {
  it('time left and reward texts', () => {
    expect(leftText(null, 0)).toBe('无时限');
    expect(leftText(125_000, 0)).toBe('2:05');
    expect(rewardText({ coins: 5000, contribution: 40, trainingPoints: 600, items: [], deptStanding: 0, factionStanding: 0 })).toBe('5,000 币 · 贡献 40 · 训练点 600');
  });

  it('provides clear guidance and one-click action for all 22 tutorial steps', () => {
    const steps = loadConfigPack().tutorial ?? [];
    expect(steps.length).toBe(22);
    for (const s of steps) {
      const action = describeTutorialAction({ step: s.step, total: steps.length, title: s.title, text: s.text, done: false }, []);
      expect(action.label.length).toBeGreaterThan(2);
      expect(action.hint.length).toBeGreaterThan(6);
      expect(typeof action.run).toBe('function');
    }
  });
});
