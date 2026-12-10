import { ROUND_S } from '@xj/shared/formulas/battle';
import { numericPhaseAnchored } from '@xj/shared/formulas/numericEngagement';
import { expect, it } from 'vitest';
import { battlesOf, handoffOf, NO_PLAYER_MS } from '../src/battle/index';
import { openDb } from '../src/db/db';
import { GameServer } from '../src/game';
import { insertFleet, insertSquadron } from '../src/military/fleetRepo';
import { phaseAnchored } from '../src/space/craft';
import { makePlayer, map } from './gameHelpers';
import { pack, seededRng } from './helpers';

it('carries a phase anchor through a warm handoff with its real remaining arming time', async () => {
  const fit = { ...pack.fittings.fit_jianbi_std, bays: { deploy_light_turret: 1, deploy_phase_anchor: 1 } };
  const fixture = { ...pack, fittings: { ...pack.fittings, [fit.key]: fit } };
  let clock = Date.UTC(2026, 11, 13, 12);
  const db = await openDb({ kind: 'pglite', dataDir: null });
  const game = new GameServer({ port: 0, pack: fixture, map, db, tickMs: 0, rng: seededRng(3), log: () => {}, now: () => clock });
  try {
    await game.start();
    const attack = await makePlayer(game, '锚塔交接甲');
    const defend = await makePlayer(game, '锚塔交接乙');
    const systemId = Object.values(map.systems).find((entry) => entry.faction === 'yaoguang')!.id;
    const makeFleet = async (ownerId: number, typeKey: string) => db.tx(async (q) => {
      const fleet = await insertFleet(q, { ownerId, name: '相位交接中队', systemId, stationId: null, at: clock, rentPaidUntil: clock + 86_400_000 });
      await insertSquadron(q, { fleetId: fleet.id, typeKey, count: 1, at: clock });
      return fleet;
    });
    const a = await makeFleet(attack.characterId, 'jianbi');
    const b = await makeFleet(defend.characterId, 'chengxin');
    const battles = battlesOf(game);
    const id = (await battles.openBattle(systemId, [a], [b], { label: '守方', squads: [] }))!;
    const battle = battles.live.get(id)!;
    const state = battle.saved.state;
    clock += ROUND_S * 1000;
    await battles.tick();
    const tower = state.sides[0].squads[0].emplacements![0];
    expect(tower.typeKey).toBe('deploy_phase_anchor');

    const sys = game.universe.activate(systemId);
    await battles.switchTo(battle, 'realtime');
    const landing = handoffOf(game);
    const phaseId = landing.shipsOf(id, b.id)[0];
    const turretId = landing.shipsOf(id, a.id)[0];
    sys.setSpeed(phaseId, 0);
    sys.setSpeed(turretId, 0);
    const phase = sys.ship(phaseId)!;
    expect(phaseAnchored(sys, phase)).toBe(false);
    const arming = Math.ceil(tower.deployReadyAt! - state.round * ROUND_S);
    for (let i = 0; i < arming; i++) sys.step(1);
    expect(phaseAnchored(sys, phase)).toBe(true);

    clock += NO_PLAYER_MS + 1;
    await battles.tick();
    expect(battle.mode).toBe('numeric');
    const h = state.sides[1].squads[0].ships[0];
    expect(numericPhaseAnchored(state.sides[0], h.position, state.round * ROUND_S)).toBe(true);
  } finally {
    await game.shutdown();
    await db.close();
  }
});
