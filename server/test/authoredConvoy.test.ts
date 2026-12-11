import { setImmediate, setTimeout } from 'node:timers/promises';
import type { InventoryView } from '@xj/shared/asset/types';
import { WARP_MIN_DISTANCE } from '@xj/shared/formulas/motion';
import { dist } from '@xj/shared/math/vec3';
import type { MissionLocation, MissionsView, MissionView } from '@xj/shared/missions/types';
import { MsgType, type SystemEnterPayload } from '@xj/shared/protocol/messages';
import type { BookmarkView } from '@xj/shared/world/bookmark';
import { planRoute } from '@xj/shared/world/route';
import { expect, it } from 'vitest';
import { openDb } from '../src/db/db';
import { createItem } from '../src/db/repos/itemRepo';
import { GameServer } from '../src/game';
import { taskById, tasksOf } from '../src/missions/repo';
import { liveModuleRange } from '../src/space/modules';
import { isLocked } from '../src/space/targeting';
import { giveRank } from './factionHelpers';
import { makePlayer, map, TestClient } from './gameHelpers';
import { pack, seededRng } from './helpers';

it('escorts the first chapter supply convoy from the authored departure station and checks in after the ambush', async () => {
  // 设置变量时使用单独的测试库，测试会运行迁移并建立角色。
  const url = process.env.M8_CONVOY_TEST_PG_URL;
  const db = await openDb(url ? { kind: 'postgres', url } : { kind: 'pglite', dataDir: null });
  let now = Date.UTC(2026, 11, 15, 12);
  const game = new GameServer({ db, pack, map, port: 0, tickMs: 0, rng: seededRng(18), now: () => now, log: () => {} });
  let client: TestClient | undefined;
  try {
    const port = await game.start();
    const pilot = await makePlayer(game, '剧情护送验收', 'xuanqiong');
    const charId = pilot.characterId;
    await giveRank(game, charId, 1);
    const home = (await game.characterOf(charId)).clone_base_station_id;
    const fit = pack.fittings.fit_longji_std;
    await db.tx(async (q) => {
      const location = { ownerId: charId, locationType: 'hangar' as const, locationId: home, quantity: 1 };
      await createItem(q, { ...location, typeKey: fit.shipType, packaged: true, bound: true }, 'CREATE');
      for (const typeKey of fit.modules) await createItem(q, { ...location, typeKey }, 'CREATE');
    });
    client = await TestClient.connect(port, pilot.username, pilot.password);
    await client.waitFor((f) => f.type === MsgType.Welcome);
    const request = async <T>(type: MsgType, payload?: object): Promise<T> => {
      let reply = await client!.request(type, payload);
      if ((reply.payload as { code?: string })?.code === 'RATE_LIMITED') {
        await setTimeout(1050);
        reply = await client!.request(type, payload);
      }
      expect(reply.type, MsgType[type] + ' ' + JSON.stringify(reply.payload)).toBe(MsgType.Ok);
      return reply.payload as T;
    };
    const inventory = (location: { kind: 'hangar'; stationId: number } | { kind: 'cargo'; shipId: number }) =>
      request<InventoryView>(MsgType.InventoryQuery, { location });
    const hangar = (stationId: number) => inventory({ kind: 'hangar', stationId });
    const stock = (await hangar(home)).items.find((item) => item.typeKey === fit.shipType)!;
    const { shipId } = await request<{ shipId: number }>(MsgType.ShipAssemble, { itemId: stock.id });
    const slots = { weapon: 0, active: 0, passive: 0, rig: 0, bay: 0 };
    for (const typeKey of fit.modules) {
      const item = (await hangar(home)).items.find((entry) => entry.typeKey === typeKey)!;
      const kind = pack.modules[typeKey].slotType;
      await request(MsgType.FitModule, { shipId, itemId: item.id, slot: { kind, index: slots[kind]++ } });
    }
    await request(MsgType.BoardShip, { shipId });
    const active = async (base: string) => (await tasksOf(db, charId, ['active'])).find((task) => task.params.baseTemplate === base);
    const location = () => game.universe.locate(shipId)!;
    const session = () => game.sessions.get(charId)!;
    const advance = async () => {
      now += 1000;
      await game.tick();
      await game.scheduler.runDue(now);
      await setImmediate();
    };
    const until = async (label: string, condition: () => unknown | Promise<unknown>, limit: number) => {
      for (let i = 0; i < limit; i++) {
        if (await condition()) return;
        await advance();
      }
      expect(await condition(), label).toBeTruthy();
    };
    const undock = async () => {
      const mark = client!.frames.length;
      await request(MsgType.Undock);
      await client!.waitFor((f) => f.type === MsgType.SystemEnter && (f.payload as SystemEnterPayload).dockedStationId == null, 5000, mark);
    };
    const warp = async (target: number, landing = 0) => {
      const { ship } = location();
      await request(MsgType.WarpTo, { target, landing });
      await until('跃迁抵达', () => !ship.warp && ship.cmd.kind !== 'warp', 150);
    };
    const travel = async (to: number) => {
      const route = planRoute(map, session().systemId, to, { preference: 'safest' });
      expect(route).not.toBeNull();
      for (const next of route!.slice(1)) {
        const { sys, ship } = location();
        const gate = [...sys.entities.values()].find((e) => e.kind === 'celestial' && e.gateDest?.systemId === next)!;
        if (dist(ship.pos, gate.pos) >= WARP_MIN_DISTANCE + gate.radius) await warp(gate.id);
        await request(MsgType.JumpGate, { gate: gate.id, confirmed: true });
        await until('越过星门', () => session().systemId === next, 150);
      }
    };
    const dock = async (stationId: number) => {
      const station = [...location().sys.entities.values()].find((e) => e.kind === 'celestial' && e.celestial === 'station' && e.staticId === stationId)!;
      await request(MsgType.Dock, { station: station.id });
      await until('正常停靠', () => session().dockedStationId === stationId, 150);
    };
    const fight = async (complete: () => Promise<boolean>) => {
      let current: number | undefined;
      for (let step = 0; step < 600 && !await complete(); step++) {
        const { sys, ship } = location();
        const opponents = sys.ships().filter((s) => s.privateTo === charId && s.threat && !s.warp && !s.transit && !s.destroyed);
        const target = opponents.find((s) => s.id === current) ?? opponents.sort((a, b) => dist(ship.pos, a.pos) - dist(ship.pos, b.pos))[0];
        if (target) {
          if (target.id !== current) {
            current = target.id;
            await request(MsgType.KeepRange, { target: target.id, range: 3_200 });
          }
          const distance = dist(ship.pos, target.pos);
          if (distance <= ship.fitted.attrs.lockRange && !ship.locks.some((lock) => lock.targetId === target.id)) {
            await request(MsgType.Lock, { target: target.id });
          }
          if (isLocked(sys, ship, target.id)) {
            if (ship.activeTarget !== target.id) await request(MsgType.SetActiveTarget, { target: target.id });
            for (const module of ship.modules) if (module.type.slotType === 'weapon' && !module.active && distance <= liveModuleRange(sys, ship, module.type)) {
              await request(MsgType.ModuleActivate, { slot: module.slot });
            }
          }
        }
        await advance();
        expect(game.universe.locate(shipId), '座舰存活').toBeTruthy();
      }
      expect(await complete(), '正常战斗完成').toBe(true);
    };

    const clear = await request<MissionView>(MsgType.MissionAccept, { storyChapter: 1 });
    expect(clear).toMatchObject({ source: 'story', baseTemplate: 'clear', story: { faction: 'xuanqiong', chapter: 1, index: 0 } });
    await undock();
    await travel(clear.location!.systemId);
    let beaconId: number | undefined;
    await until('清剿信标生成', async () => {
      beaconId = (await taskById(db, clear.id))?.progress.entityId as number | undefined;
      return beaconId != null && location().sys.get(beaconId);
    }, 20);
    await warp(beaconId!);
    await fight(async () => (await taskById(db, clear.id))?.status === 'completed');

    const supply = (await active('supply'))!;
    const supplyRoute = supply.location as unknown as MissionLocation;
    await travel(supplyRoute.originSystemId!);
    await dock(supplyRoute.originStationId!);
    const cargo = (await hangar(supplyRoute.originStationId!)).items.find((item) => item.id === (supply.params.storyCargoIds as number[])[0])!;
    await request(MsgType.ItemMove, { itemId: cargo.id, to: { kind: 'cargo', shipId } });
    await undock();
    await travel(supplyRoute.systemId);
    await dock(supplyRoute.stationId!);
    await request(MsgType.MissionDeliver, { missionId: supply.id });
    expect((await taskById(db, supply.id))?.status).toBe('completed');

    const escort = (await active('escort'))!;
    const escortRoute = escort.location as unknown as MissionLocation;
    expect(escort.params).toMatchObject({ storyEscort: true, convoy: 2, ambushes: 1 });
    expect(escortRoute).toMatchObject({ originSystemId: supplyRoute.systemId, originStationId: supplyRoute.stationId, systemId: map.stations[home].systemId });
    const missionQuery = () => request<MissionsView>(MsgType.MissionsQuery);
    expect((await missionQuery()).missions.find((m) => m.id === escort.id)?.location).toMatchObject({
      systemId: escortRoute.originSystemId, stationId: escortRoute.originStationId,
    });
    await undock();
    const convoyShips = () => location().sys.ships().filter((s) => s.privateTo === charId && !s.isPlayerShip && !s.threat);
    const escortState = async () => (await taskById(db, escort.id))!;
    await until('两艘护送船会合', async () => convoyShips().length === 2 && (await escortState()).progress.conveying === true, 20);
    const escortLocation = async () => (await missionQuery()).missions.find((m) => m.id === escort.id)?.location;
    const escortBookmark = async () => (await request<BookmarkView[]>(MsgType.BookmarkQuery)).find((entry) => entry.id === -escort.id);
    const underway = await escortLocation();
    expect(underway?.systemId).toBe(escortRoute.systemId);
    expect(underway?.stationId).toBeUndefined();
    expect(await escortBookmark()).toMatchObject({ systemId: escortRoute.systemId, systemOnly: true });
    await request(MsgType.SetDestination, { destination: underway!.stationId ?? underway!.systemId });
    await request(MsgType.AutopilotToggle, { on: true });
    await until('自动驾驶抵达护送目的星系', () => session().systemId === escortRoute.systemId, 300);
    await until('船队跟随跳门且伏击实际出现', () => convoyShips().length === 2
      && location().sys.ships().some((s) => s.privateTo === charId && s.threat), 20);
    expect(session().dockedStationId).toBeNull();
    const ambush = await escortLocation();
    expect(ambush?.stationId).toBeUndefined();
    const ambushBeacon = location().sys.get(ambush!.entityId!);
    expect(ambushBeacon).toMatchObject({ kind: 'beacon', name: '护送船队遭遇伏击', privateTo: charId });
    expect(await escortBookmark()).toMatchObject({ systemId: escortRoute.systemId, pos: ambushBeacon!.pos });
    await fight(async () => (await escortState()).progress.convoyDefended === true);
    await until('两艘船驶抵目的站', async () => (await escortState()).progress.convoyArrived === true, 200);
    expect((await escortState()).status).toBe('active');
    expect(session().dockedStationId).toBeNull();
    const docking = await escortLocation();
    expect(docking?.stationId).toBe(escortRoute.stationId);
    expect(docking?.entityId).toBeUndefined();
    expect(await escortBookmark()).toMatchObject({ stationId: escortRoute.stationId });
    expect((await escortState()).progress).toMatchObject({ convoyAmbushes: 1, convoyHp: [expect.anything(), expect.anything()] });
    const arrivalSystem = location().sys;
    const convoyAtArrival = convoyShips();
    expect(convoyAtArrival).toHaveLength(2);
    await dock(escortRoute.stationId!);
    await until('护送停靠结算', async () => (await escortState()).status === 'completed', 20);
    expect(convoyAtArrival.every((ship) => !arrivalSystem.ship(ship.id))).toBe(true);
    expect((await active('eliminate'))?.story_index).toBe(3);

    const ledger = await db.query<{ ref_id: number; amount: number }>(
      "select ref_id, amount from wallet_ledger where wallet_key=$1 and code='F02' and ref_type='mission' order by id", ['character:' + charId + ':1']);
    expect(ledger).toEqual([
      { ref_id: clear.id, amount: clear.rewards.coins },
      { ref_id: supply.id, amount: supply.rewards.coins },
      { ref_id: escort.id, amount: escort.rewards.coins },
    ]);
  } finally {
    client?.close();
    if (client) for (let i = 0; !client.closed && i < 50; i++) await setTimeout(5);
    await game.shutdown();
    await db.close();
  }
});
