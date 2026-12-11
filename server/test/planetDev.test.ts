import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MyCorpView } from '@xj/shared/corp/types';
import { devCapsOf } from '@xj/shared/formulas/territory';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import type { DevDirection, PlanetDevListView, PlanetDevelopResult } from '@xj/shared/territory/types';
import { AuditService } from '../src/audit/auditService';
import { maintenanceDayOf } from '../src/audit/daily';
import { colonyOf } from '../src/colony/index';
import { corpOf } from '../src/corp/index';
import { openDb, type Db } from '../src/db/db';
import { createItem } from '../src/db/repos/itemRepo';
import { addBalance, balanceOf } from '../src/db/repos/walletRepo';
import type { ItemRow } from '../src/db/rows';
import { GameServer } from '../src/game';
import { skillsOf } from '../src/skills/index';
import { territoryOf } from '../src/territory/index';
import { taxForHours } from '../src/territory/planetDevCalc';
import { worldEventOf } from '../src/worldEvent/index';
import { giveRank } from './factionHelpers';
import { makePlayer, map, TestClient } from './gameHelpers';
import { pack, seededRng } from './helpers';

// 周三 12:00 UTC（每日维护 05:00 之后），整点
const T0 = Date.UTC(2026, 11, 16, 12, 0, 0);
const HOUR = 3_600_000;
const DAY = 86_400_000;
const PD = pack.planetDev;

let clock = T0;
let game: GameServer;
let db: Db;
let port = 0;
beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(7), log: () => {}, now: () => clock });
  port = await game.start();
  await territoryOf(game).ensureInitialized();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const T = () => territoryOf(game).fiefs;
const D = () => territoryOf(game).planetDev!;
const ok = <R>(r: R | Fail): R => {
  if (r && typeof r === 'object' && 'code' in (r as object)) throw new Error(JSON.stringify(r));
  return r as R;
};
const audit = async () => (await new AuditService(db, () => {}).run(clock)).alerts;

let seq = 0;
const usedFiefs = new Set<number>();

/** 男爵军团长 + 军团（玄穹）+ 领地仓库（创建军团时开的办公室，分区 2） */
async function baronCorp(): Promise<{ leader: number; corpId: number; station: number; hid: number }> {
  const p = await makePlayer(game, `开发者${++seq}`);
  await giveRank(game, p.characterId, 3);
  await db.tx((q) => addBalance(q, 'character', p.characterId, 50_000_000, 'F10', undefined, clock));
  const v = ok((await corpOf(game).create(p.characterId, { name: `开发团${seq}`, ticker: `KF${seq}` })) as MyCorpView | Fail);
  const station = (await game.characterOf(p.characterId)).clone_base_station_id;
  ok(await T().updateSettings(p.characterId, { warehouse: { stationId: station, division: 2 } }));
  const hid = (await T().warehouseOf(db, v.corp!.id))!.hangarDivisionId;
  return { leader: p.characterId, corpId: v.corp!.id, station, hid };
}

/** 给军团一块星球封地（四方向上限都 ≥ minCap），四方向等级清零 */
async function grantPlanet(corpId: number, minCap = 2): Promise<number> {
  const lots = (await T().auctionableFiefs(db, 'xuanqiong')).filter((l) => {
    if (l.fief.kind !== 'planet' || usedFiefs.has(l.fief.id)) return false;
    const caps = devCapsOf(map.planets[l.fief.target_id].potentials, PD);
    return Math.min(caps.pop, caps.ind, caps.res, caps.def) >= minCap;
  });
  const lot = lots[0];
  expect(lot).toBeTruthy();
  usedFiefs.add(lot.fief.id);
  const ch = await db.tx((q) => T().assignFief(q, lot.fief.id, { type: 'corp', id: corpId }, 'gm'));
  T().publish([ch]);
  const pid = lot.fief.target_id;
  await db.tx(async (q) => {
    for (const d of ['pop', 'ind', 'res', 'def'] as DevDirection[]) await D().setLevel(q, pid, d, 0);
  });
  return pid;
}

async function seedWarehouse(corpId: number, hid: number, items: Record<string, number>) {
  await db.tx(async (q) => {
    for (const [k, n] of Object.entries(items)) {
      await createItem(q, { typeKey: k, quantity: n, ownerId: corpId, ownerType: 'corp', locationType: 'corpHangar', locationId: hid }, 'GM', clock);
    }
  });
}

async function whItems(hid: number): Promise<Record<string, number>> {
  const rows = await db.query<ItemRow>(`select * from item where location_type = 'corpHangar' and location_id = $1`, [hid]);
  const out: Record<string, number> = {};
  for (const r of rows) out[r.type_key] = (out[r.type_key] ?? 0) + Number(r.quantity);
  return out;
}

const corpBal = async (corpId: number, div: number) => Number(await balanceOf(db, 'corp', corpId, div));
const levels = async (pid: number) => {
  const [r] = await db.query<Record<string, number>>(`select * from planet_state where planet_id = $1`, [pid]);
  return {
    levels: { pop: Number(r.dev_pop), ind: Number(r.dev_ind), res: Number(r.dev_res), def: Number(r.dev_def) },
    short: { pop: Number(r.short_pop), ind: Number(r.short_ind), res: Number(r.short_res), def: Number(r.short_def) },
  };
};

describe('M5 星球开发、维持、税收', () => {
  it('dev cost and time per 10.1', async () => {
    const c = await baronCorp();
    const pid = await grantPlanet(c.corpId);
    ok(await skillsOf(game).service.gmSetLevels(c.leader, { [PD.governanceSkill]: 2 }));
    const row = PD.levels[0];
    await seedWarehouse(c.corpId, c.hid, { [PD.specialItem.pop]: row.specialQty + 1, ration: 30, medkit: 40 });
    // 游戏币：建设分部 10 万，其余从主账户扣
    await db.tx(async (q) => {
      await addBalance(q, 'corp', c.corpId, 100_000, 'F10', undefined, clock, 3);
      await addBalance(q, 'corp', c.corpId, 1_000_000, 'F10', undefined, clock, 1);
    });

    // 查询：下一级投入与折算后的建设时间
    const view = ok(await D().query(c.leader, { planetId: pid })).planets[0];
    const expS = Math.round(row.buildTimeS * (1 - PD.governanceTimeReduction * 2));
    expect(view.nextCost.pop).toEqual({ targetLevel: 1, specialItem: PD.specialItem.pop, specialQty: row.specialQty, midQty: row.midQty, coins: row.coins, buildTimeS: expS });

    // 中级品合计不对、非 midItems 物品 → 拒绝
    expect(await D().develop(c.leader, { planetId: pid, direction: 'pop', midItems: { ration: 30, medkit: 10 } })).toMatchObject({ code: 'INVALID_INPUT' });
    expect(await D().develop(c.leader, { planetId: pid, direction: 'pop', midItems: { fuel_rod: 50 } })).toMatchObject({ code: 'INVALID_INPUT' });
    // 非成员不能开发
    const outsider = await makePlayer(game, `路人${++seq}`);
    expect(await D().develop(outsider.characterId, { planetId: pid, direction: 'pop', midItems: { ration: 30, medkit: 20 } })).toMatchObject({ code: 'INVALID_INPUT' });

    const r = ok(await D().develop(c.leader, { planetId: pid, direction: 'pop', midItems: { ration: 30, medkit: 20 } })) as PlanetDevelopResult;
    expect(r.planet.project).toMatchObject({ direction: 'pop', targetLevel: 1, startedAt: clock, endsAt: clock + expS * 1000, startedBy: c.leader });
    // 物资一次扣清
    expect(await whItems(c.hid)).toEqual({ [PD.specialItem.pop]: 1, medkit: 20 });
    // 游戏币：建设分部扣光，余下从主账户扣（S12）
    expect(await corpBal(c.corpId, 3)).toBe(0);
    expect(await corpBal(c.corpId, 1)).toBe(1_000_000 - (row.coins - 100_000));
    const led = await db.query<{ amount: number; code: string }>(`select amount, code from wallet_ledger where wallet_key like $1 and code = 'S12' order by id`, [`corp:${c.corpId}:%`]);
    expect(led.map((x) => Number(x.amount)).reduce((a, b) => a + b, 0)).toBe(-row.coins);
    const itemLed = await db.query<{ n: number }>(`select count(*)::int as n from item_ledger where code = 'PLANET_DEV' and ref_type = 'planetDev'`);
    expect(itemLed[0].n).toBeGreaterThan(0);

    // 同一颗星球同时只建一个方向
    await seedWarehouse(c.corpId, c.hid, { [PD.specialItem.ind]: row.specialQty, ration: 50 });
    expect(await D().develop(c.leader, { planetId: pid, direction: 'ind', midItems: { ration: 50 } })).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'busy' } });
    expect(await audit()).toEqual([]);
  });

  it('project completes when due', async () => {
    clock = T0 + 2 * DAY;
    await D().completeDue(clock); // 上一个测试留下的工程
    const c = await baronCorp();
    const pid = await grantPlanet(c.corpId);
    const row = PD.levels[0];
    await seedWarehouse(c.corpId, c.hid, { [PD.specialItem.def]: row.specialQty, circuit_board: row.midQty });
    await db.tx((q) => addBalance(q, 'corp', c.corpId, row.coins, 'F10', undefined, clock, 3));
    const events: string[] = [];
    game.events.on('planetDevChanged', (e) => {
      if (e.planetId === pid) events.push(`${e.direction}:${e.level}:${e.reason}`);
    });
    const r = ok(await D().develop(c.leader, { planetId: pid, direction: 'def', midItems: { circuit_board: row.midQty } }));
    const endsAt = r.planet.project!.endsAt;
    expect(endsAt).toBe(clock + row.buildTimeS * 1000);
    expect(await D().completeDue(endsAt - 1)).toBe(0);
    clock = endsAt;
    expect(await D().completeDue(clock)).toBe(1);
    expect(await D().completeDue(clock)).toBe(0);
    expect((await levels(pid)).levels.def).toBe(1);
    const v = ok(await D().query(c.leader, {})) as PlanetDevListView;
    const mine = v.planets.find((p) => p.planetId === pid)!;
    expect(mine.project).toBeNull();
    expect(mine.levels.def).toBe(1);
    expect(mine.nextCost.def?.targetLevel).toBe(2);
    expect(mine.upkeep.def.items).toEqual({ fuel_rod: PD.upkeepPerLevel.def.fuel_rod });
    await new Promise((res) => setTimeout(res, 10));
    expect(events).toEqual(['def:0:started', 'def:1:completed']);
    // 完工后可以开下一个方向
    expect(ok(await D().query(c.leader, { planetId: pid })).planets[0].project).toBeNull();
    expect(await audit()).toEqual([]);
  });

  it('upkeep shortage pauses then demotes', async () => {
    clock = T0 + 10 * DAY;
    const c = await baronCorp();
    const pid = await grantPlanet(c.corpId);
    await db.tx(async (q) => {
      await D().setLevel(q, pid, 'pop', 1);
      await D().setLevel(q, pid, 'ind', 2);
      await D().setLevel(q, pid, 'res', 1);
    });
    // 一天的人口维持 + 科研燃料（5）；产业燃料（2 级 × 10 = 20）不够
    await seedWarehouse(c.corpId, c.hid, { ration: 30, medkit: 12, fuel_rod: 5 });
    expect(await colonyOf(game).hooks.industryBonus(db, pid)).toBeCloseTo(2 * PD.industry.colonyYield);
    const day0 = maintenanceDayOf(clock);

    // 第 1 天：人口、科研扣到，产业缺货（暂停产出）
    clock += DAY;
    await D().settleDaily(day0 + 1);
    let s = await levels(pid);
    expect(s.short).toEqual({ pop: 0, ind: 1, res: 0, def: 0 });
    expect(await whItems(c.hid)).toEqual({ research_data: PD.research.dataPerLevelPerDay });
    expect(await D().industryBonus(db, pid)).toEqual({ colonyYield: 0, manufactureTime: 0, refineYield: 0 });
    expect(await colonyOf(game).hooks.industryBonus(db, pid)).toBe(0);
    // 重复执行同一天不再扣
    await D().settleDaily(day0 + 1);
    expect((await levels(pid)).short).toEqual({ pop: 0, ind: 1, res: 0, def: 0 });

    // 第 2～6 天：人口、科研也缺货
    for (let d = 2; d <= 6; d++) {
      clock += DAY;
      await D().settleDaily(day0 + d);
    }
    s = await levels(pid);
    expect(s.levels).toEqual({ pop: 1, ind: 2, res: 1, def: 0 });
    expect(s.short).toEqual({ pop: 5, ind: 6, res: 5, def: 0 });
    const v = ok(await D().query(c.leader, { planetId: pid })).planets[0];
    expect(v.upkeep.ind).toMatchObject({ shortDays: 6, paused: true });
    expect(v.output.taxPerDay).toBe(0);

    // 第 7 天：产业连续缺 7 天降 1 级；补上口粮和医疗包后人口恢复
    await seedWarehouse(c.corpId, c.hid, { ration: 30, medkit: 12 });
    clock += DAY;
    const ch = await D().settleDaily(day0 + 7);
    expect(ch.map((x) => `${x.event.planetId}:${x.event.direction}:${x.event.level}:${x.event.reason}`)).toEqual([`${pid}:ind:1:demoted`]);
    s = await levels(pid);
    expect(s.levels).toEqual({ pop: 1, ind: 1, res: 1, def: 0 });
    expect(s.short).toEqual({ pop: 0, ind: 0, res: 6, def: 0 });

    // 停机跨两天：一次补算两天（科研第 8 天满 7 天降到 0 级）
    clock += 2 * DAY;
    await D().settleDaily(day0 + 9);
    s = await levels(pid);
    expect(s.short).toEqual({ pop: 2, ind: 2, res: 0, def: 0 });
    expect(s.levels.res).toBe(0);
    expect(await audit()).toEqual([]);
  });

  it('population tax hourly', async () => {
    clock = T0 + 30 * DAY;
    const c = await baronCorp();
    const a = await grantPlanet(c.corpId);
    const b = await grantPlanet(c.corpId);
    await db.tx(async (q) => {
      await D().setLevel(q, a, 'pop', 2);
      await D().setLevel(q, b, 'pop', 1);
    });
    const perDay = PD.popTaxPerDay[1] + PD.popTaxPerDay[0];
    const f07 = () =>
      db.query<{ amount: number }>(`select amount from wallet_ledger where wallet_key = $1 and code = 'F07' order by id`, [`corp:${c.corpId}:1`]).then((r) => r.map((x) => Number(x.amount)));
    const start = clock;

    // 1 小时：两颗星球合并一条 F07
    clock = start + HOUR + 5 * 60_000;
    await D().settleTax(clock);
    const exp1 = taxForHours(PD.popTaxPerDay[1], start, start + HOUR) + taxForHours(PD.popTaxPerDay[0], start, start + HOUR);
    expect(exp1).toBeGreaterThan(0);
    expect(await f07()).toEqual([exp1]);
    // 同一小时再结算不重复
    await D().settleTax(clock + 10 * 60_000);
    expect(await f07()).toHaveLength(1);

    // 满 24 小时正好一个日额
    for (let h = 2; h <= 24; h++) {
      clock = start + h * HOUR;
      await D().settleTax(clock);
    }
    expect((await f07()).reduce((x, y) => x + y, 0)).toBe(perDay);
    expect(await corpBal(c.corpId, 1)).toBe(perDay);
    expect(await f07()).toHaveLength(24);

    // 人口方向缺维持物资时暂停
    await db.query(`update planet_state set short_pop = 1 where planet_id = $1`, [a]);
    clock = start + 26 * HOUR;
    await D().settleTax(clock);
    const last = (await f07()).slice(-1)[0];
    expect(last).toBe(taxForHours(PD.popTaxPerDay[0], start + 24 * HOUR, start + 26 * HOUR));
    await db.query(`update planet_state set short_pop = 0 where planet_id = $1`, [a]);
    expect(await audit()).toEqual([]);
  });

  it('population tax catch-up discounts only invaded hours', async () => {
    clock = T0 + 34 * DAY;
    const c = await baronCorp();
    const pid = await grantPlanet(c.corpId);
    await db.tx((q) => D().setLevel(q, pid, 'pop', 1));
    const systemId = map.planets[pid].systemId;
    const start = clock;
    const invadedAt = start + HOUR;
    const clearedAt = start + 3 * HOUR;
    const dailyTax = PD.popTaxPerDay[0];
    const invadedDailyTax = Math.round(dailyTax * pack.worldEvent.invaded.taxMultiplier);
    const insertFront = async (from: number, until: number | null) => {
      const stage = until == null ? 'invaded' : 'won';
      const due = until ?? from + 10 * HOUR;
      const [event] = await db.query<{ id: number }>(
        `insert into world_event (kind, stage, system_ids, starts_at, stage_ends_at, completed_at)
         values ('swarm', $1, jsonb_build_array($2::bigint), $3, $4, $5) returning id`,
        [stage, systemId, from, due, until],
      );
      await db.query(
        `insert into world_event_front (event_id, system_id, stage, since_at, due_at, resistance_due_at, invaded_at)
         values ($1, $2, $3, $4, $5, $5, $6)`,
        [event.id, systemId, stage, until ?? from, due, from],
      );
      return event.id;
    };
    const eventId = await insertFront(invadedAt, null);
    clock = invadedAt;
    await worldEventOf(game).invasions.refresh();
    expect((await D().views(db, [pid]))[0].output.taxPerDay).toBe(invadedDailyTax);

    await insertFront(start + 2 * HOUR, clearedAt);
    await db.query(`update world_event_front set stage = 'won', since_at = $2 where event_id = $1`, [eventId, clearedAt]);
    await db.query(`update world_event set stage = 'won', completed_at = $2 where id = $1`, [eventId, clearedAt]);
    clock = start + 4 * HOUR;
    await worldEventOf(game).invasions.refresh();
    expect((await D().views(db, [pid]))[0].output.taxPerDay).toBe(dailyTax);

    await D().settleTax(clock);
    await D().settleTax(clock);
    const expected = taxForHours(dailyTax, start, invadedAt)
      + taxForHours(invadedDailyTax, invadedAt, clearedAt)
      + taxForHours(dailyTax, clearedAt, clock);
    const rows = await db.query<{ amount: number }>(`select amount from wallet_ledger where wallet_key = $1 and code = 'F07'`, [`corp:${c.corpId}:1`]);
    expect(rows).toEqual([{ amount: expected }]);
    expect(await corpBal(c.corpId, 1)).toBe(expected);
    expect(await audit()).toEqual([]);
  });

  it('defense stats and bonus queries', async () => {
    clock = T0 + 40 * DAY;
    const c = await baronCorp();
    const pid = await grantPlanet(c.corpId);
    await db.tx(async (q) => {
      await D().setLevel(q, pid, 'def', 2);
      await D().setLevel(q, pid, 'ind', 2);
      await D().setLevel(q, pid, 'res', 2);
    });
    const p = map.planets[pid];
    const coef = Math.round((p.defenseBase / 100) * pack.defenseDev.zoneCoef.fief * 1e6) / 1e6;
    const row = pack.defenseDev.rows[2];
    expect(await D().defenseStats(db, pid)).toEqual({
      planetCoef: coef,
      shieldEhp: Math.round(row.shieldEhp * coef),
      heavyTurrets: Math.floor(row.heavyTurrets * coef + 1e-9),
      aaTurrets: Math.floor(row.aaTurrets * coef + 1e-9),
      garrisonCap: Math.round(row.garrisonCap * coef),
      captureTimeS: row.captureTimeS,
    });
    expect(await D().garrisonCap(db, pid)).toBe(Math.round(row.garrisonCap * coef));
    // 首都星系（核心区）系数 ×3，占领时长 +2 h
    const capSys = Object.values(map.systems).find((s) => s.faction === 'xuanqiong' && s.isCapital)!;
    const capPlanet = capSys.planetIds[0];
    const capStats = await D().defenseStats(db, capPlanet);
    expect(capStats.planetCoef).toBeCloseTo((map.planets[capPlanet].defenseBase / 100) * pack.defenseDev.zoneCoef.capital, 6);

    expect(await D().industryBonus(db, pid)).toEqual({ colonyYield: 0.1, manufactureTime: 0.04, refineYield: 0.006 });
    expect(await D().researchBonus(db, pid)).toEqual({ researchTime: 0.06, inventionChance: 0.01 });
    expect(await colonyOf(game).hooks.industryBonus(db, pid)).toBeCloseTo(0.1, 9);
    const v = ok(await D().query(c.leader, { planetId: pid })).planets[0];
    expect(v.output).toMatchObject({ researchDataPerDay: 2 * PD.research.dataPerLevelPerDay, industry: { colonyYield: 0.1 }, research: { inventionChance: 0.01 } });
    expect(v.output.defense.garrisonCap).toBe(Math.round(row.garrisonCap * coef));

    // 不带 planetId：列出本军团直接持有的星球
    expect((await D().query(c.leader, {}) as PlanetDevListView).planets.map((x) => x.planetId)).toEqual([pid]);
    expect(await audit()).toEqual([]);
  });

  it('planet dev query over network', async () => {
    const p = await makePlayer(game, `访客${++seq}`);
    const cl = await TestClient.connect(port, p.username, p.password);
    const pid = Object.values(map.planets).find((x) => map.systems[x.systemId].faction === 'xuanqiong')!.id;
    const r = (await cl.request(MsgType.PlanetDevQuery, { planetId: pid })).payload as PlanetDevListView;
    expect(r.planets[0].planetId).toBe(pid);
    const none = (await cl.request(MsgType.PlanetDevQuery, {})).payload as PlanetDevListView;
    expect(none.planets).toEqual([]);
    const bad = await cl.request(MsgType.PlanetDevelop, { planetId: pid, direction: 'pop', midItems: {} });
    expect(bad.type).toBe(MsgType.Error);
    expect(bad.payload).toMatchObject({ code: 'INVALID_INPUT' });
    cl.close();
  });
});
