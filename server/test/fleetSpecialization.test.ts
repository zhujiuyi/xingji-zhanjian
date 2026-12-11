import { expect, it } from 'vitest';
import { MsgType } from '@xj/shared/protocol/messages';
import { CREW_SERVICE } from '@xj/shared/formulas/crew';
import { battlesOf } from '../src/battle/index';
import { insertFleet, insertSquadron, squadronsOf } from '../src/military/fleetRepo';
import { militaryOf } from '../src/military/index';
import { makePlayer, startGame, stopGame, TestClient } from './gameHelpers';
import { dealDamage } from '../src/space/combat';

it('keeps a named fleet group after reconnecting and selects its fleets for the normal strategic order', async () => {
  const g = await startGame({ tickMs: 0 });
  let client: TestClient | undefined;
  try {
    const player = await makePlayer(g.game, '星路联队长');
    const { id: home } = g.game.map.stations[(await g.game.characterOf(player.characterId)).clone_base_station_id];
    const systemId = g.game.map.stations[home].systemId;
    const fleetIds = await g.db.tx(async (q) => {
      const ids = [];
      for (const name of ['探路队', '后卫队']) {
        const fleet = await insertFleet(q, {
          ownerId: player.characterId,
          name,
          systemId,
          stationId: home,
          at: g.game.now(),
          rentPaidUntil: g.game.now() + 86_400_000,
        });
        await insertSquadron(q, { fleetId: fleet.id, typeKey: 'shuttle_spear', count: 1, at: g.game.now() });
        ids.push(fleet.id);
      }
      return ids;
    });
    client = await TestClient.connect(g.port, player.username, player.password);
    await client.waitFor((f) => f.type === MsgType.Welcome);
    const saved = await client.request(MsgType.FleetGroupEdit, { action: 'save', name: '星路联队', fleetIds });
    expect(saved.type, JSON.stringify(saved.payload)).toBe(MsgType.Ok);
    client.close();
    client = await TestClient.connect(g.port, player.username, player.password);
    await client.waitFor((f) => f.type === MsgType.Welcome);
    const { groups } = (await client.request(MsgType.FleetGroupsQuery)).payload as {
      groups: { id: number; name: string; fleetIds: number[] }[];
    };
    expect(groups).toEqual([{ id: expect.any(Number), name: '星路联队', fleetIds }]);
    const destination = g.game.map.gates[g.game.map.systems[systemId].gateIds[0]].destSystemId;
    const ordered = await client.request(MsgType.StrategicOrderSet, {
      fleetIds: groups[0].fleetIds,
      order: { kind: 'move', systemId: destination },
    });
    expect(ordered.type, JSON.stringify(ordered.payload)).toBe(MsgType.Ok);
    const deleted = await client.request(MsgType.FleetGroupEdit, { action: 'delete', id: groups[0].id });
    expect(deleted.payload).toEqual({ groups: [] });
  } finally {
    client?.close();
    await stopGame(g);
  }
});

it('promotes a surviving crew after a real battle and drops the destroyed hull’s crew record', async () => {
  const g = await startGame({ tickMs: 0 });
  try {
    const a = await makePlayer(g.game, '晋升舰长');
    const b = await makePlayer(g.game, '训练对手');
    const systemId = g.game.map.stations[(await g.game.characterOf(a.characterId)).clone_base_station_id].systemId;
    const now = g.game.now();
    const setup = (ownerId: number, crewService: number[]) =>
      g.db.tx(async (q) => {
        const f = await insertFleet(q, { ownerId, name: '训练舰队', systemId, stationId: null, at: now, rentPaidUntil: now + 86_400_000 });
        await insertSquadron(q, { fleetId: f.id, typeKey: 'long_ji', count: crewService.length, crewService, at: now });
        return f;
      });
    const attackers = await setup(a.characterId, [CREW_SERVICE.elite, CREW_SERVICE.veteran - 1]);
    const defenders = await setup(b.characterId, [CREW_SERVICE.regular]);
    const battles = battlesOf(g.game);
    const battleId = await battles.openBattle(systemId, [attackers], [defenders], { label: '训练对手', squads: [] });
    const battle = battles.live.get(battleId!)!;
    const system = g.game.universe.activate(systemId);
    await battles.switchTo(battle, 'realtime');
    const ships = system.ships().filter((s) => s.wreckFleetId === attackers.id);
    const foe = system.ships().find((s) => s.wreckFleetId === defenders.id)!;
    expect(ships.map((s) => s.skillLevel)).toEqual([5, 3]);
    const area = new Set<number>();
    dealDamage(system, foe, foe.id, ships[0], { kin: 1e6, therm: 0, exp: 0, cor: 0 }, area);
    dealDamage(system, ships[1], ships[1].id, foe, { kin: 1, therm: 0, exp: 0, cor: 0 }, area);
    system.time += 2;
    dealDamage(system, ships[1], ships[1].id, foe, { kin: 1e6, therm: 0, exp: 0, cor: 0 }, area);
    await battles.tick();
    const [remaining] = await squadronsOf(g.db, [attackers.id]);
    expect(remaining).toMatchObject({ count: 1, crew_service: [CREW_SERVICE.veteran] });
    const fleet = (await militaryOf(g.game).fleets.overview(a.characterId)).fleets.find((f) => f.id === attackers.id);
    expect(fleet?.squadrons[0].crewMix).toEqual({ veteran: 1 });
  } finally {
    await stopGame(g);
  }
});
