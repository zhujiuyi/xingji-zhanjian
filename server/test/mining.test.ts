import { afterEach, describe, expect, it } from 'vitest';
import { minerYieldM3 } from '@xj/shared/formulas/mining';
import { emptySlots, M0_SKILL_LEVEL, validateFitting } from '@xj/shared/formulas/fitting';
import { dist } from '@xj/shared/math/vec3';
import type { RegionDef, SystemDef } from '@xj/shared/world/starMap';
import type { Db } from '../src/db/db';
import { pilotedShip, shipById, updateShip } from '../src/db/repos/shipRepo';
import type { ItemRow } from '../src/db/rows';
import type { GameServer } from '../src/game';
import { asteroidRef, miningOf } from '../src/mining/index';
import { skillsOf } from '../src/skills/index';
import {
  ASTEROID_RADIUS_MAX,
  ASTEROID_RADIUS_MIN,
  BELT_SPREAD,
  generateBelt,
  ORE_MIX,
  oreBandOf,
  RESERVE_MAX,
  RESERVE_MIN,
  resourceMultiplier,
  systemBelts,
} from '../src/space/asteroids';
import type { AsteroidEntity, ShipEntity } from '../src/space/entity';
import { StarSystem } from '../src/space/starSystem';
import { makePlayer, map, startGame, stopGame, tickN } from './gameHelpers';
import { makeSystem, offset, pack, run } from './helpers';

const ANT = pack.ships.mining_ant;
const MINER = pack.modules.miner_std;

const systems = Object.values(map.systems);
const regionOf = (s: SystemDef): RegionDef => map.regions[s.regionId];

/** 在测试星系里放一颗小行星（离出生点 dx 米）。 */
function addAsteroid(sys: StarSystem, ore: string, remaining: number, dx = 20_000): AsteroidEntity {
  return sys.addAsteroid({
    id: sys.allocId(),
    kind: 'asteroid',
    name: '测试小行星',
    typeKey: ore,
    radius: 500,
    visual: '小行星_圆',
    pos: offset(dx),
    vel: { x: 0, y: 0, z: 0 },
    beltId: 70_000_020,
    idx: 0,
    ore,
    remaining,
  });
}

/** 掘蚁停在小行星外壳 2 km 处，锁定完成后激活全部采矿器。返回激活的时刻。 */
function startMining(sys: StarSystem, a: AsteroidEntity, miners = 2, shipType = 'mining_ant'): ShipEntity {
  const ship = sys.spawnShip({
    shipType,
    modules: Array(miners).fill('miner_std'),
    side: 'player',
    owner: 1,
    isPlayerShip: true,
    pos: { x: a.pos.x - a.radius - 2_000, y: a.pos.y, z: a.pos.z },
  });
  expect(sys.lock(ship.id, a.id)).toBeNull();
  run(sys, 2);
  for (const m of ship.modules) expect(sys.activateModule(ship.id, m.slot, a.id)).toBeNull();
  return ship;
}

/** 推进 n 步，收集产出。 */
function collect(sys: StarSystem, n: number) {
  const out: { units: number; holdFull?: boolean; despawned: number[] }[] = [];
  let units = 0;
  for (let i = 0; i < n; i++) {
    const r = sys.step(1);
    for (const h of r.harvests) {
      units += h.units;
      out.push({ units: h.units, holdFull: h.holdFull, despawned: r.despawned });
    }
  }
  return { units, events: out };
}

describe('mining (sim)', () => {
  it('belt generation is deterministic and follows 1.3 band mix', () => {
    const counts: Record<string, Record<string, number>> = { high: {}, low: {}, nearWild: {}, deepWild: {} };
    const totals: Record<string, number> = { high: 0, low: 0, nearWild: 0, deepWild: 0 };
    for (const s of systems) {
      const region = regionOf(s);
      const band = oreBandOf(region);
      for (const bid of s.beltIds) {
        const belt = map.belts[bid];
        const a = generateBelt(belt, s, region, pack);
        expect(generateBelt(belt, s, region, pack)).toEqual(a);
        expect(a.length).toBeGreaterThanOrEqual(30);
        expect(a.length).toBeLessThanOrEqual(60);
        for (const x of a) {
          expect(dist(x.pos, belt.pos)).toBeLessThanOrEqual(BELT_SPREAD + 1);
          expect(x.radius).toBeGreaterThanOrEqual(ASTEROID_RADIUS_MIN);
          expect(x.radius).toBeLessThanOrEqual(ASTEROID_RADIUS_MAX);
          expect(['小行星_圆', '小行星_尖', '小行星_长']).toContain(x.visual);
          counts[band][x.ore] = (counts[band][x.ore] ?? 0) + 1;
          totals[band]++;
        }
      }
    }
    // 各列只出现该列有的矿石，比例与表一致（±4 个百分点）；虚空结晶只在深荒
    for (const band of Object.keys(ORE_MIX) as (keyof typeof ORE_MIX)[]) {
      const mix = ORE_MIX[band];
      const sum = Object.values(mix).reduce((a, b) => a + b, 0);
      expect(totals[band]).toBeGreaterThan(1000);
      for (const ore of Object.keys(counts[band])) expect(mix[ore]).toBeDefined();
      for (const [ore, w] of Object.entries(mix)) expect(Math.abs((counts[band][ore] ?? 0) / totals[band] - w / sum)).toBeLessThan(0.04);
    }
    expect(ORE_MIX.high).toEqual({ ore_greyrock: 40, ore_ochre: 30, ore_azure: 20, ore_glassbead: 10 });
    expect(counts.nearWild.ore_void).toBeUndefined();
    expect(counts.deepWild.ore_void).toBeGreaterThan(0);
  });

  it('asteroid reserves scale with 5.1 multiplier', () => {
    const find = (pred: (s: SystemDef) => boolean) => systems.find(pred)!;
    const zone = (s: SystemDef) => regionOf(s).zone;
    const cases: [SystemDef, number][] = [
      [find((s) => s.isNewbie), 0.5],
      [find((s) => zone(s) === 'wanxiang'), 0.5],
      [find((s) => s.isCapital), 0.6],
      [find((s) => zone(s) === 'core' && !s.isCapital && !s.isNewbie), 0.6],
      [find((s) => zone(s) === 'fief' && s.security === 0.4), 1.0],
      [find((s) => zone(s) === 'fief' && s.security === 0.3), 1.1],
      [find((s) => zone(s) === 'fief' && s.security === 0.2), 1.2],
      [find((s) => zone(s) === 'nearWild'), 1.4],
      [find((s) => zone(s) === 'deepWild'), 1.8],
    ];
    for (const [s, m] of cases) {
      expect(resourceMultiplier(s, regionOf(s))).toBe(m);
      for (const { seeds } of systemBelts(map, pack, s.id)) {
        for (const x of seeds) {
          expect(x.reserve).toBeGreaterThanOrEqual(Math.round(RESERVE_MIN * m) - 1);
          expect(x.reserve).toBeLessThanOrEqual(Math.round(RESERVE_MAX * m) + 1);
        }
      }
    }
    // 同一条带放进不同安全区：储量按倍率缩放（同一种子）
    const newbie = cases[0][0];
    const deep = cases[8][0];
    const belt = map.belts[newbie.beltIds[0]];
    const a = generateBelt(belt, newbie, regionOf(newbie), pack);
    const b = generateBelt(belt, deep, regionOf(deep), pack);
    expect(b.length).toBe(a.length);
    for (let i = 0; i < a.length; i++) expect(b[i].reserve / a[i].reserve).toBeCloseTo(1.8 / 0.5, 2);
  });

  it('miner yields m3 per cycle with skill and hull bonus', () => {
    expect(minerYieldM3(MINER, ANT, 3)).toBeCloseTo(12 * 1.5 * 1.15 * 1.15, 9); // 23.805
    expect(minerYieldM3(MINER, pack.ships.deep_plow, 3)).toBeCloseTo(12 * 2 * 1.15 * 1.15, 9);
    expect(minerYieldM3(MINER, pack.ships.pack_beast, 3)).toBeCloseTo(12 * 1.15, 9);
    expect(minerYieldM3(pack.modules[Object.keys(pack.modules).find((k) => pack.modules[k].family === 'turret')!], ANT, 3)).toBe(0);

    // 模拟：灰岩 0.5 m³，第一循环 ⌊23.805 / 0.5⌋ = 47 单位，余 0.305 m³ 进入第二循环 → 48 单位
    const sys = makeSystem();
    const a = addAsteroid(sys, 'ore_greyrock', 100_000);
    startMining(sys, a, 1);
    const first = collect(sys, 61);
    expect(first.events.map((e) => e.units)).toEqual([47]);
    const second = collect(sys, 60);
    expect(second.events.map((e) => e.units)).toEqual([48]);
    expect(a.remaining).toBe(100_000 - 95);
  });

  it('applies an invasion yield change to the next mining cycle', () => {
    let multiplier = pack.worldEvent.invaded.resourceMultiplier;
    const { layout } = makeSystem();
    const sys = new StarSystem(layout, pack, undefined, { resourceYieldMultiplier: () => multiplier });
    const asteroid = addAsteroid(sys, 'ore_greyrock', 100_000);
    const ship = startMining(sys, asteroid, 1);
    const normalYield = minerYieldM3(MINER, ANT, 3) / pack.items.ore_greyrock.volume;
    const first = collect(sys, 61).units;
    expect(first).toBe(Math.floor(normalYield * multiplier));
    multiplier = 1;
    const second = collect(sys, 60).units;
    expect(first + second).toBe(Math.floor(normalYield * (pack.worldEvent.invaded.resourceMultiplier + 1)));
    expect(asteroid.remaining).toBe(100_000 - first - second);
    expect(ship.holdUsed.ore).toBe((first + second) * pack.items.ore_greyrock.volume);
  });

  it('mining frigate hourly yield matches 11.1 estimate', () => {
    const sys = makeSystem();
    const a = addAsteroid(sys, 'ore_greyrock', 1_000_000);
    const ship = startMining(sys, a, 2);
    const { units } = collect(sys, 3601);
    const m3 = units * pack.items.ore_greyrock.volume;
    // 2 × 12 × 1.5 × 1.15 × 1.15 × 60 = 2,856.6 m³/小时（每个采矿器最多差 1 单位的余数）
    expect(Math.abs(m3 - 2 * minerYieldM3(MINER, ANT, 3) * 60)).toBeLessThanOrEqual(1);
    expect(Math.round(m3)).toBeGreaterThanOrEqual(2856);
    expect(ship.holdUsed.ore).toBeCloseTo(m3, 6);
    // 高安矿石 15～21 币/m³，NPC 买价 × 0.94，有效时间 80% → 3～5 万/小时（11.1）
    const npcBuy = pack.economy.npc.buyTiers[0];
    expect(npcBuy).toBe(0.94);
    for (const ore of Object.keys(ORE_MIX.high)) {
      const perM3 = pack.items[ore].basePrice / pack.items[ore].volume;
      expect(perM3).toBeGreaterThanOrEqual(15);
      expect(perM3).toBeLessThanOrEqual(21);
      const hourly = m3 * perM3 * npcBuy * 0.8;
      expect(hourly).toBeGreaterThanOrEqual(30_000);
      expect(hourly).toBeLessThanOrEqual(50_000);
    }
  });

  it('mining stops when ore hold full', () => {
    const sys = makeSystem();
    const a = addAsteroid(sys, 'ore_greyrock', 100_000);
    const ship = startMining(sys, a, 1);
    ship.holdUsed.ore = ANT.holds!.ore! - 10; // 只剩 10 m³ = 20 单位
    const r = collect(sys, 61);
    expect(r.events).toEqual([{ units: 20, holdFull: true, despawned: [] }]);
    expect(ship.holdUsed.ore).toBeCloseTo(ANT.holds!.ore!, 9);
    expect(ship.modules[0].active).toBe(false);
    expect(collect(sys, 120).units).toBe(0);
  });

  it('depleted asteroid despawns and stops miners', () => {
    const sys = makeSystem();
    const a = addAsteroid(sys, 'ore_greyrock', 30);
    const ship = startMining(sys, a, 2);
    const other = startMining(sys, a, 1);
    let despawned: number[] = [];
    let units = 0;
    for (let i = 0; i < 61; i++) {
      const r = sys.step(1);
      units += r.harvests.reduce((s, h) => s + h.units, 0);
      despawned = despawned.concat(r.despawned);
    }
    expect(units).toBe(30);
    expect(despawned).toContain(a.id);
    expect(sys.get(a.id)).toBeUndefined();
    for (const s of [ship, other]) {
      expect(s.modules.every((m) => !m.active)).toBe(true);
      expect(s.locks.some((l) => l.targetId === a.id)).toBe(false);
    }
  });

  it('harvestOnly ship rejects weapons in weapon slots', () => {
    const turret = Object.values(pack.modules).find((m) => m.family === 'turret' && m.size === 'S')!;
    const slots = emptySlots(ANT);
    slots.weapon[0] = turret.key;
    const bad = validateFitting(ANT, slots, pack);
    expect(bad.ok).toBe(false);
    expect(bad.errors[0]).toMatchObject({ code: 'INVALID_INPUT', reason: 'harvestOnly', slot: { kind: 'weapon', index: 0 } });
    slots.weapon = ['miner_std', 'miner_std'];
    expect(validateFitting(ANT, slots, pack).ok).toBe(true);
    // 采矿器（U 尺寸）任何舰级都能装
    const spear = pack.ships.spear_std ?? Object.values(pack.ships).find((s) => s.class === 'frigate' && !s.harvestOnly)!;
    const s2 = emptySlots(spear);
    s2.weapon[0] = 'miner_std';
    expect(validateFitting(spear, s2, pack).errors.filter((e) => e.reason === 'size' || e.reason === 'harvestOnly')).toEqual([]);
  });
});

// —— 服务器集成 ——

let g: { game: GameServer; port: number; db: Db } | null = null;
afterEach(async () => {
  if (g) await stopGame(g);
  g = null;
});

const ok = <T>(r: T): Exclude<T, { code: string }> => {
  if (r && typeof r === 'object' && 'code' in (r as object)) throw new Error(`失败：${JSON.stringify(r)}`);
  return r as Exclude<T, { code: string }>;
};

async function hangarItems(game: GameServer, charId: number, stationId: number): Promise<ItemRow[]> {
  return game.db.query<ItemRow>(`select * from item where owner_id = $1 and location_type = 'hangar' and location_id = $2 order by id`, [charId, stationId]);
}

/** 新角色：组装出生送的掘蚁、装两个采矿器、换乘，放到新手星系一颗小行星旁边。 */
async function minerInSpace(game: GameServer, name: string) {
  const { characterId: charId } = await makePlayer(game, name);
  ok(await skillsOf(game).service.gmSetLevels(charId, { mining: M0_SKILL_LEVEL }));
  const c = await game.characterOf(charId);
  const station = c.clone_base_station_id;
  const items = await hangarItems(game, charId, station);
  const antItem = items.find((i) => i.type_key === 'mining_ant')!;
  const minerItem = items.find((i) => i.type_key === 'miner_std')!;
  const { shipId } = ok(await game.assets.assemble(charId, antItem.id));
  ok(await game.fitting.fit(charId, shipId, minerItem.id, { kind: 'weapon', index: 0 }));
  const rest = (await hangarItems(game, charId, station)).find((i) => i.type_key === 'miner_std')!;
  ok(await game.fitting.fit(charId, shipId, rest.id, { kind: 'weapon', index: 1 }));
  ok(await game.fitting.board(charId, shipId));
  const systemId = map.stations[station].systemId;
  const sys = game.universe.activate(systemId);
  const ast = [...sys.entities.values()].find((e): e is AsteroidEntity => e.kind === 'asteroid')!;
  const pos = { x: ast.pos.x - ast.radius - 2_000, y: ast.pos.y, z: ast.pos.z };
  await updateShip(game.db, shipId, { station_id: null, space_state: 'active', system_id: systemId, pos_x: pos.x, pos_y: pos.y, pos_z: pos.z });
  await game.loadModules(shipId);
  const ship = game.placeInSpace((await shipById(game.db, shipId))!, pos);
  await miningOf(game).idle();
  return { charId, shipId, sys, ship, ast, systemId };
}

describe('mining (server)', () => {
  it('new character gets bound mining frigate and two miners', async () => {
    g = await startGame({ tickMs: 0 });
    const { game } = g;
    const { characterId: charId } = await makePlayer(game, '矿工新人');
    const c = await game.characterOf(charId);
    const items = await hangarItems(game, charId, c.clone_base_station_id);
    expect(items.map((i) => [i.type_key, i.quantity, i.packaged, i.bound])).toEqual([
      ['mining_ant', 1, true, true],
      ['miner_std', 2, false, false],
    ]);
    const led = await game.db.query<{ code: string; delta: number }>(
      `select code, delta from item_ledger where item_id = any($1::bigint[]) order by id`,
      [items.map((i) => i.id)],
    );
    expect(led).toEqual([
      { code: 'CREATE', delta: 1 },
      { code: 'CREATE', delta: 2 },
    ]);
    // 组装后舰船保持绑定；打包回去物品仍是绑定的（不能上市场）
    const { shipId } = ok(await game.assets.assemble(charId, items[0].id));
    expect((await shipById(game.db, shipId))!.bound).toBe(true);
    const { itemId } = ok(await game.assets.repackage(charId, shipId));
    const [packed] = await game.db.query<ItemRow>(`select * from item where id = $1`, [itemId]);
    expect(packed).toMatchObject({ type_key: 'mining_ant', packaged: true, bound: true });
  });

  it('mined ore written with MINE ledger each cycle', async () => {
    g = await startGame({ tickMs: 0 });
    const { game, db } = g;
    const { charId, shipId, sys, ship, ast } = await minerInSpace(game, '采矿甲');
    expect(ship.holdUsed).toEqual({ cargo: 0, ore: 0 });
    expect(sys.lock(ship.id, ast.id)).toBeNull();
    await tickN(game, 2);
    for (const m of ship.modules) expect(sys.activateModule(ship.id, m.slot, ast.id)).toBeNull();
    const before = ast.remaining;
    await tickN(game, 61 + 60); // 两个采矿器各两个循环
    await miningOf(game).idle();
    const mined = before - ast.remaining;
    expect(mined).toBe(2 * (47 + 48));
    const hold = await db.query<ItemRow>(`select * from item where location_type = 'oreHold' and location_id = $1`, [shipId]);
    expect(hold).toHaveLength(1);
    expect(hold[0]).toMatchObject({ type_key: ast.ore, owner_id: charId });
    const vol = pack.items[ast.ore].volume;
    expect(hold[0].quantity).toBe(mined);
    expect(ship.holdUsed.ore).toBeCloseTo(mined * vol, 6);
    const led = await db.query<{ delta: number; ref_type: string; ref_id: number; to_loc: string }>(
      `select delta, ref_type, ref_id, to_loc from item_ledger where code = 'MINE' order by id`,
    );
    expect(led).toHaveLength(4); // 每个循环一条
    expect(led.reduce((s, r) => s + Number(r.delta), 0)).toBe(mined);
    for (const r of led) expect(r).toMatchObject({ ref_type: 'asteroid', ref_id: asteroidRef(ast.beltId, ast.idx), to_loc: `oreHold:${shipId}` });
    const [st] = await db.query<{ mined: number }>(`select mined from asteroid_state where belt_id = $1 and idx = $2`, [ast.beltId, ast.idx]);
    expect(Number(st.mined)).toBe(mined);
  });

  it('mines and stores ore in cargo space granted by a fitted expansion rig', async () => {
    g = await startGame({ tickMs: 0 });
    const { game, db } = g;
    const { characterId } = await makePlayer(game, '扩舱矿工');
    const docked = (await pilotedShip(db, characterId))!;
    const station = docked.station_id!;
    const rig = await game.assets.grant(characterId, 'rig_engineering_cargo_expansion_s', 1, station, 'GM');
    const miner = await game.assets.grant(characterId, 'miner_std', 1, station, 'GM');
    ok(await game.fitting.unfit(characterId, docked.id, { kind: 'weapon', index: 0 }));
    ok(await game.fitting.fit(characterId, docked.id, miner, { kind: 'weapon', index: 0 }));
    ok(await game.fitting.fit(characterId, docked.id, rig, { kind: 'rig', index: 0 }));

    const cargo = { kind: 'cargo' as const, shipId: docked.id };
    const originalCapacity = pack.ships[docked.type_key].attributes.cargo;
    const fuel = await game.assets.grant(characterId, 'fuel_rod', originalCapacity + 5, station, 'GM');
    ok(await game.assets.move(characterId, fuel, null, cargo));
    expect(ok(await game.assets.list(characterId, cargo)).capacity).toBeCloseTo(originalCapacity * 1.17);

    const sys = game.universe.activate(docked.system_id);
    const asteroid = [...sys.entities.values()].find((entity): entity is AsteroidEntity => entity.kind === 'asteroid')!;
    const pos = { x: asteroid.pos.x - asteroid.radius - 2_000, y: asteroid.pos.y, z: asteroid.pos.z };
    await updateShip(db, docked.id, { station_id: null, space_state: 'active', pos_x: pos.x, pos_y: pos.y, pos_z: pos.z });
    await game.loadModules(docked.id);
    const live = game.placeInSpace((await shipById(db, docked.id))!, pos);
    await miningOf(game).idle();
    expect(sys.lock(live.id, asteroid.id)).toBeNull();
    await tickN(game, 3);
    expect(sys.activateModule(live.id, live.modules.find((module) => module.type.family === 'miner')!.slot, asteroid.id)).toBeNull();
    await tickN(game, 61);
    await miningOf(game).idle();

    const view = ok(await game.assets.list(characterId, cargo));
    expect(view.items.find((item) => item.typeKey === asteroid.ore)?.quantity).toBeGreaterThan(0);
    expect(view.used).toBeGreaterThan(originalCapacity + 5);
    expect(view.used).toBeCloseTo(live.holdUsed.cargo);
  });

  it('credits training from the accumulated volume actually put into the hold', async () => {
    g = await startGame({ tickMs: 0 });
    const { game, db } = g;
    const { charId, shipId, sys, ast } = await minerInSpace(game, '采矿学员');
    const volume = pack.items[ast.ore].volume;
    const units = Math.ceil(600 / volume);
    const mine = () => miningOf(game).persist({ systemId: sys.layout.systemId, events: [{
      shipId, charId, slot: 0, asteroidId: ast.id, beltId: ast.beltId, idx: ast.idx, typeKey: ast.ore, units,
    }] });
    await mine();
    await mine();

    const [ore] = await db.query<{ quantity: number }>(`select quantity from item where location_type='oreHold' and location_id=$1`, [shipId]);
    expect(ore.quantity).toBe(units * 2);
    expect(await db.query(`select delta from training_ledger where character_id=$1 and source='mining'`, [charId])).toEqual([{ delta: 50 }]);
    expect(await db.query(`select remainder from training_activity_progress where character_id=$1 and source='mining'`, [charId]))
      .toEqual([{ remainder: Math.round((units * 2 * volume - 1_000) * 1_000_000) }]);
  });

  it('depletion survives restart and resets at daily maintenance', async () => {
    g = await startGame({ tickMs: 0 });
    const { game, db } = g;
    const { sys, ship, ast, systemId } = await minerInSpace(game, '采矿乙');
    sys.lock(ship.id, ast.id);
    await tickN(game, 2);
    for (const m of ship.modules) sys.activateModule(ship.id, m.slot, ast.id);
    await tickN(game, 61);
    await miningOf(game).idle();
    const reserves = new Map(systemBelts(map, pack, systemId).flatMap(({ belt, seeds }) => seeds.map((s) => [`${belt.id}:${s.idx}`, s.reserve] as const)));
    const reserve = reserves.get(`${ast.beltId}:${ast.idx}`)!;
    const mined = reserve - ast.remaining;
    expect(mined).toBe(2 * 47);
    // 另一颗直接记成已采空：重启后不出现
    const other = [...sys.entities.values()].find((e): e is AsteroidEntity => e.kind === 'asteroid' && e.id !== ast.id)!;
    await db.query(`insert into asteroid_state (belt_id, idx, mined) values ($1, $2, $3)`, [other.beltId, other.idx, reserves.get(`${other.beltId}:${other.idx}`)]);

    // 重启（同一个库）
    await game.shutdown();
    g = await startGame({ tickMs: 0, db });
    const game2 = g.game;
    const sys2 = game2.universe.activate(systemId);
    const find = (beltId: number, idx: number) => [...sys2.entities.values()].find((e): e is AsteroidEntity => e.kind === 'asteroid' && e.beltId === beltId && e.idx === idx);
    expect(find(ast.beltId, ast.idx)!.remaining).toBe(reserve - mined);
    expect(find(other.beltId, other.idx)).toBeUndefined();

    // 每日维护：全部恢复满储量，补回被采空的
    await game2.events.emit('daily', { day: 1 });
    await miningOf(game2).idle();
    expect(find(ast.beltId, ast.idx)!.remaining).toBe(reserve);
    expect(find(other.beltId, other.idx)!.remaining).toBe(reserves.get(`${other.beltId}:${other.idx}`));
    const [n] = await db.query<{ n: number }>(`select count(*)::int as n from asteroid_state`);
    expect(n.n).toBe(0);
  });
});
