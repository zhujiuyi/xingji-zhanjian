import { afterEach, describe, expect, it } from 'vitest';
import type { ColonyEditRequest, ColonyEditResult, ColonyFacilityKind, ColonyListView, ColonyTransferResult, ColonyView } from '@xj/shared/colony/types';
import {
  DAY_MS,
  extractionPerHour,
  HOUR_MS,
  industryColonyBonus,
  settlePlanetSim,
  stationProcessingFee,
  type PlanetSimInput,
} from '@xj/shared/formulas/colony';
import { openDb, type Db } from '../src/db/db';
import { pilotedShip } from '../src/db/repos/shipRepo';
import { addBalance, balanceOf } from '../src/db/repos/walletRepo';
import type { ItemRow } from '../src/db/rows';
import { AuditService } from '../src/audit/auditService';
import { colonyOf } from '../src/colony/index';
import { factionOf } from '../src/faction/index';
import { GameServer } from '../src/game';
import { hasIndustry } from '../src/industry/index';
import { invasionDuration } from '../src/worldEvent/repo';
import { makePlayer, map } from './gameHelpers';
import { pack } from './helpers';

// 整点、在每日维护（UTC 05:00）之后一小时
const T0 = Date.UTC(2026, 11, 8, 6, 0, 0);
const C = pack.colony;

let clock = T0;
let g: { game: GameServer; db: Db } | null = null;
afterEach(async () => {
  if (g) {
    await g.game.shutdown();
    await g.db.close();
  }
  g = null;
});

const ok = <T>(r: T): Exclude<T, { code: string }> => {
  if (r && typeof r === 'object' && 'code' in (r as object)) throw new Error(`失败：${JSON.stringify(r)}`);
  return r as Exclude<T, { code: string }>;
};
const code = (r: unknown) => (r && typeof r === 'object' && 'code' in (r as object) ? (r as { code: string }).code : null);

async function setup() {
  clock = T0;
  const db = await openDb({ kind: 'pglite', dataDir: null });
  const game = new GameServer({ port: 0, pack, map, db, tickMs: 0, now: () => clock, log: () => {} });
  await game.start();
  g = { game, db };
  const p = await makePlayer(game, `殖民者${Math.floor(Math.random() * 1e6)}`);
  const charId = p.characterId;
  const home = (await pilotedShip(db, charId))!.station_id!;
  const systemId = map.stations[home].systemId;
  const planets = map.systems[systemId].planetIds.map((id) => map.planets[id]).filter((x) => C.planetResources[x.type].length > 0);
  await addBalance(db, 'character', charId, 50_000_000, 'F10');
  return { game, db, charId, home, systemId, planets, svc: colonyOf(game) };
}

type Svc = ReturnType<typeof colonyOf>;
const edit = async (svc: Svc, charId: number, req: ColonyEditRequest): Promise<ColonyView> => ok(await svc.edit(charId, req)).colony!;
type Kind = Exclude<ColonyFacilityKind, 'command'>;
const build = async (svc: Svc, charId: number, colonyId: number, kind: Kind) =>
  edit(svc, charId, { op: 'build', colonyId, kind });
const lastFacility = (v: ColonyView) => v.facilities[v.facilities.length - 1].id;

async function itemsAt(db: Db, lt: string, id: number): Promise<Record<string, number>> {
  const rows = await db.query<ItemRow>(`select * from item where location_type = $1 and location_id = $2`, [lt, id]);
  const out: Record<string, number> = {};
  for (const r of rows) out[r.type_key] = (out[r.type_key] ?? 0) + r.quantity;
  return out;
}

async function seed(db: Db, charId: number, lt: string, id: number, items: Record<string, number>, at = T0) {
  for (const [k, n] of Object.entries(items)) {
    const [r] = await db.query<{ id: number }>(
      `insert into item (type_key, quantity, owner_type, owner_id, location_type, location_id, packaged, bound, created_at, updated_at)
       values ($1, $2, 'character', $3, $4, $5, false, false, $6, $6) returning id`,
      [k, n, charId, lt, id, at],
    );
    await db.query(`insert into item_ledger (item_id, type_key, delta, owner_id, to_loc, code, at) values ($1, $2, $3, $4, $5, 'GM', $6)`, [r.id, k, n, charId, `${lt}:${id}`, at]);
  }
}

async function cell(db: Db, planetId: number, resource: string, i: number) {
  const [r] = await db.query<{ concentration: number; initial_concentration: number }>(
    `select concentration, initial_concentration from planet_resource_cell where planet_id = $1 and resource = $2 and cell = $3`,
    [planetId, resource, i],
  );
  return { c: Number(r.concentration), init: Number(r.initial_concentration) };
}

async function ledgerSum(db: Db, walletKey: string, codeName: string): Promise<number> {
  const [r] = await db.query<{ s: number }>(`select coalesce(sum(amount), 0)::bigint as s from wallet_ledger where wallet_key = $1 and code = $2`, [walletKey, codeName]);
  return Number(r.s);
}

describe('殖民地', () => {
  it('establish and abandon within limit and system', async () => {
    const { db, charId, planets, svc } = await setup();
    // 不在本星系的星球不能建；遗迹星球没有原料
    const far = Object.values(map.planets).find((p) => p.systemId !== planets[0].systemId && p.type !== 'relic')!;
    expect(code(await svc.edit(charId, { op: 'establish', planetId: far.id }))).toBe('OUT_OF_RANGE');
    const relic = Object.values(map.planets).find((p) => p.type === 'relic');
    if (relic) expect(await svc.edit(charId, { op: 'establish', planetId: relic.id })).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'noResources' } });

    const v = await edit(svc, charId, { op: 'establish', planetId: planets[0].id });
    expect(v).toMatchObject({ planetId: planets[0].id, commandLevel: 1, slotsUsed: 0, slotsMax: 4, settledAt: T0, exportTaxRate: pack.territory.exportTax.npcDirect });
    expect(v.facilities.map((f) => f.kind)).toEqual(['command']);
    // 同一星球不能再建；上限 1 + 行星开发（测试角色 0 级）
    expect(code(await svc.edit(charId, { op: 'establish', planetId: planets[0].id }))).toBe('ALREADY_TAKEN');
    if (planets[1]) expect(code(await svc.edit(charId, { op: 'establish', planetId: planets[1].id }))).toBe('SKILL_REQUIRED');
    const list = ok(await svc.list(charId)) as ColonyListView;
    expect(list.max).toBe(1);
    expect(list.colonies.map((c) => c.id)).toEqual([v.id]);

    // 放弃：仓储里的东西一起销毁，之后可以重建
    await build(svc, charId, v.id, 'storage');
    await seed(db, charId, 'colonyStorage', v.id, { rock_salt: 100 });
    expect(ok(await svc.edit(charId, { op: 'abandon', colonyId: v.id })).colony).toBeNull();
    expect(await itemsAt(db, 'colonyStorage', v.id)).toEqual({});
    expect((await db.query(`select 1 from colony_facility where colony_id = $1`, [v.id])).length).toBe(0);
    expect((ok(await svc.list(charId)) as ColonyListView).colonies).toEqual([]);
    const v2 = await edit(svc, charId, { op: 'establish', planetId: planets[0].id });
    expect(v2.id).not.toBe(v.id);
  });

  it('command center upgrade and facilities cost S12 and respect slots', async () => {
    const { db, charId, planets, svc } = await setup();
    const v = await edit(svc, charId, { op: 'establish', planetId: planets[0].id });
    for (const k of ['storage', 'extractor', 'basicPlant', 'launchpad'] as const) await build(svc, charId, v.id, k);
    expect(code(await svc.edit(charId, { op: 'build', colonyId: v.id, kind: 'extractor' }))).toBe('INVALID_INPUT');
    let cur = await edit(svc, charId, { op: 'upgradeCommand', colonyId: v.id });
    expect(cur).toMatchObject({ commandLevel: 2, slotsUsed: 4, slotsMax: 6 });
    cur = await build(svc, charId, v.id, 'highTechPlant');
    expect(cur.slotsUsed).toBe(6);
    const f = C.facilities;
    const spent = f.storage.cost + f.extractor.cost + f.basicPlant.cost + f.launchpad.cost + f.highTechPlant.cost + C.command.upgradeCost[1];
    expect(-(await ledgerSum(db, `character:${charId}:1`, 'S12'))).toBe(spent);
    expect(cur.storage.capM3).toBe(f.storage.capacityM3);
    expect(cur.launchpad.capM3).toBe(f.launchpad.capacityM3);

    // 仓储里有东西放不下时不能拆
    await seed(db, charId, 'colonyStorage', v.id, { rock_salt: 100 });
    const storageId = cur.facilities.find((x) => x.kind === 'storage')!.id;
    const r = await svc.edit(charId, { op: 'demolish', colonyId: v.id, facilityId: storageId });
    expect(r).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'storageNotEmpty' } });
    // 指挥中心不能拆；升到 5 级后不能再升
    expect(code(await svc.edit(charId, { op: 'demolish', colonyId: v.id, facilityId: cur.facilities[0].id }))).toBe('INVALID_INPUT');
    for (let i = 0; i < 3; i++) await edit(svc, charId, { op: 'upgradeCommand', colonyId: v.id });
    expect(await svc.edit(charId, { op: 'upgradeCommand', colonyId: v.id })).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'maxLevel' } });
    const hp = cur.facilities.find((x) => x.kind === 'highTechPlant')!.id;
    cur = await edit(svc, charId, { op: 'demolish', colonyId: v.id, facilityId: hp });
    expect(cur).toMatchObject({ commandLevel: 5, slotsMax: 12, slotsUsed: 4 });
  });

  it('extraction yield per 2.5', async () => {
    const { game, db, charId, planets, svc } = await setup();
    const planet = planets[0];
    // 产业开发 2 级：开采 +10%（拍板 5，只作用于本星球殖民地）
    await db.query(`insert into planet_state (planet_id, system_id, region_id, dev_ind, created_at, updated_at) values ($1, $2, $3, 2, 0, 0)
       on conflict (planet_id) do update set dev_ind = 2, short_ind = 0`, [
      planet.id,
      planet.systemId,
      map.systems[planet.systemId].regionId,
    ]);
    const v = await edit(svc, charId, { op: 'establish', planetId: planet.id });
    await build(svc, charId, v.id, 'storage');
    const ex = lastFacility(await build(svc, charId, v.id, 'extractor'));
    const res = C.planetResources[planet.type][0];
    const scan = ok(await svc.scan(charId, planet.id));
    expect(scan.maps.map((m) => m.resource)).toEqual(expect.arrayContaining(C.planetResources[planet.type]));
    const m = scan.maps.find((x) => x.resource === res)!;
    expect(m.cells).toHaveLength(C.extraction.cells);
    const best = m.cells.indexOf(Math.max(...m.cells));
    const conc = m.cells[best];
    expect(conc).toBeGreaterThanOrEqual(C.extraction.initial.min);

    const cur = await edit(svc, charId, { op: 'setExtractor', colonyId: v.id, facilityId: ex, resource: res, cell: best, programDays: 3 });
    const bonus = industryColonyBonus(pack.planetDev, 2);
    expect(bonus).toBeCloseTo(0.1);
    const rate = 300 * conc * 1.0 * (1 + bonus);
    expect(extractionPerHour(C, conc, 3, bonus)).toBeCloseTo(rate);
    expect(extractionPerHour(C, 0.5, 1, 0)).toBeCloseTo(180);
    expect(extractionPerHour(C, 0.5, 14, 0)).toBeCloseTo(105);
    expect(cur.facilities.find((f) => f.id === ex)!.extractor).toMatchObject({ resource: res, cell: best, programDays: 3, endsAt: T0 + 3 * DAY_MS });
    expect(cur.facilities.find((f) => f.id === ex)!.extractor!.ratePerHour).toBeCloseTo(rate, 1);
    expect(ok(await svc.scan(charId, planet.id)).maps.find((x) => x.resource === res)!.extracting).toEqual([best]);

    // 3 小时后（没跨每日维护）：产量 = ⌊3 × 每小时产量⌋，小数部分留到下一小时
    clock = T0 + 3 * HOUR_MS + 20 * 60_000;
    const list = ok(await svc.list(charId)) as ColonyListView;
    expect(list.colonies[0].settledAt).toBe(T0 + 3 * HOUR_MS);
    expect(list.colonies[0].storage.items[res]).toBe(Math.floor(rate * 3 + 1e-9));
    // 定时结算再跑不重复
    await colonyOf(game).settleAll(clock);
    expect((await itemsAt(db, 'colonyStorage', v.id))[res]).toBe(Math.floor(rate * 3 + 1e-9));
  });

  it('depletion and recovery daily', async () => {
    const { db, charId, planets, svc } = await setup();
    const planet = planets[0];
    const res = C.planetResources[planet.type][0];
    const v = await edit(svc, charId, { op: 'establish', planetId: planet.id });
    await build(svc, charId, v.id, 'storage');
    const ex = lastFacility(await build(svc, charId, v.id, 'extractor'));
    await edit(svc, charId, { op: 'setExtractor', colonyId: v.id, facilityId: ex, resource: res, cell: 0, programDays: 7 });
    const c0 = await cell(db, planet.id, res, 0);
    expect(c0.c).toBe(c0.init);

    // 跨两次每日维护（第 1、2 天 05:00）：持续开采每天 −2%
    clock = T0 + 2 * DAY_MS;
    await svc.settleAll(clock);
    expect((await cell(db, planet.id, res, 0)).c).toBeCloseTo(c0.init - 0.04, 6);
    // 挪到第 1 格：第 0 格当天开采过，第 3 天维护仍 −2%；之后每天 +1%
    await edit(svc, charId, { op: 'setExtractor', colonyId: v.id, facilityId: ex, resource: res, cell: 1, programDays: 7 });
    clock = T0 + 3 * DAY_MS;
    await svc.settleAll(clock);
    expect((await cell(db, planet.id, res, 0)).c).toBeCloseTo(c0.init - 0.06, 6);
    clock = T0 + 4 * DAY_MS;
    await svc.settleAll(clock);
    expect((await cell(db, planet.id, res, 0)).c).toBeCloseTo(c0.init - 0.05, 6);
    // 恢复只到初始值为止
    clock = T0 + 20 * DAY_MS;
    await svc.settleAll(clock);
    expect((await cell(db, planet.id, res, 0)).c).toBeCloseTo(c0.init, 6);

    // 下限 30%：程序第 7 天结束后不再开采
    await db.query(`update planet_resource_cell set concentration = 0.31 where planet_id = $1 and resource = $2 and cell = 2`, [planet.id, res]);
    await edit(svc, charId, { op: 'setExtractor', colonyId: v.id, facilityId: ex, resource: res, cell: 2, programDays: 3 });
    clock = T0 + 23 * DAY_MS;
    await svc.settleAll(clock);
    expect((await cell(db, planet.id, res, 2)).c).toBeCloseTo(C.extraction.floor, 6);
    // 浓度变低后产量随之下降：view 里的每小时产量按当前浓度
    const view = (ok(await svc.list(charId)) as ColonyListView).colonies[0];
    expect(view.facilities.find((f) => f.id === ex)!.extractor!.ratePerHour).toBe(0);
  });

  it('processing chain to tier 3', async () => {
    const { db, charId, planets, svc } = await setup();
    const v = await edit(svc, charId, { op: 'establish', planetId: planets[0].id });
    await edit(svc, charId, { op: 'upgradeCommand', colonyId: v.id });
    await edit(svc, charId, { op: 'upgradeCommand', colonyId: v.id });
    await build(svc, charId, v.id, 'storage');
    // 原料 → 初级品 → 中级品 → 高级品（精密仪器 = 电路板 + 超导线圈 + 冷却剂）
    await seed(db, charId, 'colonyStorage', v.id, { silica_sand: 600, rare_earth_element: 160, plasma: 80, pure_water: 80, inert_gas: 80 });
    const plants: [Kind, string][] = [
      ['basicPlant', 'silicon_substrate'],
      ['advancedPlant', 'circuit_board'],
      ['advancedPlant', 'superconducting_coil'],
      ['advancedPlant', 'coolant'],
      ['highTechPlant', 'precision_instrument'],
    ];
    for (const [kind, recipe] of plants) {
      const id = lastFacility(await build(svc, charId, v.id, kind));
      await edit(svc, charId, { op: 'setRecipe', colonyId: v.id, facilityId: id, recipeKey: recipe });
    }
    const at = async (h: number) => {
      clock = T0 + h * HOUR_MS;
      return (ok(await svc.list(charId)) as ColonyListView).colonies[0].storage.items;
    };
    // 初级 1 小时、中级 2 小时；电路板等硅基板，第 1 小时后开工、第 3 小时产出；高级第 3 小时开工、第 7 小时产出
    // 第 1 小时末硅基板 100 产出，电路板随即开工取走 80
    expect(await at(1)).toMatchObject({ silicon_substrate: 20 });
    const s2 = await at(2);
    expect(s2).toMatchObject({ superconducting_coil: 20, coolant: 20 });
    expect(s2.circuit_board).toBeUndefined();
    const s3 = await at(3);
    expect(s3.precision_instrument).toBeUndefined();
    expect(s3.circuit_board).toBeUndefined(); // 已被高级加工厂取走
    expect(await at(6)).not.toHaveProperty('precision_instrument');
    const s7 = await at(7);
    expect(s7).toEqual({ precision_instrument: 5, silicon_substrate: 20 });
    // 加工链的物品流水按净变化记 COLONY
    const [n] = await db.query<{ n: number }>(`select count(*)::int as n from item_ledger where code = 'COLONY' and to_loc = $1`, [`colonyStorage:${v.id}`]);
    expect(Number(n.n)).toBeGreaterThan(0);

    // 配方与加工厂不符
    const fid = (ok(await svc.list(charId)) as ColonyListView).colonies[0].facilities.find((f) => f.kind === 'basicPlant')!.id;
    expect(code(await svc.edit(charId, { op: 'setRecipe', colonyId: v.id, facilityId: fid, recipeKey: 'ration' }))).toBe('INVALID_INPUT');
  });

  it('export tax to fief holder', async () => {
    const { game, db, charId, planets, svc } = await setup();
    const planet = planets[0];
    const faction = map.systems[planet.systemId].faction!;
    const v = await edit(svc, charId, { op: 'establish', planetId: planet.id });
    await build(svc, charId, v.id, 'launchpad');
    await seed(db, charId, 'colonyLaunchpad', v.id, { prefab_module: 2 });
    const items = { prefab_module: 2 };
    const quote = async () => ok(await svc.transfer(charId, { colonyId: v.id, direction: 'up', items, quote: true })) as ColonyTransferResult;
    // NPC 直辖 5%（S13）
    expect(await quote()).toMatchObject({ transfer: null, exportTaxRate: 0.05, exportTax: 600 });
    // NPC 贵族封地 10%
    const [noble] = await db.query<{ id: number }>(`insert into npc_noble (faction_key, name, rank, personality, created_at, updated_at) values ($1, '测试贵族', 3, 1, 0, 0) returning id`, [faction]);
    await db.query(`insert into fief (kind, target_id, faction_key, holder_type, holder_id, acquired_at, created_at, updated_at) values ('planet', $1, $2, 'noble', $3, 0, 0, 0)
       on conflict (kind, target_id) do update set holder_type = 'noble', holder_id = $3`, [
      planet.id,
      faction,
      noble.id,
    ]);
    expect(await quote()).toMatchObject({ exportTaxRate: 0.1, exportTax: 1200 });
    // 玩家封地：领主设 12%，出口税进领主军团主账户（T，ref exportTax）
    const lord = await makePlayer(game, `领主${Math.floor(Math.random() * 1e6)}`);
    const [corp] = await db.query<{ id: number }>(`insert into corp (name, ticker, faction_key, leader_id, created_at, updated_at) values ('测试领主团', 'TLD', $1, $2, 0, 0) returning id`, [
      faction,
      lord.characterId,
    ]);
    await db.query(`update fief set holder_type = 'corp', holder_id = $2 where kind = 'planet' and target_id = $1`, [planet.id, corp.id]);
    await db.query(`insert into territory_settings (corp_id, colony_export_tax, updated_at) values ($1, 0.12, 0)`, [corp.id]);
    const before = await balanceOf(db, 'character', charId);
    const r = ok(await svc.transfer(charId, { colonyId: v.id, direction: 'up', items })) as ColonyTransferResult;
    expect(r).toMatchObject({ exportTaxRate: 0.12, exportTax: 1440 });
    expect(r.transfer).toMatchObject({ direction: 'up', items, arrivesAt: T0 + C.transferS * 1000 });
    expect(before - (await balanceOf(db, 'character', charId))).toBe(1440);
    expect(await balanceOf(db, 'corp', corp.id)).toBe(1440);
    const t = await db.query<{ amount: number; ref_type: string; ref_id: number }>(`select amount, ref_type, ref_id from wallet_ledger where code = 'T' and ref_type = 'exportTax'`);
    expect(t.map((x) => Number(x.amount)).sort((a, b) => a - b)).toEqual([-1440, 1440]);
    expect(t.every((x) => Number(x.ref_id) === r.transfer!.id)).toBe(true);
    // 途中：发射台空、轨道货站还没有；5 分钟后到达
    expect(await itemsAt(db, 'colonyLaunchpad', v.id)).toEqual({});
    expect(await svc.completeDue(clock + 60_000)).toBe(0);
    clock = T0 + C.transferS * 1000;
    expect(await svc.completeDue(clock)).toBe(1);
    expect(await svc.completeDue(clock)).toBe(0);
    expect(ok(await svc.orbital(charId, planet.id)).items.map((x) => [x.typeKey, x.quantity])).toEqual([['prefab_module', 2]]);
    // 钱包、物品、转移流水审计无告警
    const audit = await new AuditService(db, () => {}).run(clock);
    expect(audit.alerts).toEqual([]);
  });

  it('launchpad and orbital transfer', async () => {
    const { db, charId, planets, svc } = await setup();
    const planet = planets[0];
    const v = await edit(svc, charId, { op: 'establish', planetId: planet.id });
    await build(svc, charId, v.id, 'storage');
    await build(svc, charId, v.id, 'launchpad');
    await seed(db, charId, 'colonyStorage', v.id, { industrial_salt: 100 });
    // 仓储 → 发射台
    let cur = await edit(svc, charId, { op: 'moveItems', colonyId: v.id, to: 'launchpad', items: { industrial_salt: 60 } });
    expect(cur.storage.items).toEqual({ industrial_salt: 40 });
    expect(cur.launchpad).toMatchObject({ items: { industrial_salt: 60 }, usedM3: 15 });
    expect(code(await svc.edit(charId, { op: 'moveItems', colonyId: v.id, to: 'launchpad', items: { industrial_salt: 41 } }))).toBe('INVALID_INPUT');
    // 发射台 → 轨道货站（NPC 直辖 5%：40 × 60 × 5% = 120，S13）
    const r = ok(await svc.transfer(charId, { colonyId: v.id, direction: 'up', items: { industrial_salt: 60 } })) as ColonyTransferResult;
    expect(r.exportTax).toBe(120);
    expect(await ledgerSum(db, `character:${charId}:1`, 'S13')).toBe(-120);
    clock += C.transferS * 1000;
    await svc.completeDue(clock);

    // 舰船在星球 50 km 外不能装卸，进入范围后货舱 ↔ 轨道货站
    const ship = (await pilotedShip(db, charId))!;
    const far = { x: planet.pos.x + planet.radius + 200_000, y: planet.pos.y, z: planet.pos.z };
    await db.query(`update ship set station_id = null, system_id = $2, pos_x = $3, pos_y = $4, pos_z = $5 where id = $1`, [ship.id, planet.systemId, far.x, far.y, far.z]);
    const orb = ok(await svc.orbital(charId, planet.id)).items;
    expect(code(await svc.orbitalMove(charId, { planetId: planet.id, direction: 'toShip', items: [{ itemId: orb[0].itemId }] }))).toBe('OUT_OF_RANGE');
    await db.query(`update ship set pos_x = $2 where id = $1`, [ship.id, planet.pos.x + planet.radius + 30_000]);
    expect(ok(await svc.orbitalMove(charId, { planetId: planet.id, direction: 'toShip', items: [{ itemId: orb[0].itemId, quantity: 50 }] })).items).toMatchObject([
      { typeKey: 'industrial_salt', quantity: 10 },
    ]);
    expect(await itemsAt(db, 'cargo', ship.id)).toMatchObject({ industrial_salt: 50 });
    const cargoItem = (await db.query<ItemRow>(`select * from item where location_type = 'cargo' and location_id = $1 and type_key = 'industrial_salt'`, [ship.id]))[0];
    const back = ok(await svc.orbitalMove(charId, { planetId: planet.id, direction: 'toOrbital', items: [{ itemId: cargoItem.id, quantity: 20 }] }));
    expect(back.items.reduce((s, x) => s + x.quantity, 0)).toBe(30);

    // 轨道货站 → 发射台（不收税），5 分钟后到达；发射台容量算上途中货物
    const all = ok(await svc.orbital(charId, planet.id)).items;
    const down = ok(await svc.transfer(charId, { colonyId: v.id, direction: 'down', items: { industrial_salt: 30 } })) as ColonyTransferResult;
    expect(down.exportTax).toBe(0);
    expect(all.length).toBeGreaterThan(0);
    expect(code(await svc.edit(charId, { op: 'abandon', colonyId: v.id }))).toBe('INVALID_INPUT');
    clock += C.transferS * 1000;
    await svc.completeDue(clock);
    expect(await itemsAt(db, 'colonyLaunchpad', v.id)).toEqual({ industrial_salt: 30 });
    expect(ok(await svc.orbital(charId, planet.id)).items).toEqual([]);
    expect((await new AuditService(db, () => {}).run(clock)).alerts).toEqual([]);
  });

  it('colony access per lord setting', async () => {
    const { game, db, charId, planets, svc } = await setup();
    const planet = planets[0];
    const faction = map.systems[planet.systemId].faction!;
    const lord = await makePlayer(game, `领主${Math.floor(Math.random() * 1e6)}`);
    const [corp] = await db.query<{ id: number }>(`insert into corp (name, ticker, faction_key, leader_id, created_at, updated_at) values ('准入团', 'ACC', $1, $2, 0, 0) returning id`, [
      faction,
      lord.characterId,
    ]);
    await db.query(`insert into corp_member (character_id, corp_id, joined_at) values ($1, $2, 0)`, [lord.characterId, corp.id]);
    await db.query(`insert into fief (kind, target_id, faction_key, holder_type, holder_id, acquired_at, created_at, updated_at) values ('system', $1, $2, 'corp', $3, 0, 0, 0)
       on conflict (kind, target_id) do update set holder_type = 'corp', holder_id = $3`, [
      planet.systemId,
      faction,
      corp.id,
    ]);
    await db.query(`insert into territory_settings (corp_id, colony_access, updated_at) values ($1, 'closed', 0)`, [corp.id]);
    const establish = () => svc.edit(charId, { op: 'establish', planetId: planet.id });
    expect(await establish()).toMatchObject({ code: 'NO_PERMISSION', params: { reason: 'colonyAccess', access: 'closed' } });
    // 本军团和友好：领主军团标了友好才行
    await db.query(`update territory_settings set colony_access = 'corpFriendly' where corp_id = $1`, [corp.id]);
    expect(code(await establish())).toBe('NO_PERMISSION');
    await db.query(`insert into contact (owner_type, owner_id, target_type, target_id, tag, created_at, updated_at) values ('corp', $1, 'character', $2, 'friendly', 0, 0)`, [corp.id, charId]);
    const v = ok(await establish()) as ColonyEditResult;
    expect(v.colony!.exportTaxRate).toBe(0);
    await svc.edit(charId, { op: 'abandon', colonyId: v.colony!.id });
    // 同势力：效忠同一势力可以建
    await db.query(`update territory_settings set colony_access = 'faction' where corp_id = $1`, [corp.id]);
    await factionOf(game).service.ensureInit(db, charId);
    const mine = await factionOf(game).loyaltyOf(charId);
    expect(code(await establish())).toBe(mine === faction ? null : 'NO_PERMISSION');
    // 领主军团成员总是可以（关闭也行）
    await db.query(`update territory_settings set colony_access = 'closed' where corp_id = $1`, [corp.id]);
    await db.query(`update ship set station_id = $2, system_id = $3 where pilot_character_id = $1`, [lord.characterId, map.systems[planet.systemId].stationIds[0], planet.systemId]);
    expect(code(await svc.edit(lord.characterId, { op: 'establish', planetId: planet.id }))).toBeNull();
  });

  it('npc station planetary processing', async () => {
    const { game, db, charId, home, svc } = await setup();
    let st = home;
    if (!hasIndustry(game, st)) {
      st = Number(Object.keys(map.stations).find((id) => hasIndustry(game, Number(id))));
      await db.query(`update ship set station_id = $2, system_id = $3 where pilot_character_id = $1`, [charId, st, map.stations[st].systemId]);
    }
    // 初级品不开放
    expect(code(await svc.edit(charId, { op: 'stationProcess', recipeKey: 'pure_water', runs: 1 }))).toBe('INVALID_INPUT');
    // 材料不够
    expect(code(await svc.edit(charId, { op: 'stationProcess', recipeKey: 'ration', runs: 2 }))).toBe('INVALID_INPUT');
    await game.assets.grant(charId, 'nutrient_paste', 160, st, 'GM');
    await game.assets.grant(charId, 'pure_water', 200, st, 'GM');
    const before = await balanceOf(db, 'character', charId);
    const r = ok(await svc.edit(charId, { op: 'stationProcess', recipeKey: 'ration', runs: 2 }));
    const fee = stationProcessingFee(pack, pack.planetaryRecipes.ration, 2);
    expect(fee).toBe(Math.round(400 * 20 * 2 * 0.02));
    expect(r.stationJob).toMatchObject({ stationId: st, recipeKey: 'ration', runs: 2, fee, endsAt: T0 + 2 * 7200 * 1000, deliveredAt: null });
    expect(before - (await balanceOf(db, 'character', charId))).toBe(fee);
    expect(await ledgerSum(db, `character:${charId}:1`, 'S03')).toBe(-fee);
    expect(await itemsAt(db, 'hangar', st)).toMatchObject({ pure_water: 40 });
    expect((await itemsAt(db, 'hangar', st)).nutrient_paste).toBeUndefined();
    // 速度同殖民地：每批 2 小时
    clock = T0 + 2 * 7200 * 1000 - 1000;
    expect(await svc.completeDue(clock)).toBe(0);
    clock += 1000;
    expect(await svc.completeDue(clock)).toBe(1);
    expect(await itemsAt(db, 'hangar', st)).toMatchObject({ ration: 40 });
    expect((ok(await svc.list(charId)) as ColonyListView).stationJobs?.[0].deliveredAt).toBe(clock);
  });

  it('applies an expired invasion only to the affected part of a catch-up window', () => {
    const resource = Object.values(C.planetResources).find((resources) => resources.length > 0)![0];
    const program = { id: 1, resource, cell: 0, programDays: 3, startedAt: T0, endsAt: T0 + 3 * DAY_MS, frac: 0 };
    const colony = { settledAt: T0, storage: {} as Record<string, number>, storageCap: 12_000, extractors: [program], plants: [] };
    const invasion = [{ startsAt: T0 + HOUR_MS / 2, endsAt: T0 + HOUR_MS * 1.25 }];
    const loss = 1 - pack.worldEvent.invaded.resourceMultiplier;
    const rate = extractionPerHour(C, 0.8, 3, 0);
    settlePlanetSim({
      colonies: [colony],
      cells: [{ resource, cell: 0, concentration: 0.8, initial: 0.8, settledAt: T0, extractedUntil: 0 }],
      target: T0 + 2 * HOUR_MS,
      cfg: C,
      recipes: pack.planetaryRecipes,
      unitVolume: (key) => pack.items[key].volume,
      industryBonus: 0,
      resourceYieldMultiplier: (from, to) => 1 - loss * invasionDuration(invasion, from, to) / (to - from),
    });
    expect((colony.storage[resource] ?? 0) + program.frac).toBeCloseTo(rate * (2 - 0.75 * loss));
  });

  it('colony catch-up is idempotent', async () => {
    const { db, charId, planets, svc } = await setup();
    const planet = planets[0];
    const res = C.planetResources[planet.type][0];
    const v = await edit(svc, charId, { op: 'establish', planetId: planet.id });
    await build(svc, charId, v.id, 'storage');
    const ex = lastFacility(await build(svc, charId, v.id, 'extractor'));
    const bp = lastFacility(await build(svc, charId, v.id, 'basicPlant'));
    await edit(svc, charId, { op: 'setExtractor', colonyId: v.id, facilityId: ex, resource: res, cell: 3, programDays: 7 });
    const product = Object.values(pack.planetaryRecipes).find((r) => r.tier === 1 && r.inputs[res])!.key;
    await edit(svc, charId, { op: 'setRecipe', colonyId: v.id, facilityId: bp, recipeKey: product });

    const snapshot = async () => ({
      storage: await itemsAt(db, 'colonyStorage', v.id),
      cells: await db.query(`select resource, cell, concentration, settled_at from planet_resource_cell where planet_id = $1 order by resource, cell`, [planet.id]),
      fac: await db.query(`select id, yield_frac, cycle_started_at from colony_facility where colony_id = $1 order by id`, [v.id]),
      ledger: (await db.query(`select count(*)::int as n from item_ledger`))[0],
    });
    // 停机 50 小时（跨两次每日维护）后补算；再补算多次不变
    clock = T0 + 50 * HOUR_MS + 17 * 60_000;
    await svc.settleAll(clock);
    const a = await snapshot();
    await svc.settleAll(clock);
    await svc.list(charId);
    await svc.settleAll(clock + 30 * 60_000);
    expect(await snapshot()).toEqual(a);
    expect(a.storage[product]).toBeGreaterThan(0);
    expect((await cell(db, planet.id, res, 3)).c).toBeCloseTo((await cell(db, planet.id, res, 3)).init - 0.04, 6);

    // 纯函数：一次补算到 T 与分段补算结果相同
    const mk = (): PlanetSimInput => ({
      colonies: [
        {
          settledAt: T0,
          storage: {},
          storageCap: 12_000,
          extractors: [{ id: 1, resource: res, cell: 0, programDays: 3, startedAt: T0 + 30 * 60_000, endsAt: T0 + 3 * DAY_MS, frac: 0 }],
          plants: [{ id: 2, kind: 'basicPlant', recipeKey: product, cycleStartedAt: null }],
        },
      ],
      cells: [{ resource: res, cell: 0, concentration: 0.8, initial: 0.8, settledAt: T0, extractedUntil: 0 }],
      target: T0 + 80 * HOUR_MS,
      cfg: C,
      recipes: pack.planetaryRecipes,
      unitVolume: (k) => pack.items[k].volume,
      industryBonus: 0.05,
    });
    const once = mk();
    settlePlanetSim(once);
    const steps = mk();
    for (const h of [5, 23, 24, 49, 49, 80]) settlePlanetSim({ ...steps, target: T0 + h * HOUR_MS });
    expect(steps.colonies).toEqual(once.colonies);
    expect(steps.cells).toEqual(once.cells);
    expect(once.cells[0].concentration).toBeCloseTo(0.8 - 0.06, 6);
  });
});
