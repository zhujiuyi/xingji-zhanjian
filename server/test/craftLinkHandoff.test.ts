import { ROUND_S } from '@xj/shared/formulas/battle';
import { expect, it } from 'vitest';
import { battlesOf, handoffOf, NO_PLAYER_MS } from '../src/battle/index';
import { openDb } from '../src/db/db';
import { GameServer } from '../src/game';
import { insertFleet, insertSquadron } from '../src/military/fleetRepo';
import { directNpcCraft, liveBattleCraft } from '../src/space/craft';
import type { ShipEntity } from '../src/space/entity';
import { jammed } from '../src/space/ewar';
import { activate } from '../src/space/modules';
import { craftLinkBreakRemaining, craftLinkBroken } from '../src/space/routeMechanics';
import { isLocked } from '../src/space/targeting';
import { makePlayer, map } from './gameHelpers';
import { pack } from './helpers';

it('preserves applied carrier link cuts and individual ECM sources through a numeric round', async () => {
  let clock = Date.UTC(2026, 11, 13, 12);
  const db = await openDb({ kind: 'pglite', dataDir: null });
  const game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: () => 0, log: () => {}, now: () => clock });
  try {
    await game.start();
    const a = await makePlayer(game, '链路交接甲');
    const b = await makePlayer(game, '链路交接乙');
    const systemId = Object.values(map.systems).find((system) => system.faction === 'oseria')!.id;
    const fleet = (ownerId: number, typeKey: string, count: number) => db.tx(async (q) => {
      const f = await insertFleet(q, { ownerId, name: '链路交接中队', systemId, stationId: null, at: clock, rentPaidUntil: clock + 86_400_000 });
      await insertSquadron(q, { fleetId: f.id, typeKey, count, at: clock });
      return f;
    });
    const aFleet = await fleet(a.characterId, 'qianliya', 1);
    const bFleet = await fleet(b.characterId, 'ns_03', 2);
    const battles = battlesOf(game);
    const id = (await battles.openBattle(systemId, [aFleet], [bFleet], { label: '守方', squads: [] }))!;
    const battle = battles.live.get(id)!;
    const st = battle.saved.state;
    st.startDistance = 12_000;
    for (const side of st.sides) for (const force of side.forces) force.retreatAt = 1;
    const sys = game.universe.activate(systemId);
    const ships = (fleetId: number) => handoffOf(game).shipsOf(id, fleetId).map((id) => sys.ship(id)!);
    const hold = () => {
      for (const [fleetId, ownerId] of [[aFleet.id, a.characterId], [bFleet.id, b.characterId]]) {
        const [ship] = ships(fleetId);
        expect(sys.ai.order(sys, ownerId, [ship.squadronId!], { kind: 'moveTo', pos: ship.pos })).toBeNull();
      }
    };
    const lock = (source: ShipEntity, target: ShipEntity) => expect(sys.lock(source.id, target.id)).toBeNull();
    const ecm = (source: ShipEntity, target: ShipEntity) => {
      const module = source.modules.find((module) => module.type.family === 'ecm')!;
      expect(isLocked(sys, source, target.id)).toBe(true);
      expect(sys.activateModule(source.id, module.slot, target.id, true)).toBeNull();
      sys.step(0.5);
      expect(jammed(target, sys.time)).toBe(true);
      expect(target.locks).toHaveLength(0);
      return module.nextCycleAt;
    };

    await battles.switchTo(battle, 'realtime');
    hold();
    const [carrier] = ships(aFleet.id);
    const [first, second] = ships(bFleet.id);
    lock(carrier, first);
    lock(first, carrier);
    lock(second, carrier);
    for (let i = 0; i < 12 && ![carrier, first, second].every((ship) => isLocked(sys, ship, ship === carrier ? first.id : carrier.id)); i++) sys.step(1);
    expect(isLocked(sys, carrier, first.id)).toBe(true);
    expect(isLocked(sys, first, carrier.id)).toBe(true);
    const intrusion = first.modules.find((module) => module.type.family === 'intrusionLink')!;
    expect(activate(sys, first.id, intrusion.slot, carrier.id, false, { intrusionEffect: 'breakLink' })).toBeNull();
    for (let i = 0; i < 80 && !craftLinkBroken(carrier, sys.time); i++) {
      directNpcCraft(sys, carrier, first);
      sys.step(0.5);
    }
    expect(craftLinkBroken(carrier, sys.time)).toBe(true);
    expect(liveBattleCraft(sys, [carrier.id]).some((unit) => unit.kind === 'subcraft')).toBe(true);
    const releaseLink = sys.time + craftLinkBreakRemaining(carrier, sys.time);

    const releaseFirst = ecm(first, carrier);
    lock(carrier, first);
    expect(sys.lock(carrier.id, second.id)?.code).toBe('ILLEGAL_TARGET');
    for (let i = 0; i < 5; i++) sys.step(1);
    const releaseSecond = ecm(second, carrier);
    lock(carrier, second);

    const before = sys.time;
    clock += NO_PLAYER_MS + 1;
    await battles.tick();
    expect(battle.mode).toBe('numeric');
    const q = st.sides[0].squads[0];
    const ns = st.sides[1].squads[0];
    const savedAt = st.round * ROUND_S;
    expect(q.engagement?.linkUntil).toBeCloseTo(savedAt + releaseLink - before);
    expect(q.engagement?.observedJams).toEqual([
      { source: { squadId: ns.id, slot: 0 }, until: savedAt + releaseFirst - before },
      { source: { squadId: ns.id, slot: 1 }, until: savedAt + releaseSecond - before },
    ]);

    clock += ROUND_S * 1_000;
    await battles.tick();
    expect(st.round * ROUND_S).toBe(savedAt + ROUND_S);
    await battles.switchTo(battle, 'realtime');
    hold();
    const [returned] = ships(aFleet.id);
    const [returnedFirst, returnedSecond] = ships(bFleet.id);
    expect(returned.id).not.toBe(carrier.id);
    expect(craftLinkBroken(returned, sys.time)).toBe(true);
    lock(returned, returnedFirst);
    lock(returned, returnedSecond);
    const liveAt = sys.time;
    const runUntil = (at: number) => {
      while (sys.time < at) sys.step(Math.min(1, at - sys.time));
    };
    const firstLeft = releaseFirst - before - ROUND_S;
    const secondLeft = releaseSecond - before - ROUND_S;
    runUntil(liveAt + firstLeft + 0.125);
    expect(sys.lock(returned.id, returnedFirst.id)?.code).toBe('ILLEGAL_TARGET');
    lock(returned, returnedSecond);
    expect(jammed(returned, sys.time)).toBe(true);
    expect(craftLinkBroken(returned, sys.time)).toBe(false);
    runUntil(liveAt + secondLeft + 0.125);
    expect(jammed(returned, sys.time)).toBe(false);
    lock(returned, returnedFirst);
  } finally {
    await game.shutdown();
    await db.close();
  }
});
