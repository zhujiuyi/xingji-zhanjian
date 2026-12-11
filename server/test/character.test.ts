import { afterEach, describe, expect, it } from 'vitest';
import { CharacterService, validCharacterName } from '../src/character/characterService';
import { openDb, type Db } from '../src/db/db';
import { runMigrations } from '../src/db/migrate';
import { insertAccount } from '../src/db/repos/accountRepo';
import { itemsAt } from '../src/db/repos/itemRepo';
import { fittingOf, shipsOfOwner } from '../src/db/repos/shipRepo';
import { balanceOf } from '../src/db/repos/walletRepo';
import { pack } from './helpers';

const dbs: Db[] = [];
afterEach(async () => {
  for (const d of dbs.splice(0)) await d.close();
});

async function setup() {
  const db = await openDb({ kind: 'pglite', dataDir: null });
  await runMigrations(db);
  dbs.push(db);
  const spawn = () => ({ systemId: 30_000_008, stationId: 60_000_001 });
  const svc = new CharacterService(db, pack, spawn, new Set(['砺锋', '玄京']));
  const acc = await insertAccount(db, { username: 'a@x.com', passwordHash: 'x', status: 'active', role: 'player' });
  const acc2 = await insertAccount(db, { username: 'b@x.com', passwordHash: 'x', status: 'active', role: 'player' });
  return { db, svc, acc, acc2 };
}

describe('character', () => {
  it('character name rules from 1.5', async () => {
    expect(validCharacterName('甲')).toBe(false);
    expect(validCharacterName('星海Ace7')).toBe(true);
    expect(validCharacterName('有空 格')).toBe(false);
    expect(validCharacterName('一二三四五六七八九十十一十二')).toBe(false);
    const { svc, acc, acc2 } = await setup();
    expect(await svc.create(acc.id, { name: '砺锋', faction: 'xuanqiong', background: 'military' })).toMatchObject({ code: 'ALREADY_TAKEN' });
    expect('id' in (await svc.create(acc.id, { name: '星海旅人', faction: 'xuanqiong', background: 'military' }))).toBe(true);
    expect(await svc.create(acc2.id, { name: '星海旅人', faction: 'yaoguang', background: 'artisan' })).toMatchObject({
      code: 'ALREADY_TAKEN',
      params: { field: 'name' },
    });
    expect(await svc.create(acc.id, { name: '第二个号', faction: 'xuanqiong', background: 'military' })).toMatchObject({
      code: 'ALREADY_TAKEN',
      params: { field: 'account' },
    });
  });

  it('new character wakes docked in newbie station with fitted qicheng', async () => {
    const { db, svc, acc } = await setup();
    const c = await svc.create(acc.id, { name: '初光行者', faction: 'yaoguang', background: 'wanderer' });
    if ('code' in c) throw new Error(c.code);
    expect(c.clone_base_station_id).toBe(60_000_001);
    expect(await balanceOf(db, 'character', c.id)).toBe(0);
    const ships = await shipsOfOwner(db, c.id);
    expect(ships).toHaveLength(1);
    expect(ships[0]).toMatchObject({ type_key: 'qicheng', skin: 'yaoguang', bound: true, station_id: 60_000_001, pilot_character_id: c.id });
    const fit = await fittingOf(db, ships[0].id);
    expect(fit.map((f) => f.type_key).sort()).toEqual(['afterburner_s', 'armor_plate_s', 'rapid_gun_s', 'rapid_gun_s', 'shield_extender_s']);
    expect(await itemsAt(db, 'fitted', ships[0].id)).toHaveLength(5);
    const [led] = await db.query<{ n: number }>(`select count(*)::int as n from item_ledger where code = 'NEW_CHAR'`);
    expect(led.n).toBe(5);
  });
});
