import { ROUND_S } from '@xj/shared/formulas/battle';
import { expect, it } from 'vitest';
import { battlesOf, handoffOf, NO_PLAYER_MS } from '../src/battle/index';
import { openDb } from '../src/db/db';
import { GameServer } from '../src/game';
import { insertFleet, insertSquadron } from '../src/military/fleetRepo';
import { phaseBlink, routeBlocksLock, routeBlocksWeapon, routeModuleReadyAt } from '../src/space/routeMechanics';
import { isLocked } from '../src/space/targeting';
import { makePlayer, map } from './gameHelpers';
import { pack, seededRng } from './helpers';

it('retains a live phase evade, acquired lock and both cooldowns across battle modes', async () => {
  let clock = Date.UTC(2026, 11, 13, 12);
  const db = await openDb({ kind: 'pglite', dataDir: null });
  const game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(3), log: () => {}, now: () => clock });
  try {
    await game.start();
    const first = await makePlayer(game, '相位交接甲');
    const second = await makePlayer(game, '相位交接乙');
    const systemId = Object.values(map.systems).find((entry) => entry.faction === 'yaoguang')!.id;
    const fleet = (ownerId: number, typeKey: string) => db.tx(async (q) => {
      const row = await insertFleet(q, { ownerId, name: '相位交接中队', systemId, stationId: null, at: clock, rentPaidUntil: clock + 86_400_000 });
      await insertSquadron(q, { fleetId: row.id, typeKey, count: 1, at: clock });
      return row;
    });
    const a = await fleet(first.characterId, 'chengxin');
    const b = await fleet(second.characterId, 'zhaobi');
    const battles = battlesOf(game);
    const id = (await battles.openBattle(systemId, [a], [b], { label: '守方', squads: [] }))!;
    const battle = battles.live.get(id)!;
    battle.saved.state.startDistance = 2_500;
    for (const side of battle.saved.state.sides) for (const force of side.forces) force.retreatAt = 1;
    const sys = game.universe.activate(systemId);
    const ship = (fleetId: number) => sys.ship(handoffOf(game).shipsOf(id, fleetId)[0])!;
    const blink = () => {
      const phase = ship(a.id);
      const module = phase.modules.find(({ type }) => type.family === 'phaseBlink')!;
      return phaseBlink(sys, phase, module.type, { x: 0, y: 0, z: 1 }, 5_500, false);
    };
    const cooldown = () => routeModuleReadyAt(ship(a.id), 'phaseEvade') - sys.time;
    const toNumeric = async () => {
      clock += NO_PLAYER_MS + 1;
      await battles.tick();
      expect(battle.mode).toBe('numeric');
    };

    await battles.switchTo(battle, 'realtime');
    expect(sys.lock(ship(a.id).id, ship(b.id).id)).toBeNull();
    for (let i = 0; i < 12 && !isLocked(sys, ship(a.id), ship(b.id).id); i++) sys.step(1);
    expect(isLocked(sys, ship(a.id), ship(b.id).id)).toBe(true);
    expect(blink()).toBeNull();
    sys.step(0.5);
    const phase = ship(a.id);
    const evade = phase.modules.find(({ type }) => type.family === 'phaseEvade')!;
    expect(sys.activateModule(phase.id, evade.slot)).toBeNull();
    expect(routeBlocksLock(phase, sys.time)).toBe(true);
    const before = cooldown();

    await toNumeric();
    await battles.switchTo(battle, 'realtime');
    expect(routeBlocksWeapon(ship(a.id), sys.time)).toBe(true);
    expect(routeBlocksLock(ship(a.id), sys.time)).toBe(true);
    expect(isLocked(sys, ship(a.id), ship(b.id).id)).toBe(true);
    expect(blink()?.code).toBe('ON_COOLDOWN');
    expect(cooldown()).toBeCloseTo(before);

    await toNumeric();
    clock += ROUND_S * 1_000;
    await battles.tick();
    await battles.switchTo(battle, 'realtime');
    expect(routeBlocksWeapon(ship(a.id), sys.time)).toBe(false);
    expect(routeBlocksLock(ship(a.id), sys.time)).toBe(false);
    expect(blink()?.code).toBe('ON_COOLDOWN');
    expect(cooldown()).toBeCloseTo(before - ROUND_S);
  } finally {
    await game.shutdown();
    await db.close();
  }
});
