import { ROUND_S } from '@xj/shared/formulas/battle';
import { pointDefenseSpec } from '@xj/shared/formulas/deployables';
import { expect, it } from 'vitest';
import { battlesOf, handoffOf, NO_PLAYER_MS } from '../src/battle/index';
import { openDb } from '../src/db/db';
import { GameServer } from '../src/game';
import { insertFleet, insertSquadron } from '../src/military/fleetRepo';
import { liveBattleCraft, npcDeploymentStock } from '../src/space/craft';
import { makePlayer, map } from './gameHelpers';
import { pack, seededRng } from './helpers';

it('carries a point-defense tower launched in realtime through arming and its live pulse cycle', async () => {
  const typeKey = 'deploy_point_defense';
  const pulse = pointDefenseSpec(pack.modules[typeKey])!;
  expect(pulse.cycleS).toBe(2);
  const fit = { ...pack.fittings.fit_yingmen_std, bays: { [typeKey]: 2 } };
  const fixture = { ...pack, fittings: { ...pack.fittings, [fit.key]: fit } };
  let clock = Date.UTC(2026, 11, 13, 12);
  const db = await openDb({ kind: 'pglite', dataDir: null });
  const game = new GameServer({ port: 0, pack: fixture, map, db, tickMs: 0, rng: seededRng(3), log: () => {}, now: () => clock });
  try {
    await game.start();
    const owner = await makePlayer(game, '实时点防御甲');
    const enemy = await makePlayer(game, '实时点防御乙');
    const systemId = Object.values(map.systems).find((entry) => entry.faction === 'yaoguang')!.id;
    const fleet = (ownerId: number, typeKey: string) => db.tx(async (q) => {
      const fleet = await insertFleet(q, { ownerId, name: '点防御交接中队', systemId, stationId: null, at: clock, rentPaidUntil: clock + 86_400_000 });
      await insertSquadron(q, { fleetId: fleet.id, typeKey, count: 1, at: clock });
      return fleet;
    });
    const a = await fleet(owner.characterId, 'yingmen');
    const b = await fleet(enemy.characterId, 'long_ji');
    const battles = battlesOf(game);
    const id = (await battles.openBattle(systemId, [a], [b], { label: '守方', squads: [] }))!;
    const battle = battles.live.get(id)!;
    const state = battle.saved.state;
    const squad = state.sides[0].squads[0];
    const sys = game.universe.activate(systemId);
    const parents = () => handoffOf(game).shipsOf(id, a.id);
    const stock = () => npcDeploymentStock(sys.ship(parents()[0])!, typeKey);
    const active = () => sys.ships().filter((ship) => ship.typeKey === typeKey && ship.owner === owner.characterId);
    const readTower = () => {
      const towers = liveBattleCraft(sys, parents()).filter((unit) => unit.typeKey === typeKey);
      expect(towers).toHaveLength(1);
      expect(towers[0].parentId).toBe(parents()[0]);
      return towers[0];
    };
    const toNumeric = async () => {
      clock += NO_PLAYER_MS + 1;
      await battles.tick();
      expect(battle.mode).toBe('numeric');
      expect(active()).toHaveLength(0);
    };

    await battles.switchTo(battle, 'realtime');
    expect(squad.emplacements).toBeUndefined();
    expect(active()).toHaveLength(0);
    expect(stock()).toBe(2);
    for (let i = 0; i < 30 && !active().length; i++) sys.step(1);
    expect(active()).toHaveLength(1);
    expect(stock()).toBe(1);
    active()[0].hp.shield -= 280;
    active()[0].hp.armor -= 310;
    const launched = readTower();
    expect(launched.armingS).toBeGreaterThan(ROUND_S);

    await toNumeric();
    expect(squad.emplacements).toHaveLength(1);
    const tower = squad.emplacements![0];
    expect(tower.typeKey).toBe(typeKey);
    expect(tower.ships).toHaveLength(1);
    expect(squad.ships[0].deploymentStock?.[typeKey]).toBe(1);
    clock += ROUND_S * 1_000;
    await battles.tick();
    await battles.switchTo(battle, 'realtime');
    const arming = readTower();
    expect(stock()).toBe(1);
    expect(arming.position).toEqual(launched.position);
    expect(arming.hp).toEqual(launched.hp);
    expect(arming.armingS).toBeCloseTo(launched.armingS - ROUND_S);
    for (let i = 0; i < Math.ceil(arming.armingS); i++) sys.step(1);
    expect(readTower().cycleInS).toBeCloseTo(pulse.cycleS);
    sys.step(0.5);
    const pulsing = readTower();
    expect(pulsing.armingS).toBe(0);
    expect(pulsing.cycleInS).toBeCloseTo(pulse.cycleS - 0.5);

    await toNumeric();
    expect(tower.ships[0].pointDefenseAt! - state.round * ROUND_S).toBeCloseTo(pulsing.cycleInS!);
    await battles.switchTo(battle, 'realtime');
    const restored = readTower();
    expect(stock()).toBe(1);
    expect(restored.hp).toEqual(pulsing.hp);
    expect(restored.position).toEqual(pulsing.position);
    expect(restored.armingS).toBe(0);
    expect(restored.cycleInS).toBeCloseTo(pulsing.cycleInS!);
    sys.step(0.5);
    expect(readTower().cycleInS).toBeCloseTo(pulse.cycleS - 1);
    sys.step(1);
    expect(readTower().cycleInS).toBeCloseTo(pulse.cycleS);
    expect(active()).toHaveLength(1);
    expect(stock()).toBe(1);
  } finally {
    await game.shutdown();
    await db.close();
  }
});
