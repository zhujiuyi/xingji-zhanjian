import { buildSquad, type BForce, type BState } from '@xj/shared/formulas/battle';
import { advanceEngagement, type NumericCombatant } from '@xj/shared/formulas/numericEngagement';
import { v3 } from '@xj/shared/math/vec3';
import { expect, it } from 'vitest';
import { pack } from './helpers';

const force = (fleetId: number): BForce => ({
  fleetId, ownerId: fleetId, commanderId: null, damageK: 1, hpK: 1, resist: 0, retreatAt: 1,
  priority: 'large', startPower: 1, withdrawing: null, gone: false,
});

function duel(roll: number) {
  const jammer = buildSquad(pack, { id: 1, fleetId: 1, ownerId: 1, typeKey: 'ns_03', count: 1 })!;
  const carrier = buildSquad(pack, { id: 2, fleetId: 2, ownerId: 2, typeKey: 'qianliya', count: 1 })!;
  jammer.position = jammer.ships[0].position = v3();
  carrier.position = carrier.ships[0].position = v3(11_000, 0, 0);
  jammer.engagement = { energy: jammer.tactics!.attrs.energyMax, due: [], activeUntil: [], target: carrier.id, lockedAt: 1 };
  carrier.hatched = 8;
  carrier.engagement = { energy: carrier.tactics!.attrs.energyMax, due: [], activeUntil: [], target: jammer.id, lockedAt: 1,
    subcraft: { position: v3(800, 0, 0), ready: 1 } };
  const st: BState = {
    round: 1, sides: [
      { label: '', forces: [force(1)], squads: [jammer], waves: [] },
      { label: '', forces: [force(2)], squads: [carrier], waves: [] },
    ],
    events: [], kills: [], replay: [], damageByOwner: {}, ended: null,
  };
  const unit = (side: 0 | 1): NumericCombatant => ({
    side, force: st.sides[side].forces[0], squad: st.sides[side].squads[0], count: 1, crew: 1, elite: 0,
  });
  let subcraftDamage = 0;
  const at = 11;
  advanceEngagement(st, [[unit(0)], [unit(1)]], at, () => roll, (source, target, damage) => {
    if (source.squad === carrier && target.squad === jammer) subcraftDamage += damage.cor;
  }, true);
  return { at, carrier, subcraftDamage };
}

it('silences already deployed subcraft when the standard ECM jams their parent', () => {
  const clear = duel(0.99);
  expect(clear.carrier.engagement?.jamUntil).toBeUndefined();
  expect(clear.subcraftDamage).toBeGreaterThan(0);

  const jammed = duel(0);
  expect(jammed.carrier.engagement?.jamUntil).toBeGreaterThan(jammed.at);
  expect(jammed.carrier.engagement?.linkUntil).toBeUndefined();
  expect(jammed.carrier.hatched).toBe(8);
  expect(jammed.subcraftDamage).toBe(0);
});
