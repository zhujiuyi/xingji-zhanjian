import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PRICE_SCALE } from '@xj/shared/formulas/economy';
import type { AgentsView } from '@xj/shared/missions/types';
import { playerStationIdOf } from '@xj/shared/formulas/structure';
import { MsgType } from '@xj/shared/protocol/messages';
import { openDb, type Db } from '../src/db/db';
import { createItem } from '../src/db/repos/itemRepo';
import { addBalance, balanceOf } from '../src/db/repos/walletRepo';
import { factionOf } from '../src/faction/index';
import { GameServer } from '../src/game';
import { tradeHubs } from '../src/market/regions';
import { marketOf } from '../src/market/index';
import { missionsOf } from '../src/missions/index';
import { countActiveAgentTasks } from '../src/missions/repo';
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
    const agents = (await missionsOf(game).agents(p.characterId)) as AgentsView;
    const offer = agents.agents.find((a) => a.offer && !a.blocked)!.offer!;
    expect(await missionsOf(game).accept(p.characterId, offer.missionId)).toMatchObject({ status: 'active' });
    const T = warOf(game).taskBoard;
    const entry = (await T.query(p.characterId, { kind: 'procurement' })).entries.find((e) => e.params?.contractId === c.id)!;
    expect(entry).toMatchObject({ polity: 'xuanqiong', progress: 0, reward: { coins: Math.round(c.share_qty * c.unit_price) } });
    expect(await T.join(p.characterId, { entryId: entry.id })).toMatchObject({ joined: true, participants: 1 });
    expect(await T.join(p.characterId, { entryId: entry.id })).toMatchObject({ joined: true, participants: 1 });
    expect(await countActiveAgentTasks(db, p.characterId, clock)).toBe(2);
    await dockAt(p.characterId, c.station_id, map.stations[c.station_id].systemId);
    const factor = pack.npcEconomy.items.fuel_rod.factor;
    const qty = Math.ceil((2 * c.share_qty) / factor);
    await createItem(db, { typeKey: 'fuel_rod', quantity: qty + 5, ownerId: p.characterId, locationType: 'hangar', locationId: c.station_id }, 'GM');
    const m0 = await balanceOf(db, 'character', p.characterId);
    const c0 = await contribution(p.characterId);
    const stock0 = (await depotCell(db, 'xuanqiong', r, 'fuel_rod'))!.stock;
    const request = { contractId: c.id, shares: 2, requestId: 'procurement-delivery' };
    const res = await D.deliver(p.characterId, request);
    expect(res).toMatchObject({ kind: 'procurement', shares: 2, quantity: qty, coins: Math.round(2 * c.share_qty * c.unit_price), contribution: TIER_CONTRIBUTION[c.tier] * 2 });
    expect(await D.deliver(p.characterId, request)).toEqual(res);
    expect(await countActiveAgentTasks(db, p.characterId, clock)).toBe(1);
    expect((await balanceOf(db, 'character', p.characterId)) - m0).toBe(Math.round(2 * c.share_qty * c.unit_price));
    expect((await contribution(p.characterId)) - c0).toBe(TIER_CONTRIBUTION[c.tier] * 2);
    expect(await hangarQty(p.characterId, c.station_id, 'fuel_rod')).toBe(5);
    expect((await contractById(db, c.id))!.shares_left).toBe(c.shares_left - 2);
    expect((await depotCell(db, 'xuanqiong', r, 'fuel_rod'))!.stock).toBeCloseTo(stock0 + qty * factor, 6);
    if (c.shares_left > 2) {
      expect((await T.query(p.characterId, { kind: 'procurement' })).entries.find((e) => e.id === entry.id)).toMatchObject({
        progress: 2 / c.shares_total, joined: false, participants: 0,
      });
    }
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

  it('delivery applies the treasury rate once and caps contribution for the UTC day', async () => {
    const faction = await foundNation(game, (ms) => (clock += ms));
    const charId = faction.corp.leader;
    const stationId = playerStationIdOf(faction.core);
    const regionId = map.systems[faction.planet.systemId].regionId;
    const ratio = 0.5;
    expect(await nationOf(game).org.action(charId, { action: 'prices', materialDeliveryPayRatio: ratio })).toMatchObject({
      prices: { materialDeliveryPayRatio: ratio },
    });
    const cap = 1_000 * ((await factionOf(game).service.rankOf(charId)) + 1);
    await dockAt(charId, stationId, faction.planet.systemId);
    await createItem(db, { typeKey: 'fuel_rod', quantity: 4, ownerId: charId, locationType: 'hangar', locationId: stationId }, 'GM');
    const unit = await marketOf(game).history.referencePrice(regionId, 'fuel_rod');
    const extra = Math.round((unit * ratio) / PRICE_SCALE);
    const taskCoins = 13;
    await addBalance(db, 'playerFaction', faction.id, extra * 4 + taskCoins * 3, 'F10', undefined, clock);
    const walletBefore = await balanceOf(db, 'character', charId);
    const contributionBefore = await contribution(charId);
    const treasuryBefore = await balanceOf(db, 'playerFaction', faction.id);
    const T = warOf(game).taskBoard;
    const open = (goal: number, rewardContribution: number) => T.open({
      polity: faction.key,
      kind: 'nationTask',
      title: '物资交付',
      goal,
      rewardContribution,
      rewardCoins: taskCoins,
      params: { need: 'deliver', typeKey: 'fuel_rod' },
      at: clock,
    });
    const first = (await open(2, cap - 100))!;
    const request = { entryId: first, quantity: 1, requestId: 'material-delivery-partial' };
    const partial = await D.deliver(charId, request);
    expect(partial).toMatchObject({ coins: extra, completed: false });
    expect(await D.deliver(charId, request)).toEqual(partial);
    expect(await hangarQty(charId, stationId, 'fuel_rod')).toBe(3);
    expect(await D.deliver(charId, { ...request, requestId: 'material-delivery-finish' })).toMatchObject({ coins: extra, completed: true });
    expect((await contribution(charId)) - contributionBefore).toBe(cap - 100);
    const second = (await open(1, 200))!;
    expect(await D.deliver(charId, { entryId: second, quantity: 1 })).toMatchObject({ completed: true });
    expect((await contribution(charId)) - contributionBefore).toBe(cap);
    clock += 24 * HOUR;
    const third = (await open(1, 200))!;
    expect(await D.deliver(charId, { entryId: third, quantity: 1 })).toMatchObject({ completed: true });
    expect((await contribution(charId)) - contributionBefore).toBe(cap + 200);
    expect((await balanceOf(db, 'character', charId)) - walletBefore).toBe(extra * 4 + taskCoins * 3);
    expect(treasuryBefore - (await balanceOf(db, 'playerFaction', faction.id))).toBe(extra * 4 + taskCoins * 3);
    const audit = await db.query<{ kind: string; n: number; net: number }>(`
      select t.kind, count(*)::int as n, sum(l.amount)::bigint as net
      from nation_treasury_log t
      join wallet_ledger l on l.ref_type = 'treasury' and l.ref_id = t.id and l.code = 'T'
      where t.faction_id = $1 and t.kind in ('materialDelivery', 'taskReward')
      group by t.kind order by t.kind`, [faction.id]);
    expect(audit.map((r) => [r.kind, r.n, Number(r.net)])).toEqual([['materialDelivery', 8, 0], ['taskReward', 6, 0]]);
  });
});
