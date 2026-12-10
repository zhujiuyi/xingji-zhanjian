import { afterEach, describe, expect, it } from 'vitest';
import { loadStarMap } from '@xj/shared/world/starMap';
import { openDb, type Db } from '../src/db/db';
import { initWorld } from '../src/world/initWorld';
import { reservedNames, spawnLocator } from '../src/world/worldInfo';
import { pack } from './helpers';

process.env.ARGON2_MEMORY_KIB = '1024';
const map = loadStarMap();
const dbs: Db[] = [];
afterEach(async () => {
  for (const d of dbs.splice(0)) await d.close();
});

describe('world init', () => {
  it('init world is idempotent', async () => {
    const db = await openDb({ kind: 'pglite', dataDir: null });
    dbs.push(db);
    const a = await initWorld(db, map, { gmEmail: 'gm@x.com', gmPassword: 'gm-password-1' });
    expect(a).toMatchObject({ systems: 277, regions: 37, gmCreated: true });
    const b = await initWorld(db, map, { gmEmail: 'gm@x.com', gmPassword: 'gm-password-1' });
    expect(b).toMatchObject({ systems: 0, regions: 0, gmCreated: false });
    const [n] = await db.query<{ n: number }>(`select count(*)::int as n from system_state where controller_type = 'faction'`);
    expect(n.n).toBe(4 * 32);
    const [gm] = await db.query<{ role: string }>(`select role from account where email = 'gm@x.com'`);
    expect(gm.role).toBe('gmAdmin');
    const [invites] = await db.query<{ n: number }>('select count(*)::int as n from invite_code');
    expect(invites.n).toBe(0);
  });

  it('spawn locator returns newbie station of each faction', () => {
    const loc = spawnLocator(map);
    const lifeng = Object.values(map.systems).find((s) => s.name === '砺锋')!;
    expect(loc('xuanqiong')).toEqual({ systemId: lifeng.id, stationId: lifeng.stationIds[0] });
    for (const f of ['yaoguang', 'nomos', 'oseria'] as const) expect(map.systems[loc(f).systemId].isNewbie).toBe(true);
    expect(reservedNames(map, pack).has('玄京')).toBe(true);
  });
});
