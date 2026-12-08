import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Fail } from '@xj/shared/protocol/errors';
import { openDb, type Db } from '../src/db/db';
import { GameServer } from '../src/game';
import { militaryOf } from '../src/military/index';
import { socialOf } from '../src/social/index';
import { makePlayer, map } from './gameHelpers';
import { pack, seededRng } from './helpers';

let game: GameServer;
let db: Db;
beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(10), log: () => {}, now: () => Date.UTC(2026, 11, 21, 12) });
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

describe('M4 联系人与授权前提', () => {
  it('delegation needs mutual friendly tags and unfriend revokes it', async () => {
    const a = await makePlayer(game, '友甲');
    const b = await makePlayer(game, '友乙');
    const S = socialOf(game);
    const D = militaryOf(game).delegation;
    const grant = () => D.grant(a.characterId, { granteeName: '友乙', preset: 'observer' });
    expect((await grant()) as Fail).toMatchObject({ code: 'NO_PERMISSION' });
    // 只有一方标友好不够
    ok(await S.edit(a.characterId, { owner: 'self', targetType: 'character', targetId: b.characterId, tag: 'friendly', note: '队友' }));
    expect((await grant()) as Fail).toMatchObject({ code: 'NO_PERMISSION' });
    ok(await S.edit(b.characterId, { owner: 'self', targetType: 'character', targetId: a.characterId, tag: 'friendly' }));
    ok(await grant());
    const v = await S.query(a.characterId);
    expect(v.contacts.map((c) => [c.name, c.tag, c.note])).toEqual([['友乙', 'friendly', '队友']]);
    // 取消友好：两人之间的授权撤销
    ok(await S.edit(a.characterId, { owner: 'self', targetType: 'character', targetId: b.characterId, tag: 'neutral' }));
    expect((await D.overview(a.characterId)).given).toEqual([]);
    // 搜索、屏蔽
    expect((await S.search('友')).results.map((r) => r.name).sort()).toEqual(['友乙', '友甲']);
    ok(await S.block(a.characterId, b.characterId, true));
    expect((await S.query(a.characterId)).blocked).toEqual([{ charId: b.characterId, name: '友乙' }]);
  });
});
