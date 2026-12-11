import { setImmediate, setTimeout } from 'node:timers/promises';
import { expect, it } from 'vitest';
import type { InventoryView, LocationRef } from '@xj/shared/asset/types';
import type { MarketBookView, TradeResult } from '@xj/shared/econ/types';
import { PRICE_SCALE } from '@xj/shared/formulas/economy';
import { dist } from '@xj/shared/math/vec3';
import type { MissionsView } from '@xj/shared/missions/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType, type SystemEnterPayload } from '@xj/shared/protocol/messages';
import type { SkillsView } from '@xj/shared/skills/types';
import { openDb } from '../src/db/db';
import { balanceOf } from '../src/db/repos/walletRepo';
import { GameServer } from '../src/game';
import { miningOf } from '../src/mining/index';
import { missionsOf } from '../src/missions/index';
import { savePeriodic } from '../src/missions/repo';
import { seedTutorialEvidence } from './tutorialHelpers';
import { makePlayer, map, TestClient } from './gameHelpers';
import { pack, seededRng } from './helpers';

/** 《经济与产业设计》11.1：新手在高安采矿并卖出，一个来回的净收入 / 游戏内耗时。 */
it('starter mining acceptance: undock, mine, return and sell at an actual NPC bid', async () => {
  const db = await openDb({ kind: 'pglite', dataDir: null });
  let clock = Date.now();
  const simErrors: string[] = [];
  const game = new GameServer({
    db, pack, map, port: 0, tickMs: 0, rng: seededRng(18), now: () => clock,
    log: (line) => { if (line.includes('出错')) simErrors.push(line); },
  });
  let client: TestClient | undefined;
  try {
    const port = await game.start();
    const player = await makePlayer(game, '新手采矿验收', 'xuanqiong', { background: 'artisan', skills: 'starter' });
    const { characterId: id } = player;
    const stationId = (await game.characterOf(id)).clone_base_station_id;
    const station = map.stations[stationId];
    const system = map.systems[station.systemId];
    const hangar: LocationRef = { kind: 'hangar', stationId };
    client = await TestClient.connect(port, player.username, player.password);
    await client.waitFor((f) => f.type === MsgType.Welcome);
    const request = async <T = void>(type: MsgType, payload?: object): Promise<T> => {
      let response = await client!.request(type, payload);
      if ((response.payload as Fail | undefined)?.code === 'RATE_LIMITED') {
        await setTimeout(1_000);
        response = await client!.request(type, payload);
      }
      if (response.type !== MsgType.Ok) throw new Error(`${MsgType[type]}: ${JSON.stringify(response.payload)}`);
      return response.payload as T;
    };
    const inventory = (location: LocationRef) => request<InventoryView>(MsgType.InventoryQuery, { location });
    const advance = async () => {
      clock += 1_000;
      await game.tick();
      await game.scheduler.runDue(clock);
      await setImmediate();
    };
    const until = async (description: string, condition: () => boolean, max: number) => {
      for (let elapsed = 0; !condition(); elapsed++) {
        if (elapsed >= max) throw new Error(`${description}超过 ${max} 秒`);
        await advance();
      }
    };
    const dockedHere = () => game.sessions.get(id)?.dockedStationId === stationId;
    const stationEntity = async (from: number) => {
      const state = await client!.waitFor((frame) =>
        frame.type === MsgType.SystemEnter && (frame.payload as SystemEnterPayload).dockedStationId == null, 5_000, from);
      const view = state.payload as SystemEnterPayload;
      return { view, target: view.entities.find((entity) => entity.celestial === 'station' && entity.staticId === stationId)! };
    };
    const tutorial = (event: string) => request<{ advanced: boolean }>(MsgType.TutorialEvent, { event });

    // 前置准备：首战由 learning.test.ts 验证，从首战后的进度开始测真实采矿。
    await tutorial('wake');
    const prepFrom = client.frames.length;
    await request(MsgType.Undock);
    const prepStation = await stationEntity(prepFrom);
    await request(MsgType.Orbit, { target: prepStation.target.id, radius: 5_000 });
    await seedTutorialEvidence(game, id, 'gate');
    for (const event of ['undock', 'orbit', 'warp', 'gate']) expect(await tutorial(event)).toEqual({ advanced: true });
    await request(MsgType.Dock, { station: prepStation.target.id });
    await until('教程停靠', dockedHere, 300);
    for (const event of ['dock', 'fit']) {
      expect(await tutorial(event)).toEqual({ advanced: true });
    }
    // 靶场由练习任务完成（真实战斗见 tutorial.test.ts 与 freshRoute 演练），这里走结算入口
    const range = await missionsOf(game).startExercise(id, 'rangeLesson');
    if ('code' in range) throw new Error(range.code);
    expect(await missionsOf(game).complete(id, range.id)).not.toBeNull();
    await db.tx((q) => savePeriodic(q, { character_id: id, kind: 'tutorial', data: { done: false, step: 10 }, count: 9,
      period_start: 0, claimed_at: null }, clock));
    for (const event of ['insurance', 'wingmen']) {
      await seedTutorialEvidence(game, id, event, clock);
      expect(await tutorial(event)).toEqual({ advanced: true });
    }
    expect((await request<MissionsView>(MsgType.MissionsQuery)).tutorial?.step).toBe(12);
    await request(MsgType.SkillQueueEdit, { entries: [{ skillKey: 'industrial_piloting', targetLevel: 1 }] });
    const training = (await request<SkillsView>(MsgType.SkillsQuery)).queue[0];
    expect(training?.skillKey).toBe('industrial_piloting');
    await request(MsgType.TrainingPointsApply, { from: 'reserve', amount: training.needed - training.done });
    const skills = (await request<SkillsView>(MsgType.SkillsQuery)).skills;
    expect(skills.find((skill) => skill.key === 'industrial_piloting')?.level).toBe(1);
    expect(skills.find((skill) => skill.key === 'mining')?.level).toBe(2);
    const gear = await inventory(hangar);
    const hull = gear.items.find((item) => item.typeKey === 'mining_ant')!;
    expect(hull).toMatchObject({ bound: true, packaged: true });
    const { shipId } = await request<{ shipId: number }>(MsgType.ShipAssemble, { itemId: hull.id });
    for (const index of [0, 1]) {
      const miner = (await inventory(hangar)).items.find((item) => item.typeKey === 'miner_std')!;
      await request(MsgType.FitModule, { shipId, itemId: miner.id, slot: { kind: 'weapon', index } });
    }
    await request(MsgType.BoardShip, { shipId });

    const ore = 'ore_greyrock';
    const walletBefore = await balanceOf(db, 'character', id);
    const start = game.universe.time;
    const startAt = clock;
    const measuredFrom = client.frames.length;
    await request(MsgType.Undock);
    const { view, target } = await stationEntity(measuredFrom);
    expect(view.security).toBeGreaterThanOrEqual(0.5);
    const asteroid = view.entities
      .filter((entity) => entity.kind === 'asteroid' && entity.ore === ore && (entity.remaining ?? 0) >= 6_000)
      .sort((a, b) => dist(a.motion.pos, target.motion.pos) - dist(b.motion.pos, target.motion.pos))[0];
    expect(asteroid).toBeDefined();
    const shipInSpace = () => game.universe.locate(shipId)!.ship;
    await advance();
    await request(MsgType.WarpTo, { target: asteroid.id, landing: 0 });
    await until('前往小行星', () => {
      const ship = shipInSpace();
      return ship.state === 'idle' && dist(ship.pos, asteroid.motion.pos) - asteroid.radius < 10_000;
    }, 300);
    await request(MsgType.Lock, { target: asteroid.id });
    await until('锁定小行星', () => shipInSpace().locks.some((lock) => lock.targetId === asteroid.id && lock.doneAt <= game.universe.time), 30);
    for (const m of shipInSpace().modules) await request(MsgType.ModuleActivate, { slot: m.slot, target: asteroid.id });
    const miningStart = game.universe.time;
    for (let i = 0; i < 3_600; i++) await advance();
    const miningEnd = game.universe.time;
    const asteroidInSystem = game.universe.locate(shipId)!.sys.get(asteroid.id);
    if (asteroidInSystem?.kind !== 'asteroid') throw new Error('测量用灰岩已采空');

    await request(MsgType.Dock, { station: target.id });
    await until('返航停靠', dockedHere, 300);
    const redocked = game.universe.time;
    await miningOf(game).idle();
    const extracted = await inventory({ kind: 'oreHold', shipId });
    expect(extracted.items).toHaveLength(1);
    const oreStack = extracted.items[0];
    expect(oreStack.typeKey).toBe(ore);
    // 每台采矿器以工业舰驾驶 I 的舰体加成和采矿学 II 的加成分别计算，60 个循环合计 2,494 单位。
    expect(oreStack.quantity).toBe(4_988);
    expect(await tutorial('mine')).toEqual({ advanced: true });
    await request(MsgType.ItemMove, { itemId: oreStack.id, to: hangar });
    await advance();
    const ready = (await inventory(hangar)).items.find((item) => item.typeKey === ore)!;
    expect(ready.quantity).toBe(oreStack.quantity);
    const book = await request<MarketBookView>(MsgType.MarketQuery, { regionId: system.regionId, typeKey: ore });
    const bid = book.buys.find((order) => order.npc && order.range === 'region' && order.quantityLeft >= ready.quantity)!;
    const trade = await request<TradeResult>(MsgType.InstantTrade, {
      typeKey: ore, isBuy: false, quantity: ready.quantity, limitPrice: bid.price, stationId, itemId: ready.id,
    });
    await advance();
    expect(trade.filled).toBe(oreStack.quantity);
    expect((await inventory(hangar)).items.find((item) => item.typeKey === ore)).toBeUndefined();
    const walletAfter = await balanceOf(db, 'character', id);
    const net = walletAfter - walletBefore;
    const ledger = await db.query<{ code: string; amount: number }>(`
      select code, amount from wallet_ledger
      where wallet_key = $1 and at >= $2 order by id`, [`character:${id}:1`, startAt]);
    const gross = net + trade.fees.tax;
    expect(ledger.map((entry) => [entry.code, Number(entry.amount)])).toEqual([['F03', gross], ['S01', -trade.fees.tax]]);
    expect(simErrors).toEqual([]);
    const totalSeconds = game.universe.time - start;
    const hourly = Math.round((net * 3_600) / totalSeconds);
    console.log('starter mining acceptance', {
      system: system.name, security: view.security, station: station.name, stationId,
      belt: map.belts[asteroidInSystem.beltId].name, asteroid: asteroid.name, ore: pack.names[ore], quantity: trade.filled, volumeM3: extracted.used,
      outboundSeconds: miningStart - start, miningSeconds: miningEnd - miningStart,
      inboundSeconds: redocked - miningEnd, unloadAndSellSeconds: game.universe.time - redocked, totalSeconds,
      buyerStation: map.stations[bid.stationId].name, executionPrice: trade.avgPrice / PRICE_SCALE,
      gross, fees: trade.fees, walletBefore, walletAfter, net, hourly,
    });
    expect(hourly).toBeGreaterThanOrEqual(30_000);
    expect(hourly).toBeLessThanOrEqual(50_000);
  } finally {
    client?.close();
    await game.shutdown();
    await db.close();
  }
}, 180_000);
