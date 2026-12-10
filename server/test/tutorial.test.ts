import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MissionsView } from '@xj/shared/missions/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { openDb, type Db } from '../src/db/db';
import { factionOf } from '../src/faction/index';
import { GameServer } from '../src/game';
import { missionsOf } from '../src/missions/index';
import { TUTORIAL_LATER_KEYS } from '../src/missions/tutorial';
import { type MissionView } from '@xj/shared/missions/types';
import { makePlayer, map } from './gameHelpers';
import { pack, seededRng } from './helpers';

let game: GameServer;
let db: Db;
beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(6), log: () => {}, now: () => Date.UTC(2026, 11, 18, 12) });
  await game.start();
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
    const ev = (key: string) => M.runOp(id, async (q, fx, now) => M.tutorial!.onEvent(q, fx, id, key, now));
    for (const s of pack.tutorial!) {
      if (TUTORIAL_LATER_KEYS.includes(s.key)) continue;
      if (s.key === 'undock') await db.query(`update ship set space_state = 'active', station_id = null where pilot_character_id = $1`, [id]);
      if (s.key === 'dock') await db.query(`update ship set space_state = 'docked', station_id = $2 where pilot_character_id = $1`, [id, (await game.characterOf(id)).clone_base_station_id]);
      if (s.key === 'firstFight' || s.key === 'courier') {
        const task = ok<MissionView>(await M.startExercise(id, s.key === 'firstFight' ? 'firstFight' : 'courierLesson'));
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
    // 已毕业：再发事件不再给奖励
    expect(ok(await ev('wake'))).toBe(false);
  });
});
