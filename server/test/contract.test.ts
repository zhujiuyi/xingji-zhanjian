import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ContractCreatePayload, ContractListView, ContractView } from '@xj/shared/econ/types';
import type { NpcFreightOrder, NpcFreightQuote, NpcFreightView } from '@xj/shared/econ/npcFreight';
import { MsgType } from '@xj/shared/protocol/messages';
import { openDb, type Db } from '../src/db/db';
import { insertCorp, insertMember } from '../src/corp/corpRepo';
import { pilotedShip } from '../src/db/repos/shipRepo';
import { addBalance, balanceOf } from '../src/db/repos/walletRepo';
import type { ItemRow } from '../src/db/rows';
import { contractsOf, splitByDamage } from '../src/contract/index';
import { economyOf } from '../src/economy/index';
import { GameServer } from '../src/game';
import { makePlayer, map, TestClient } from './gameHelpers';
import { pack, seededRng } from './helpers';
import { wreckOf } from '../src/wreck/index';
import { warOf } from '../src/war/index';

const DAY = 86_400_000;
let clock = Date.UTC(2026, 11, 8, 12, 0, 0);
let game: GameServer;
let db: Db;
let port: number;

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack: { ...pack, wreck: { ...pack.wreck } }, map, db, tickMs: 0, rng: seededRng(3), log: () => {}, now: () => clock });
  port = await game.start();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const C = () => contractsOf(game).contracts;
const B = () => contractsOf(game).bounties;

let seq = 0;
/** 新玩家（出生在玄穹新手站，余额补到 money）。 */
async function player(money = 10_000_000) {
  const p = await makePlayer(game, `合同${++seq}`);
  const id = p.characterId;
  const have = await balanceOf(db, 'character', id);
  await db.tx((q) => addBalance(q, 'character', id, money - have, 'F10'));
  const [c] = await db.query<{ clone_base_station_id: number }>(`select clone_base_station_id from character where id = $1`, [id]);
  return { ...p, id, name: `合同${seq}`, station: Number(c.clone_base_station_id) };
}

const grant = (charId: number, typeKey: string, qty: number, stationId: number) => game.assets.grant(charId, typeKey, qty, stationId, 'GM');
const bal = (id: number) => balanceOf(db, 'character', id);
const cbal = (id: number) => balanceOf(db, 'contract', id);
const item = async (id: number) => (await db.query<ItemRow>(`select * from item where id = $1`, [id]))[0];
const hangarQty = async (charId: number, stationId: number, typeKey: string) => {
  const rows = await db.query<{ n: number }>(
    `select coalesce(sum(quantity), 0)::bigint as n from item where owner_type = 'character' and owner_id = $1 and location_type = 'hangar' and location_id = $2 and type_key = $3`,
    [charId, stationId, typeKey],
  );
  return Number(rows[0].n);
};

const ok = <T>(r: T): Exclude<T, { code: string }> => {
  if (r && typeof r === 'object' && 'code' in (r as object)) throw new Error(`失败：${JSON.stringify(r)}`);
  return r as Exclude<T, { code: string }>;
};

/** 另一个空间站（运输终点）。 */
const otherStation = (st: number) => Number(Object.keys(map.stations).find((k) => Number(k) !== st));

async function create(charId: number, p: ContractCreatePayload): Promise<ContractView> {
  return ok(await C().create(charId, p));
}

async function waitFor(pred: () => Promise<boolean>, ms = 5000): Promise<void> {
  const start = Date.now();
  while (!(await pred())) {
    if (Date.now() - start > ms) throw new Error('等待超时');
    await new Promise((r) => setTimeout(r, 10));
  }
}

const status = async (id: number) => (await db.query<{ status: string }>(`select status from contract where id = $1`, [id]))[0].status;

describe('contracts', () => {
  it('exchange swaps items and money atomically', async () => {
    const a = await player();
    const b = await player();
    const ore = await grant(a.id, 'grey_iron', 100, a.station);
    await grant(b.id, 'red_copper', 60, b.station);
    const c = await create(a.id, {
      type: 'exchange',
      stationId: a.station,
      itemIds: [ore],
      giveCoins: 5_000,
      wantItems: [{ typeKey: 'red_copper', quantity: 50 }],
      wantCoins: 20_000,
      visibility: 'public',
      durationDays: 3,
    });
    const fee = 10_000 + Math.round(25_000 * 0.003);
    expect(await bal(a.id)).toBe(10_000_000 - fee - 5_000);
    expect(await cbal(c.id)).toBe(5_000);
    expect((await item(ore)).location_type).toBe('contract');

    // 要求的物品不够：整笔不发生
    const poor = await player();
    await grant(poor.id, 'red_copper', 10, poor.station);
    expect(await C().accept(poor.id, c.id)).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'missingItems' } });
    expect(await bal(poor.id)).toBe(10_000_000);
    expect(await hangarQty(poor.id, poor.station, 'red_copper')).toBe(10);
    expect(await status(c.id)).toBe('open');

    const v = ok(await C().accept(b.id, c.id));
    expect(v.status).toBe('completed');
    expect(await hangarQty(a.id, a.station, 'red_copper')).toBe(50);
    expect(await hangarQty(b.id, b.station, 'red_copper')).toBe(10);
    expect(await hangarQty(b.id, b.station, 'grey_iron')).toBe(100);
    expect(await bal(a.id)).toBe(10_000_000 - fee - 5_000 + 20_000);
    expect(await bal(b.id)).toBe(10_000_000 + 5_000 - 20_000);
    expect(await cbal(c.id)).toBe(0);
    await vi.waitFor(async () => {
      const notes = await db.query<{ title: string; goto: string }>(
        `select title, goto from notification where character_id = $1 and type = 'contractUpdated' and data->>'contractId' = $2`, [a.id, String(c.id)],
      );
      expect(notes).toEqual([{ title: `合同 #${c.id}已完成`, goto: 'window:contracts' }]);
    });
  });

  it('second acceptor gets ALREADY_TAKEN', async () => {
    const a = await player();
    const b = await player();
    const d = await player();
    const ore = await grant(a.id, 'grey_iron', 10, a.station);
    const c = await create(a.id, {
      type: 'exchange',
      stationId: a.station,
      itemIds: [ore],
      giveCoins: 0,
      wantItems: [],
      wantCoins: 1_000,
      visibility: 'public',
      durationDays: 1,
    });
    const rs = await Promise.all([C().accept(b.id, c.id), C().accept(d.id, c.id)]);
    const fails = rs.filter((r) => 'code' in r);
    expect(fails).toEqual([{ code: 'ALREADY_TAKEN' }]);
    expect((await bal(b.id)) + (await bal(d.id))).toBe(20_000_000 - 1_000);
  });

  it('auction outbid refunds and extends near deadline', async () => {
    const a = await player();
    const b = await player();
    const d = await player();
    const mod = await grant(a.id, 'rapid_gun_s', 1, a.station);
    const c = await create(a.id, { type: 'auction', stationId: a.station, itemIds: [mod], startPrice: 1_000, durationDays: 1, visibility: 'public' });
    expect(await C().bid(b.id, c.id, 999)).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'bidTooLow', min: 1_000 } });
    ok(await C().bid(b.id, c.id, 1_000));
    expect(await bal(b.id)).toBe(10_000_000 - 1_000);
    expect(await C().bid(d.id, c.id, 1_049)).toMatchObject({ code: 'INVALID_INPUT', params: { min: 1_050 } });
    ok(await C().bid(d.id, c.id, 1_050));
    expect(await bal(b.id)).toBe(10_000_000); // 被超过立即退回
    expect(await cbal(c.id)).toBe(1_050);
    expect((await economyOf(game).wallets.escrowOf(d.id)).bids).toBe(1_050);
    expect((await economyOf(game).wallets.escrowOf(b.id)).bids).toBe(0);

    // 截止前 5 分钟出价 → 截止时间 +10 分钟
    clock = c.expiresAt - 5 * 60_000;
    const v = ok(await C().bid(b.id, c.id, 1_103));
    expect(v.expiresAt).toBe(c.expiresAt + 10 * 60_000);
    expect(v.topBid).toBe(1_103);
    expect(v.bids).toBe(3);
    expect(await bal(d.id)).toBe(10_000_000);
    expect(await cbal(c.id)).toBe(1_103);
    expect(await C().cancel(a.id, c.id)).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'hasBids' } });
    clock += DAY; // 让本测试的拍卖到期，不影响后面
    await C().settleDue(clock);
  });

  it('auction buyout closes immediately', async () => {
    const a = await player();
    const b = await player();
    const mod = await grant(a.id, 'rapid_gun_s', 1, a.station);
    const c = await create(a.id, {
      type: 'auction',
      stationId: a.station,
      itemIds: [mod],
      startPrice: 1_000,
      buyout: 5_000,
      durationDays: 3,
      visibility: 'public',
    });
    const before = await bal(a.id);
    const v = ok(await C().bid(b.id, c.id, 6_000));
    expect(v.status).toBe('completed');
    expect(await bal(b.id)).toBe(10_000_000 - 5_000);
    expect(await bal(a.id)).toBe(before + 5_000);
    const it = await item(mod);
    expect([it.owner_id, it.location_type, it.location_id]).toEqual([b.id, 'hangar', a.station]);
  });

  it('auction settles at expiry to highest bidder', async () => {
    const a = await player();
    const b = await player();
    const mod = await grant(a.id, 'armor_plate_s', 1, a.station);
    const lone = await grant(a.id, 'shield_extender_s', 1, a.station);
    const c = await create(a.id, { type: 'auction', stationId: a.station, itemIds: [mod], startPrice: 2_000, durationDays: 1, visibility: 'public' });
    const c2 = await create(a.id, { type: 'auction', stationId: a.station, itemIds: [lone], startPrice: 2_000, durationDays: 1, visibility: 'public' });
    ok(await C().bid(b.id, c.id, 2_500));
    const before = await bal(a.id);
    clock += DAY + 1;
    await game.scheduler.runDue(clock);
    expect(await status(c.id)).toBe('completed');
    expect(await bal(a.id)).toBe(before + 2_500);
    expect((await item(mod)).owner_id).toBe(b.id);
    // 无人出价 → 退回发起方
    expect(await status(c2.id)).toBe('expired');
    const it = await item(lone);
    expect([it.owner_id, it.location_type, it.location_id]).toEqual([a.id, 'hangar', a.station]);
  });

  it('courier crate delivered pays reward and collateral', async () => {
    const a = await player();
    const b = await player();
    const end = 60_000_008; // 砺锋到赤台，一跳高安
    const ore = await grant(a.id, 'ore_greyrock', 1_000, a.station);
    const c = await create(a.id, {
      type: 'courier',
      stationId: a.station,
      itemIds: [ore],
      endStationId: end,
      reward: 10_000,
      collateral: 50_000,
      deadlineDays: 3,
      durationDays: 7,
      visibility: 'public',
    });
    expect(c.volume).toBe(500);
    expect((await economyOf(game).wallets.escrowOf(a.id)).contracts).toBe(10_000);
    const v = ok(await C().accept(b.id, c.id));
    expect(v.status).toBe('accepted');
    expect(v.dueAt).toBe(clock + 3 * DAY);
    expect(await bal(b.id)).toBe(10_000_000 - 50_000);
    expect(await cbal(c.id)).toBe(60_000);
    expect((await economyOf(game).wallets.escrowOf(b.id)).contracts).toBe(50_000);
    const [row] = await db.query<{ crate_item_id: number }>(`select crate_item_id from contract where id = $1`, [c.id]);
    const crate = await item(row.crate_item_id);
    expect([crate.type_key, crate.owner_id, crate.location_type, crate.location_id]).toEqual(['courier_crate', b.id, 'hangar', a.station]);
    const goods = await item(ore);
    expect([goods.owner_id, goods.location_type, goods.location_id]).toEqual([a.id, 'crate', crate.id]);
    // 货箱不能上市场、不能进合同
    expect(() => game.assets.assertTradable(crate)).toThrow();

    expect(await C().complete(b.id, c.id)).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'crateNotAtDestination' } });
    // 模拟承运方把货箱运到终点站机库
    await db.query(`update item set location_id = $2 where id = $1`, [crate.id, end]);
    const done = ok(await C().complete(b.id, c.id));
    expect(done.status).toBe('completed');
    expect(await bal(b.id)).toBe(10_000_000 + 10_000);
    expect(await cbal(c.id)).toBe(0);
    expect(await item(crate.id)).toBeUndefined();
    expect(await hangarQty(a.id, end, 'ore_greyrock')).toBe(1_000);
    expect(await db.query(`select character_id,delta,ref_id from training_ledger where source='courier' and ref_id=$1`, [c.id]))
      .toEqual([{ character_id: b.id, delta: 350, ref_id: c.id }]);
  });

  it('ships a high-security NPC freight order while keeping the goods and charging once', async () => {
    const customer = await player();
    const destinationId = 60_000_008; // 砺锋到赤台，一跳高安
    const originId = customer.station;
    const itemId = await grant(customer.id, 'ore_greyrock', 1_000, originId);
    const client = await TestClient.connect(port, customer.username, customer.password);
    try {
      await client.waitFor((frame) => frame.type === MsgType.Welcome);
      const view = (await client.request(MsgType.NpcFreightQuery)).payload as NpcFreightView;
      expect(view.originId).toBe(originId);
      expect(view.destinations.some((station) => station.id === destinationId)).toBe(true);
      const request = { destinationId, items: [{ itemId, quantity: 600 }] };
      const response = await client.request(MsgType.NpcFreightQuote, request);
      expect(response.type).toBe(MsgType.Ok);
      const quote = response.payload as NpcFreightQuote;
      expect(quote).toMatchObject({ originId, destinationId, volume: 300, hops: 1, fee: 6_045, transitS: 1_200 });
      const balance = await bal(customer.id);
      const body = { ...request, requestId: 'npc-freight-1', fee: quote.fee };
      const started = await client.request(MsgType.NpcFreightStart, body);
      expect(started.type).toBe(MsgType.Ok);
      const order = started.payload as NpcFreightOrder;
      expect(order).toMatchObject({ deliveredAt: null, dueAt: clock + 1_200_000 });
      const retry = await client.request(MsgType.NpcFreightStart, body);
      expect(retry.payload).toEqual(order);
      expect(await bal(customer.id)).toBe(balance - quote.fee);
      expect(await hangarQty(customer.id, originId, 'ore_greyrock')).toBe(400);
      expect(await db.query(`select quantity,owner_id from item where location_type='npcFreight' and location_id=$1`, [order.id]))
        .toEqual([{ quantity: 600, owner_id: customer.id }]);

      clock = order.dueAt;
      expect(await contractsOf(game).freight.completeDue(clock)).toBe(1);
      expect(await hangarQty(customer.id, destinationId, 'ore_greyrock')).toBe(600);
      expect(await contractsOf(game).freight.completeDue(clock)).toBe(0);
      const delivered = (await client.request(MsgType.NpcFreightQuery)).payload as NpcFreightView;
      expect(delivered.orders).toEqual([{ ...order, deliveredAt: clock }]);
    } finally {
      client.close();
    }
  });

  it('hires a named corporation, grants its members the employer party and pays earned time from escrow', async () => {
    const employer = await player();
    const leader = await player();
    const member = await player();
    const foe = await player();
    const corp = await db.tx(async (q) => {
      const row = await insertCorp(q, { name: '承包护航团', ticker: 'EMP', faction: 'xuanqiong', leaderId: leader.id, description: '', at: clock });
      await insertMember(q, leader.id, row.id, [], clock);
      await insertMember(q, member.id, row.id, [], clock);
      return row;
    });
    const employerCorp = await db.tx(async (q) => {
      const row = await insertCorp(q, { name: '边境雇主团', ticker: 'HST', faction: 'xuanqiong', leaderId: employer.id, description: '', at: clock });
      await insertMember(q, employer.id, row.id, [], clock);
      return row;
    });
    const rivalCorp = await db.tx(async (q) => {
      const row = await insertCorp(q, { name: '商路竞争团', ticker: 'FHT', faction: 'xuanqiong', leaderId: foe.id, description: '', at: clock });
      await insertMember(q, foe.id, row.id, [], clock);
      return row;
    });
    const before = await bal(employer.id);
    const issued = ok(await C().createEmployment(employer.id, { worker: 'corp', targetName: corp.name, task: '协防前线', durationDays: 2, reward: 200_000 }));
    expect(await cbal(issued.id)).toBe(200_000);
    expect(await bal(employer.id)).toBe(before - 202_000);
    const signed = ok(await C().accept(leader.id, issued.id));
    expect(signed).toMatchObject({ status: 'accepted', dueAt: clock + 2 * DAY, employment: { workerCorpId: corp.id, task: '协防前线' } });
    const war = warOf(game);
    const employerParty = `corp:${employerCorp.id}` as const;
    const foeParty = `corp:${rivalCorp.id}` as const;
    expect((await war.partiesOfCharacters(db, [member.id], true)).get(member.id)).not.toContain(employerParty);
    await war.diplomacy.sys((q, fx) => war.state.createWar(q, fx, { kind: 'corp', attacker: employerParty, defender: foeParty, declaredAt: clock, startsAt: clock, fee: 0 }));
    expect((await war.partiesOfCharacters(db, [member.id], true)).get(member.id)).toContain(employerParty);
    expect((await war.partiesOfCharacters(db, [member.id])).get(member.id)).not.toContain(employerParty);
    clock += DAY;
    const closed = ok(await C().cancel(employer.id, issued.id));
    expect(closed.status).toBe('cancelled');
    expect(await cbal(issued.id)).toBe(0);
    expect(await bal(employer.id)).toBe(before - 102_000);
    expect(await balanceOf(db, 'corp', corp.id)).toBe(100_000);
    expect((await war.partiesOfCharacters(db, [member.id], true)).get(member.id)).not.toContain(employerParty);
  });

  it('courier overdue forfeits collateral to issuer', async () => {
    const a = await player();
    const b = await player();
    const ore = await grant(a.id, 'ore_greyrock', 200, a.station);
    const c = await create(a.id, {
      type: 'courier',
      stationId: a.station,
      itemIds: [ore],
      endStationId: otherStation(a.station),
      reward: 5_000,
      collateral: 40_000,
      deadlineDays: 1,
      durationDays: 3,
      visibility: 'private',
      assigneeName: b.name,
    });
    const afterCreate = await bal(a.id);
    ok(await C().accept(b.id, c.id));
    expect(await C().fail(a.id, c.id)).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'notOverdue' } });
    clock += DAY + 1;
    const v = ok(await C().fail(a.id, c.id));
    expect(v.status).toBe('failed');
    expect(await bal(a.id)).toBe(afterCreate + 5_000 + 40_000);
    expect(await bal(b.id)).toBe(10_000_000 - 40_000);
    // 货箱就地拆开，货物归承运方
    expect(await hangarQty(b.id, a.station, 'ore_greyrock')).toBe(200);
    expect(await db.query(`select 1 from item where type_key = 'courier_crate' and owner_id = $1`, [b.id])).toHaveLength(0);
  });

  it.each([false, true])('destroyed crate forfeits collateral to issuer (first drops into wreck: %s)', async (drops) => {
    const a = await player();
    const b = await player();
    const ore = await grant(a.id, 'ore_greyrock', 100, a.station);
    const c = await create(a.id, {
      type: 'courier',
      stationId: a.station,
      itemIds: [ore],
      endStationId: otherStation(a.station),
      reward: 7_000,
      collateral: 30_000,
      deadlineDays: 2,
      durationDays: 3,
      visibility: 'public',
    });
    const afterCreate = await bal(a.id);
    ok(await C().accept(b.id, c.id));
    const [row] = await db.query<{ crate_item_id: number }>(`select crate_item_id from contract where id = $1`, [c.id]);
    const ship = (await pilotedShip(db, b.id))!;
    expect(await game.assets.move(b.id, row.crate_item_id, null, { kind: 'cargo', shipId: ship.id })).toBeNull();
    const wrecks = wreckOf(game).service;
    const originalChance = wrecks.config.intactDropChance;
    wrecks.config.intactDropChance = drops ? 1 : 0;
    try {
      await (game as unknown as { onShipExplode(sys: number, ship: number, att: unknown[]): Promise<void> }).onShipExplode(ship.system_id, ship.id, []);
    } finally {
      wrecks.config.intactDropChance = originalChance;
    }
    expect(await db.query('select system_id, owner_id from player_ship_loss where ship_id = $1', [ship.id])).toEqual([{ system_id: ship.system_id, owner_id: b.id }]);
    if (drops) {
      expect((await item(row.crate_item_id))?.location_type).toBe('wreck');
      expect(await status(c.id)).toBe('accepted');
      clock += wrecks.config.lifetimeS * 1_000;
      await wrecks.expire(clock);
    }
    await waitFor(async () => (await status(c.id)) === 'failed');
    expect(await bal(a.id)).toBe(afterCreate + 7_000 + 30_000);
    expect(await bal(b.id)).toBe(10_000_000 - 30_000);
    expect(await item(ore)).toBeUndefined();
    const led = await db.query<{ code: string; delta: number }>(`select code, delta from item_ledger where item_id = $1 order by id desc limit 1`, [ore]);
    expect(led[0]).toMatchObject({ code: 'DESTROY', delta: -100 });
  });

  it('contract fees match 6.1', async () => {
    const a = await player(100_000_000);
    const b = await player();
    const fees = async () =>
      (await db.query<{ amount: number }>(`select amount from wallet_ledger where wallet_key = $1 and code = 'S04' order by id`, [`character:${a.id}:1`])).map(
        (r) => -Number(r.amount),
      );
    const m1 = await grant(a.id, 'rapid_gun_s', 1, a.station);
    const m2 = await grant(a.id, 'missile_light', 1, a.station);
    const o1 = await grant(a.id, 'grey_iron', 10, a.station);
    const o2 = await grant(a.id, 'red_copper', 10, a.station);
    await create(a.id, { type: 'exchange', stationId: a.station, itemIds: [], giveCoins: 100_000, wantItems: [], wantCoins: 200_000, visibility: 'public', durationDays: 1 });
    await create(a.id, { type: 'auction', stationId: a.station, itemIds: [m1], startPrice: 100_000, buyout: 1_000_000, durationDays: 7, visibility: 'public' });
    await create(a.id, { type: 'auction', stationId: a.station, itemIds: [m2], startPrice: 500_000, durationDays: 14, visibility: 'private', assigneeName: b.name });
    await create(a.id, {
      type: 'courier',
      stationId: a.station,
      itemIds: [o1],
      endStationId: otherStation(a.station),
      reward: 333_333,
      collateral: 0,
      deadlineDays: 14,
      durationDays: 3,
      visibility: 'public',
    });
    expect(await fees()).toEqual([10_000 + 900, 10_000 + 3_000, 2_000, 10_000 + 1_000]);
    // 有效期只能是 1 / 3 / 7 / 14 天
    expect(
      await C().create(a.id, { type: 'exchange', stationId: a.station, itemIds: [o2], giveCoins: 0, wantItems: [], wantCoins: 1, visibility: 'public', durationDays: 2 }),
    ).toMatchObject({ code: 'INVALID_INPUT', params: { field: 'durationDays' } });
    // 同时持有上限 14 个（合同管理 3 级）
    for (let i = 4; i < 14; i++) {
      await create(a.id, { type: 'exchange', stationId: a.station, itemIds: [], giveCoins: 1, wantItems: [], wantCoins: 0, visibility: 'private', assigneeName: b.name, durationDays: 1 });
    }
    expect(
      await C().create(a.id, { type: 'exchange', stationId: a.station, itemIds: [], giveCoins: 1, wantItems: [], wantCoins: 0, visibility: 'private', assigneeName: b.name, durationDays: 1 }),
    ).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'contractLimit', limit: 14 } });
  });

  it('frozen character cannot create, accept or bid', async () => {
    const a = await player();
    const b = await player();
    const ore = await grant(a.id, 'grey_iron', 10, a.station);
    const c = await create(a.id, { type: 'auction', stationId: a.station, itemIds: [ore], startPrice: 100, durationDays: 1, visibility: 'public' });
    await db.query(`update character set trade_frozen_at = $2 where id = $1`, [b.id, clock]);
    expect(await C().bid(b.id, c.id, 100)).toMatchObject({ code: 'NO_PERMISSION', params: { reason: 'auditFrozen' } });
    expect(await C().create(b.id, { type: 'exchange', stationId: b.station, itemIds: [], giveCoins: 1, wantItems: [], wantCoins: 0, visibility: 'public', durationDays: 1 })).toMatchObject({
      code: 'NO_PERMISSION',
    });
  });

  it('boot extends auctions ending during downtime', async () => {
    const a = await player();
    const ore = await grant(a.id, 'grey_iron', 10, a.station);
    const c = await create(a.id, { type: 'auction', stationId: a.station, itemIds: [ore], startPrice: 100, durationDays: 1, visibility: 'public' });
    const downFrom = clock + DAY / 2;
    clock += 2 * DAY; // 停机期间到期
    await C().onBoot(downFrom, clock);
    const v = ok(await C().query(a.id, 'mine', 'auction')).find((x) => x.id === c.id)!;
    expect(v.status).toBe('open');
    expect(v.expiresAt).toBe(clock + 30 * 60_000);
    clock += 30 * 60_000;
    await C().settleDue(clock);
    expect(await status(c.id)).toBe('expired');
  });

  it('contract messages route through handlers', async () => {
    const a = await player();
    const b = await player();
    const ore = await grant(a.id, 'grey_iron', 5, a.station);
    const ca = await TestClient.connect(port, a.username, a.password);
    const cb = await TestClient.connect(port, b.username, b.password);
    await ca.waitFor((f) => f.type === MsgType.Welcome);
    await cb.waitFor((f) => f.type === MsgType.Welcome);
    const made = await ca.request(MsgType.ContractCreate, {
      type: 'exchange',
      stationId: a.station,
      itemIds: [ore],
      giveCoins: 0,
      wantItems: [],
      wantCoins: 500,
      visibility: 'public',
      durationDays: 1,
    });
    expect(made.type).toBe(MsgType.Ok);
    const id = (made.payload as ContractView).id;
    const avail = await cb.request(MsgType.ContractQuery, { scope: 'available', type: 'exchange' });
    expect((avail.payload as ContractListView).contracts.some((x) => x.id === id)).toBe(true);
    const acc = await cb.request(MsgType.ContractAccept, { contractId: id });
    expect((acc.payload as ContractView).status).toBe('completed');
    const again = await ca.request(MsgType.ContractCancel, { contractId: id });
    expect(again.type).toBe(MsgType.Error);
    ca.close();
    cb.close();
  });
});

describe('bounty', () => {
  it('bounty requires 1M and charges 5% fee', async () => {
    const a = await player();
    const t = await player();
    expect(await B().place(a.id, t.name, 999_999)).toMatchObject({ code: 'INVALID_INPUT', params: { field: 'amount' } });
    const v = ok(await B().place(a.id, t.name, 1_000_000));
    expect(v).toEqual({ targetId: t.id, targetName: t.name, pool: 1_000_000 });
    expect(await bal(a.id)).toBe(10_000_000 - 1_000_000 - 50_000);
    const led = await db.query<{ code: string; amount: number }>(`select code, amount from wallet_ledger where wallet_key = $1 order by id`, [`character:${a.id}:1`]);
    expect(led.slice(-2).map((r) => [r.code, Number(r.amount)])).toEqual(
      expect.arrayContaining([
        ['S17', -50_000],
        ['T', -1_000_000],
      ]),
    );
    ok(await B().place(a.id, t.name, 2_000_000));
    expect(ok(await B().query(t.name))).toEqual([{ targetId: t.id, targetName: t.name, pool: 3_000_000 }]);
  });

  it('bounty pays 50% of loss split by damage', async () => {
    const a = await player();
    const t = await player();
    const k1 = await player(0);
    const k2 = await player(0);
    ok(await B().place(a.id, t.name, 1_000_000));
    const loss = pack.items.shuttle_spear.basePrice + 2 * pack.items.rapid_gun_s.basePrice;
    const paid = await B().onShipDestroyed({
      shipId: 999_001,
      ownerId: t.id,
      typeKey: 'shuttle_spear',
      fitted: ['rapid_gun_s', 'rapid_gun_s'],
      systemId: 1,
      attackers: [
        { charId: k1.id, damage: 300 },
        { charId: k2.id, damage: 100 },
        { charId: t.id, damage: 50 },
      ],
    });
    const total = Math.floor(loss * 0.5);
    expect(paid).toBe(total);
    const p1 = await bal(k1.id);
    const p2 = await bal(k2.id);
    expect(p1 + p2).toBe(total);
    expect(Math.abs(p1 - 3 * p2)).toBeLessThanOrEqual(3);
    expect(await balanceOf(db, 'bounty', t.id)).toBe(1_000_000 - total);
    const rows = await db.query(`select * from bounty_payout where target_id = $1`, [t.id]);
    expect(rows).toHaveLength(2);
    expect(splitByDamage(10, [{ charId: 1, damage: 1 }, { charId: 2, damage: 1 }, { charId: 3, damage: 1 }]).reduce((s, x) => s + x.amount, 0)).toBe(10);
  });

  it('pays a corporation bounty to the eligible opponent and keeps the same-group ally unpaid', async () => {
    const issuer = await player();
    const victim = await player();
    const wing = await player();
    const attacker = await player();
    const corp = await db.tx(async (q) => {
      const row = await insertCorp(q, { name: '通缉军团', ticker: 'WNT', faction: 'xuanqiong', leaderId: victim.id, description: '', at: clock });
      await insertMember(q, victim.id, row.id, [], clock);
      return row;
    });
    expect(ok(await B().place(issuer.id, corp.name, 1_000_000, 'corp'))).toMatchObject({ targetType: 'corp', targetId: corp.id, pool: 1_000_000 });
    const loss = { shipId: 4_321_000, ownerId: victim.id, typeKey: 'shihuang', fitted: [], systemId: map.stations[victim.station].systemId,
      attackers: [{ charId: wing.id, damage: 10 }, { charId: attacker.id, damage: 1 }] };
    const old = game.universe.playerGroupOf;
    game.universe.playerGroupOf = (charId) => charId === victim.id || charId === wing.id ? 1 : undefined;
    try {
      const before = await bal(attacker.id);
      const worth = Math.min(1_000_000, Math.floor(B().lossValue(loss) * 0.5));
      expect(await B().onShipDestroyed(loss)).toBe(worth);
      expect(await bal(attacker.id)).toBe(before + worth);
      expect(await bal(wing.id)).toBe(10_000_000);
      expect(await B().onShipDestroyed(loss)).toBe(0);
      expect(await db.query(`select target_type,target_id,killer_id from bounty_payout where ship_id=$1`, [loss.shipId]))
        .toEqual([{ target_type: 'corp', target_id: corp.id, killer_id: attacker.id }]);
    } finally {
      game.universe.playerGroupOf = old;
    }
  });

  it('self kill pays no bounty', async () => {
    const a = await player();
    const t = await player();
    ok(await B().place(a.id, t.name, 1_000_000));
    const paid = await B().onShipDestroyed({
      shipId: 999_002,
      ownerId: t.id,
      typeKey: 'long_ji',
      fitted: [],
      systemId: 1,
      attackers: [{ charId: t.id, damage: 1_000 }],
    });
    expect(paid).toBe(0);
    expect(await balanceOf(db, 'bounty', t.id)).toBe(1_000_000);
  });
});

describe('ledger consistency', () => {
  it('contract and bounty session keeps wallets and items equal to ledgers', async () => {
    const wallets = await db.query<{ k: string; balance: number; s: number }>(
      `select w.owner_type || ':' || w.owner_id || ':1' as k, w.balance, coalesce((select sum(amount) from wallet_ledger l where l.wallet_key = w.owner_type || ':' || w.owner_id || ':1'), 0)::bigint as s
         from wallet w`,
    );
    for (const w of wallets) expect([w.k, Number(w.balance)]).toEqual([w.k, Number(w.s)]);
    const unbalanced = await db.query(`select ref_type, ref_id, sum(amount) as s from wallet_ledger where code = 'T' group by ref_type, ref_id having sum(amount) <> 0`);
    expect(unbalanced).toEqual([]);
    const items = await db.query<{ item_id: number; s: number; q: number | null }>(
      `select l.item_id, sum(l.delta)::bigint as s, (select quantity from item i where i.id = l.item_id) as q from item_ledger l group by l.item_id`,
    );
    for (const r of items) expect([r.item_id, Number(r.s)]).toEqual([r.item_id, Number(r.q ?? 0)]);
  });
});
