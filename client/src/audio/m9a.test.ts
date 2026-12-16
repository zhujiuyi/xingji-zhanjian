import { describe, expect, it } from 'vitest';
import { DEFAULT_AUDIO_PREFS, effectiveGain } from './audioSettings';
import { soundEngine } from './soundEngine';
import { activeFloaterCount, clearFloaters, pushBountyFloater, pushDamageFloater } from '../scene/combatFloaters';

describe('M9a 音效引擎与太空伤害飘字', () => {
  it('按静音与各通道比例正确计算有效音量增益', () => {
    expect(effectiveGain(DEFAULT_AUDIO_PREFS, 'sfx')).toBeCloseTo(0.72 * 0.8);
    expect(effectiveGain(DEFAULT_AUDIO_PREFS, 'bgm')).toBeCloseTo(0.72 * 0.34);
    expect(effectiveGain({ ...DEFAULT_AUDIO_PREFS, muted: true }, 'sfx')).toBe(0);
    expect(effectiveGain({ ...DEFAULT_AUDIO_PREFS, alarms: false }, 'alarm')).toBe(0);
    expect(effectiveGain({ ...DEFAULT_AUDIO_PREFS, alarms: false }, 'sfx')).toBeGreaterThan(0);
  });

  it('在无浏览器 AudioContext 的测试环境下调用播放不会抛错', () => {
    expect(() => soundEngine.play('fire_laser')).not.toThrow();
    expect(() => soundEngine.setAmbient('space')).not.toThrow();
  });

  it('伤害飘字能合并 120ms 内同目标连续命中并记录偏斜与赏金', () => {
    clearFloaters();
    pushDamageFloater(101, 120, true, false, 1000);
    pushDamageFloater(101, 80, true, false, 1050);
    expect(activeFloaterCount()).toBe(1);

    pushDamageFloater(101, 0, false, false, 1100);
    expect(activeFloaterCount()).toBe(2);

    pushBountyFloater(101, 25000, 1150);
    expect(activeFloaterCount()).toBe(3);

    clearFloaters();
    expect(activeFloaterCount()).toBe(0);
  });
});
