import { setImmediate, setTimeout } from 'node:timers/promises';
import { MsgType } from '@xj/shared/protocol/messages';
import type { AnomalyQueryResult } from '@xj/shared/pve/types';
import { expect, it } from 'vitest';
import { battlesOf } from '../src/battle/index';
import { openDb } from '../src/db/db';
import { addBalance } from '../src/db/repos/walletRepo';
import { GameServer } from '../src/game';
import { militaryOf } from '../src/military/index';
import { fleetById, squadronsOf } from '../src/military/fleetRepo';
import { makePlayer, map, TestClient } from './gameHelpers';
import { pack, seededRng } from './helpers';

it('deploys leased ships to a public anomaly, charges only survivors and returns the saved roster', async () => {
  // 设置此变量时只使用专用测试库，测试会运行迁移并创建一个真实角色。
  const url = process.env.M8_ANOMALY_TEST_PG_URL;
  const db = await openDb(url ? { kind: 'postgres', url } : { kind: 'pglite', dataDir: null });
  let now = Date.UTC(2026, 11, 15, 12);
  const create = () => new GameServer({ db, pack, map, port: 0, tickMs: 0, rng: seededRng(18), now: () => now, log: () => {} });
  let game = create();
  let client: TestClient | undefined;
  try {
    const port = await game.start();
    const pilot = await makePlayer(game, '公开异常舰队验收', 'nomos', { skills: 'starter', background: 'wanderer' });
    const charId = pilot.characterId;
    await db.tx((q) => addBalance(q, 'character', charId, 90_000, 'F10', undefined, now));
    client = await TestClient.connect(port, pilot.username, pilot.password);
    await client.waitFor((frame) => frame.type === MsgType.Welcome);
    const request = async <T>(type: MsgType, payload?: object): Promise<T> => {
      const frame = await client!.request(type, payload);
      expect(frame.type, MsgType[type] + ' ' + JSON.stringify(frame.payload)).toBe(MsgType.Ok);
      return frame.payload as T;
    };
    const advance = async (predicate: () => boolean, limit: number): Promise<void> => {
      for (let i = 0; !predicate() && i < limit; i++) {
        now += 1000;
        await game.tick();
        await game.scheduler.runDue(now);
        await setImmediate();
      }
      expect(predicate()).toBe(true);
    };
    const binding = (fleetId: number) => db.query<{ roster: { ships: { s: number; a: number; h: number; crewService: number }[] }[] }>(
      'select roster from anomaly_fleet_deployment where fleet_id=$1', [fleetId]);
    const ledger = (code: string) => db.query<{ amount: number; ref_type: string }>(
      'select amount,ref_type from wallet_ledger where wallet_key=$1 and code=$2 order by id', ['character:' + charId + ':1', code]);
    const { id: fleetId } = await request<{ id: number }>(MsgType.FleetRecruit, { typeKey: 'shuttle_spear', count: 2, payWith: 'coins' });
    const undock = client.frames.length;
    await request(MsgType.Undock);
    await client.waitFor((frame) => frame.type === MsgType.SystemEnter && (frame.payload as { dockedStationId?: number }).dockedStationId == null, 5000, undock);
    const { sys, ship } = game.universe.locate(game.sessions.get(charId)!.shipId!)!;
    await request(MsgType.StrategicOrderSet, { fleetIds: [fleetId], order: { kind: 'follow', targetCharId: charId } });
    const query = () => request<AnomalyQueryResult>(MsgType.AnomalyQuery);
    const initial = await query();
    const site = initial.sites.find(({ tier, name }) => tier === 1 && name.includes('无旗者藏身处'))!;
    expect(initial.fleets?.eligible).toEqual([expect.objectContaining({ id: fleetId, ships: 2 })]);
    await request(MsgType.WarpTo, { target: site.beaconId, landing: 50_000 });
    const hostiles = () => sys.ships().filter((actor) => actor.threat?.anomaly?.id === site.id);
    await advance(() => !ship.warp && ship.cmd.kind !== 'warp' && hostiles().length > 0, 100);
    const deployed = () => [...sys.ai.squadrons.values()].filter((squad) => squad.owner === charId && squad.anomalySiteId === site.id);
    const deploy = () => request(MsgType.AnomalyFleet, { kind: 'deploy', siteId: site.id, fleetId });

    await deploy();
    expect(deployed()).toHaveLength(1);
    expect((await fleetById(db, fleetId))?.status).toBe('combat');
    expect(await binding(fleetId)).toHaveLength(1);
    await deploy();
    expect(deployed()).toHaveLength(1);
    const current = await query();
    expect(current.fleets?.deployed).toEqual([expect.objectContaining({ id: fleetId, siteId: site.id, recalling: false })]);
    expect(current.fleets?.eligible).toEqual([]);
    expect(battlesOf(game).battleIn(sys.layout.systemId)).toBeUndefined();

    const present = () => deployed().flatMap(({ shipIds }) => shipIds.filter((id) => sys.ship(id)));
    expect(present()).toHaveLength(2);
    await advance(() => present().length < 2, 400);
    expect(present()).toHaveLength(1);
    const [combatState] = await binding(fleetId);
    expect(combatState.roster[0].ships).toHaveLength(1);
    expect(combatState.roster[0].ships[0].crewService).toBeGreaterThan(0);
    expect((await squadronsOf(db, [fleetId]))[0].count).toBe(2);
    expect(await ledger('F01')).toContainEqual({ amount: 600, ref_type: 'threatKill' });

    const rent = await fleetById(db, fleetId);
    now = rent!.rent_paid_until;
    await militaryOf(game).fleets.collectRent();
    const rentCharges = [{ amount: -40_000, ref_type: 'fleet' }, { amount: -20_000, ref_type: 'fleet' }];
    expect(await ledger('S10')).toEqual(rentCharges);

    await request(MsgType.AnomalyFleet, { kind: 'recall', fleetId });
    expect(deployed()[0].order).toEqual({ kind: 'retreat' });
    await advance(() => deployed().length === 0, 25);
    expect(await binding(fleetId)).toEqual([]);
    expect((await fleetById(db, fleetId))?.status).toBe('garrison');
    expect((await squadronsOf(db, [fleetId]))[0].count).toBe(1);

    await deploy();
    expect(present()).toHaveLength(1);
    const paidBounties = await ledger('F01');
    const [last] = await binding(fleetId);
    const living = last.roster.flatMap(({ ships }) => ships);
    expect(living).toHaveLength(1);
    const [survivor] = living;
    expect(survivor.crewService).toBeGreaterThan(0);

    await game.shutdown();
    client = undefined;
    expect(await binding(fleetId)).toEqual([last]);
    game = create();
    await game.start();
    expect(await binding(fleetId)).toEqual([]);
    expect((await fleetById(db, fleetId))?.status).toBe('garrison');
    const [returned] = await squadronsOf(db, [fleetId]);
    expect(returned).toMatchObject({
      count: 1,
      hp_pool: { shield: survivor.s, armor: survivor.a, hull: survivor.h },
      crew_service: [survivor.crewService],
    });
    expect(await ledger('S10')).toEqual(rentCharges);
    expect(await ledger('F01')).toEqual(paidBounties);
  } finally {
    client?.close();
    if (client) for (let i = 0; !client.closed && i < 50; i++) await setTimeout(5);
    await game.shutdown();
    await db.close();
  }
});
