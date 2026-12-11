import { setImmediate } from 'node:timers/promises';
import { recoveredDroneStock } from '@xj/shared/formulas/aircraft';
import { MsgType } from '@xj/shared/protocol/messages';
import type { AnomalyQueryResult } from '@xj/shared/pve/types';
import { expect, it, vi } from 'vitest';
import { anomalyFleetDeployment } from '../src/anomaly/repo';
import { openDb } from '../src/db/db';
import { addBalance } from '../src/db/repos/walletRepo';
import { GameServer } from '../src/game';
import { militaryOf } from '../src/military/index';
import { fleetById, squadronsOf } from '../src/military/fleetRepo';
import { dealDamage } from '../src/space/combat';
import { craftOwnerShip, snapshotNpcDrones } from '../src/space/craft';
import { giveRank, M3_HIRE_RANK } from './factionHelpers';
import { makePlayer, map, TestClient } from './gameHelpers';
import { pack, seededRng } from './helpers';

it.each([
  ['junu', 'drone_light'],
  ['dizhu', 'drone_medium'],
])('keeps the actual leased %s drone stock across combat, recall, renewal and restart', async (typeKey, droneKey) => {
  const db = await openDb({ kind: 'pglite', dataDir: null });
  let now = Date.UTC(2026, 11, 15, 12);
  const create = () => new GameServer({ db, pack, map, port: 0, tickMs: 0, rng: seededRng(18), now: () => now, log: () => {} });
  let game = create();
  let client: TestClient | undefined;
  try {
    const port = await game.start();
    const pilot = await makePlayer(game, typeKey === 'junu' ? '巨弩无人机验收' : '砥柱无人机验收', 'nomos', { skills: 'starter', background: 'wanderer' });
    await giveRank(game, pilot.characterId, M3_HIRE_RANK);
    await db.tx((q) => addBalance(q, 'character', pilot.characterId, 4_000_000, 'F10', undefined, now));
    const connect = async (port: number) => {
      client = await TestClient.connect(port, pilot.username, pilot.password);
      await client.waitFor((frame) => frame.type === MsgType.Welcome);
    };
    const request = async <T>(type: MsgType, payload?: object): Promise<T> => {
      const frame = await client!.request(type, payload);
      expect(frame.type, MsgType[type] + ' ' + JSON.stringify(frame.payload)).toBe(MsgType.Ok);
      return frame.payload as T;
    };
    const advance = async (predicate: () => boolean, limit: number): Promise<void> => {
      for (let i = 0; i < limit && !predicate(); i++) {
        now += 1_000;
        await game.tick();
        await game.scheduler.runDue(now);
        await setImmediate();
      }
      expect(predicate()).toBe(true);
    };
    const location = () => game.universe.locate(game.sessions.get(pilot.characterId)!.shipId!)!;
    const savedSquad = async (fleetId: number) => (await squadronsOf(db, [fleetId]))[0];
    await connect(port);
    const { id: fleetId } = await request<{ id: number }>(MsgType.FleetRecruit, { typeKey, count: 1, payWith: 'coins' });
    const undock = client!.frames.length;
    await request(MsgType.Undock);
    await client!.waitFor((frame) => frame.type === MsgType.SystemEnter && (frame.payload as { dockedStationId?: number }).dockedStationId == null, 5000, undock);
    await request(MsgType.StrategicOrderSet, { fleetIds: [fleetId], order: { kind: 'follow', targetCharId: pilot.characterId } });
    const query = () => request<AnomalyQueryResult>(MsgType.AnomalyQuery);
    const initial = await query();
    expect(initial.fleets?.eligible).toContainEqual(expect.objectContaining({ id: fleetId, ships: 1 }));
    const site = initial.sites.find(({ tier, name }) => tier === 1 && name.includes('无旗者藏身处'))!;
    await request(MsgType.WarpTo, { target: site.beaconId, landing: 50_000 });
    const hostiles = () => location().sys.ships().filter((ship) => ship.threat?.anomaly?.id === site.id);
    await advance(() => !location().ship.warp && location().ship.cmd.kind !== 'warp' && hostiles().length > 0, 100);
    const deploy = () => request(MsgType.AnomalyFleet, { kind: 'deploy', siteId: site.id, fleetId });
    const escort = () => {
      const { sys } = location();
      const squad = [...sys.ai.squadrons.values()].find((entry) => entry.owner === pilot.characterId && entry.anomalySiteId === site.id);
      return squad && sys.ship(squad.shipIds[0]);
    };
    const flyers = (parentId = escort()?.id) => {
      const { sys } = location();
      return parentId == null ? [] : sys.ships().filter((ship) => ship.typeKey === droneKey && craftOwnerShip(sys, ship.id)?.id === parentId);
    };
    const remaining = () => recoveredDroneStock(snapshotNpcDrones(location().sys, escort()!)!)[droneKey] ?? 0;
    await deploy();
    expect(remaining()).toBe(5);
    const { sys } = location();
    const firstEscortId = escort()!.id;
    const step = sys.step.bind(sys);
    let droneHit = false;
    const observer = vi.spyOn(sys, 'step').mockImplementation((dt) => {
      const siteTargets = new Set(hostiles().map((hostile) => hostile.id));
      const result = step(dt);
      droneHit ||= result.combat.some((event) => event.kind === 'fire' && event.weapon === droneKey && event.dmg > 0
        && craftOwnerShip(sys, event.src)?.id === firstEscortId && siteTargets.has(event.dst));
      return result;
    });
    await advance(() => droneHit && flyers().length > 0 && hostiles().length > 0, 200);
    observer.mockRestore();
    const beforeLoss = remaining();
    const [hostile] = hostiles();
    const [drone] = flyers();
    // 一次敌方战损走真实伤害和击毁结算，方便精确核对库存。
    dealDamage(sys, hostile, hostile.id, drone, { kin: 6_000, therm: 0, exp: 0, cor: 0 }, new Set());
    expect(sys.ship(drone.id)).toBeUndefined();
    expect(remaining()).toBe(beforeLoss - 1);
    await request(MsgType.AnomalyFleet, { kind: 'recall', fleetId });
    await advance(() => !escort(), 25);
    expect(flyers(firstEscortId)).toHaveLength(0);
    const returned = await savedSquad(fleetId);
    const afterRecall = returned.drone_stock![0]![droneKey];
    expect(afterRecall).toBeGreaterThan(0);
    expect(afterRecall).toBeLessThanOrEqual(beforeLoss - 1);
    expect(returned.count).toBe(1);
    expect(returned.crew_service?.[0]).toBeGreaterThan(0);

    const row = (await fleetById(db, fleetId))!;
    now = row.rent_paid_until;
    await militaryOf(game).fleets.collectRent();
    expect((await savedSquad(fleetId)).drone_stock).toEqual(returned.drone_stock);
    const rents = await db.query<{ amount: number }>(
      "select amount from wallet_ledger where wallet_key=$1 and code='S10' order by id", ['character:' + pilot.characterId + ':1']);
    expect(rents).toHaveLength(2);
    expect(rents[1].amount).toBe(rents[0].amount);

    await deploy();
    expect(remaining()).toBe(afterRecall);
    await advance(() => flyers().length > 0, 40);
    const inCombat = (await anomalyFleetDeployment(db, fleetId))!.roster[0].ships[0];
    const afterRestart = recoveredDroneStock(inCombat.drones!);
    expect(afterRestart[droneKey]).toBeLessThanOrEqual(afterRecall);
    await game.shutdown();
    client = undefined;
    game = create();
    const nextPort = await game.start();
    expect(await anomalyFleetDeployment(db, fleetId)).toBeUndefined();
    const recovered = await savedSquad(fleetId);
    expect(recovered).toMatchObject({
      count: 1, crew_service: [inCombat.crewService], drone_stock: [afterRestart],
      hp_pool: { shield: inCombat.s, armor: inCombat.a, hull: inCombat.h },
    });
    await connect(nextPort);
    await client!.waitFor((frame) => frame.type === MsgType.SystemEnter);
    await deploy();
    expect(remaining()).toBe(afterRestart[droneKey]);
  } finally {
    client?.close();
    await game.shutdown();
    await db.close();
  }
});
