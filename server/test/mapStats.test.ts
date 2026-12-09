import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db/db';
import { runMigrations } from '../src/db/migrate';
import { killCounts, onlineCounts } from '../src/mapStats/index';
import { insertWar, insertWarEvent, recentCombatSystems } from '../src/war/warStateRepo';

describe('星图统计数据层', () => {
  it('counts online pilots in each system', () => {
    expect(onlineCounts([1, 1, 2, 0])).toEqual([[1, 2], [2, 1]]);
  });

  it('reads recent ship losses and corporation combat systems after reopening the database', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xj-map-stats-'));
    const cfg = { kind: 'pglite' as const, dataDir: dir };
    const from = 400_000;
    const now = from + 3_600_000;
    try {
      const db = await openDb(cfg);
      let warId: number;
      try {
        await runMigrations(db);
        await db.query(`insert into player_ship_loss (ship_id, owner_id, type_key, system_id, destroyed_at)
          values (1,11,'starter',5,0),(2,12,'starter',5,3000000),(3,13,'starter',6,3500000)`);
        const war = await insertWar(db, { kind: 'corp', side_a: 'corp:1', side_b: 'corp:2', attacker: 'corp:1', status: 'active', declared_at: 0, starts_at: 0, fee: 0 }, 0);
        warId = war.id;
        await insertWarEvent(db, { warId, kind: 'kill', side: 'a', points: 1, refType: 'ship', refId: 2, at: 3_000_000 });
        const [battle] = await db.query<{ id: number }>(`insert into battle (system_id, mode, started_at, ended_at) values (8,'numeric',500000,1000000) returning id`);
        await insertWarEvent(db, { warId, kind: 'kill', side: 'b', points: 1, refType: 'battle', refId: battle.id, at: 1_000_000 });
      } finally {
        await db.close();
      }
      const reopened = await openDb(cfg);
      try {
        expect(await killCounts(reopened, now)).toEqual([[5, 1], [6, 1]]);
        expect(await recentCombatSystems(reopened, warId, from, now)).toEqual([5, 8]);
      } finally {
        await reopened.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
