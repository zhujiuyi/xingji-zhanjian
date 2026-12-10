import { describe, expect, it } from 'vitest';
import type { DamageVector } from '@xj/shared/config/types';
import {
  resistanceAfterArmorEtch,
  startNumericCorrosion,
  tickNumericCorrosion,
  type NumericCorrosionHull,
  type NumericCorrosionImpact,
  type NumericCorrosionState,
} from '@xj/shared/formulas/numericCorrosion';

const impact: NumericCorrosionImpact = { from: 1, to: 2, side: 0, sourceOwnerId: 7, sourceSlot: 3, targetSlot: 4 };
const damage = { kin: 30, therm: 10, exp: 0, cor: 100 };

describe('数值腐蚀', () => {
  it('splits only corrosion damage and keeps eight timed pulses with source attribution across a saved round', () => {
    const hull: NumericCorrosionHull = { s: 50 };
    let state: NumericCorrosionState = {};
    expect(startNumericCorrosion(state, hull, impact, damage, 7)).toEqual({ ...damage, cor: 60 });
    expect(hull.corrosionEtch).toBeUndefined();

    const pulses: { at: number; damage: DamageVector }[] = [];
    for (let at = 7; at <= 15; at++) {
      if (at === 10) state = JSON.parse(JSON.stringify(state)) as NumericCorrosionState;
      tickNumericCorrosion(state, at, (effect, damage) => {
        expect(effect).toMatchObject(impact);
        pulses.push({ at: effect.at, damage });
        return true;
      });
    }
    expect(pulses).toEqual(Array.from({ length: 8 }, (_, index) => ({
      at: index + 8, damage: { kin: 0, therm: 0, exp: 0, cor: 5 },
    })));
    expect(state.corrosion).toBeUndefined();
  });

  it('etches only after shields and overcharge drop, then refreshes up to five armor stacks on further hits', () => {
    const state: NumericCorrosionState = {};
    const hull: NumericCorrosionHull = { s: 0, overShield: 50 };
    startNumericCorrosion(state, hull, impact, damage, 1);
    expect(hull.corrosionEtch).toBeUndefined();

    hull.overShield = 0;
    for (const at of [2, 3, 4, 5, 6, 12]) startNumericCorrosion(state, hull, impact, damage, at);
    expect(hull.corrosionEtch).toEqual({ stacks: 5, until: 27 });
    expect(resistanceAfterArmorEtch(hull, 0.4, 26)).toBeCloseTo(0.25);
    expect(resistanceAfterArmorEtch(hull, 0.1, 26)).toBe(0);
    expect(resistanceAfterArmorEtch(hull, 0.4, 27)).toBe(0.4);
  });

  it('delivers a killing pulse without adding another armor etch or pulsing after the hull is gone', () => {
    const state: NumericCorrosionState = {};
    const hull: NumericCorrosionHull = { s: 0 };
    startNumericCorrosion(state, hull, impact, damage, 0);
    tickNumericCorrosion(state, 1, ({ at }, damage) => {
      expect(at).toBe(1);
      expect(damage.cor).toBe(5);
      return false;
    });
    expect(hull.corrosionEtch).toEqual({ stacks: 1, until: 15 });
    expect(state.corrosion).toBeUndefined();
  });
});
