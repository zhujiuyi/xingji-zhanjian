import { describe, expect, it } from 'vitest';
import { nextTarget } from './SkillsWindow';

describe('技能窗口', () => {
  it('next queue target follows current level and queued levels', () => {
    expect(nextTarget(0, [], 'a')).toBe(1);
    expect(nextTarget(2, [{ skillKey: 'a', targetLevel: 3 }], 'a')).toBe(4);
    expect(nextTarget(5, [], 'a')).toBeNull();
    expect(nextTarget(3, [{ skillKey: 'a', targetLevel: 5 }], 'a')).toBeNull();
  });
});
