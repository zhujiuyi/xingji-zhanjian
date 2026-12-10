import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { strengthOf } from '@xj/shared/formulas/military';
import { openDb, type Db } from '../src/db/db';
import { createFittedShip } from '../src/db/repos/shipRepo';
import { GameServer } from '../src/game';
import { nationOf } from '../src/nation/index';
import { createItem } from '../src/db/repos/itemRepo';
import { insertJob } from '../src/industry/blueprintRepo';
import { setItemReplica } from '../src/nation/replicaRepo';
import { putIntoWarehouse } from '../src/nation/treasuryRepo';
import { territoryOf } from '../src/territory/index';
import { makePlayer, map } from './gameHelpers';
import { pack, seededRng } from './helpers';
import { foundNation, joinVassal, type NationFixture } from './warHelpers';

let clock = Date.UTC(2026, 11, 22, 12, 0, 0);
let game: GameServer;
let db: Db;
const adv = (ms: number) => {
  clock += ms;
};

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(67), log: () => {}, now: () => clock });
  await game.start();
  await territoryOf(game).ensureInitialized();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const RP = () => nationOf(game).replica;
let A: NationFixture;

/** 往势力仓库放物品 */
async function stock(typeKey: string, qty: number): Promise<void> {
  const f = nationOf(game).service.byId(A.id)!;
  const station = nationOf(game).service.warehouseStationOf(f)!;
  await db.tx((q) => putIntoWarehouse(q, { factionId: A.id, stationId: station }, { type_key: typeKey, packaged: false, bound: false }, qty, true, 'GM', null, clock));
}
const qtyOf = async (typeKey: string) =>
  Number((await db.query<{ n: number }>(`select coalesce(sum(quantity), 0)::int as n from item where owner_type = 'playerFaction' and owner_id = $1 and type_key = $2`, [A.id, typeKey]))[0].n);

describe('M6 玩家势力科技：仿制研发（任务 21）', () => {
  it('replica research consumes data', async () => {
    A = await foundNation(game, adv);
    // 玄穹铁壁路线护卫舰：研究数据 500 + 精密仪器 20
    const ship = Object.values(pack.ships).find((s) => s.faction === 'xuanqiong' && s.class === 'frigate' && !s.npcOnly)!;
    const p = await RP().start(A.corp.leader, ship.key);
    expect(p).toMatchObject({ shipType: ship.key, sourceFaction: 'xuanqiong', data: { need: 500, have: 0 }, instruments: { need: 20, have: 0 }, status: 'open' });
    const id = (p as { id: number }).id;
    // 超级航母不能仿制；同一舰型不能重复立项
    const sc = Object.values(pack.ships).find((s) => s.faction && s.class === 'supercarrier')!;
    expect(await RP().start(A.corp.leader, sc.key)).toMatchObject({ code: 'INVALID_INPUT' });
    expect(await RP().start(A.corp.leader, ship.key)).toMatchObject({ code: 'ALREADY_TAKEN' });
    // 第一次投入：数据 300（不够）、仪器 20（够）
    await stock('research_data_xuanqiong', 300);
    await stock('precision_instrument', 25);
    expect(await RP().invest(A.corp.leader, id)).toMatchObject({ data: { have: 300 }, instruments: { have: 20 }, status: 'open' });
    expect(await qtyOf('research_data_xuanqiong')).toBe(0);
    expect(await qtyOf('precision_instrument')).toBe(5);
    // 再补 300：投满 500，多出的 100 留在仓库；仿制型原件（绑定、标记本势力）进势力仓库
    await stock('research_data_xuanqiong', 300);
    expect(await RP().invest(A.corp.leader, id)).toMatchObject({ data: { have: 500 }, status: 'done' });
    expect(await qtyOf('research_data_xuanqiong')).toBe(100);
    const bp = RP().blueprintOf(ship.key)!;
    const [it] = await db.query<{ replica_of: string; bound: boolean }>(`select replica_of, bound from item where owner_type = 'playerFaction' and owner_id = $1 and type_key = $2`, [A.id, bp]);
    expect(it).toMatchObject({ replica_of: A.key, bound: true });
    // 研究数据来源：击毁专属舰按兵力点 × 10
    expect(RP().killData([{ typeKey: ship.key, count: 2 }]).get('xuanqiong')).toBe(strengthOf('frigate') * 10 * 2);
  });

  it('replica restricted to members', async () => {
    const outsider = await makePlayer(game, '外人', 'xuanqiong');
    const ship = Object.values(pack.ships).find((s) => s.faction === 'xuanqiong' && s.class === 'frigate' && !s.npcOnly)!;
    const give = async (charId: number) => {
      const [cur] = await db.query<{ system_id: number; station_id: number }>(`select system_id, station_id from ship where pilot_character_id = $1`, [charId]);
      return db.tx(async (q) => {
        const s = await createFittedShip(q, pack, { typeKey: ship.key, skin: 'xuanqiong', ownerId: charId, pilotId: null, systemId: Number(cur.system_id), stationId: Number(cur.station_id), code: 'GM', at: clock });
        await q.query(`update ship set replica_of = $2 where id = $1`, [s.id, A.key]);
        return Number(s.id);
      });
    };
    // 不是本势力成员：不能驾驶仿制型舰船
    const s1 = await give(outsider.characterId);
    expect(await game.fitting.board(outsider.characterId, s1)).toMatchObject({ code: 'NO_PERMISSION', params: { reason: 'replicaNotMember' } });
    // 本势力成员可以
    // 本势力成员可以（先让领袖的座舰停到同一座空间站）
    const [here] = await db.query<{ system_id: number; station_id: number }>(`select system_id, station_id from ship where pilot_character_id = $1`, [outsider.characterId]);
    await db.query(`update ship set station_id = $2, system_id = $3, space_state = 'docked' where pilot_character_id = $1`, [A.corp.leader, here.station_id, here.system_id]);
    const s2 = await give(A.corp.leader);
    expect(await game.fitting.board(A.corp.leader, s2)).toBeNull();
  });

  /** 在角色机库（势力核心空间站）放一件本势力仿制型蓝图原件；withJob 时放进一个进行中的制造作业 */
  async function lend(charId: number, withJob = false) {
    const ship = Object.values(pack.ships).find((s) => s.faction === 'xuanqiong' && s.class === 'frigate' && !s.npcOnly)!;
    const station = nationOf(game).service.warehouseStationOf(nationOf(game).service.byId(A.id)!)!;
    return db.tx(async (q) => {
      const bp = await createItem(q, { typeKey: RP().blueprintOf(ship.key)!, quantity: 1, ownerId: charId, locationType: 'hangar', locationId: station, bound: true }, 'GM', clock);
      await setItemReplica(q, bp.id, A.key);
      if (!withJob) return { id: Number(bp.id), station, job: 0, material: 0 };
      const job = await insertJob(q, { character_id: charId, station_id: station, blueprint_item_id: bp.id, product: ship.key,
        runs: 1, materials: { grey_iron: 5 }, fee: 0, started_at: clock, ends_at: clock + 3_600_000 });
      await q.query(`update item set location_type='industry',location_id=$2 where id=$1`, [bp.id, job.id]);
      const material = await createItem(q, { typeKey: 'grey_iron', quantity: 5, ownerId: charId, locationType: 'industry', locationId: job.id }, 'GM', clock);
      return { id: Number(bp.id), station, job: Number(job.id), material: Number(material.id) };
    });
  }
  const whereIs = async (id: number) => (await db.query<{ owner_type: string; owner_id: number; location_type: string; location_id: number }>(
    'select owner_type,owner_id::int,location_type,location_id::int from item where id=$1', [id]))[0];

  it('replica original returns to warehouse when member leaves', async () => {
    const v = await joinVassal(game, A);
    const held = await lend(v.leader);
    const working = await lend(v.leader, true);
    expect(await nationOf(game).org.membership(v.leader, { action: 'leave' })).not.toHaveProperty('code');
    for (const id of [held.id, working.id]) {
      expect(await whereIs(id)).toEqual({ owner_type: 'playerFaction', owner_id: A.id, location_type: 'factionHangar', location_id: held.station });
    }
    expect(await db.query('select status from industry_job where id=$1', [working.job])).toEqual([{ status: 'cancelled' }]);
    expect(await whereIs(working.material)).toMatchObject({ owner_type: 'character', owner_id: v.leader, location_type: 'hangar', location_id: held.station });
  });

  it('replica original return needs only membership; leader can recall', async () => {
    const v = await joinVassal(game, A);
    // 没有科技职务的成员也能把原件退回势力仓库
    const held = await lend(v.leader);
    expect(await RP().moveTechnology(v.leader, held.id, false)).toBeNull();
    expect(await whereIs(held.id)).toMatchObject({ owner_type: 'playerFaction', location_type: 'factionHangar' });
    // 领袖收回成员正在作业中的原件：作业取消、材料退回
    const working = await lend(v.leader, true);
    expect(await RP().recall(v.leader, working.id)).toMatchObject({ code: 'NO_PERMISSION' });
    expect(await RP().recall(A.corp.leader, working.id)).toBeNull();
    expect(await whereIs(working.id)).toMatchObject({ owner_type: 'playerFaction', location_type: 'factionHangar' });
    expect(await db.query('select status from industry_job where id=$1', [working.job])).toEqual([{ status: 'cancelled' }]);
    expect(await whereIs(working.material)).toMatchObject({ owner_type: 'character', owner_id: v.leader, location_type: 'hangar' });
  });
});
