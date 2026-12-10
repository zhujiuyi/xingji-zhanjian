import { buildSquad, resolveRound, ROUND_S, type BForce, type BState } from '@xj/shared/formulas/battle';
import { dist } from '@xj/shared/math/vec3';
import { lockTime } from '@xj/shared/formulas/combat';
import { expect, it } from 'vitest';
import { pack, seededRng } from './helpers';

function opening(distance: number) {
  const ns = buildSquad(pack, { id: 1, fleetId: 1, ownerId: 1, typeKey: 'ns_03', count: 1 })!;
  const qian = buildSquad(pack, { id: 2, fleetId: 2, ownerId: 2, typeKey: 'qianliya', count: 1 })!;
  const force = (id: number): BForce => ({
    fleetId: id, ownerId: id, commanderId: null, damageK: 1, hpK: 1, resist: 0,
    retreatAt: 1, priority: 'large', startPower: 1, withdrawing: null, gone: false,
  });
  const state: BState = {
    round: 0, startDistance: distance,
    sides: [
      { label: '', forces: [force(1)], squads: [ns], waves: [] },
      { label: '', forces: [force(2)], squads: [qian], waves: [] },
    ],
    events: [], kills: [], replay: [], damageByOwner: {}, ended: null,
  };
  const rand = seededRng(4);
  return { state, ns, qian, round: () => resolveRound(state, rand) };
}

it('approaches while concealed and acquires normal weapon locks after revealing', () => {
  const { state, ns, qian, round } = opening(60_000);
  for (let i = 0; i < 12; i++) round();

  expect(dist(ns.position!, qian.position!)).toBeGreaterThan(25_000);
  expect(dist(ns.position!, qian.position!)).toBeLessThan(60_000);
  expect(ns.engagement?.lockedAt).toBeUndefined();
  expect(qian.engagement?.lockedAt).toBeUndefined();
  expect(state.firstDamageAt).toBeUndefined();

  while (state.round < 24 && state.firstDamageAt == null) round();
  expect(state.firstDamageAt).toBeGreaterThan(120);
  const reveal = ns.engagement!.ambush!.revealedAt!;
  const cloak = ns.tactics!.modules.find(m => m.family === 'coherentCloak')!;
  const expected = reveal + (cloak.params!.revealLockDelayS ?? 5)
    + Math.ceil(lockTime(ns.tactics!.attrs.lockTimeBase, qian.tactics!.attrs.signature));
  expect(ns.engagement?.lockedAt).toBe(expected);
  expect(qian.engagement?.lockedAt).toBeLessThanOrEqual(state.round * ROUND_S);
});

it('continues applying a missile already in flight against a concealed hull', () => {
  const { state, ns, qian, round } = opening(34_000);
  const missile = qian.tactics!.modules.find(m => m.missile)!;
  state.missiles = [{
    from: qian.id, to: ns.id, side: 1, at: 4, count: 1, targetSlot: 0,
    damage: missile.damage!, ...missile.missile!,
  }];
  round();
  expect(dist(ns.position!, qian.position!)).toBeGreaterThan(25_000);
  expect(state.firstDamageAt).toBe(4);
  expect(ns.taken).toBeGreaterThan(0);
  expect(ns.engagement?.lockedAt).toBeUndefined();
  expect(qian.engagement?.lockedAt).toBeUndefined();
});

it('keeps a previously acquired hostile lock during a legal engagement', () => {
  const { state, ns, qian, round } = opening(34_000);
  qian.engagement = { energy: qian.tactics!.attrs.energyMax, due: [], activeUntil: [], target: ns.id, lockedAt: 0 };
  round();
  expect(qian.engagement.lockedAt).toBe(0);
  expect(ns.engagement?.ambush).toBeUndefined();
  while (state.round < 4 && state.firstDamageAt == null) round();
  expect(state.firstDamageAt).toBeDefined();
});

it('releases the opening ambush when a normal reinforcement joins its encounter', () => {
  const { state, ns, round } = opening(60_000);
  round();
  expect(ns.engagement?.ambush?.revealedAt).toBeUndefined();
  expect(ns.engagement?.ambush).toBeDefined();

  const reinforcement = buildSquad(pack, { id: 3, fleetId: 2, ownerId: 2, typeKey: 'long_ji', count: 1 })!;
  state.sides[1].squads.push(reinforcement);
  round();
  expect(ns.engagement?.ambush?.revealedAt).toBe(ROUND_S + 1);
  expect(ns.engagement?.lockedAt).toBeGreaterThan(ROUND_S + 1);
  expect(ns.engagement?.lockedAt).toBeLessThanOrEqual(state.round * ROUND_S);
});
