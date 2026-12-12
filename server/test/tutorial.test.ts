import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MsgType, type SystemEnterPayload } from '@xj/shared/protocol/messages';
import type { MissionsView } from '@xj/shared/missions/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { openDb, type Db } from '../src/db/db';
import { factionOf } from '../src/faction/index';
import { GameServer } from '../src/game';
import { missionsOf } from '../src/missions/index';
import { TUTORIAL_LATER_KEYS, TUTORIAL_SERVER_KEYS } from '../src/missions/tutorial';
import { insuranceOf } from '../src/insurance/index';
import { addBalance, balanceOf } from '../src/db/repos/walletRepo';
import { savePeriodic, taskById } from '../src/missions/repo';
import { seedTutorialEvidence, whileOrbiting } from './tutorialHelpers';
import { type MissionView } from '@xj/shared/missions/types';
import { makePlayer, map, TestClient, tickUntil } from './gameHelpers';
import { pack, seededRng } from './helpers';

let game: GameServer;
let db: Db;
let port: number;
beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(6), log: () => {}, now: () => Date.UTC(2026, 11, 18, 12) });
  port = await game.start();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const ok = <T>(r: T | Fail): T => {
  if (r && typeof r === 'object' && 'code' in (r as object)) throw new Error(JSON.stringify(r));
  return r as T;
};

describe('M4 新手教程链', () => {
  it('tutorial chain graduates to citizen with step rewards', async () => {
    const p = await makePlayer(game, '新兵', undefined, { skills: 'starter' });
    const id = p.characterId;
    const M = missionsOf(game);
    // 进入采矿教程前发放掘蚁。
    expect(await db.query(`select id from item where owner_id = $1 and type_key = 'mining_ant'`, [id])).toHaveLength(0);
    const ev = (key: string, origin: 'client' | 'server' = 'client') => M.runOp(id, async (q, fx, now) => M.tutorial!.onEvent(q, fx, id, key, now, origin));
    for (const s of pack.tutorial!) {
      if (TUTORIAL_LATER_KEYS.includes(s.key)) continue;
      // 探索类步骤只认服务器事件：客户端报告不推进
      if (TUTORIAL_SERVER_KEYS.includes(s.key)) {
        expect(ok(await ev(s.key))).toBe(false);
        expect(ok(await ev(s.key, 'server'))).toBe(true);
        continue;
      }
      if (s.key === 'orbit') {
        expect(ok(await ev(s.key))).toBe(false);
        expect(ok(await whileOrbiting(game, id, () => ev(s.key)))).toBe(true);
        continue;
      }
      if (['gate', 'insurance', 'wingmen', 'mine', 'refine', 'sell', 'buyOrder'].includes(s.key)) {
        expect(ok(await ev(s.key))).toBe(false);
        await seedTutorialEvidence(game, id, s.key);
      }
      if (s.key === 'undock') await db.query(`update ship set space_state = 'active', station_id = null where pilot_character_id = $1`, [id]);
      if (s.key === 'dock') await db.query(`update ship set space_state = 'docked', station_id = $2 where pilot_character_id = $1`, [id, (await game.characterOf(id)).clone_base_station_id]);
      if (s.key === 'range' || s.key === 'firstFight' || s.key === 'courier') {
        const task = ok<MissionView>(await M.startExercise(id, s.key === 'range' ? 'rangeLesson' : s.key === 'firstFight' ? 'firstFight' : 'courierLesson'));
        expect(ok(await ev(s.key))).toBe(false);
        expect(ok(await M.complete(id, task.id))).not.toBeNull();
        continue;
      }
      if (s.key === 'mine') {
        expect(await db.query(`select type_key,quantity from item where owner_id = $1 and type_key in ('mining_ant','miner_std') order by type_key`, [id]))
          .toEqual([{ type_key: 'miner_std', quantity: 2 }, { type_key: 'mining_ant', quantity: 1 }]);
      }
      if (s.key === 'manufacture') {
        // 第 13 步发的绑定蓝图拷贝（1 次）；没开工前不算完成，开工一批后算
        const [bp] = await db.query<{ id: number; runs_left: number; bound: boolean }>(
          `select i.id, b.runs_left, i.bound from item i join blueprint b on b.item_id = i.id where i.owner_id = $1 and i.type_key = 'standard_ammo_box_bpo' and not b.is_original`,
          [id],
        );
        expect(bp).toMatchObject({ runs_left: 1, bound: true });
        expect(ok(await ev(s.key))).toBe(false);
        await db.query(
          `insert into industry_job (character_id, station_id, blueprint_item_id, product, runs, materials, fee, started_at, ends_at) values ($1, $2, $3, 'standard_ammo_box', 1, '{}', 0, 0, 1)`,
          [id, (await game.characterOf(id)).clone_base_station_id, bp.id],
        );
      }
      expect(ok(await ev(s.key))).toBe(true);
    }
    const v = ok<MissionsView>(await M.missions(id));
    expect(v.tutorial).toMatchObject({ done: true, total: pack.tutorial!.length });
    expect(await factionOf(game).rankOf(id)).toBe(1);
    expect((await db.query(`select id from item where owner_id = $1 and type_key = 'mining_ant' and bound`, [id])).length).toBe(1);
    // 探索护卫舰罗盘随毕业发放（绑定）
    expect((await db.query(`select id from item where owner_id = $1 and type_key = 'luopan' and bound`, [id])).length).toBe(1);
    // 已毕业：再发事件不再给奖励
    expect(ok(await ev('wake'))).toBe(false);
  });

  const atStep = async (id: number, step: number) => {
    await db.tx((q) => savePeriodic(q, { character_id: id, kind: 'tutorial', period_start: 0, data: { step, done: false }, count: step - 1, claimed_at: null }, 0));
  };

  it('warp step advances when the pilot actually lands a warp', async () => {
    const p = await makePlayer(game, '跃迁学员', undefined, { skills: 'starter' });
    const id = p.characterId;
    await atStep(id, 4);
    const client = await TestClient.connect(port, p.username, p.password);
    try {
      await client.waitFor((f) => f.type === MsgType.Welcome);
      await client.request(MsgType.Undock);
      const enter = (await client.waitFor((f) => f.type === MsgType.SystemEnter && (f.payload as SystemEnterPayload).dockedStationId == null)).payload as SystemEnterPayload;
      const shipId = enter.entities.find((e) => e.standing === 'self')!.id;
      const place = game.universe.locate(shipId)!;
      const planet = [...place.sys.entities.values()].filter((e) => e.kind === 'celestial' && e.celestial === 'planet').at(-1)!;
      // 客户端自报跃迁不被接受
      expect((await client.request(MsgType.TutorialEvent, { event: 'warp' })).payload).toMatchObject({ advanced: false });
      expect((await client.request(MsgType.WarpTo, { target: planet.id, landing: 0 })).type).toBe(MsgType.Ok);
      await tickUntil(game, () => !!game.universe.locate(shipId)?.ship.warp, 120);
      await tickUntil(game, () => !game.universe.locate(shipId)?.ship.warp, 400);
      await vi.waitFor(async () => expect(ok<MissionsView>(await missionsOf(game).missions(id)).tutorial).toMatchObject({ step: 5 }));
    } finally {
      client.close();
    }
  });

  it('range lesson spawns three passive targets near the station and completes step 8', async () => {
    const p = await makePlayer(game, '靶场学员', undefined, { skills: 'starter' });
    const id = p.characterId;
    const M = missionsOf(game);
    await atStep(id, 8);
    const ev = () => M.runOp(id, async (q, fx, now) => M.tutorial!.onEvent(q, fx, id, 'range', now));
    expect(ok(await ev())).toBe(false);
    const task = ok<MissionView>(await M.startExercise(id, 'rangeLesson'));
    const row = (await taskById(db, task.id))!;
    expect(row.params.exerciseWaves).toEqual([[{ npc: 'npc_training_target', count: 3 }]]);
    expect(row.location?.pos).toBeDefined();
    expect(pack.fittings[pack.npcs.npc_training_target.fitting].modules).toEqual([]);
    expect(pack.npcs.npc_training_target.bounty).toBe(0);
    expect(ok(await M.complete(id, task.id))).not.toBeNull();
    expect(ok<MissionsView>(await M.missions(id)).tutorial).toMatchObject({ step: 9, done: false });
  });

  it('insurance step advances only after the tutorial destroyer is insured', async () => {
    const p = await makePlayer(game, '投保学员', undefined, { skills: 'starter' });
    const id = p.characterId;
    const M = missionsOf(game);
    const station = (await game.characterOf(id)).clone_base_station_id;
    const other = map.systems[map.stations[station].systemId].stationIds.find((n) => n !== station)!;
    await db.query('update ship set station_id=$2 where pilot_character_id=$1', [id, other]);
    await atStep(id, 9);
    expect(ok(await M.runOp(id, (q, fx, now) => M.tutorial!.onEvent(q, fx, id, 'firstFight', now, 'exercise')))).toBe(true);
    const ev = () => M.runOp(id, async (q, fx, now) => M.tutorial!.onEvent(q, fx, id, 'insurance', now));
    expect(ok(await ev())).toBe(false);
    const tutorial = async () => ok<MissionsView>(await M.missions(id)).tutorial!;
    const guide = (await tutorial()).insurance;
    expect(guide).toMatchObject({ state: 'packaged', stationId: station });
    if (guide?.state !== 'packaged') throw new Error('未找到教程舰');
    await db.query('update ship set station_id=$2 where pilot_character_id=$1', [id, station]);
    const { shipId } = ok(await game.assets.assemble(id, guide.itemId));
    expect((await tutorial()).insurance).toEqual({ state: 'assembled', stationId: station, shipId });
    await db.tx((q) => addBalance(q, 'character', id, 20_000, 'F10'));
    ok(await insuranceOf(game).buy(id, { shipId, tier: 'standard' }));
    expect((await tutorial()).insurance).toEqual({ state: 'insured' });
    const [policy] = await db.query<{ premium: number }>(`select premium from ship_insurance where character_id = $1`, [id]);
    const before = await balanceOf(db, 'character', id);
    expect(ok(await ev())).toBe(true);
    expect(ok<MissionsView>(await M.missions(id)).tutorial).toMatchObject({ step: 11 });
    // 完成本步返还刚交的保费
    expect(await balanceOf(db, 'character', id) - before).toBe(Number(policy.premium) + (pack.tutorial![9].coins ?? 0));
  });
});
