import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { JobView } from '@xj/shared/econ/types';
import { coinsOf } from '@xj/shared/formulas/economy';
import { M0_SKILL_LEVEL } from '@xj/shared/formulas/fitting';
import { facilityFee, jobTimeS, refineFee, refineOutputs, refineYield, sumOutputs } from '@xj/shared/formulas/industry';
import { minerYieldM3 } from '@xj/shared/formulas/mining';
import { brokerFee, relistFee, salesTax } from '@xj/shared/formulas/market';
import type { Fail } from '@xj/shared/protocol/errors';
import { auditOf, maintenanceDayOf, runDailyMaintenance } from '../src/audit/index';
import { contractsOf, splitByDamage } from '../src/contract/index';
import { openDb, type Db } from '../src/db/db';
import { pilotedShip, shipById, updateShip } from '../src/db/repos/shipRepo';
import { addBalance, balanceOf } from '../src/db/repos/walletRepo';
import type { ItemRow } from '../src/db/rows';
import { GameServer } from '../src/game';
import { industryOf } from '../src/industry/index';
import { marketOf, tradeHubOf } from '../src/market/index';
import { hasMarket } from '../src/market/regions';
import { miningOf } from '../src/mining/index';
import type { M2Events } from '../src/services';
import { skillsOf } from '../src/skills/index';
import { systemBelts } from '../src/space/asteroids';
import type { AsteroidEntity, ShipEntity } from '../src/space/entity';
import { makePlayer, map } from './gameHelpers';
import { pack, seededRng } from './helpers';

/**
 * M2 整体验收（计划任务 14）。前四个测试共用一个服务器和数据库（同一个“会话”），最后跑每日维护和审计；
 * 停机测试单独开库、重启。时钟注入，起点取在远离真实时间的年份，物品和钱包流水的时间都应来自注入时钟。
 */

const K = pack.economy;
const DAY = 86_400_000;
const T0 = Date.UTC(2031, 0, 6, 6, 0, 0);
const RATE = refineYield(K, M0_SKILL_LEVEL);

const ok = <T>(r: T | Fail): T => {
  if (r && typeof r === 'object' && 'code' in (r as object)) throw new Error(`失败：${JSON.stringify(r)}`);
  return r as T;
};

// —— 共用的会话 ——

let clock = T0;
let game: GameServer;
let db: Db;

beforeAll(async () => {
  clock = T0;
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(5), log: () => {}, now: () => clock });
  await game.start();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

/** 推进 n 步模拟（每步 1 s），注入时钟同步前进。 */
let stepsRun = 0;
async function step(n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    stepsRun++;
    clock += 1000;
    await game.tick();
    await new Promise((r) => setImmediate(r));
  }
}

let seq = 0;
/** 新角色：座舰「启程」挪到 stationId 停靠，余额加 coins（F10）。返回角色编号、名字、启程舰船编号。 */
async function playerAt(stationId: number, coins: number, g: GameServer = game) {
  const name = `验收${++seq}`;
  const { characterId } = await makePlayer(g, name);
  const ship = (await pilotedShip(g.db, characterId))!;
  await updateShip(g.db, ship.id, { station_id: stationId, system_id: map.stations[stationId].systemId });
  if (coins) await addBalance(g.db, 'character', characterId, coins, 'F10', undefined, clock);
  return { id: characterId, name, shipId: ship.id };
}

async function hangarRows(g: GameServer, charId: number, stationId: number): Promise<ItemRow[]> {
  return g.db.query<ItemRow>(
    `select * from item where owner_type = 'character' and owner_id = $1 and location_type = 'hangar' and location_id = $2 order by id`,
    [charId, stationId],
  );
}
async function hangar(g: GameServer, charId: number, stationId: number): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const r of await hangarRows(g, charId, stationId)) out[r.type_key] = (out[r.type_key] ?? 0) + r.quantity;
  return out;
}
const bal = (charId: number, g: GameServer = game) => balanceOf(g.db, 'character', charId);

/** 钱包余额 = 流水之和、T 流水按关联对象成对为 0、每个物品编号的流水之和 = 当前数量（全库）。 */
async function expectLedgersConsistent(d: Db): Promise<void> {
  const wallets = await d.query<{ k: string; balance: number; s: number }>(
    `select w.owner_type || ':' || w.owner_id || ':1' as k, w.balance,
            coalesce((select sum(amount) from wallet_ledger l where l.wallet_key = w.owner_type || ':' || w.owner_id || ':1'), 0)::bigint as s
       from wallet w`,
  );
  for (const w of wallets) expect([w.k, Number(w.balance)]).toEqual([w.k, Number(w.s)]);
  const unbalanced = await d.query(`select ref_type, ref_id, sum(amount) as s from wallet_ledger where code = 'T' group by ref_type, ref_id having sum(amount) <> 0`);
  expect(unbalanced).toEqual([]);
  const items = await d.query<{ item_id: number; s: number; q: number | null }>(
    `select l.item_id, sum(l.delta)::bigint as s, (select quantity from item i where i.id = l.item_id) as q from item_ledger l group by l.item_id`,
  );
  for (const r of items) expect([r.item_id, Number(r.s)]).toEqual([r.item_id, Number(r.q ?? 0)]);
}

// —— 采矿 → 精炼 → 制造：所需矿石按精炼公式反推 ——

const RECIPE = pack.recipes.long_ji;
/** 每种矿石负责补足一种矿物（按顺序，前面矿石的副产物先算进去）。 */
const ORE_PLAN: [string, string][] = [
  ['ore_obsidian', 'glow_titanium'],
  ['ore_mottled', 'cobalt_silver'],
  ['ore_azure', 'red_copper'],
  ['ore_glassbead', 'silicon_crystal'],
  ['ore_greyrock', 'grey_iron'],
];

/** 反推每种矿石要采多少单位（整批）：精炼产出（每种矿石单独取整）合计 ≥ 配方。 */
function oreNeeded(): Record<string, number> {
  const units: Record<string, number> = {};
  const outputsOf = () => sumOutputs(Object.entries(units).map(([ore, n]) => refineOutputs(pack.items[ore], n, RATE).outputs));
  for (const [ore, mineral] of ORE_PLAN) {
    const batch = pack.items[ore].refine!.batch;
    units[ore] = 0;
    while ((outputsOf()[mineral] ?? 0) < RECIPE.inputs[mineral]) units[ore] += batch;
  }
  const out = outputsOf();
  for (const [m, n] of Object.entries(RECIPE.inputs)) expect(out[m] ?? 0).toBeGreaterThanOrEqual(n);
  return units;
}

/** 有 NPC 商行站（带工业服务）、低安、小行星带储量够的星系：采矿、卸货、精炼、买蓝图、开工都在这个商行站。 */
function pickLowsecHub(need: Record<string, number>): { hub: number; systemId: number } {
  const regions = Object.values(map.regions).sort((a, b) => a.id - b.id);
  for (const r of regions) {
    if (r.zone !== 'fief') continue;
    const hub = tradeHubOf(map, pack, r.id);
    if (hub == null) continue;
    if (!pack.stations[map.stations[hub].stationType]?.services.includes('industry')) continue;
    const systemId = map.stations[hub].systemId;
    if (map.systems[systemId].security >= 0.5) continue;
    const reserve: Record<string, number> = {};
    for (const { seeds } of systemBelts(map, pack, systemId)) for (const s of seeds) reserve[s.ore] = (reserve[s.ore] ?? 0) + s.reserve;
    if (Object.entries(need).every(([ore, n]) => (reserve[ore] ?? 0) >= n * 1.5)) return { hub, systemId };
  }
  throw new Error('没有储量足够的低安商行站');
}

const NEED = oreNeeded();
const SITE = pickLowsecHub(NEED);

describe('M2 验收', () => {
  it('m2 acceptance: ore to cruiser', async () => {
    const started = Date.now();
    const steps0 = stepsRun;
    const { hub: HUB, systemId: SYS } = SITE;
    const ind = industryOf(game);
    const me = await playerAt(HUB, 0);
    const charId = me.id;
    ok(await skillsOf(game).service.gmSetLevels(charId, { mining: M0_SKILL_LEVEL }));
    // GM 发放：深犁、3 个采矿器、600 万币
    const coins0 = 6_000_000;
    await addBalance(db, 'character', charId, coins0, 'F10', undefined, clock);
    await game.assets.grant(charId, 'deep_plow', 1, HUB, 'GM');
    await game.assets.grant(charId, 'miner_std', 3, HUB, 'GM');

    // 向 NPC 买长戟蓝图原件（商行站唯一一档卖单，价格 = 基准价 × 5）
    const [bpoOrder] = await db.query<{ price: number }>(
      `select price from market_order where type_key = 'long_ji_bpo' and is_buy = false and state = 'open' and station_id = $1`,
      [HUB],
    );
    expect(Number(bpoOrder.price)).toBe(pack.items.long_ji.basePrice * K.npc.blueprintMult.ship * 100);
    const bought = ok(await marketOf(game).market.instant(charId, { typeKey: 'long_ji_bpo', isBuy: true, quantity: 1, limitPrice: Number(bpoOrder.price) }));
    expect(bought.filled).toBe(1);
    const bpoPrice = coinsOf(Number(bpoOrder.price), 1);
    const bpo = (await hangarRows(game, charId, HUB)).find((r) => r.type_key === 'long_ji_bpo')!;
    expect(bpo).toBeDefined();

    // 组装深犁、装 3 个采矿器、换乘
    const plowItem = (await hangarRows(game, charId, HUB)).find((r) => r.type_key === 'deep_plow')!;
    const { shipId } = ok(await game.assets.assemble(charId, plowItem.id));
    for (let i = 0; i < 3; i++) {
      const m = (await hangarRows(game, charId, HUB)).find((r) => r.type_key === 'miner_std')!;
      ok(await game.fitting.fit(charId, shipId, m.id, { kind: 'weapon', index: i }));
    }
    ok(await game.fitting.board(charId, shipId));
    const holdCap = pack.ships.deep_plow.holds!.ore!;

    // 统计采到的矿（模拟层 harvest 事件）
    const mined: Record<string, number> = {};
    const onHarvest = (e: M2Events['harvest']) => {
      for (const h of e.events) if (h.shipId === shipId) mined[h.typeKey] = (mined[h.typeKey] ?? 0) + h.units;
    };
    game.events.on('harvest', onHarvest);
    const left = (ore: string) => NEED[ore] - (mined[ore] ?? 0);

    let ship: ShipEntity | null = null;
    const sysNow = () => game.universe.activate(SYS);
    /** 出站（测试直接把舰船放到小行星旁，相当于离站后飞过去）。 */
    const launch = async (pos: { x: number; y: number; z: number }) => {
      await updateShip(db, shipId, { station_id: null, space_state: 'active', system_id: SYS, pos_x: pos.x, pos_y: pos.y, pos_z: pos.z });
      await game.loadModules(shipId);
      const s = game.placeInSpace((await shipById(db, shipId))!, pos);
      await miningOf(game).idle(); // 读完舱位用量才开始出矿
      return s;
    };
    /** 回商行站停靠（真实的跃迁 + 停靠流程），矿舱里的矿全部搬进机库。 */
    let trips = 0;
    const dockAndUnload = async () => {
      const sys = sysNow();
      const st = [...sys.entities.values()].find((e) => e.kind === 'celestial' && e.staticId === HUB)!;
      expect(sys.issueMove(ship!.id, { kind: 'dock', station: st.id })).toBeNull();
      for (let i = 0; i < 3000 && game.universe.locate(shipId); i++) await step(1);
      expect(game.universe.locate(shipId)).toBeNull();
      await miningOf(game).idle();
      const row = (await shipById(db, shipId))!;
      expect(row.station_id).toBe(HUB);
      const hold = await db.query<ItemRow>(`select * from item where location_type = 'oreHold' and location_id = $1 order by id`, [shipId]);
      for (const it of hold) ok(await game.assets.move(charId, it.id, null, { kind: 'hangar', stationId: HUB }));
      ship = null;
      trips++;
    };

    for (;;) {
      const ore = ORE_PLAN.map(([o]) => o).find((o) => left(o) > 0);
      if (!ore) break;
      if (ship && holdCap - ship.holdUsed.ore < 100) await dockAndUnload();
      const sys = sysNow();
      const ast = [...sys.entities.values()]
        .filter((e): e is AsteroidEntity => e.kind === 'asteroid' && e.ore === ore && e.remaining > 0)
        .sort((a, b) => b.remaining - a.remaining)[0];
      expect(ast).toBeDefined();
      const pos = { x: ast.pos.x - ast.radius - 2_000, y: ast.pos.y, z: ast.pos.z };
      if (!ship) ship = await launch(pos);
      else {
        // 在带内换小行星：直接挪到下一颗旁边（省掉低速接近的几百步）
        sys.issueMove(ship.id, { kind: 'stop' });
        ship.pos = pos;
        ship.vel = { x: 0, y: 0, z: 0 };
      }
      const s = ship!;
      expect(sys.lock(s.id, ast.id)).toBeNull();
      let activated = false;
      for (let i = 0; i < 20 && !activated; i++) {
        await step(1);
        activated = s.modules.every((m) => sys.activateModule(s.id, m.slot, ast.id) === null);
      }
      expect(activated).toBe(true);
      // 每个循环看一次：这种矿采够、小行星采空或矿舱满就停
      while (left(ore) > 0 && s.modules.some((m) => m.active)) await step(60);
      sys.unlock(s.id, ast.id);
    }
    await miningOf(game).idle();
    await dockAndUnload();
    game.events.off('harvest', onHarvest);
    expect(trips).toBe(2); // 3.8 万 m³，矿舱 2 万 m³：两趟
    // 全程实采：3 个采矿器每分钟约 95 m³，3.8 万 m³ 要 2.4 万步上下
    console.log(`ore to cruiser: ${stepsRun - steps0} 步，采矿 ${JSON.stringify(mined)}，用时 ${Date.now() - started} ms`);
    expect(stepsRun - steps0).toBeGreaterThan(23_000);

    // 产量公式：3 个采矿器 × 每循环 m³；采到的总体积 ≈ 实际循环数 × 每循环产量
    const perCycle = minerYieldM3(pack.modules.miner_std, pack.ships.deep_plow, M0_SKILL_LEVEL);
    expect(perCycle).toBeCloseTo(12 * 2 * 1.15 * 1.15, 9);
    const minedM3 = Object.entries(mined).reduce((s, [o, n]) => s + n * pack.items[o].volume, 0);
    expect(minedM3).toBeGreaterThan(38_000);
    for (const [ore, n] of Object.entries(NEED)) expect(mined[ore]).toBeGreaterThanOrEqual(n);
    // 采矿流水 MINE = 采到的量，ref 都是小行星
    const mineLed = await db.query<{ type_key: string; s: number; n: number }>(
      `select type_key, sum(delta)::bigint as s, count(*)::int as n from item_ledger where code = 'MINE' and owner_id = $1 group by type_key`,
      [charId],
    );
    expect(Object.fromEntries(mineLed.map((r) => [r.type_key, Number(r.s)]))).toEqual(mined);
    const badMine = await db.query(`select 1 from item_ledger where code = 'MINE' and owner_id = $1 and (ref_type <> 'asteroid' or at <= $2 or at > $3)`, [
      charId,
      T0,
      clock,
    ]);
    expect(badMine).toEqual([]);
    expect(await hangar(game, charId, HUB)).toMatchObject(mined);

    // 精炼：每种矿石一堆，产出 = 公式（每种单独取整），不足一批的留在原堆
    const oreRows = (await hangarRows(game, charId, HUB)).filter((r) => pack.items[r.type_key].category === 'ore');
    expect(oreRows).toHaveLength(ORE_PLAN.length);
    const expectOut = sumOutputs(Object.entries(mined).map(([o, n]) => refineOutputs(pack.items[o], n, RATE).outputs));
    const fee = refineFee(expectOut, pack, K);
    const refined = ok(await ind.refine.refine(charId, oreRows.map((r) => r.id)));
    expect(refined.rate).toBe(RATE);
    expect(refined.outputs).toEqual(expectOut);
    expect(refined.fee).toBe(fee);
    const afterRefine = await hangar(game, charId, HUB);
    for (const [o, n] of Object.entries(mined)) {
      const left = refineOutputs(pack.items[o], n, RATE).leftover;
      expect(afterRefine[o] ?? 0).toBe(left);
    }
    for (const [m, n] of Object.entries(expectOut)) expect(afterRefine[m]).toBe(n);

    // 制造：原件 ME 0，扣掉的材料 = 配方；设施费按产品基准价
    const job: JobView = ok(await ind.jobs.start(charId, { blueprintItemId: bpo.id, runs: 1 }));
    expect(job.materials).toEqual(RECIPE.inputs);
    const jobFee = facilityFee(pack.items.long_ji.basePrice, 1, K);
    expect(job.fee).toBe(jobFee);
    expect(job.endsAt - job.startedAt).toBe(jobTimeS(RECIPE, 1, 0, M0_SKILL_LEVEL, K) * 1000);
    const afterStart = await hangar(game, charId, HUB);
    for (const [m, n] of Object.entries(RECIPE.inputs)) expect(afterStart[m] ?? 0).toBe(expectOut[m] - n);
    expect(afterStart.long_ji_bpo).toBeUndefined();
    // 快进到期 → 交付
    clock = job.endsAt;
    expect(await ind.jobs.completeDue(clock)).toBe(1);
    const fin = await hangarRows(game, charId, HUB);
    expect(fin.filter((r) => r.type_key === 'long_ji').map((r) => [r.quantity, r.packaged])).toEqual([[1, true]]);
    expect(fin.find((r) => r.type_key === 'long_ji_bpo')?.id).toBe(bpo.id);

    // 物品流水逐笔对得上：精炼消耗 = 整批，产出 = 公式；开工 BUILD_IN = 配方；交付 BUILD_OUT = 1 艘
    const sumBy = async (code: string, sign: '>' | '<') =>
      Object.fromEntries(
        (
          await db.query<{ type_key: string; s: number }>(
            `select type_key, sum(delta)::bigint as s from item_ledger where owner_id = $1 and code = $2 and delta ${sign} 0 group by type_key`,
            [charId, code],
          )
        ).map((r) => [r.type_key, Number(r.s)]),
      );
    expect(await sumBy('REFINE', '<')).toEqual(Object.fromEntries(Object.entries(mined).map(([o, n]) => [o, -(n - refineOutputs(pack.items[o], n, RATE).leftover)])));
    expect(await sumBy('REFINE', '>')).toEqual(expectOut);
    // BUILD_IN：开工时机库 −配方、托管 +配方；交付时托管 −配方
    expect(await sumBy('BUILD_IN', '>')).toEqual(RECIPE.inputs);
    expect(await sumBy('BUILD_IN', '<')).toEqual(Object.fromEntries(Object.entries(RECIPE.inputs).map(([m, n]) => [m, -2 * n])));
    expect(await sumBy('BUILD_OUT', '>')).toEqual({ long_ji: 1 });

    // 钱包：600 万 − 蓝图 − 精炼费 − 设施费；流水依次是 F10、S07、S03、S03
    expect(await bal(charId)).toBe(coins0 - bpoPrice - fee - jobFee);
    const wl = await db.query<{ code: string; amount: number }>(`select code, amount from wallet_ledger where wallet_key = $1 order by id`, [`character:${charId}:1`]);
    expect(wl.map((r) => [r.code, Number(r.amount)])).toEqual([
      ['F10', coins0],
      ['S07', -bpoPrice],
      ['S03', -fee],
      ['S03', -jobFee],
    ]);
    await expectLedgersConsistent(db);
    // 整个链条（含 ~2.4 万模拟步）≤ 90 s
    expect(Date.now() - started).toBeLessThan(90_000);
  }, 300_000);

  it('m2 acceptance: market round trip', async () => {
    // 没有 NPC 商人的星域（无主区独立空间站）：订单簿里只有两名玩家的单
    const st = Object.values(map.stations)
      .filter((s) => tradeHubOf(map, pack, map.systems[s.systemId].regionId) == null && hasMarket(map, pack, s.id))
      .sort((a, b) => a.id - b.id)[0];
    const STATION = st.id;
    const { market } = marketOf(game);
    const a = await playerAt(STATION, 1_000_000);
    const b = await playerAt(STATION, 1_000_000);
    const a0 = await bal(a.id);
    const b0 = await bal(b.id);
    const lvl = M0_SKILL_LEVEL;
    const iron = await game.assets.grant(a.id, 'grey_iron', 1_000, STATION, 'GM');

    // ① A 挂卖单 600 件 @ 2.00
    const sell = ok(await market.place(a.id, { stationId: STATION, typeKey: 'grey_iron', isBuy: false, price: 200, quantity: 600, durationDays: 1, itemId: iron }));
    expect(sell.filled).toBe(0);
    expect(sell.fees.broker).toBe(brokerFee(coinsOf(200, 600), lvl, K));
    const sellId = sell.restingOrderId!;
    // ② B 挂买单 200 件 @ 2.50：吃 A 的卖单，成交价 = 卖单价，立即成交部分不收挂单费
    clock += 1000;
    const buy1 = ok(await market.place(b.id, { stationId: STATION, typeKey: 'grey_iron', isBuy: true, price: 250, quantity: 200, durationDays: 1 }));
    expect(buy1).toMatchObject({ filled: 200, avgPrice: 200, restingOrderId: null, fees: { broker: 0 } });
    // ③ B 挂买单 300 件 @ 1.50（托管 450 币）
    const buy2 = ok(await market.place(b.id, { stationId: STATION, typeKey: 'grey_iron', isBuy: true, price: 150, quantity: 300, durationDays: 1 }));
    const buyId = buy2.restingOrderId!;
    expect(await balanceOf(db, 'order', buyId)).toBe(coinsOf(150, 300));
    // ④ A 立即卖 100 件给 B 的买单
    const rest = (await hangarRows(game, a.id, STATION)).find((r) => r.type_key === 'grey_iron')!;
    expect(rest.quantity).toBe(400);
    const inst = ok(await market.instant(a.id, { typeKey: 'grey_iron', isBuy: false, quantity: 100, limitPrice: 150, stationId: STATION, itemId: rest.id }));
    expect(inst).toMatchObject({ filled: 100, avgPrice: 150, restingOrderId: null, fees: { broker: 0, tax: salesTax(coinsOf(150, 100), lvl, K) } });
    expect(await balanceOf(db, 'order', buyId)).toBe(coinsOf(150, 200));
    // ⑤ 3 分钟后 A 改价 2.00 → 1.80（改价费）
    clock += 3 * 60_000;
    const mod = ok(await market.modify(a.id, sellId, 180));
    expect(mod.fees.broker).toBe(relistFee(coinsOf(180, 400), K));
    // ⑥ B 撤买单：剩余托管退回，挂单费不退
    expect(await market.cancel(b.id, buyId)).toBeNull();
    expect(await balanceOf(db, 'order', buyId)).toBe(0);
    // ⑦ A 再挂一张卖单；一天后两张卖单都到期，物品回机库
    const sell2 = ok(await market.place(a.id, { stationId: STATION, typeKey: 'grey_iron', isBuy: false, price: 300, quantity: 300, durationDays: 1, itemId: rest.id }));
    clock += DAY + 60_000;
    expect(await market.expireDue(clock)).toBe(2);
    const state = async (id: number) => (await db.query<{ state: string }>(`select state from market_order where id = $1`, [id]))[0].state;
    expect([await state(sellId), await state(sell2.restingOrderId!), await state(buyId)]).toEqual(['expired', 'expired', 'cancelled']);

    // 物品：A 卖出 200 + 100，剩 700 回到机库；B 收到 300
    expect((await hangar(game, a.id, STATION)).grey_iron).toBe(700);
    expect((await hangar(game, b.id, STATION)).grey_iron).toBe(300);
    // 钱包：按成交、税费、挂单费、改价费逐项算
    const taxA = salesTax(coinsOf(200, 200), lvl, K) + salesTax(coinsOf(150, 100), lvl, K);
    const feesA = sell.fees.broker + mod.fees.broker + sell2.fees.broker;
    expect(await bal(a.id)).toBe(a0 + coinsOf(200, 200) + coinsOf(150, 100) - taxA - feesA);
    expect(await bal(b.id)).toBe(b0 - coinsOf(200, 200) - coinsOf(150, 100) - buy2.fees.broker);
    const codes = async (id: number) =>
      (await db.query<{ code: string; amount: number }>(`select code, amount from wallet_ledger where wallet_key = $1 and code <> 'F10' order by id`, [`character:${id}:1`])).map(
        (r) => [r.code, Number(r.amount)],
      );
    expect(await codes(a.id)).toEqual([
      ['S02', -sell.fees.broker],
      ['T', coinsOf(200, 200)],
      ['S01', -salesTax(coinsOf(200, 200), lvl, K)],
      ['T', coinsOf(150, 100)],
      ['S01', -salesTax(coinsOf(150, 100), lvl, K)],
      ['S02', -mod.fees.broker],
      ['S02', -sell2.fees.broker],
    ]);
    // 成交记录和价格历史的口径一致
    const trades = await db.query<{ qty: number; price: number }>(`select qty, price from market_trade where station_id = $1 order by id`, [STATION]);
    expect(trades.map((t) => [Number(t.qty), Number(t.price)])).toEqual([
      [200, 200],
      [100, 150],
    ]);
    await expectLedgersConsistent(db);
  });

  it('m2 acceptance: bounty paid on lowsec kill', async () => {
    const { hub: HUB, systemId: SYS } = SITE;
    expect(map.systems[SYS].security).toBeLessThan(0.5);
    const { bounties } = contractsOf(game);
    const issuer = await playerAt(HUB, 5_000_000);
    const target = await playerAt(HUB, 0);
    const k1 = await playerAt(HUB, 0);
    const k2 = await playerAt(HUB, 0);
    ok(await bounties.place(issuer.id, target.name, 1_000_000));
    expect(await balanceOf(db, 'bounty', target.id)).toBe(1_000_000);

    // 三艘「启程」放到低安星系太空中：k1、k2 在目标两侧 2 km
    const sys = game.universe.activate(SYS);
    const center = map.stations[HUB].pos;
    const base = { x: center.x + 60_000, y: center.y, z: center.z };
    const place = async (shipId: number, dx: number) => {
      const pos = { x: base.x + dx, y: base.y, z: base.z };
      await updateShip(db, shipId, { station_id: null, space_state: 'active', system_id: SYS, pos_x: pos.x, pos_y: pos.y, pos_z: pos.z });
      await game.loadModules(shipId);
      return game.placeInSpace((await shipById(db, shipId))!, pos);
    };
    const tShip = await place(target.shipId, 0);
    const s1 = await place(k1.shipId, -1_000);
    const s2 = await place(k2.shipId, 1_000);
    await miningOf(game).idle();
    let destroyed: M2Events['shipDestroyed'] | null = null;
    const onDestroyed = (e: M2Events['shipDestroyed']) => {
      if (e.shipId === target.shipId) destroyed = e;
    };
    game.events.on('shipDestroyed', onDestroyed);
    for (const s of [s1, s2]) expect(sys.lock(s.id, tShip.id)).toBeNull();
    await step(6);
    // k1 两门炮都开，k2 只开一门：伤害约 2 : 1
    const guns = (s: ShipEntity) => s.modules.filter((m) => m.type.family === 'turret');
    for (const m of guns(s1)) expect(sys.activateModule(s1.id, m.slot, tShip.id)).toBeNull();
    expect(sys.activateModule(s2.id, guns(s2)[0].slot, tShip.id)).toBeNull();
    for (let i = 0; i < 2000 && !destroyed; i++) await step(1);
    expect(destroyed).not.toBeNull();
    const killedAt = clock;
    const e = destroyed! as M2Events['shipDestroyed'];
    game.events.off('shipDestroyed', onDestroyed);
    expect(e.attackers.map((x) => x.charId).sort()).toEqual([k1.id, k2.id].sort());
    // 等悬赏支付（shipDestroyed 的监听）
    for (let i = 0; i < 500; i++) {
      const rows = await db.query(`select 1 from bounty_payout where target_id = $1`, [target.id]);
      if (rows.length === 2) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    // 损失 = 舰体 + 已装配模块基准价；赏金 = 50%，按伤害比例分
    const loss = pack.items.qicheng.basePrice + pack.fittings.fit_qicheng.modules.reduce((s, m) => s + pack.items[m].basePrice, 0);
    const total = Math.floor(loss * K.bounty.payoutRate);
    const split = splitByDamage(total, e.attackers);
    expect(split.reduce((s, x) => s + x.amount, 0)).toBe(total);
    for (const p of split) expect(await bal(p.charId)).toBe(p.amount);
    const d1 = e.attackers.find((x) => x.charId === k1.id)!.damage;
    const d2 = e.attackers.find((x) => x.charId === k2.id)!.damage;
    expect(d1).toBeGreaterThan(d2);
    expect(Math.abs((await bal(k1.id)) / total - d1 / (d1 + d2))).toBeLessThan(0.01);
    expect(await balanceOf(db, 'bounty', target.id)).toBe(1_000_000 - total);
    // 赏金流水是悬赏池 → 击毁方的成对 T；被毁舰船的装配物品离船流水使用注入时钟。
    const t = await db.query<{ amount: number }>(`select amount from wallet_ledger where code = 'T' and ref_type = 'bounty' and ref_id = $1 and wallet_key = $2`, [
      target.id,
      `character:${k1.id}:1`,
    ]);
    expect(t.map((r) => Number(r.amount))).toEqual([split.find((x) => x.charId === k1.id)!.amount]);
    const destroyLed = await db.query<{ at: number }>(
      `select at from item_ledger where from_loc = $1 and delta < 0 and (code = 'DESTROY' or (code = 'ESCROW_IN' and ref_type = 'wreck'))`,
      [`fitted:${target.shipId}`],
    );
    expect(destroyLed.length).toBe(pack.fittings.fit_qicheng.modules.length);
    for (const r of destroyLed) expect(Number(r.at)).toBe(killedAt);
    // 目标的舰船和装配已删除
    expect(await shipById(db, target.shipId)).toBeNull();
    await expectLedgersConsistent(db);
  });

  it('item ledger time follows injected clock', async () => {
    const { hub: HUB } = SITE;
    const p = await playerAt(HUB, 1_000_000);
    const [{ m: mark }] = await db.query<{ m: number }>(`select coalesce(max(id), 0)::bigint as m from item_ledger`);
    clock += 7 * 60_000;
    const at = clock;
    // 发放（createItem）、拆分、合并、移动、组装、装配、卸下、销毁、精炼、挂卖单（托管）、NPC 回补
    const ore = await game.assets.grant(p.id, 'ore_greyrock', 500, HUB, 'GM');
    const part = ok(await game.assets.split(p.id, ore, 200));
    ok(await game.assets.stack(p.id, ore, [part.itemId]));
    const ant = await game.assets.grant(p.id, 'mining_ant', 1, HUB, 'GM');
    const { shipId } = ok(await game.assets.assemble(p.id, ant));
    const miner = await game.assets.grant(p.id, 'miner_std', 1, HUB, 'GM');
    ok(await game.fitting.fit(p.id, shipId, miner, { kind: 'weapon', index: 0 }));
    ok(await game.fitting.unfit(p.id, shipId, { kind: 'weapon', index: 0 }));
    ok(await game.assets.move(p.id, ore, 20, { kind: 'cargo', shipId: p.shipId }));
    ok(await game.assets.trash(p.id, (await hangarRows(game, p.id, HUB)).find((r) => r.type_key === 'miner_std')!.id));
    ok(await industryOf(game).refine.refine(p.id, [ore]));
    const iron = (await hangarRows(game, p.id, HUB)).find((r) => r.type_key === 'grey_iron')!;
    ok(await marketOf(game).market.place(p.id, { stationId: HUB, typeKey: 'grey_iron', isBuy: false, price: 1_000_000, quantity: 10, durationDays: 1, itemId: iron.id }));
    await marketOf(game).npc.replenish(at);
    const rows = await db.query<{ code: string; at: number }>(`select code, at from item_ledger where id > $1 order by id`, [mark]);
    const codes = new Set(rows.map((r) => r.code));
    for (const c of ['GM', 'SPLIT', 'STACK', 'ASSEMBLE', 'FIT', 'UNFIT', 'MOVE', 'TRASH', 'REFINE', 'ESCROW_IN']) expect(codes).toContain(c);
    for (const r of rows) expect([r.code, Number(r.at)]).toEqual([r.code, at]);
    // 物品报表按注入时钟统计：本时刻的流水都落在注入时钟的这一天
    const [n] = await db.query<{ n: number }>(`select count(*)::int as n from item_ledger where at >= $1 and at < $2 and id > $3`, [at, at + 1, mark]);
    expect(n.n).toBe(rows.length);
  });

  it('m2 acceptance: daily audit clean after full session', async () => {
    const r = await runDailyMaintenance(game, maintenanceDayOf(clock));
    expect(r.alerts).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.frozen).toEqual([]);
    expect(r.counts.wallets).toBeGreaterThan(0);
    // 采矿：小行星带恢复（储量记录清空）
    await miningOf(game).idle();
    const [st] = await db.query<{ n: number }>(`select count(*)::int as n from asteroid_state`);
    expect(st.n).toBe(0);
    // 增量审计：再跑一次没有新流水，仍然通过
    const again = await auditOf(game).audit.run(clock);
    expect(again.ok).toBe(true);
    await expectLedgersConsistent(db);
  });
});

// —— 停机期间到期（《系统流程补遗》1.3）——

describe('M2 停机', () => {
  it('downtime expiries settle on boot per 1.3', async () => {
    let now = T0;
    const d = await openDb({ kind: 'pglite', dataDir: null });
    const make = () => new GameServer({ port: 0, pack, map, db: d, tickMs: 0, rng: seededRng(9), log: () => {}, now: () => now });
    let g = make();
    await g.start();
    try {
      // 出生站：带市场、工业服务
      const a = await makePlayer(g, '停机甲');
      const b = await makePlayer(g, '停机乙');
      const home = (await pilotedShip(d, a.characterId))!.station_id!;
      for (const c of [a, b]) await addBalance(d, 'character', c.characterId, 10_000_000, 'F10', undefined, now);
      const A = a.characterId;
      const B = b.characterId;
      const { market } = marketOf(g);
      const C = contractsOf(g).contracts;

      // 订单：A 的卖单（远高于 NPC 收购价）、B 的买单（远低于 NPC 售价），都是 1 天
      const iron = await g.assets.grant(A, 'grey_iron', 100, home, 'GM');
      const so = ok(await market.place(A, { stationId: home, typeKey: 'grey_iron', isBuy: false, price: 100_000, quantity: 100, durationDays: 1, itemId: iron }));
      const bo = ok(await market.place(B, { stationId: home, typeKey: 'grey_iron', isBuy: true, price: 1, quantity: 1_000, durationDays: 1 }));
      expect([so.restingOrderId, bo.restingOrderId].every((x) => x != null)).toBe(true);
      const bAfterOrder = await balanceOf(d, 'character', B);
      // 合同：A 的物品交换（1 天）、A 的拍卖（1 天，B 出价 300）
      const cuItem = await g.assets.grant(A, 'red_copper', 50, home, 'GM');
      const ex = ok(await C.create(A, { type: 'exchange', stationId: home, itemIds: [cuItem], giveCoins: 0, wantItems: [], wantCoins: 5_000, visibility: 'public', durationDays: 1 }));
      const auItem = await g.assets.grant(A, 'silicon_crystal', 40, home, 'GM');
      const au = ok(await C.create(A, { type: 'auction', stationId: home, itemIds: [auItem], startPrice: 100, durationDays: 1, visibility: 'public' }));
      ok(await C.bid(B, au.id, 300));
      // 生产：梭镖 1 批（约 53 分钟）
      for (const [k, n] of Object.entries(pack.recipes.shuttle_spear.inputs)) await g.assets.grant(A, k, n, home, 'GM');
      const bp = await g.assets.grant(A, 'shuttle_spear_bpo', 1, home, 'GM');
      const job = ok(await industryOf(g).jobs.start(A, { blueprintItemId: bp, runs: 1 }));
      const aBefore = await balanceOf(d, 'character', A);

      // 停机：最后一次存活心跳在 T0 + 10 分钟；两天后开服
      now += 10 * 60_000;
      await g.scheduler.runDue(now);
      const lastAlive = now;
      await g.shutdown();
      now = T0 + 2 * DAY;
      const bootAt = now;
      g = make();
      await g.start();
      expect(g.lastAliveAt).toBe(lastAlive);

      const order = async (id: number) => (await d.query<{ state: string }>(`select state from market_order where id = $1`, [id]))[0].state;
      const contract = async (id: number) =>
        (await d.query<{ status: string; expires_at: number }>(`select status, expires_at from contract where id = $1`, [id])).map((r) => ({
          status: r.status,
          expiresAt: Number(r.expires_at),
        }))[0];
      // 订单到期退回：物品回 A 的机库，托管退回 B（挂单费不退）
      expect(await order(so.restingOrderId!)).toBe('expired');
      expect(await order(bo.restingOrderId!)).toBe('expired');
      expect(await balanceOf(d, 'order', bo.restingOrderId!)).toBe(0);
      expect(await balanceOf(d, 'character', B)).toBe(bAfterOrder + coinsOf(1, 1_000) - 300); // 300 是仍在托管中的拍卖出价
      // 物品交换合同到期退回
      expect((await contract(ex.id)).status).toBe('expired');
      // 拍卖顺延到开服后 30 分钟
      expect(await contract(au.id)).toEqual({ status: 'open', expiresAt: bootAt + K.auction.downtimeGraceS * 1000 });
      // 生产按现实时间完成：开服时交付
      expect(job.endsAt).toBeLessThan(bootAt);
      const h = await hangar(g, A, home);
      expect(h).toMatchObject({ grey_iron: 100, red_copper: 50, shuttle_spear: 1, shuttle_spear_bpo: 1 });
      expect(h.silicon_crystal).toBeUndefined();
      const [jr] = await d.query<{ status: string }>(`select status from industry_job where id = $1`, [job.id]);
      expect(jr.status).toBe('delivered');
      // NPC 商人的单还在（开服先挂 NPC 单，再处理玩家订单到期）
      const [npc] = await d.query<{ n: number }>(`select count(*)::int as n from market_order where character_id is null and state = 'open'`);
      expect(npc.n).toBeGreaterThan(0);

      // 顺延期满：拍卖按最高出价成交
      now = bootAt + K.auction.downtimeGraceS * 1000;
      await g.scheduler.runDue(now);
      expect((await contract(au.id)).status).toBe('completed');
      expect(await balanceOf(d, 'character', A)).toBe(aBefore + 300);
      expect((await hangar(g, B, home)).silicon_crystal).toBe(40);
      await g.scheduler.runDue(now + 60_000);
      const r = await auditOf(g).audit.run(now);
      expect(r.alerts).toEqual([]);
      await expectLedgersConsistent(d);
    } finally {
      await g.shutdown();
      await d.close();
    }
  }, 180_000);
});
