import { ROUND_S } from '@xj/shared/formulas/battle';
import { dist } from '@xj/shared/math/vec3';
import { expect, it } from 'vitest';
import { battlesOf, handoffOf, NO_PLAYER_MS } from '../src/battle/index';
import { openDb } from '../src/db/db';
import { GameServer } from '../src/game';
import { insertFleet, insertSquadron } from '../src/military/fleetRepo';
import { isLocked } from '../src/space/targeting';
import { makePlayer, map } from './gameHelpers';
import { pack } from './helpers';

it('keeps a titan stationary during charge and preserves its target and cooldown through both modes', async () => {
  let clock = Date.UTC(2026, 11, 13, 12);
  const db = await openDb({ kind: 'pglite', dataDir: null });
  const game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: () => 0, log: () => {}, now: () => clock });
  try {
    await game.start();
    const a = await makePlayer(game, '泰坦交接甲');
    const b = await makePlayer(game, '泰坦交接乙');
    const systemId = Object.values(map.systems).find((system) => system.band === 'null')!.id;
    const fleet = (ownerId: number, typeKey: string) => db.tx(async (q) => {
      const f = await insertFleet(q, { ownerId, name: '超武交接', systemId, stationId: null, at: clock, rentPaidUntil: clock + 86_400_000 });
      await insertSquadron(q, { fleetId: f.id, typeKey, count: 1, at: clock });
      return f;
    });
    const attacker = await fleet(a.characterId, 'qingtian');
    const defender = await fleet(b.characterId, 'yongzhou');
    const battles = battlesOf(game);
    const id = (await battles.openBattle(systemId, [attacker], [defender], { label: '守方', squads: [] }))!;
    const battle = battles.live.get(id)!;
    const st = battle.saved.state;
    st.startDistance = 20_000;
    for (const side of st.sides) for (const fleet of side.forces) fleet.retreatAt = 1;
    const sys = game.universe.activate(systemId);
    const hull = (fleetId: number) => sys.ship(handoffOf(game).shipsOf(id, fleetId)[0])!;
    const hold = () => {
      for (const [f, player] of [[attacker, a], [defender, b]] as const) {
        const ship = hull(f.id);
        expect(sys.ai.order(sys, player.characterId, [ship.squadronId!], { kind: 'moveTo', pos: ship.pos })).toBeNull();
      }
    };

    await battles.switchTo(battle, 'realtime');
    hold();
    let gunner = hull(attacker.id);
    let target = hull(defender.id);
    expect(sys.lock(gunner.id, target.id)).toBeNull();
    for (let i = 0; i < 30 && !isLocked(sys, gunner, target.id); i++) sys.step(1);
    expect(isLocked(sys, gunner, target.id)).toBe(true);
    const slot = gunner.modules.findIndex((module) => module.type.family === 'superweapon');
    expect(slot).toBeGreaterThanOrEqual(0);
    expect(sys.activateModule(gunner.id, gunner.modules[slot].slot, target.id)).toBeNull();
    for (let i = 0; i < 7; i++) sys.step(1);
    const remaining = gunner.modules[slot].nextCycleAt - sys.time;
    expect(remaining).toBe(23);

    clock += NO_PLAYER_MS + 1;
    await battles.tick();
    expect(battle.mode).toBe('numeric');
    const q = st.sides[0].squads[0];
    const targetQ = st.sides[1].squads[0];
    const savedAt = st.round * ROUND_S;
    const initialPos = q.position!;
    expect(q.engagement?.weaponTargets?.[slot]).toBe(`${targetQ.id}:0`);
    expect(q.engagement?.activeUntil[slot]).toBeCloseTo(savedAt + remaining);
    clock += ROUND_S * 1_000;
    await battles.tick();
    expect(dist(q.position!, initialPos)).toBeLessThan(1e-6);
    await battles.switchTo(battle, 'realtime');
    hold();
    gunner = hull(attacker.id);
    target = hull(defender.id);
    expect(gunner.modules[slot].targetId).toBe(target.id);
    expect(gunner.modules[slot].nextCycleAt - sys.time).toBeCloseTo(remaining - ROUND_S);
    const shots = [];
    for (let i = 0; i < remaining - ROUND_S; i++) shots.push(...sys.step(1).combat);
    expect(shots.filter((event) => event.kind === 'fire' && event.weapon === 'superweapon')).toMatchObject([{ dst: target.id }]);
    const cooldown = (gunner.modules[slot].superReadyAt ?? 0) - sys.time;
    expect(cooldown).toBe(900);
    expect(battles.live.has(id)).toBe(true);

    clock += NO_PLAYER_MS + 1;
    await battles.tick();
    expect(battle.mode).toBe('numeric');
    expect(q.engagement?.activeUntil[slot]).toBe(0);
    expect(q.engagement?.due[slot]).toBeCloseTo(st.round * ROUND_S + cooldown);
    await battles.switchTo(battle, 'realtime');
    gunner = hull(attacker.id);
    expect(gunner.modules[slot].active).toBe(false);
    expect((gunner.modules[slot].superReadyAt ?? 0) - sys.time).toBeCloseTo(cooldown);
  } finally {
    await game.shutdown();
    await db.close();
  }
});
