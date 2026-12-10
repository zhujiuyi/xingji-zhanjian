import { buildSquad, resolveRound, type BForce, type BState } from '@xj/shared/formulas/battle';
import { dist, len } from '@xj/shared/math/vec3';
import { expect, it } from 'vitest';
import { battleRoundRng } from '../src/battle/simulate';
import { pack } from './helpers';

function engagement(target: string, distance = 30_000) {
  const swarm = buildSquad(pack, { id: 1, typeKey: 'qianliya', fleetId: 1, ownerId: 1, count: 1 })!;
  const defender = buildSquad(pack, { id: 2, typeKey: target, fleetId: 2, ownerId: 2, count: 1 })!;
  const force = (id: number): BForce => ({
    fleetId: id, ownerId: id, commanderId: null, damageK: 1, hpK: 1, resist: 0,
    retreatAt: 1, priority: 'large', startPower: 1, withdrawing: null, gone: false,
  });
  const state: BState = {
    round: 0, startDistance: distance, sides: [
      { label: '', forces: [force(1)], squads: [swarm], waves: [] },
      { label: '', forces: [force(2)], squads: [defender], waves: [] },
    ],
    events: [], kills: [], replay: [], damageByOwner: {}, ended: null,
  };
  for (let i = 0; i < 16; i++) if (resolveRound(state, battleRoundRng(116100, state.round))) break;
  return { swarm, defender, state };
}

it('uses the subcraft orbit only against a hull immobilized by its active brace', () => {
  const fixed = engagement('zhenyue');
  const orbit = fixed.swarm.engagement!.subcraft!;
  expect(fixed.defender.engagement!.braceReady).toBeDefined();
  expect(len(fixed.defender.velocity!)).toBe(0);
  expect(len(orbit.velocity!)).toBeGreaterThan(0);
  expect(dist(orbit.position, fixed.defender.position!)).toBeGreaterThan(800);
  expect(dist(orbit.position, fixed.defender.position!)).toBeLessThan(1_000);

  const mobile = engagement('zhaobi', 10_000);
  expect(mobile.defender.engagement!.braceReady).toBeUndefined();
  expect(mobile.swarm.engagement!.subcraft).toBeDefined();
  expect(mobile.swarm.engagement!.subcraft!.velocity).toBeUndefined();
});

it('uses the battle random stream for grouped player subcraft firing at an anchored hull', () => {
  const subcraftDamage = (roll: number) => {
    const { swarm, state } = engagement('zhenyue');
    // 把母舰导弹排除在本次伤害观察外，保留已经取得的正常作战姿态和子舰。
    swarm.tactics = { ...swarm.tactics!, modules: swarm.tactics!.modules.filter((module) => module.family !== 'missile') };
    state.missiles = [];
    const previous = swarm.dealt;
    resolveRound(state, () => roll);
    return swarm.dealt - previous;
  };
  expect(subcraftDamage(0.999)).toBe(0);
  expect(subcraftDamage(0.001)).toBeGreaterThan(0);
});
