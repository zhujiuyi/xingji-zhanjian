import { describe, expect, it } from 'vitest';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { BlueprintView } from '@xj/shared/econ/types';
import { inventionChance, inventionOutput, inventionTargetOf, researchTimeS, scienceOptions, sciencePayload, sciencePreview } from './scienceState';

const pack = loadConfigPack();
const bp = (o: Partial<BlueprintView>): BlueprintView => ({ itemId: 1, product: 'afterburner_s', isOriginal: true, me: 0, te: 0, stationId: 1, locked: false, ...o });
const opt = (b: BlueprintView) => ({ bp: b, productName: b.product, stationName: '本站', jumps: 0, here: true, disabled: null });

describe('工业科研（研究、复制、发明）', () => {
  it('research time follows level coefficient and research skill', () => {
    // 加力燃烧器 S 单次 1200 秒：ME 0→1 系数 0.5、研究学 0 级 = 600 秒；研究学 4 级 −20% = 480 秒
    expect(researchTimeS(pack.recipes.afterburner_s, 'me', 0, {})).toBe(600);
    expect(researchTimeS(pack.recipes.afterburner_s, 'me', 0, { research: 4 })).toBe(480);
    expect(researchTimeS(pack.recipes.afterburner_s, 'te', 2, {})).toBe(1200);
  });

  it('research preview targets next level and sends activity in payload', () => {
    const p = sciencePreview(pack, opt(bp({ me: 3 })), 'researchME', 1, {}, null, 1e9)!;
    expect(p.targetLevel).toBe(4);
    expect(p.blocked).toBeNull();
    expect(p.fee).toBeGreaterThan(0);
    expect(sciencePayload(1, 'researchME', 5, null)).toEqual({ blueprintItemId: 1, runs: 1, activity: 'researchME' });
    expect(sciencePayload(1, 'copy', 5, null)).toEqual({ blueprintItemId: 1, runs: 5, activity: 'copy' });
  });

  it('invention picks the improved target, materials, chance and output', () => {
    expect(inventionTargetOf(pack, 'afterburner_s')).toBe('afterburner_s_imp');
    const p = sciencePreview(pack, opt(bp({ isOriginal: false })), 'invention', 1, { invention: 5 }, { research_data: 10, precision_instrument: 1 }, 1e9, null)!;
    expect(p.rows.map((r) => [r.key, r.need])).toEqual([
      ['research_data', 10],
      ['precision_instrument', 1],
    ]);
    expect(p.missingKinds).toBe(0);
    expect(p.invention?.target).toBe('afterburner_s_imp');
    expect(p.invention?.chance).toBeCloseTo(0.35 * 1.1);
    expect(p.timeS).toBe(3600);
    expect(inventionChance(pack, 'afterburner_s', {}, 'decryptor_stable')).toBeCloseTo(0.42);
    expect(inventionOutput(pack, 'afterburner_s', 'decryptor_mass')).toEqual({ runs: 13, me: 1, te: 4 });
    expect(sciencePayload(9, 'invention', 1, 'decryptor_lean')).toEqual({ blueprintItemId: 9, runs: 1, activity: 'invention', decryptor: 'decryptor_lean' });
  });

  it('research tab lists originals, invention tab lists copies', () => {
    const list = [opt(bp({ itemId: 1 })), opt(bp({ itemId: 2, isOriginal: false }))];
    expect(scienceOptions(pack, list, 'researchTE').map((o) => o.bp.itemId)).toEqual([1]);
    expect(scienceOptions(pack, list, 'invention').map((o) => o.bp.itemId)).toEqual([2]);
  });
});
