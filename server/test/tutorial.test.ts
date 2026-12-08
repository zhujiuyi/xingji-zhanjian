import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MissionsView } from '@xj/shared/missions/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { openDb, type Db } from '../src/db/db';
import { factionOf } from '../src/faction/index';
import { GameServer } from '../src/game';
import { missionsOf } from '../src/missions/index';
import { TUTORIAL_LATER_KEYS } from '../src/missions/tutorial';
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
    // 出生不再送掘蚁（拍板 5：改为第 12 步奖励）
    expect(await db.query(`select id from item where owner_id = $1 and type_key = 'mining_ant'`, [id])).toHaveLength(0);
    const ev = (key: string) => M.runOp(id, async (q, fx, now) => M.tutorial!.onEvent(q, fx, id, key, now));
    for (const s of pack.tutorial!) {
      if (TUTORIAL_LATER_KEYS.includes(s.key)) continue;
      if (s.key === 'undock') await db.query(`update ship set space_state = 'active', station_id = null where pilot_character_id = $1`, [id]);
      if (s.key === 'dock') await db.query(`update ship set space_state = 'docked', station_id = $2 where pilot_character_id = $1`, [id, (await game.characterOf(id)).clone_base_station_id]);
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
