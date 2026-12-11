import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { JobView, RefineQuoteView } from '@xj/shared/econ/types';
import { facilityFee, jobTimeS, maxRunsOf, refineOutputs, refineYield } from '@xj/shared/formulas/industry';
import { coinsOf } from '@xj/shared/formulas/economy';
import { rateOf, relistFee, salesTax } from '@xj/shared/formulas/market';
import { playerStationIdOf, structureEntityIdOf } from '@xj/shared/formulas/structure';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType, type SystemEnterPayload } from '@xj/shared/protocol/messages';
import type { StructureView } from '@xj/shared/structure/types';
import type { PlanetDef } from '@xj/shared/world/starMap';
import { AuditService } from '../src/audit/auditService';
import { corpOf } from '../src/corp/index';
import { insertCorp, insertMember } from '../src/corp/corpRepo';
import { openDb, type Db } from '../src/db/db';
import { createItem } from '../src/db/repos/itemRepo';
import { addBalance, balanceOf } from '../src/db/repos/walletRepo';
import { GameServer } from '../src/game';
import { engineeredMaterials } from '../src/industry/jobService';
import { industryOf } from '../src/industry/index';
import { marketOf } from '../src/market/index';
import { skillsOf } from '../src/skills/index';
import { structuresOf } from '../src/structure/index';
import { territoryOf } from '../src/territory/index';
import { playerStationAt } from '../src/universe/playerStations';
import { makePlayer, map, TestClient, tickUntil } from './gameHelpers';
import { pack, seededRng } from './helpers';

let clock = Date.UTC(2026, 11, 22, 12, 0, 0);
let game: GameServer;
let db: Db;
let port: number;
beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(12), log: () => {}, now: () => clock });
  port = await game.start();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const S = () => structuresOf(game);
const PS = pack.structure.playerStation;
const isFail = (r: unknown): r is Fail => !!r && typeof r === 'object' && 'code' in (r as object) && typeof (r as Fail).code === 'string';
const ok = <T>(r: T | Fail): T => {
  if (isFail(r)) throw new Error(JSON.stringify(r));
  return r as T;
};

const planets: PlanetDef[] = Object.values(map.planets).filter((p) => map.systems[p.systemId].band !== 'high' && p.moons.length > 0);
let planetSeq = 0;
let seq = 0;

interface StationCtx {
  leader: number;
  corpId: number;
  shipId: number;
  planet: PlanetDef;
  structureId: number;
  stationId: number;
}

/** 军团长 + 军团 + 封地星球 + 运行中的玩家空间站（中型默认） */
async function station(typeKey = 'stationMedium'): Promise<StationCtx> {
  const planet = planets[planetSeq++ * 11 + 3];
  const p = await makePlayer(game, `站主${++seq}`);
  const corp = await db.tx(async (q) => {
    const c = await insertCorp(q, { name: `站主团${seq}`, ticker: `ZZ${seq}`, faction: 'xuanqiong', leaderId: p.characterId, description: '', at: clock });
    await insertMember(q, p.characterId, c.id, [], clock);
    await q.query(
      `insert into fief (kind, target_id, faction_key, holder_type, holder_id, acquired_at, created_at, updated_at)
       values ('planet', $1, 'xuanqiong', 'corp', $2, $3, $3, $3)
       on conflict (kind, target_id) do update set holder_type = 'corp', holder_id = excluded.holder_id`,
      [planet.id, c.id, clock],
    );
    return c;
  });
  const [ship] = await db.query<{ id: number }>(`select id from ship where pilot_character_id = $1`, [p.characterId]);
  const pos = S().slotPos(planet.id, null, 0);
  await db.query(`update ship set type_key = 'tieduo', station_id = null, system_id = $2, space_state = 'active', pos_x = $3, pos_y = $4, pos_z = $5 where id = $1`, [
    ship.id,
    planet.systemId,
    pos.x + 3_000,
    pos.y,
    pos.z,
  ]);
  await S().reloadRelations();
  const t = pack.structureTypes[typeKey];
  const give = async (key: string, n: number) =>
    Number((await db.tx((q) => createItem(q, { typeKey: key, quantity: n, ownerId: p.characterId, locationType: 'cargo', locationId: Number(ship.id) }, 'GM'))).id);
  const v = ok(await S().deploy(p.characterId, { itemId: await give(t.kitItem, 1), planetId: planet.id, moonIndex: null, slot: 0 })).structure!;
  ok(await S().fuel(p.characterId, { structureId: v.id, itemId: await give(pack.structure.fuelItem, 500), quantity: 500 }));
  await S().finishTimers(v.id);
  return { leader: p.characterId, corpId: Number(corp.id), shipId: Number(ship.id), planet, structureId: v.id, stationId: playerStationIdOf(v.id) };
}

/** 让角色的座舰停靠在某站（物品操作、精炼、开工按“停靠在哪”判断） */
async function dockAt(charId: number, stationId: number): Promise<void> {
  const systemId = map.stations[stationId].systemId;
  await db.query(`update ship set station_id = $2, system_id = $3, space_state = 'docked' where pilot_character_id = $1`, [charId, stationId, systemId]);
}

async function rich(name: string, money = 10_000_000_000): Promise<number> {
  const p = await makePlayer(game, name);
  await addBalance(db, 'character', p.characterId, money, 'F10');
  return p.characterId;
}

async function settings(c: StationCtx, s: Record<string, unknown>): Promise<StructureView> {
  return ok(await S().manage(c.leader, { structureId: c.structureId, settings: s })).structure!;
}

async function grantRecipe(charId: number, stationId: number, product: string, runs = 1): Promise<number> {
  for (const [k, n] of Object.entries(pack.recipes[product].inputs)) await game.assets.grant(charId, k, n * runs, stationId, 'GM');
  return game.assets.grant(charId, `${product}_bpo`, 1, stationId, 'GM');
}

const tLedger = (refType: string) => db.query<{ wallet_key: string; amount: number }>(`select wallet_key, amount from wallet_ledger where code = 'T' and ref_type = $1 order by id`, [refType]);

/** 封地区里有市场和工业的 NPC 空间站，把它所在星系封给一个玩家军团（领主），设置附加税 */
async function fiefStation(market: number, production: number): Promise<{ stationId: number; lordCorp: number }> {
  const st = Object.values(map.stations)
    .filter((s) => map.regions[map.systems[s.systemId].regionId].zone === 'fief')
    .find((s) => ['market', 'industry'].every((x) => pack.stations[s.stationType].services.includes(x as never)))!;
  const lord = await makePlayer(game, `领主${++seq}`);
  const corpId = await db.tx(async (q) => {
    const c = await insertCorp(q, { name: `领主团${seq}`, ticker: `LZ${seq}`, faction: 'xuanqiong', leaderId: lord.characterId, description: '', at: clock });
    await insertMember(q, lord.characterId, c.id, [], clock);
    await q.query(
      `insert into fief (kind, target_id, faction_key, holder_type, holder_id, acquired_at, created_at, updated_at)
       values ('system', $1, 'xuanqiong', 'corp', $2, $3, $3, $3)
       on conflict (kind, target_id) do update set holder_type = 'corp', holder_id = excluded.holder_id`,
      [st.systemId, c.id, clock],
    );
    await q.query(
      `insert into territory_settings (corp_id, market_surcharge, production_surcharge, updated_at) values ($1, $2, $3, $4)
       on conflict (corp_id) do update set market_surcharge = excluded.market_surcharge, production_surcharge = excluded.production_surcharge`,
      [c.id, market, production, clock],
    );
    return Number(c.id);
  });
  return { stationId: st.id, lordCorp: corpId };
}

describe('M5 经济挂接', () => {
  it('fief market surcharge goes to system lord', async () => {
    const { stationId, lordCorp } = await fiefStation(0.02, 0);
    const buyer = await rich('买家甲');
    const seller = await rich('卖家甲', 0);
    await dockAt(buyer, stationId);
    await dockAt(seller, stationId);
    const M = marketOf(game).market;
    ok(await M.place(buyer, { typeKey: 'ore_greyrock', stationId, isBuy: true, price: 1_000, quantity: 10_000, durationDays: 7 } as never));
    const item = await game.assets.grant(seller, 'ore_greyrock', 10_000, stationId, 'GM');
    const before = await balanceOf(db, 'character', seller);
    const r = ok(await M.instant(seller, { typeKey: 'ore_greyrock', isBuy: false, stationId, itemId: item, limitPrice: 1_000, quantity: 10_000 } as never));
    const gross = coinsOf(1_000, 10_000);
    const tax = salesTax(gross, 3, pack.economy);
    const sur = rateOf(gross, 0.02);
    expect(r.filled).toBe(10_000);
    expect(r.fees.tax).toBe(tax + sur);
    expect((await balanceOf(db, 'character', seller)) - before).toBe(gross - tax - sur);
    expect(await balanceOf(db, 'corp', lordCorp)).toBe(sur);
    expect((await tLedger('fiefTax')).map((x) => Number(x.amount))).toEqual([-sur, sur]);
  });

  it('fief production tax goes to system lord', async () => {
    const { stationId, lordCorp } = await fiefStation(0, 0.02);
    const c = await rich('工匠甲');
    await dockAt(c, stationId);
    const bp = await grantRecipe(c, stationId, 'shuttle_spear', 2);
    const before = await balanceOf(db, 'character', c);
    const job = ok(await industryOf(game).jobs.start(c, { blueprintItemId: bp, runs: 2 })) as JobView;
    const value = pack.items.shuttle_spear.basePrice * 2;
    const fee = facilityFee(pack.items.shuttle_spear.basePrice, 2, pack.economy);
    const lordPart = rateOf(value, pack.territory.lordTax.productionShare) + rateOf(value, 0.02);
    expect(job.fee).toBe(fee - rateOf(value, pack.territory.lordTax.productionShare) + lordPart);
    expect(before - (await balanceOf(db, 'character', c))).toBe(job.fee);
    expect(await balanceOf(db, 'corp', lordCorp)).toBe(lordPart);
  });

  it('player station refinery yield 66%', async () => {
    const st = await station();
    await settings(st, { refineryFee: 0.03, dockAccess: 'all' });
    // 开服补生成给封地星球的初始开发等级先清零
    await db.tx((tq) => territoryOf(game).planetDev!.setLevel(tq, st.planet.id, 'ind', 0));
    const c = await rich('精炼师甲');
    ok(await skillsOf(game).service.gmSetLevels(c, { refining: 0 }));
    await dockAt(c, st.stationId);
    expect(map.stations[st.stationId]).toMatchObject({ id: st.stationId, systemId: st.planet.systemId });
    expect(Object.keys(map.stations).includes(String(st.stationId))).toBe(false);
    const ore = await game.assets.grant(c, 'ore_greyrock', 1_000, st.stationId, 'GM');
    const R = industryOf(game).refine;
    const q = ok(await R.quote(c, [ore])) as RefineQuoteView;
    expect(q.rate).toBe(PS.refineBase);
    expect(q.outputs).toEqual(refineOutputs(pack.items.ore_greyrock, 1_000, 0.66).outputs);
    let value = 0;
    for (const [k, n] of Object.entries(q.outputs)) value += pack.items[k].basePrice * n;
    expect(q.fee).toBe(rateOf(value, PS.systemFee) + rateOf(value, 0.03));
    const before = await balanceOf(db, 'character', c);
    ok(await R.refine(c, [ore]));
    expect(before - (await balanceOf(db, 'character', c))).toBe(q.fee);
    expect(await balanceOf(db, 'corp', st.corpId)).toBe(rateOf(value, 0.03));
    // 星球产业开发 2 级：产率 × (1 + 0.3% × 2)；NPC 空间站不吃星球加成
    await db.tx((tq) => territoryOf(game).planetDev!.setLevel(tq, st.planet.id, 'ind', 2));
    expect(await R.rateAt(db, st.stationId, 0)).toBe(Math.round(0.66 * (1 + 2 * pack.planetDev.industry.refineYield) * 1e6) / 1e6);
    expect(await R.rateAt(db, map.systems[st.planet.systemId].stationIds[0] ?? 1, 0)).toBe(refineYield(pack.economy, 0));
    // 小型空间站没有精炼厂
    const small = await station('stationSmall');
    await settings(small, { dockAccess: 'all' });
    await dockAt(c, small.stationId);
    const ore2 = await game.assets.grant(c, 'ore_greyrock', 100, small.stationId, 'GM');
    expect(await R.quote(c, [ore2])).toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('engineering center bonuses and owner fee', async () => {
    const st = await station();
    await settings(st, { engineeringFee: 0.05, dockAccess: 'all' });
    await db.tx((tq) => territoryOf(game).planetDev!.setLevel(tq, st.planet.id, 'ind', 2));
    const c = await rich('工匠乙');
    await dockAt(c, st.stationId);
    const recipe = pack.recipes.shuttle_spear;
    const bp = await grantRecipe(c, st.stationId, 'shuttle_spear', 2);
    const before = await balanceOf(db, 'character', c);
    const job = ok(await industryOf(game).jobs.start(c, { blueprintItemId: bp, runs: 2 })) as JobView;
    // 材料 −1%（在 ME 之后，向上取整），时间 −15% 再 × (1 − 2% × 产业等级)
    expect(job.materials).toEqual(engineeredMaterials(recipe, 2, 0, PS.engineering.materialReduction));
    const t0 = jobTimeS(recipe, 2, 0, 3, pack.economy);
    const planetCut = 2 * pack.planetDev.industry.manufactureTime;
    expect(job.endsAt - clock).toBe(Math.max(1, Math.ceil(t0 * (1 - PS.engineering.timeReduction) * (1 - planetCut) - 1e-6)) * 1000);
    // 设施费：业主 5%（T 给业主军团）+ 0.5% 系统回收，没有 NPC 的 3%
    const value = pack.items.shuttle_spear.basePrice * 2;
    expect(job.fee).toBe(rateOf(value, PS.systemFee) + rateOf(value, 0.05));
    expect(before - (await balanceOf(db, 'character', c))).toBe(job.fee);
    expect(await balanceOf(db, 'corp', st.corpId)).toBe(rateOf(value, 0.05));
    const T = await tLedger('structureFee');
    expect(T.slice(-2).map((x) => Number(x.amount))).toEqual([-rateOf(value, 0.05), rateOf(value, 0.05)]);
  });

  it('player station market owner surcharge', async () => {
    const st = await station();
    await settings(st, { marketTax: 0.03, brokerFee: 0.02, dockAccess: 'all' });
    const buyer = await rich('买家乙');
    const seller = await rich('卖家乙', 0);
    await dockAt(buyer, st.stationId);
    await dockAt(seller, st.stationId);
    const M = marketOf(game).market;
    const gross = coinsOf(1_000, 10_000);
    const corp0 = await balanceOf(db, 'corp', st.corpId);
    // 挂买单：挂单费 = 0.5% 回收（配置，至少 brokerFeeMinCoins）+ 业主 2%
    const b0 = await balanceOf(db, 'character', buyer);
    const placed = ok(await M.place(buyer, { typeKey: 'ore_greyrock', stationId: st.stationId, isBuy: true, price: 1_000, quantity: 10_000, durationDays: 7 } as never));
    const broker = Math.max(pack.economy.market.brokerFeeMinCoins, rateOf(gross, PS.market.brokerFee)) + rateOf(gross, 0.02);
    expect(placed.fees.broker).toBe(broker);
    expect(b0 - (await balanceOf(db, 'character', buyer))).toBe(broker + gross);
    expect((await balanceOf(db, 'corp', st.corpId)) - corp0).toBe(rateOf(gross, 0.02));
    // 改价：按新价和剩余量结算，托管、回收费和业主收入分别记账。
    const orderId = placed.restingOrderId!;
    const newPrice = 1_200;
    const newGross = coinsOf(newPrice, 10_000);
    const ownerFee = rateOf(newGross, 0.02);
    const fee = relistFee(newGross, pack.economy) + ownerFee;
    const b1 = await balanceOf(db, 'character', buyer);
    expect((await M.mine(buyer)).find((o) => o.id === orderId)?.relistSurchargeRate).toBe(0.02);
    const modified = ok(await M.modify(buyer, orderId, newPrice));
    expect(modified.fees.broker).toBe(fee);
    expect(b1 - (await balanceOf(db, 'character', buyer))).toBe(newGross - gross + fee);
    expect(await balanceOf(db, 'order', orderId)).toBe(newGross);
    expect((await tLedger('structureFee')).slice(-2).map((x) => Number(x.amount))).toEqual([-ownerFee, ownerFee]);
    // 卖方：交易税 1% 回收（配置）+ 业主交易附加税 3%
    const item = await game.assets.grant(seller, 'ore_greyrock', 10_000, st.stationId, 'GM');
    const r = ok(await M.instant(seller, { typeKey: 'ore_greyrock', isBuy: false, stationId: st.stationId, itemId: item, limitPrice: newPrice, quantity: 10_000 } as never));
    const tax = rateOf(newGross, PS.market.salesTax);
    const sur = rateOf(newGross, 0.03);
    expect(r.fees.tax).toBe(tax + sur);
    expect(await balanceOf(db, 'character', seller)).toBe(newGross - tax - sur);
    expect((await balanceOf(db, 'corp', st.corpId)) - corp0).toBe(rateOf(gross, 0.02) + ownerFee + sur);
    // 超上限被拒
    expect(await S().manage(st.leader, { structureId: st.structureId, settings: { marketTax: PS.ownerFeeMax.marketTax + 0.01 } })).toMatchObject({ code: 'INVALID_INPUT', params: { field: 'marketTax' } });
  });

  it('shipyard recipes need a player shipyard; kit jobs check skills and run 1', async () => {
    const kitL = 'kit_station_large';
    const kitS = 'kit_station_small';
    expect(maxRunsOf(pack, kitS)).toBe(1);
    expect(pack.recipes[kitL].facility).toBe('shipyard');
    const c = await rich('建造师甲', 1e12);
    const home = (await game.characterOf(c)).clone_base_station_id;
    // 技能：建筑制造 0 级不能开工
    const bpS = await grantRecipe(c, home, kitS);
    expect(await industryOf(game).jobs.start(c, { blueprintItemId: bpS, runs: 1 })).toMatchObject({ code: 'SKILL_REQUIRED', params: { skill: 'structure_construction', level: 1, have: 0 } });
    ok(await skillsOf(game).service.gmSetLevels(c, { structure_construction: 1 }));
    expect(await industryOf(game).jobs.start(c, { blueprintItemId: bpS, runs: 2 })).toMatchObject({ code: 'INVALID_INPUT', params: { field: 'runs', max: 1 } });
    ok(await industryOf(game).jobs.start(c, { blueprintItemId: bpS, runs: 1 }));
    // 大型套件：NPC 空间站不行，有船坞的玩家空间站可以
    const bpL = await grantRecipe(c, home, kitL);
    expect(await industryOf(game).jobs.start(c, { blueprintItemId: bpL, runs: 1 })).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'needShipyard' } });
    const st = await station();
    await settings(st, { dockAccess: 'all' });
    await dockAt(c, st.stationId);
    const bpL2 = await grantRecipe(c, st.stationId, kitL);
    const job = ok(await industryOf(game).jobs.start(c, { blueprintItemId: bpL2, runs: 1 })) as JobView;
    expect(job.stationId).toBe(st.stationId);
    expect(job.product).toBe(kitL);
  });

  it('dock at player station per access', async () => {
    const st = await station();
    const visitor = await makePlayer(game, `访客${++seq}`);
    await dockAt(visitor.characterId, st.stationId);
    const cl = await TestClient.connect(port, visitor.username, visitor.password);
    try {
      // 登录时停在玩家空间站里；离站
      const w = (await cl.waitFor((f) => f.type === MsgType.Welcome)).payload as { dockedStationId: number | null };
      expect(w.dockedStationId).toBe(st.stationId);
      expect((await cl.waitFor((f) => f.type === MsgType.SystemEnter)).payload).toMatchObject({ dockedStationId: st.stationId, stationCommandAvailable: true });
      const enterSpace = cl.waitNext((f) => f.type === MsgType.SystemEnter && (f.payload as SystemEnterPayload).dockedStationId == null);
      expect((await cl.request(MsgType.Undock)).type).toBe(MsgType.Ok);
      await enterSpace;
      const target = structureEntityIdOf(st.structureId);
      // 业主只允许本军团：拒绝
      const denied = await cl.request(MsgType.Dock, { station: target });
      expect(denied.type).toBe(MsgType.Error);
      // 改成同势力（访客效忠玄穹）：可以停靠
      await settings(st, { dockAccess: 'faction' });
      expect((await cl.request(MsgType.Dock, { station: target })).type).toBe(MsgType.Ok);
      await tickUntil(game, () => game.sessions.get(visitor.characterId)?.dockedStationId === st.stationId, 50);
      const [row] = await db.query<{ station_id: number }>(`select station_id from ship where pilot_character_id = $1`, [visitor.characterId]);
      expect(Number(row.station_id)).toBe(st.stationId);
      // 修理服务按空间站类型（运行中有维修）
      expect(pack.stations[map.stations[st.stationId].stationType].services).toEqual(expect.arrayContaining(['repair', 'clone', 'market', 'industry']));
    } finally {
      cl.close();
    }
  });

  it('player station loss destroys docked ships and offices; office rent to owner', async () => {
    const st = await station('stationSmall');
    await settings(st, { dockAccess: 'all', officeRent: 50_000 });
    // 另一个军团在站里开办公室，租金 T 给业主军团
    const other = await rich('租客甲');
    const oc = await db.tx(async (q) => {
      const c = await insertCorp(q, { name: '租客团', ticker: 'ZK1', faction: 'xuanqiong', leaderId: other, description: '', at: clock });
      await insertMember(q, other, c.id, [], clock);
      return Number(c.id);
    });
    await addBalance(db, 'corp', oc, 1_000_000, 'F10', undefined, clock, 1);
    await dockAt(other, st.stationId);
    ok(await corpOf(game).settings(other, { openOffice: true } as never));
    expect(await balanceOf(db, 'corp', st.corpId)).toBe(50_000);
    expect((await tLedger('officeRent')).map((x) => Number(x.amount))).toEqual([-50_000, 50_000]);
    await game.assets.grant(other, 'grey_iron', 100, st.stationId, 'GM');
    // 被摧毁：站内舰船、办公室、机库物品都没了，克隆基地照旧
    await S().onSimDestroyed(st.structureId);
    for (let i = 0; i < 50 && playerStationAt(game, st.stationId) !== null; i++) await new Promise((r) => setTimeout(r, 10));
    for (let i = 0; i < 100; i++) {
      const [n] = await db.query<{ n: number }>(`select count(*)::int as n from ship where station_id = $1`, [st.stationId]);
      if (Number(n.n) === 0 && map.stations[st.stationId] === undefined) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    const [ships] = await db.query<{ n: number }>(`select count(*)::int as n from ship where station_id = $1`, [st.stationId]);
    expect(Number(ships.n)).toBe(0);
    const [offices] = await db.query<{ n: number }>(`select count(*)::int as n from corp_office where station_id = $1`, [st.stationId]);
    expect(Number(offices.n)).toBe(0);
    expect(map.stations[st.stationId]).toBeUndefined();
  });

  it('audit has no alerts after economy hooks', async () => {
    const audit = await new AuditService(db, () => {}).run(clock);
    expect(audit.alerts).toEqual([]);
  });
});
