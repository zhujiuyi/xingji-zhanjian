import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { playerStationIdOf } from '@xj/shared/formulas/structure';
import { MsgType } from '@xj/shared/protocol/messages';
import { openDb, type Db } from '../src/db/db';
import { createItem } from '../src/db/repos/itemRepo';
import { balanceOf } from '../src/db/repos/walletRepo';
import { factionOf } from '../src/faction/index';
import { GameServer } from '../src/game';
import { tradeHubs } from '../src/market/regions';
import { nationOf } from '../src/nation/index';
import { contractById, contractsIn, depotCell, saveDepot } from '../src/npcEconomy/depotRepo';
import { npcEconomyOf } from '../src/npcEconomy/index';
import { territoryOf } from '../src/territory/index';
import { TIER_CONTRIBUTION } from '../src/war/taskBoard';
import { TaskBoardDelivery } from '../src/war/taskBoardDelivery';
import { warOf } from '../src/war/index';
import { makePlayer, map } from './gameHelpers';
import { pack, seededRng } from './helpers';
import { foundNation } from './warHelpers';

const HOUR = 3_600_000;
let clock = Date.UTC(2026, 11, 22, 12, 0, 0);
let game: GameServer;
let db: Db;
let D: TaskBoardDelivery;

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(83), log: () => {}, now: () => clock });
  await game.start();
  await territoryOf(game).ensureInitialized();
  await npcEconomyOf(game).ensureInitialized();
  D = new TaskBoardDelivery(game, warOf(game).taskBoard);
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const contribution = async (charId: number) => (await factionOf(game).service.contributionOf(charId)).cumulative;
const dockAt = async (charId: number, stationId: number, systemId: number) =>
  db.query(`update ship set station_id = $2, system_id = $3, space_state = 'docked' where pilot_character_id = $1`, [charId, stationId, systemId]);
const hangarQty = async (charId: number, stationId: number, typeKey: string) =>
  Number((await db.query<{ n: number }>(`select coalesce(sum(quantity), 0)::bigint as n from item where owner_id = $1 and owner_type = 'character' and location_type = 'hangar' and location_id = $2 and type_key = $3`, [charId, stationId, typeKey]))[0].n);

describe('交付物资（TaskBoardDeliver 534）', () => {
  it('message id is registered', () => {
    expect(MsgType.TaskBoardDeliver).toBe(534);
  });

  it('procurement delivery pays per share and fills npc depot', async () => {
    const E = npcEconomyOf(game);
    const r = [...tradeHubs(map, pack)].map(([x]) => x).find((x) => E.ownerOf(x) === 'xuanqiong')!;
    const cell = (await depotCell(db, 'xuanqiong', r, 'fuel_rod'))!;
    await saveDepot(db, [{ ...cell, stock: 0 }], clock);
    clock += HOUR;
    await E.settle(clock);
    const c = (await contractsIn(db, r)).find((x) => x.category === 'fuel_rod')!;
    expect(c).toBeDefined();
    const p = await makePlayer(game, '采购交付', 'xuanqiong');
    await dockAt(p.characterId, c.station_id, map.stations[c.station_id].systemId);
    const factor = pack.npcEconomy.items.fuel_rod.factor;
    const qty = Math.ceil((2 * c.share_qty) / factor);
    await createItem(db, { typeKey: 'fuel_rod', quantity: qty + 5, ownerId: p.characterId, locationType: 'hangar', locationId: c.station_id }, 'GM');
    const m0 = await balanceOf(db, 'character', p.characterId);
    const c0 = await contribution(p.characterId);
    const stock0 = (await depotCell(db, 'xuanqiong', r, 'fuel_rod'))!.stock;
    const res = await D.deliver(p.characterId, { contractId: c.id, shares: 2 });
    expect(res).toMatchObject({ kind: 'procurement', shares: 2, quantity: qty, coins: Math.round(2 * c.share_qty * c.unit_price), contribution: TIER_CONTRIBUTION[c.tier] * 2 });
    expect((await balanceOf(db, 'character', p.characterId)) - m0).toBe(Math.round(2 * c.share_qty * c.unit_price));
    expect((await contribution(p.characterId)) - c0).toBe(TIER_CONTRIBUTION[c.tier] * 2);
    expect(await hangarQty(p.characterId, c.station_id, 'fuel_rod')).toBe(5);
    expect((await contractById(db, c.id))!.shares_left).toBe(c.shares_left - 2);
    expect((await depotCell(db, 'xuanqiong', r, 'fuel_rod'))!.stock).toBeCloseTo(stock0 + qty * factor, 6);
  });

  it('nation deliver task moves goods into faction warehouse and completes', async () => {
    const A = await foundNation(game, (ms) => (clock += ms));
    const T = warOf(game).taskBoard;
    await T.generate(clock);
    const entry = (await T.query(A.corp.leader, {})).entries.find((e) => e.params?.need === 'deliver' && e.params?.typeKey === 'fuel_rod')!;
    expect(entry).toBeDefined();
    const want = Number(entry.params!.want);
    const station = playerStationIdOf(A.core);
    await dockAt(A.corp.leader, station, A.planet.systemId);
    await createItem(db, { typeKey: 'fuel_rod', quantity: want, ownerId: A.corp.leader, locationType: 'hangar', locationId: station }, 'GM');
    const c0 = await contribution(A.corp.leader);
    // 先交一部分：进度推进、没完成
    expect(await D.deliver(A.corp.leader, { entryId: entry.id, quantity: 10 })).toMatchObject({ kind: 'nationTask', quantity: 10, completed: false });
    expect((await T.query(A.corp.leader, {})).entries.find((e) => e.id === entry.id)).toMatchObject({ joined: true });
    // 交剩下的（多给的数量截到缺口）：完成，按份额发贡献
    expect(await D.deliver(A.corp.leader, { entryId: entry.id, quantity: want })).toMatchObject({ kind: 'nationTask', quantity: want - 10, completed: true });
    expect((await contribution(A.corp.leader)) - c0).toBe(TIER_CONTRIBUTION[2]);
    expect(await hangarQty(A.corp.leader, station, 'fuel_rod')).toBe(0);
    const wh = await nationOf(game).treasury.warehouseView(A.corp.leader);
    expect('entries' in wh && wh.entries.find((e) => e.typeKey === 'fuel_rod')?.quantity).toBe(want);
    expect((await T.query(A.corp.leader, {})).entries.find((e) => e.id === entry.id)).toBeUndefined();
  });
});
