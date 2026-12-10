import { ROUND_S } from '@xj/shared/formulas/battle';
import { aircraftSurvivors, SUBCRAFT_UNIT_HP } from '@xj/shared/formulas/aircraft';
import { add, len } from '@xj/shared/math/vec3';
import { expect, it } from 'vitest';
import { battlesOf, handoffOf, NO_PLAYER_MS } from '../src/battle/index';
import { battleAnchor } from '../src/battle/handoff';
import { openDb } from '../src/db/db';
import { GameServer } from '../src/game';
import { insertFleet, insertSquadron } from '../src/military/fleetRepo';
import { battleSubcraftIds, snapshotBattleSubcraft } from '../src/space/craft';
import { isLocked } from '../src/space/targeting';
import { makePlayer, map } from './gameHelpers';
import { pack } from './helpers';

it('carries a far-start subcraft group and its turret lock through both combat modes', async () => {
  let clock = Date.UTC(2026, 11, 13, 12);
  const db = await openDb({ kind: 'pglite', dataDir: null });
  const game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: () => 0, log: () => {}, now: () => clock });
  try {
    await game.start();
    const a = await makePlayer(game, '远距子舰甲');
    const b = await makePlayer(game, '远距子舰乙');
    const systemId = Object.values(map.systems).find((system) => system.faction === 'oseria')!.id;
    const fleet = (ownerId: number, typeKey: string) => db.tx(async (q) => {
      const row = await insertFleet(q, { ownerId, name: '远距子舰中队', systemId, stationId: null, at: clock, rentPaidUntil: clock + 86_400_000 });
      await insertSquadron(q, { fleetId: row.id, typeKey, count: 1, at: clock });
      return row;
    });
    const aFleet = await fleet(a.characterId, 'zhaobi');
    const bFleet = await fleet(b.characterId, 'qianliya');
    const battles = battlesOf(game);
    const id = (await battles.openBattle(systemId, [aFleet], [bFleet], { label: '守方', squads: [] }))!;
    const battle = battles.live.get(id)!;
    const st = battle.saved.state;
    st.startDistance = 30_000;
    for (const side of st.sides) for (const force of side.forces) force.retreatAt = 1;
    const sys = game.universe.activate(systemId);
    const anchor = battleAnchor(sys.layout);
    const ship = (fleetId: number) => sys.ship(handoffOf(game).shipsOf(id, fleetId)[0])!;
    const groups = () => snapshotBattleSubcraft(sys, ship(bFleet.id), anchor)!;
    const carrier = st.sides[1].squads[0];
    const defender = st.sides[0].squads[0];
    const round = async () => { clock += ROUND_S * 1_000; await battles.tick(); };
    const aimed = () => {
      const progress = carrier.engagement?.subcraftDuel;
      return progress?.groups.find((group) => group.slot === progress.assigned);
    };
    const activeSlot = () => defender.engagement?.weaponTargets?.findIndex((target) => target === 'subcraft:' + aimed()?.slot) ?? -1;

    for (let i = 0; i < 18 && !(aimed()?.quantity === 5 && activeSlot() >= 0); i++) await round();
    const numericAt = st.round * ROUND_S;
    const original = carrier.engagement!.subcraftDuel!;
    const target = aimed()!;
    const groupIndex = original.groups.indexOf(target);
    const gunSlot = activeSlot();
    expect(gunSlot).toBeGreaterThanOrEqual(0);
    const readyIn = Math.max(0, defender.engagement!.due[gunSlot] - numericAt);
    expect(target.lockedAt).toBeLessThanOrEqual(numericAt);
    expect(len(target.velocity)).toBeGreaterThan(0);

    await battles.switchTo(battle, 'realtime');
    const mother = ship(bFleet.id);
    const gunship = ship(aFleet.id);
    const take = groups();
    const dst = battleSubcraftIds(sys).get(mother.id)![groupIndex];
    expect(take.groups).toHaveLength(original.groups.length);
    expect(take.groups[groupIndex].hp).toEqual({ shield: target.hp.s, armor: target.hp.a, structure: target.hp.h });
    expect(sys.ship(dst)!.pos).toEqual(add(anchor, target.position));
    expect(take.groups[groupIndex].velocity).toEqual(target.velocity);
    expect(take.groups[groupIndex].cooldownS).toBeCloseTo(Math.max(0, target.shotAt - numericAt));
    expect(isLocked(sys, gunship, dst)).toBe(true);
    const grip = gunship.locks.find((lock) => lock.targetId === dst)!;
    expect(grip.startedAt - sys.time).toBeCloseTo(target.lockStartedAt! - numericAt);
    expect(grip.doneAt - sys.time).toBeCloseTo(target.lockedAt! - numericAt);
    expect(gunship.activeTarget).toBe(dst);
    expect(gunship.modules[gunSlot].targetId).toBe(dst);
    expect(gunship.modules[gunSlot].nextCycleAt - sys.time).toBeCloseTo(readyIn);

    for (const vessel of [mother, gunship]) {
      expect(sys.ai.order(sys, vessel.owner!, [vessel.squadronId!], { kind: 'moveTo', pos: vessel.pos })).toBeNull();
    }
    let shots = 0;
    for (let i = 0; i < 10 && !shots; i++) {
      shots += sys.step(1).combat.filter((event) => event.kind === 'fire' && event.src === gunship.id && event.dst === dst && event.dmg > 0).length;
    }
    expect(shots).toBeGreaterThan(0);
    const damage = groups();
    const sum = (hp: { shield: number; armor: number; structure: number }) => hp.shield + hp.armor + hp.structure;
    expect(sum(damage.groups[groupIndex].hp)).toBeLessThan(sum(take.groups[groupIndex].hp));
    const ids = battleSubcraftIds(sys).get(mother.id)!;
    const pendingIndex = ids.findIndex((group) => group !== dst);
    expect(pendingIndex).toBeGreaterThanOrEqual(0);
    const pendingId = ids[pendingIndex];
    expect(sys.unlock(gunship.id, pendingId)).toBeNull();
    expect(sys.lock(gunship.id, pendingId)).toBeNull();
    const pending = gunship.locks.find((lock) => lock.targetId === pendingId)!;
    const pendingIn = pending.doneAt - sys.time;
    expect(pendingIn).toBeGreaterThan(0);
    clock += NO_PLAYER_MS + 1;
    await battles.tick();
    expect(battle.mode).toBe('numeric');
    const observed = carrier.ships[0].observedSubcraft!;
    expect(observed.state.groups).toEqual(damage.groups);

    await round();
    const modeled = carrier.engagement!.subcraftDuel!;
    const expected = modeled.groups;
    const expectedAt = st.round * ROUND_S;
    expect(expected.length).toBeGreaterThan(0);
    const wounded = expected.find((group) => group.slot === groupIndex)!;
    expect(wounded.hp.s + wounded.hp.a + wounded.hp.h).toBeLessThanOrEqual(sum(damage.groups[groupIndex].hp));
    expect(observed.at).toBeLessThan(expectedAt);
    const pendingGroupIndex = expected.findIndex((group) => group.slot === pendingIndex);
    expect(pendingGroupIndex).toBeGreaterThanOrEqual(0);
    const pendingGroup = expected[pendingGroupIndex];
    expect(pendingGroup.lockedAt).toBeCloseTo(observed.at + pendingIn);
    expect(expected.reduce((count, group) => count + aircraftSurvivors(group.quantity,
      { shield: group.hp.s, armor: group.hp.a, structure: group.hp.h }, SUBCRAFT_UNIT_HP), 0)).toBe(carrier.hatched);
    await battles.switchTo(battle, 'realtime');
    const after = groups();
    const restoredIds = battleSubcraftIds(sys).get(ship(bFleet.id).id)!;
    expect(after.groups).toHaveLength(expected.length);
    const continued = ship(aFleet.id).locks.find((lock) => lock.targetId === restoredIds[pendingGroupIndex])!;
    expect(continued.doneAt - sys.time).toBeCloseTo(observed.at + pendingIn - expectedAt);
    for (const [i, group] of expected.entries()) {
      expect(after.groups[i].hp).toEqual({ shield: group.hp.s, armor: group.hp.a, structure: group.hp.h });
      expect(sys.ship(restoredIds[i])!.pos).toEqual(add(anchor, group.position));
      expect(after.groups[i].velocity).toEqual(group.velocity);
      expect(after.groups[i].cooldownS).toBeCloseTo(Math.max(0, group.shotAt - expectedAt));
    }
  } finally {
    await game.shutdown();
    await db.close();
  }
});
