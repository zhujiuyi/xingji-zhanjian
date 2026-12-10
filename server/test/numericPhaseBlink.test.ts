import { buildSquad, type BForce, type BState } from '@xj/shared/formulas/battle';
import { advanceEngagement, type NumericCombatant } from '@xj/shared/formulas/numericEngagement';
import { v3 } from '@xj/shared/math/vec3';
import { expect, it } from 'vitest';
import { pack } from './helpers';

it('keeps a closing cruiser moving when it phase-blinks toward a missile ship', () => {
  const makeUnit = (side: 0 | 1, typeKey: string, x: number): NumericCombatant => {
    const id = side + 1;
    const force: BForce = { fleetId: id, ownerId: id, commanderId: null, damageK: 1, hpK: 1, resist: 0, retreatAt: 1,
      priority: 'large', startPower: 1, withdrawing: null, gone: false };
    const squad = buildSquad(pack, { id, fleetId: id, ownerId: id, typeKey, count: 1 })!;
    squad.position = v3(x);
    squad.ships[0].battleSlot = 0;
    return { squad, force, side, count: 1, crew: 1, elite: 0 };
  };
  const phase = makeUnit(0, 'chengxin', -30_000);
  const missile = makeUnit(1, 'na_03', 30_000);
  phase.squad.velocity = v3(300);
  phase.squad.ships[0].position = v3(-30_000);
  phase.squad.ships[0].velocity = v3(300);
  const makeSide = (unit: NumericCombatant) => ({ label: '', forces: [unit.force], squads: [unit.squad], waves: [] });
  const state: BState = { round: 0, sides: [makeSide(phase), makeSide(missile)],
    events: [], kills: [], replay: [], damageByOwner: {}, ended: null };

  advanceEngagement(state, [[phase], [missile]], 1, () => 0.5, () => {}, true);

  expect(phase.squad.engagement?.blinkAt).toBeGreaterThan(1);
  expect(phase.squad.position!.x).toBeGreaterThan(-10_000);
  expect(phase.squad.velocity!.x).toBeGreaterThan(200);
});
