import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Fail } from '@xj/shared/protocol/errors';
import { openDb, type Db } from '../src/db/db';
import { createItem } from '../src/db/repos/itemRepo';
import { addBalance } from '../src/db/repos/walletRepo';
import { GameServer } from '../src/game';
import { industryOf } from '../src/industry/index';
import { inventionTarget } from '../src/industry/science';
import { makePlayer, map } from './gameHelpers';
import { pack, seededRng } from './helpers';

let clock = Date.UTC(2026, 11, 23, 12, 0, 0);
let game: GameServer;
let db: Db;
beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(12), log: () => {}, now: () => clock });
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
const bpKeyOf = (product: string) => Object.values(pack.items).find((i) => i.category === 'blueprint' && i.blueprintOf === product)!.key;
const bpRow = async (itemId: number) => (await db.query<{ is_original: boolean; runs_left: number | null; material_level: number; time_level: number }>(`select * from blueprint where item_id = $1`, [itemId]))[0];

describe('M4 研究、复制、发明', () => {
  it('research raises levels copy makes a copy and invention makes an improved copy', async () => {
    // 有改进型可发明的标准型模块
    const std = Object.values(pack.modules).find((m) => (m.grade ?? 'std') === 'std' && inventionTarget(game, m.key) && pack.recipes[m.key])!;
    const imp = inventionTarget(game, std.key)!;
    const p = await makePlayer(game, '研究员');
    const id = p.characterId;
    await db.tx((q) => addBalance(q, 'character', id, 50_000_000, 'F10'));
    const station = Object.values(map.stations).find((s) => pack.stations[s.stationType]?.services.includes('industry'))!.id;
    await db.query(`update ship set station_id = $2, system_id = $3, space_state = 'docked' where pilot_character_id = $1`, [id, station, map.stations[station].systemId]);
    await db.query(`update character set clone_base_station_id = $2 where id = $1`, [id, station]);
    const J = industryOf(game).jobs;
    const original = await db.tx((q) => createItem(q, { typeKey: bpKeyOf(std.key), quantity: 1, ownerId: id, locationType: 'hangar', locationId: station }, 'GM'));
    const finish = async () => {
      clock += 30 * 86_400_000;
      await J.completeDue(clock);
    };

    // 研究材料效率 1 级、时间效率 1 级
    ok(await J.start(id, { blueprintItemId: original.id, runs: 1, activity: 'researchME' }));
    await finish();
    ok(await J.start(id, { blueprintItemId: original.id, runs: 1, activity: 'researchTE' }));
    await finish();
    expect(await bpRow(original.id)).toMatchObject({ is_original: true, material_level: 1, time_level: 1 });

    // 复制：拷贝 2 次，继承材料 / 时间效率
    ok(await J.start(id, { blueprintItemId: original.id, runs: 2, activity: 'copy' }));
    await finish();
    const [copy] = await db.query<{ id: number }>(`select i.id from item i join blueprint b on b.item_id = i.id where i.owner_id = $1 and b.is_original = false`, [id]);
    expect(await bpRow(copy.id)).toMatchObject({ is_original: false, runs_left: 2, material_level: 1, time_level: 1 });

    // 发明：消耗拷贝 + 研究数据 + 精密仪器，成功时出改进型拷贝（材料效率 2、时间效率 4、模块 10 次）
    await db.tx(async (q) => {
      await createItem(q, { typeKey: 'research_data', quantity: 10, ownerId: id, locationType: 'hangar', locationId: station }, 'GM');
      await createItem(q, { typeKey: 'precision_instrument', quantity: 1, ownerId: id, locationType: 'hangar', locationId: station }, 'GM');
    });
    J.rng = () => 0;
    ok(await J.start(id, { blueprintItemId: copy.id, runs: 1, activity: 'invention' }));
    await finish();
    const [improved] = await db.query<{ id: number; type_key: string }>(`select i.id, i.type_key from item i where i.owner_id = $1 and i.type_key = $2`, [id, bpKeyOf(imp)]);
    expect(improved).toBeTruthy();
    expect(await bpRow(improved.id)).toMatchObject({ is_original: false, runs_left: 10, material_level: 2, time_level: 4 });
    expect(await db.query(`select id from item where id = $1`, [copy.id])).toHaveLength(0);
    expect(await db.query(`select id from item where owner_id = $1 and type_key in ('research_data', 'precision_instrument')`, [id])).toHaveLength(0);
  });
});
