import { expect, it } from 'vitest';
import { loadStarMap } from '@xj/shared/world/starMap';
import { openDb } from '../src/db/db';
import { GameServer } from '../src/game';
import { pack, seededRng } from './helpers';

const map = loadStarMap();

it('cold start seeds and verifies the world once, and a restart keeps the clock, map version and zero invites', async () => {
  const db = await openDb({ kind: 'pglite', dataDir: null });
  const boot = () => new GameServer({ port: 0, pack, map, db, tickMs: 0, prepareWorld: true, rng: seededRng(5), log: () => {} });
  try {
    const first = boot();
    await first.start();
    const status = await first.status();
    expect(status.ready).toBe(true);
    const report = status.world!;
    expect(report.systems).toBe(Object.keys(map.systems).length);
    expect(report.systems).toBe(277);
    expect(report.mapVersion).toBe(map.version);
    expect('factions' in report && report.factions).toHaveLength(4);
    await first.shutdown();

    const second = boot();
    await second.start();
    const again = (await second.status()).world!;
    expect(again.openedAt).toBe(report.openedAt);
    expect(again.verifiedAt).toBe(report.verifiedAt);
    expect(again.mapVersion).toBe(map.version);
    const [stored] = await db.query<{ value: number }>(`select value from server_state where key = 'world_map_version'`);
    expect(Number(stored.value).toString(16)).toBe(map.version.toLowerCase().replace(/^0+/, ''));
    const [invites] = await db.query<{ n: number }>('select count(*)::int as n from invite_code');
    expect(invites.n).toBe(0);
    await second.shutdown();
  } finally {
    await db.close();
  }
}, 240_000);
