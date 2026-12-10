import { setImmediate, setTimeout } from 'node:timers/promises';
import { dist } from '@xj/shared/math/vec3';
import type { MissionUpdatePayload, MissionsView, MissionView, StorylineView } from '@xj/shared/missions/types';
import { MsgType, type SystemEnterPayload } from '@xj/shared/protocol/messages';
import { expect, it } from 'vitest';
import { openDb } from '../src/db/db';
import { addBalance } from '../src/db/repos/walletRepo';
import { GameServer } from '../src/game';
import { fleetById, squadronsOf } from '../src/military/fleetRepo';
import { taskById } from '../src/missions/repo';
import { giveRank } from './factionHelpers';
import { makePlayer, map, TestClient } from './gameHelpers';
import { pack, seededRng } from './helpers';

it('clears an authored story combat step with hired ships and advances the chapter', async () => {
  // 设置变量时使用专用测试库，测试会运行迁移并建立角色。
  const url = process.env.M8_MISSION_TEST_PG_URL;
  const db = await openDb(url ? { kind: 'postgres', url } : { kind: 'pglite', dataDir: null });
  let now = Date.UTC(2026, 11, 15, 12);
  const game = new GameServer({ db, pack, map, port: 0, tickMs: 0, rng: seededRng(18), now: () => now, log: () => {} });
  let client: TestClient | undefined;
  try {
    const port = await game.start();
    const pilot = await makePlayer(game, '剧情助战验收', 'xuanqiong', { skills: 'starter' });
    const charId = pilot.characterId;
    await giveRank(game, charId, 1);
    await db.tx((q) => addBalance(q, 'character', charId, 90_000, 'F10', undefined, now));
    client = await TestClient.connect(port, pilot.email, pilot.password);
    await client.waitFor((frame) => frame.type === MsgType.Welcome);
    const request = async <T>(type: MsgType, payload?: object): Promise<T> => {
      const reply = await client!.request(type, payload);
      expect(reply.type, MsgType[type] + ' ' + JSON.stringify(reply.payload)).toBe(MsgType.Ok);
      return reply.payload as T;
    };
    const until = async (label: string, condition: () => unknown | Promise<unknown>, limit: number) => {
      for (let i = 0; i < limit; i++) {
        if (await condition()) return;
        now += 1000;
        await game.tick();
        await game.scheduler.runDue(now);
        await setImmediate();
      }
      expect(await condition(), label).toBeTruthy();
    };
    const { id: fleetId } = await request<{ id: number }>(MsgType.FleetRecruit, { typeKey: 'shuttle_spear', count: 3, payWith: 'coins' });
    const mission = await request<MissionView>(MsgType.MissionAccept, { storyChapter: 1 });
    expect(mission).toMatchObject({ source: 'story', baseTemplate: 'clear', status: 'active', story: { faction: 'xuanqiong', chapter: 1, index: 0 } });
    expect((await taskById(db, mission.id))?.params.waves).toBe(2);

    const enterMark = client.frames.length;
    await request(MsgType.Undock);
    await client.waitFor((frame) => frame.type === MsgType.SystemEnter && (frame.payload as SystemEnterPayload).dockedStationId == null, 5000, enterMark);
    await request(MsgType.StrategicOrderSet, { fleetIds: [fleetId], order: { kind: 'follow', targetCharId: charId } });
    const destination = mission.location!.systemId;
    const origin = game.universe.locate(game.sessions.get(charId)!.shipId!)!;
    const gate = [...origin.sys.entities.values()].find((e) => e.kind === 'celestial' && e.gateDest?.systemId === destination);
    expect(gate).toBeDefined();
    await request(MsgType.WarpTo, { target: gate!.id, landing: 0 });
    await until('抵达星门', () => !origin.ship.warp && origin.ship.cmd.kind !== 'warp', 120);
    await request(MsgType.JumpGate, { gate: gate!.id, confirmed: true });
    await until('过门并等待跟随舰队同星系驻守', async () => {
      const fleet = await fleetById(db, fleetId);
      return game.sessions.get(charId)?.systemId === destination && fleet?.system_id === destination && fleet.status === 'garrison';
    }, 300);

    const { sys, ship } = game.universe.locate(game.sessions.get(charId)!.shipId!)!;
    const missions = () => request<MissionsView>(MsgType.MissionsQuery);
    let beaconId: number | undefined;
    await until('任务信标生成', async () => {
      const task = await taskById(db, mission.id);
      beaconId = task?.progress.entityId as number | undefined;
      return beaconId != null && sys.get(beaconId)?.privateTo === charId;
    }, 15);
    const view = await missions();
    expect(view.fleetSupport).toMatchObject({
      missionIds: [mission.id], eligible: [expect.objectContaining({ id: fleetId, ships: 3 })], deployed: [],
    });
    const beacon = sys.get(beaconId!)!;
    await request(MsgType.WarpTo, { target: beacon.id, landing: 50_000 });
    await until('抵达任务信标', () => !ship.warp && ship.cmd.kind !== 'warp' && dist(ship.pos, beacon.pos) < 100_000, 120);
    const stepMark = client.frames.length;
    await request(MsgType.MissionFleet, { kind: 'deploy', missionId: mission.id, fleetId });
    const binding = () => db.query('select pilot_id, site_id, task_id from anomaly_fleet_deployment where fleet_id=$1', [fleetId]);
    expect(await binding()).toEqual([{ pilot_id: charId, site_id: null, task_id: mission.id }]);
    const squad = [...sys.ai.squadrons.values()].find((entry) => entry.owner === charId && entry.missionSiteId != null)!;
    expect(squad.privateTo).toBe(charId);
    expect(squad.shipIds).toHaveLength(3);

    const storyFinished = () => client!.frames.slice(stepMark).some((frame) => frame.type === MsgType.MissionUpdate
      && (frame.payload as MissionUpdatePayload).ended?.some((event) => event.missionId === mission.id && event.result === 'completed'));
    await until('助战完成剧情波次并归队', async () => storyFinished() && (await binding()).length === 0, 480);
    expect((await taskById(db, mission.id))?.status).toBe('completed');
    expect((await fleetById(db, fleetId))?.status).toBe('garrison');
    const [survivors] = await squadronsOf(db, [fleetId]);
    expect(survivors.crew_service?.some((seconds) => seconds > 0)).toBe(true);
    expect(sys.ai.squadrons.has(squad.id)).toBe(false);
    const after = await missions();
    expect(after.missions).toContainEqual(expect.objectContaining({ source: 'story', baseTemplate: 'supply', story: expect.objectContaining({ index: 1 }) }));
    expect(after.fleetSupport).toMatchObject({ missionIds: [], deployed: [] });
    const chapter = (await request<StorylineView>(MsgType.StorylineQuery)).chapters.find((entry) => entry.chapter === 1);
    expect(chapter).toMatchObject({
      title: '砺锋之誓', status: 'active', index: 1, current: { goal: pack.storylines.xuanqiong_1.tasks[1].goal },
    });
    const entries = await db.query<{ code: string; amount: number; ref_id: number }>(
      'select code,amount,ref_id from wallet_ledger where wallet_key=$1 and code in ($2,$3,$4) order by id',
      ['character:' + charId + ':1', 'S10', 'F01', 'F02']);
    expect(entries.filter((entry) => entry.code === 'S10')).toEqual([{ code: 'S10', amount: -60_000, ref_id: fleetId }]);
    expect(entries.some((entry) => entry.code === 'F01' && entry.amount > 0)).toBe(true);
    expect(entries.filter((entry) => entry.code === 'F02')).toEqual([{ code: 'F02', amount: mission.rewards.coins, ref_id: mission.id }]);
  } finally {
    client?.close();
    if (client) for (let i = 0; !client.closed && i < 50; i++) await setTimeout(5);
    await game.shutdown();
    await db.close();
  }
});
