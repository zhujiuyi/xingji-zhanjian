import { setImmediate, setTimeout } from 'node:timers/promises';
import { dist } from '@xj/shared/math/vec3';
import type { AgentsView, MissionView, MissionsView } from '@xj/shared/missions/types';
import type { AnomalyQueryResult } from '@xj/shared/pve/types';
import { MsgType, type SystemEnterPayload } from '@xj/shared/protocol/messages';
import { expect, it } from 'vitest';
import { NpcAi } from '../src/ai/npcAi';
import { battlesOf } from '../src/battle/index';
import { openDb } from '../src/db/db';
import { addBalance } from '../src/db/repos/walletRepo';
import { GameServer } from '../src/game';
import { fleetById, squadronsOf } from '../src/military/fleetRepo';
import { taskById } from '../src/missions/repo';
import { canSeeEntity } from '../src/space/entity';
import { giveRank } from './factionHelpers';
import { makePlayer, map, TestClient } from './gameHelpers';
import { pack, seededRng } from './helpers';

it('settles an ordinary private mission completed by its leased wing and keeps the wing private', async () => {
  // 设置变量时使用单独的测试库，测试会运行迁移并建立角色。
  const url = process.env.M8_MISSION_TEST_PG_URL;
  const db = await openDb(url ? { kind: 'postgres', url } : { kind: 'pglite', dataDir: null });
  let now = Date.UTC(2026, 11, 15, 12, 22);
  const game = new GameServer({ db, pack, map, port: 0, tickMs: 0, rng: seededRng(18), now: () => now, log: () => {} });
  const clients: TestClient[] = [];
  try {
    const port = await game.start();
    const create = async (name: string, shipCount: number) => {
      const p = await makePlayer(game, name, 'nomos', { skills: 'starter' });
      const id = p.characterId;
      await giveRank(game, id, 1);
      await db.tx((q) => addBalance(q, 'character', id, 90_000, 'F10', undefined, now));
      const client = await TestClient.connect(port, p.username, p.password);
      clients.push(client);
      await client.waitFor((frame) => frame.type === MsgType.Welcome);
      const request = async <T>(type: MsgType, payload?: object): Promise<T> => {
        const reply = await client.request(type, payload);
        expect(reply.type, MsgType[type] + ' ' + JSON.stringify(reply.payload)).toBe(MsgType.Ok);
        return reply.payload as T;
      };
      const { id: fleetId } = await request<{ id: number }>(MsgType.FleetRecruit, { typeKey: 'shuttle_spear', count: shipCount, payWith: 'coins' });
      const undock = async () => {
        const start = client.frames.length;
        await request(MsgType.Undock);
        await client.waitFor((f) => f.type === MsgType.SystemEnter && (f.payload as SystemEnterPayload).dockedStationId == null, 5000, start);
        await request(MsgType.StrategicOrderSet, { fleetIds: [fleetId], order: { kind: 'follow', targetCharId: id } });
      };
      return { id, client, request, fleetId, undock };
    };
    const advance = async () => {
      now += 1000;
      await game.tick();
      await game.scheduler.runDue(now);
      await setImmediate();
    };
    const pilot = await create('任务助战甲', 3);
    const { agents } = await pilot.request<AgentsView>(MsgType.AgentsQuery);
    const offer = agents.find((a) => !a.blocked && a.offer?.template === 'clear')?.offer;
    expect(offer).toBeDefined();
    const mission = await pilot.request<MissionView>(MsgType.MissionAccept, { missionId: offer!.missionId });
    expect(mission.source).toBe('agent');
    expect(mission.status).toBe('active');

    const observer = await create('任务同区乙', 1);
    await pilot.undock();
    await observer.undock();
    const { sys, ship } = game.universe.locate(game.sessions.get(pilot.id)!.shipId!)!;
    expect(mission.location?.systemId).toBe(sys.layout.systemId);
    expect(game.sessions.get(observer.id)!.systemId).toBe(sys.layout.systemId);
    for (let step = 0; step < 6; step++) await advance();
    const missions = () => pilot.request<MissionsView>(MsgType.MissionsQuery);
    const view = await missions();
    const beaconId = view.missions.find((task) => task.id === mission.id)?.location?.entityId;
    expect(beaconId).toBeDefined();
    const beacon = sys.get(beaconId!)!;
    expect(canSeeEntity(beacon, pilot.id)).toBe(true);
    expect(canSeeEntity(beacon, observer.id)).toBe(false);
    expect(view.fleetSupport).toMatchObject({
      missionIds: [mission.id],
      eligible: [expect.objectContaining({ id: pilot.fleetId, ships: 3 })],
      deployed: [],
    });

    await pilot.request(MsgType.WarpTo, { target: beacon.id, landing: 50_000 });
    for (let step = 0; step < 100 && (ship.warp || ship.cmd.kind === 'warp' || dist(ship.pos, beacon.pos) > 100_000); step++) await advance();
    expect(ship.warp).toBeFalsy();
    expect(dist(ship.pos, beacon.pos)).toBeLessThan(100_000);
    const outsider = await observer.client.request(MsgType.MissionFleet, { kind: 'deploy', missionId: mission.id, fleetId: observer.fleetId });
    expect(outsider.type).toBe(MsgType.Error);
    expect(outsider.payload).toMatchObject({ code: 'ILLEGAL_TARGET' });
    expect((await fleetById(db, observer.fleetId))?.status).toBe('garrison');

    await pilot.request(MsgType.MissionFleet, { kind: 'deploy', missionId: mission.id, fleetId: pilot.fleetId });
    const binding = () => db.query('select pilot_id,site_id,task_id from anomaly_fleet_deployment where fleet_id=$1', [pilot.fleetId]);
    expect(await binding()).toEqual([{ pilot_id: pilot.id, site_id: null, task_id: mission.id }]);
    expect((await fleetById(db, pilot.fleetId))?.status).toBe('combat');
    expect((await missions()).fleetSupport?.deployed).toEqual([expect.objectContaining({ id: pilot.fleetId, missionId: mission.id, recalling: false })]);
    expect((await pilot.request<AnomalyQueryResult>(MsgType.AnomalyQuery)).fleets?.deployed).toEqual([]);
    expect((await observer.request<MissionsView>(MsgType.MissionsQuery)).fleetSupport?.deployed).toEqual([]);
    const deployed = [...sys.ai.squadrons.values()].find((squad) => squad.owner === pilot.id && squad.missionSiteId != null)!;
    expect(deployed.shipIds).toHaveLength(3);
    expect(deployed.shipIds.every((id) => !canSeeEntity(sys.ship(id)!, observer.id))).toBe(true);
    expect(sys.ai.info(pilot.id)).toContainEqual(expect.objectContaining({ id: deployed.id, canCommand: true }));
    expect(sys.ai.info(observer.id).some((squad) => squad.id === deployed.id)).toBe(false);
    await pilot.request(MsgType.ContactEdit, { owner: 'self', targetType: 'character', targetId: observer.id, tag: 'friendly' });
    await observer.request(MsgType.ContactEdit, { owner: 'self', targetType: 'character', targetId: pilot.id, tag: 'friendly' });
    await pilot.request(MsgType.DelegationGrant, { granteeName: '任务同区乙', preset: 'guard' });
    expect(NpcAi.canCommand(observer.id, pilot.id)).toBe(true);
    const foreignOrder = await observer.client.request(MsgType.CommandOrder, { squadronIds: [deployed.id], order: { kind: 'retreat' } });
    expect(foreignOrder.type).toBe(MsgType.Error);
    expect(foreignOrder.payload).toMatchObject({ code: 'NO_PERMISSION' });
    await pilot.request(MsgType.CommandOrder, { squadronIds: [deployed.id], order: { kind: 'idle' } });
    const recallByObserver = await observer.client.request(MsgType.MissionFleet, { kind: 'recall', missionId: mission.id, fleetId: pilot.fleetId });
    expect(recallByObserver.type).toBe(MsgType.Error);
    expect(recallByObserver.payload).toMatchObject({ code: 'NO_PERMISSION' });
    expect(battlesOf(game).battleIn(sys.layout.systemId)).toBeUndefined();

    const mark = pilot.client.frames.length;
    const completedFrame = () => pilot.client.frames.slice(mark).find((frame) => frame.type === MsgType.MissionUpdate
      && (frame.payload as { ended?: { missionId: number; result: string }[] }).ended?.some(({ missionId, result }) => missionId === mission.id && result === 'completed'));
    for (let step = 0; step < 600 && !completedFrame(); step++) await advance();
    expect(completedFrame()).toBeTruthy();
    await advance();
    expect((await taskById(db, mission.id))?.status).toBe('completed');
    expect(await binding()).toEqual([]);
    expect((await fleetById(db, pilot.fleetId))?.status).toBe('garrison');
    const [survivors] = await squadronsOf(db, [pilot.fleetId]);
    expect(survivors.count).toBeGreaterThan(0);
    expect(survivors.crew_service?.some((seconds) => seconds > 0)).toBe(true);
    expect(sys.ai.squadrons.has(deployed.id)).toBe(false);
    expect((await missions()).fleetSupport?.deployed).toEqual([]);

    const entries = await db.query<{ code: string; amount: number; ref_id: number }>(
      'select code,amount,ref_id from wallet_ledger where wallet_key=$1 and code in ($2,$3,$4) order by id',
      ['character:' + pilot.id + ':1', 'S10', 'F01', 'F02']);
    expect(entries.filter((entry) => entry.code === 'S10')).toEqual([{ code: 'S10', amount: -60_000, ref_id: pilot.fleetId }]);
    expect(entries.some((entry) => entry.code === 'F01' && entry.amount > 0)).toBe(true);
    expect(entries.filter((entry) => entry.code === 'F02')).toEqual([{
      code: 'F02', amount: Math.round(mission.rewards.coins * (1 + pack.missionConstants.onTimeBonus)), ref_id: mission.id,
    }]);
  } finally {
    clients.forEach((client) => client.close());
    for (let i = 0; clients.some((client) => !client.closed) && i < 50; i++) await setTimeout(5);
    await game.shutdown();
    await db.close();
  }
});
