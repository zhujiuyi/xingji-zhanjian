import { describe, expect, it } from 'vitest';
import { loadConfigPack } from '@xj/shared/config/pack';
import { emptySlots } from '@xj/shared/formulas/fitting';
import { previewModuleDiff } from '../fitting/fittingLogic';

const pack = loadConfigPack();

describe('M9c 装配实时差值对比', () => {
  it('悬停护盾扩容与武器模块时能准确计算 EHP 与 DPS 正向差值', () => {
    const ship = pack.ships.qicheng;
    const slots = emptySlots(ship);
    const gunDiff = previewModuleDiff(ship, slots, 'rapid_gun_s', pack);
    expect(gunDiff).not.toBeNull();
    expect(gunDiff!.dpsDelta).toBeGreaterThan(0);
    expect(gunDiff!.cpuDelta).toBeGreaterThan(0);

    const shdDiff = previewModuleDiff(ship, slots, 'shield_extender_s', pack);
    expect(shdDiff).not.toBeNull();
    expect(shdDiff!.ehpDelta).toBeGreaterThan(0);
    expect(shdDiff!.shieldDelta).toBeGreaterThan(0);
  });
});
