import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildSquad, resolveRound, type BForce, type BSide, type BState } from '@xj/shared/formulas/battle';
import { buildPlanetSquad, defenseMaxOf, freshDefense, guardClassOf, planetDefenseFire, readPlanetSquad, settleDefense } from '@xj/shared/formulas/siege';
import type { PolityKey } from '@xj/shared/nation/types';
import type { Fail } from '@xj/shared/protocol/errors';
import type { CaptureProgressView } from '@xj/shared/siege/types';
import type { PlanetDef } from '@xj/shared/world/starMap';
import { battlesOf } from '../src/battle/index';
import { openDb, type Db } from '../src/db/db';
import { createItem } from '../src/db/repos/itemRepo';
import { GameServer } from '../src/game';
import { insertFleet, insertSquadron } from '../src/military/fleetRepo';
import { siegeOf } from '../src/siege/index';
import { strategicOf } from '../src/strategic/index';
import { controlOf } from '../src/territory/control';
import { territoryOf } from '../src/territory/index';
import { warOf } from '../src/war/index';
import { makePlayer, map } from './gameHelpers';
import { pack, seededRng } from './helpers';
import { baronCorp } from './territoryHelpers';

let clock = Date.UTC(2026, 11, 20, 12, 0, 0);
let db: Db;
let game: GameServer;
const newGame = () => new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(17), log: () => {}, now: () => clock });

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = newGame();
  await game.start();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const S = () => siegeOf(game);
const C = () => controlOf(game);
const cfg = pack.siege;
const isFail = (r: unknown): r is Fail => !!r && typeof r === 'object' && 'code' in (r as object) && typeof (r as Fail).code === 'string';
const ok = <T>(r: T | Fail): T => {
  if (isFail(r)) throw new Error(JSON.stringify(r));
  return r as T;
};
const zoneOf = (p: PlanetDef) => map.regions[map.systems[p.systemId].regionId].zone;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(pred: () => boolean | Promise<boolean>, n = 200): Promise<void> {
  for (let i = 0; i < n && !(await pred()); i++) await sleep(5);
  expect(await pred()).toBe(true);
}

/** 封地区、非首府、防御潜力 ≥ 2 的星球（每个测试一颗） */
const fiefPlanets = Object.values(map.planets).filter(
  (p) => zoneOf(p) === 'fief' && map.systems[p.systemId].capitalPlanetId !== p.id && p.potentials.def >= 2 && p.defenseBase < 100,
);
let used = 0;
let seq = 0;

/** 角色效忠某势力键（缓存一并清掉） */
async function setPolity(charId: number, key: PolityKey): Promise<void> {
  await db.query(`update character set loyalty = $2, loyalty_changed_at = $3 where id = $1`, [charId, key, clock]);
  S().forgetPolity(charId);
}

async function setController(planetId: number, key: PolityKey | null): Promise<void> {
  const u = await db.tx((q) => C().setPlanetController(q, planetId, key, 'gm', clock));
  C().publish(u);
}

async function setDefLevel(planetId: number, level: number): Promise<void> {
  await db.tx((q) => territoryOf(game).planetDev!.setLevel(q, planetId, 'def', level));
  await S().refreshLevel(planetId);
}

/** 攻方角色：效忠 attacker，座舰（运输舰）停在星球表面外 10 km，货舱放一个占领装置 */
async function attackerAt(planet: PlanetDef, attacker: PolityKey = 'pf:901') {
  const p = await makePlayer(game, `攻方${++seq}`);
  await setPolity(p.characterId, attacker);
  const [ship] = await db.query<{ id: number }>(`select id from ship where pilot_character_id = $1`, [p.characterId]);
  const pos = { x: planet.pos.x + planet.radius + 10_000, y: planet.pos.y, z: planet.pos.z };
  await db.query(`update ship set type_key = 'tieduo', station_id = null, system_id = $2, space_state = 'active', pos_x = $3, pos_y = $4, pos_z = $5 where id = $1`, [
    ship.id,
    planet.systemId,
    pos.x,
    pos.y,
    pos.z,
  ]);
  const device = async () => Number((await db.tx((q) => createItem(q, { typeKey: cfg.device.item, quantity: 1, ownerId: p.characterId, locationType: 'cargo', locationId: Number(ship.id) }, 'GM'))).id);
  return { charId: p.characterId, shipId: Number(ship.id), pos, device };
}

/** 一颗玩家势力 pf:900 控制、防御开发 level 级的封地区星球 */
async function defendedPlanet(level: number): Promise<PlanetDef> {
  const planet = fiefPlanets[used++ * 3];
  await setController(planet.id, 'pf:900');
  await setDefLevel(planet.id, level);
  return planet;
}

const deploy = async (charId: number, planetId: number, itemId: number) => S().deploy(charId, { planetId, itemId });

/** 两个玩家势力立即交战（任务 9 的带地叛乱开战：无准备期） */
async function war(a: `pf:${number}`, b: PolityKey): Promise<void> {
  const r = await db.tx((q) => warOf(game).startRebellionWar(q, a, b, clock));
  r.publish();
}
/** 推进时钟并结算一次攻占（每次 10 s） */
async function step(n = 1, ms = 10_000): Promise<void> {
  for (let i = 0; i < n; i++) {
    clock += ms;
    await S().tick(clock);
  }
}
const capOf = (planetId: number) => S().captures.get(planetId);
const hit = (n: number) => ({ kin: n / 2, therm: n / 2, exp: 0, cor: 0 });

describe('星球攻占（M6 任务 7）', () => {
  it('shield blocks device until down', async () => {
    const planet = await defendedPlanet(3);
    const a = await attackerAt(planet);
    const item = await a.device();
    // 没有交战：不能攻打玩家势力的星球（任务 9 的 canAttackPlanet）
    expect(await deploy(a.charId, planet.id, item)).toMatchObject({ code: 'ILLEGAL_TARGET', params: { reason: 'notAtWar' } });
    await war('pf:901', 'pf:900');
    // 护盾在线：不能部署
    expect(await deploy(a.charId, planet.id, item)).toMatchObject({ code: 'ILLEGAL_TARGET', params: { reason: 'shieldUp' } });
    // 实时：发生器和炮台实体
    const sys = game.universe.activate(planet.systemId);
    const gen = sys.siege.generator(sys, planet.id)!;
    expect(gen).toBeTruthy();
    const turrets = sys.siege.of(sys, planet.id, 'turret');
    expect(turrets.length).toBe(Math.floor(pack.defenseDev.rows[3].heavyTurrets * (planet.defenseBase / 100)) + Math.floor(pack.defenseDev.rows[3].aaTurrets * (planet.defenseBase / 100)));
    expect(gen.hp.shield).toBe(Math.round(Math.round(pack.defenseDev.rows[3].shieldEhp * (planet.defenseBase / 100)) * (1 - cfg.shield.resist)));
    const ship = sys.spawnShip({ fitting: 'fit_spear_std', side: 'player', owner: a.charId, isPlayerShip: true, pos: a.pos });
    // 护盾在线时打炮台：炮台不掉血，伤害打到护盾上
    const t0 = turrets[0];
    const before = { ...t0.hp };
    sys.structures.damage(sys, ship, ship.id, t0, hit(100_000), new Set());
    expect(t0.hp).toEqual(before);
    expect(gen.hp.shield).toBeLessThan(gen.hpMax.shield);
    expect(S().defenseOf(planet.id)!.state.shield).toBeCloseTo(gen.hp.shield, 0);
    // 打穿护盾和发生器：护盾消失，可以部署
    sys.structures.damage(sys, ship, ship.id, gen, hit(1e9), new Set());
    expect(sys.siege.generator(sys, planet.id)).toBeUndefined();
    expect(S().shieldUpNow(planet.id)).toBe(false);
    const d = S().defenseOf(planet.id)!.state;
    expect(d.genDestroyedAt).toBe(clock);
    expect(d.rebuildAt).toBe(clock + cfg.shield.rebuildS * 1000);
    // 护盾没了以后炮台可以被打
    sys.structures.damage(sys, ship, ship.id, t0, hit(10_000), new Set());
    expect(t0.hp.shield).toBeLessThan(before.shield);
    const v = ok(await deploy(a.charId, planet.id, item)) as CaptureProgressView;
    expect(v.attacker).toBe('pf:901');
    expect(v.deviceHp).toEqual(cfg.device.hp);
    expect(sys.siege.of(sys, planet.id, 'device')).toHaveLength(1);
    const led = await db.query<{ delta: number }>(`select delta from item_ledger where item_id = $1 and code = 'SIEGE'`, [item]);
    expect(led.map((l) => Number(l.delta))).toEqual([-1]);
    // 同一星球不能再放第二个装置
    expect(await deploy(a.charId, planet.id, await a.device())).toMatchObject({ code: 'ILLEGAL_TARGET', params: { reason: 'alreadyCapturing' } });
    // 24 h 不受伤后发生器重建、护盾满
    clock += cfg.shield.rebuildS * 1000 + 1;
    await S().tick(clock);
    expect(S().shieldUpNow(planet.id)).toBe(true);
    expect(sys.siege.generator(sys, planet.id)!.hp.shield).toBe(gen.hpMax.shield);
    sys.removeEntity(ship.id);
  });

  it('capture progress per 9.5', async () => {
    const planet = await defendedPlanet(1);
    expect(S().defenseOf(planet.id)!.state.turrets).toHaveLength(0);
    expect(await S().shieldDown(planet.id)).toBe(true);
    const a = await attackerAt(planet);
    const dur = pack.defenseDev.rows[1].captureTimeS;
    expect(S().durationOf(planet.id)).toBe(dur);
    // 核心区 +1 h（不乘星球系数）
    const core = Object.values(map.planets).find((p) => zoneOf(p) === 'core' && !map.systems[p.systemId].isCapital && !map.systems[p.systemId].isNewbie)!;
    expect(S().durationOf(core.id)).toBe(pack.defenseDev.rows[S().defenseOf(core.id) ? (await db.query<{ dev_def: number }>(`select dev_def from planet_state where planet_id = $1`, [core.id]))[0].dev_def : 0].captureTimeS + pack.defenseDev.captureExtraS.core);

    ok(await deploy(a.charId, planet.id, await a.device()));
    // 部署读条 120 s：不推进
    await step(12);
    expect(capOf(planet.id)!.progress).toBe(0);
    // 读条完成后每 10 s 推进 10 / 时长（双方都没有战力：攻方 0 ≥ 守方 0）
    await step(6);
    expect(capOf(planet.id)!.progress).toBeCloseTo(60 / dur, 9);
    expect(capOf(planet.id)!.state).toBe('advancing');
    // 守方舰船进入 50 km：攻方战力不足，暂停
    const sys = game.universe.activate(planet.systemId);
    const dp = await makePlayer(game, `守方${++seq}`);
    await setPolity(dp.characterId, 'pf:900');
    const def = sys.spawnShip({ fitting: 'fit_spear_std', side: 'player', owner: dp.characterId, isPlayerShip: true, pos: { ...a.pos, z: a.pos.z + 5_000 } });
    await step(3);
    expect(capOf(planet.id)!.state).toBe('paused');
    expect(capOf(planet.id)!.progress).toBeCloseTo(60 / dur, 9);
    // 攻方来两艘同型舰：攻方 ≥ 守方，继续推进
    const att = [0, 1].map((k) => sys.spawnShip({ fitting: 'fit_spear_std', side: 'player', owner: a.charId, isPlayerShip: true, pos: { ...a.pos, x: a.pos.x + 1_000 * (k + 1) } }));
    await step(3);
    expect(capOf(planet.id)!.state).toBe('advancing');
    expect(capOf(planet.id)!.progress).toBeCloseTo(90 / dur, 9);
    // 查询（520）
    const r = ok(await S().query({ planetId: planet.id }));
    expect(r.planets[0].capture).toMatchObject({ attacker: 'pf:901', state: 'advancing', durationS: dur });
    expect(r.planets[0].capture!.power!.attacker).toBeGreaterThanOrEqual(r.planets[0].capture!.power!.defender);
    for (const s of [def, ...att]) sys.removeEntity(s.id);
  });

  it('device destroyed keeps progress with decay', async () => {
    const planet = await defendedPlanet(1);
    await S().shieldDown(planet.id);
    const a = await attackerAt(planet);
    const sys = game.universe.activate(planet.systemId);
    ok(await deploy(a.charId, planet.id, await a.device()));
    await step(13);
    await S().setProgress(planet.id, 0.3);
    // 守方打掉装置（实时）
    const dp = await makePlayer(game, `守方${++seq}`);
    await setPolity(dp.characterId, 'pf:900');
    const def = sys.spawnShip({ fitting: 'fit_spear_std', side: 'player', owner: dp.characterId, isPlayerShip: true, pos: a.pos });
    const dev = sys.siege.of(sys, planet.id, 'device')[0];
    sys.structures.damage(sys, def, def.id, dev, hit(1e9), new Set());
    await until(() => capOf(planet.id)?.state === 'decaying');
    expect(capOf(planet.id)!.progress).toBeCloseTo(0.3, 9);
    expect(capOf(planet.id)!.device_hp).toBeNull();
    // 每小时衰减 10%（总进度的 10 个百分点）
    await step(6, 600_000);
    expect(capOf(planet.id)!.progress).toBeCloseTo(0.2, 6);
    // 再放一个装置：从衰减后的进度接着推进
    sys.removeEntity(def.id);
    ok(await deploy(a.charId, planet.id, await a.device()));
    expect(capOf(planet.id)!.progress).toBeCloseTo(0.2, 6);
    await step(13);
    expect(capOf(planet.id)!.progress).toBeGreaterThan(0.2);
    // 衰减到 0：进度清除
    const sys2 = sys;
    sys2.structures.damage(sys2, null, 0, sys2.siege.of(sys2, planet.id, 'device')[0], hit(1e9), new Set());
    await until(() => capOf(planet.id)?.state === 'decaying');
    await step(30, 600_000);
    expect(capOf(planet.id)).toBeUndefined();
  });

  it('capture completes once across restart', async () => {
    const planet = await defendedPlanet(2);
    for (const dir of ['pop', 'ind', 'res'] as const) {
      const cap = planet.potentials[dir] * 2;
      if (cap >= 2) await db.tx((q) => territoryOf(game).planetDev!.setLevel(q, planet.id, dir, 2));
    }
    const lv0 = (await db.query<Record<string, number>>(`select dev_pop, dev_ind, dev_res, dev_def from planet_state where planet_id = $1`, [planet.id]))[0];
    await db.query(`insert into planet_garrison (planet_id, faction_key, strength, power, updated_at) values ($1, 'xuanqiong', 100, 500, $2) on conflict do nothing`, [planet.id, clock]);
    await S().shieldDown(planet.id);
    // 炮台也打掉，免得守方战力挡住推进
    const d = S().defenseOf(planet.id)!.state;
    await S().setDefense(planet.id, { ...d, turrets: d.turrets.map((t) => ({ ...t, destroyed: true, hp: { shield: 0, armor: 0, structure: 0 }, rebuildAt: clock + 1e12 })) });
    const a = await attackerAt(planet);
    ok(await deploy(a.charId, planet.id, await a.device()));
    await step(13);
    await S().setProgress(planet.id, 0.9999);
    const fief0 = (await db.query<{ id: number; faction_key: string }>(`select id, faction_key from fief where kind = 'planet' and target_id = $1`, [planet.id]))[0];

    // 停机 2 小时后开服：攻占进度顺延（不补算停机期间）
    await db.query(`update server_state set value = $1 where key = 'last_alive_at'`, [clock]);
    await game.shutdown();
    clock += 7_200_000;
    game = newGame();
    const changed: unknown[] = [];
    game.events.on('controlChanged', (e) => void changed.push(e));
    await game.start();
    expect(capOf(planet.id)!.last_tick_at).toBe(clock);
    expect(capOf(planet.id)!.progress).toBeCloseTo(0.9999, 9);
    await step(1);
    expect(C().planetController(planet.id)).toBe('pf:901');
    expect(changed.filter((e) => (e as { level: string }).level === 'planet')).toHaveLength(1);
    const lv1 = (await db.query<Record<string, number>>(`select dev_pop, dev_ind, dev_res, dev_def from planet_state where planet_id = $1`, [planet.id]))[0];
    for (const k of ['dev_pop', 'dev_ind', 'dev_res', 'dev_def']) expect(Number(lv1[k])).toBe(Math.max(0, Number(lv0[k]) - cfg.captureDevLoss));
    expect((await db.query(`select 1 from planet_garrison where planet_id = $1`, [planet.id])).length).toBe(0);
    expect(fief0).toBeTruthy();
    {
      const f1 = (await db.query<{ faction_key: string; holder_type: string | null }>(`select faction_key, holder_type from fief where id = $1`, [fief0.id]))[0];
      expect(f1).toMatchObject({ faction_key: 'pf:901', holder_type: null });
    }
    const row = (await db.query<{ state: string }>(`select state from capture_progress where planet_id = $1`, [planet.id]))[0];
    expect(row.state).toBe('completed');

    // 再重启、再结算、再调完成：不重复执行
    await game.shutdown();
    clock += 60_000;
    game = newGame();
    const again: unknown[] = [];
    game.events.on('controlChanged', (e) => void again.push(e));
    await game.start();
    await step(3);
    expect(await S().complete(planet.id)).toBeNull();
    expect(again).toHaveLength(0);
    const lv2 = (await db.query<Record<string, number>>(`select dev_pop, dev_ind, dev_res, dev_def from planet_state where planet_id = $1`, [planet.id]))[0];
    expect(lv2).toEqual(lv1);
  });

  it('capital capture transfers system', async () => {
    await war('pf:902', 'pf:900');
    const sysDef = Object.values(map.systems).find((s) => map.regions[s.regionId].zone === 'fief' && !s.isRegionCapital && !s.isCapital && s.planetIds.length > 1)!;
    const capital = map.planets[sysDef.capitalPlanetId];
    await setController(capital.id, 'pf:900');
    expect(C().systemController(sysDef.id)).toBe('pf:900');
    await setDefLevel(capital.id, 1);
    await S().shieldDown(capital.id);
    const d = S().defenseOf(capital.id)!.state;
    await S().setDefense(capital.id, { ...d, turrets: d.turrets.map((t) => ({ ...t, destroyed: true, hp: { shield: 0, armor: 0, structure: 0 }, rebuildAt: clock + 1e12 })) });
    const a = await attackerAt(capital, 'pf:902');
    ok(await deploy(a.charId, capital.id, await a.device()));
    await step(13);
    await S().setProgress(capital.id, 0.9999);
    await step(1);
    expect(C().planetController(capital.id)).toBe('pf:902');
    expect(C().systemController(sysDef.id)).toBe('pf:902');
    const sf = (await db.query<{ faction_key: string; holder_type: string | null }>(`select faction_key, holder_type from fief where kind = 'system' and target_id = $1`, [sysDef.id]))[0];
    expect(sf).toMatchObject({ faction_key: 'pf:902', holder_type: null });
  });

  it('unowned planet guards then outpost', async () => {
    const planet = map.planets[map.systems[30000047].planetIds[0]];
    expect(C().planetController(planet.id)).toBeNull();
    expect(S().guardsPresentAt(planet.id)).toBe(true);
    const a = await attackerAt(planet, 'pf:903');
    const sys = game.universe.activate(planet.systemId);
    const sitesBefore = sys.sites.list().length;
    // 守卫在场：不能建前哨，并惊动守卫（实时刷出）
    expect(await deploy(a.charId, planet.id, await a.device())).toMatchObject({ code: 'ILLEGAL_TARGET', params: { reason: 'guardsPresent' } });
    expect(sys.sites.list().length).toBe(sitesBefore + 1);
    // 战略层舰队围攻：和原住守卫走数值结算
    const fleet = await db.tx(async (q) => {
      const f = await insertFleet(q, { ownerId: a.charId, name: '远征', systemId: planet.systemId, stationId: null, at: clock, rentPaidUntil: clock + 30 * 86_400_000 });
      await insertSquadron(q, { fleetId: f.id, typeKey: 'xuanjia', count: 12, at: clock });
      return f;
    });
    expect(ok(await strategicOf(game).setOrders(a.charId, { fleetIds: [fleet.id], order: { kind: 'siege', planetId: planet.id } }))).toBeNull();
    await S().tick(clock);
    const b = battlesOf(game).battleIn(planet.systemId);
    expect(b).toBeTruthy();
    expect(b!.saved.state.sides[1].label).toBe('原住守卫');
    for (let i = 0; i < 400 && battlesOf(game).battleIn(planet.systemId); i++) {
      clock += 10_000;
      await battlesOf(game).tick();
    }
    expect(battlesOf(game).battleIn(planet.systemId)).toBeUndefined();
    await until(() => !S().guardsPresentAt(planet.id));
    expect(S().guardView(planet.id)).toMatchObject({ present: false, clearedAt: expect.any(Number) });
    expect(S().guardWindowOpen(planet.id)).toBe(true);
    // 清除后部署占领装置（建立前哨）：按 0 级 1 h
    ok(await deploy(a.charId, planet.id, await a.device()));
    expect(capOf(planet.id)!.duration_s).toBe(pack.defenseDev.rows[0].captureTimeS);
    await step(13);
    expect(capOf(planet.id)!.progress).toBeCloseTo(10 / 3600, 9);
    await S().setProgress(planet.id, 0.9999);
    await step(1);
    expect(C().planetController(planet.id)).toBe('pf:903');
    // 攻下以后围攻指令移走
    await step(1);
    const [f] = await db.query<{ orders: unknown }>(`select orders from fleet where id = $1`, [fleet.id]);
    const orders = typeof f.orders === 'string' ? JSON.parse(f.orders) : f.orders;
    expect((orders as { kind: string }[]).some((o) => o.kind === 'siege')).toBe(false);
    // 7 天窗口：另一颗没占下来的星球守卫刷回
    const other = map.planets[map.systems[30000047].planetIds[1]];
    await S().clearGuards(other.id, clock);
    expect(S().guardsPresentAt(other.id, clock + 6 * 86_400_000)).toBe(false);
    expect(S().guardsPresentAt(other.id, clock + 7 * 86_400_000)).toBe(true);
  });

  it('expansion fief for loyalist corp', async () => {
    const sysId = 30000111;
    const station = 60000108;
    const planet = map.planets[map.systems[sysId].planetIds[0]];
    const corp = await baronCorp(game, { faction: 'xuanqiong' });
    S().forgetPolity(corp.leader);
    await S().refreshCorps();
    // 舰队停在目标星系的空间站，机库里有占领装置：下围攻令时作为随军装置带走
    await db.tx((q) => createItem(q, { typeKey: cfg.device.item, quantity: 1, ownerId: corp.leader, locationType: 'hangar', locationId: station }, 'GM'));
    const fleet = await db.tx(async (q) => {
      const f = await insertFleet(q, { ownerId: corp.leader, name: '开疆', systemId: sysId, stationId: station, at: clock, rentPaidUntil: clock + 30 * 86_400_000 });
      await insertSquadron(q, { fleetId: f.id, typeKey: 'xuanjia', count: 5, at: clock });
      return f;
    });
    expect(ok(await strategicOf(game).setOrders(corp.leader, { fleetIds: [fleet.id], order: { kind: 'siege', planetId: planet.id } }))).toBeNull();
    const [f0] = await db.query<{ orders: unknown; status: string }>(`select orders, status from fleet where id = $1`, [fleet.id]);
    const o0 = (typeof f0.orders === 'string' ? JSON.parse(f0.orders) : f0.orders) as { kind: string; device?: boolean }[];
    expect(o0[0]).toMatchObject({ kind: 'siege', planetId: planet.id, device: true });
    expect(f0.status).toBe('garrison');
    expect((await db.query(`select 1 from item where type_key = $1 and owner_id = $2`, [cfg.device.item, corp.leader])).length).toBe(0);
    // 守卫已清除：下一轮自动部署随军装置，攻方 = 效忠的 NPC 势力，记开疆的军团
    await S().clearGuards(planet.id, clock);
    await S().tick(clock);
    const cap = capOf(planet.id)!;
    expect(cap).toMatchObject({ attacker: 'xuanqiong', corp_id: corp.corpId });
    await step(13);
    expect(capOf(planet.id)!.state).toBe('advancing');
    expect(capOf(planet.id)!.participants[corp.leader]).toBeGreaterThan(0);
    await S().setProgress(planet.id, 0.9999);
    await step(1);
    expect(C().planetController(planet.id)).toBe('xuanqiong');
    const [fief] = await db.query<{ faction_key: string; holder_type: string; holder_id: number }>(`select faction_key, holder_type, holder_id from fief where kind = 'planet' and target_id = $1`, [planet.id]);
    expect(fief).toMatchObject({ faction_key: 'xuanqiong', holder_type: 'corp' });
    expect(Number(fief.holder_id)).toBe(corp.corpId);
    const reward = pack.war.contribution.expansion[guardClassOf(planet)];
    const led = await db.query<{ delta_available: number }>(`select delta_available from contribution_ledger where source = 'capture' and ref_id = $1`, [planet.id]);
    expect(led.reduce((n, l) => n + Number(l.delta_available), 0)).toBe(reward);
  });

  it('counts a same-system fleet toward capture after it leaves the station for garrison', async () => {
    const planet = Object.values(map.planets).find((entry) => entry.name === '霆关·三')!;
    const station = map.systems[planet.systemId].stationIds[0];
    const attacker = 'pf:905';
    const { charId } = await attackerAt(planet, attacker);
    const fleet = await db.tx(async (q) => {
      const f = await insertFleet(q, { ownerId: charId, name: '驻守部队', systemId: planet.systemId, stationId: station,
        at: clock, rentPaidUntil: clock + 86_400_000 });
      await insertSquadron(q, { fleetId: f.id, typeKey: 'xuanjia', count: 2, at: clock });
      return f;
    });
    const power = () => S().powers(planet.id, attacker, C().planetController(planet.id));
    expect((await power()).attacker).toBe(0);

    expect(ok(await strategicOf(game).setOrders(charId, {
      fleetIds: [fleet.id], order: { kind: 'garrison', systemId: planet.systemId },
    }))).toBeNull();
    expect((await power()).attacker).toBeGreaterThan(0);
  });

  it('30 battleships drop level 6 shield in 20 to 30 min', () => {
    // 10.3：防御开发 6 级、星球系数 1；30 艘战列舰（各型标准装配轮流编入），死战不退；含炮台还击和护盾回充
    const max = defenseMaxOf(pack.defenseDev.rows[6], cfg);
    expect(max.turrets.filter((t) => t === 'heavy')).toHaveLength(6);
    const types = Object.values(pack.ships)
      .filter((s) => s.class === 'battleship')
      .map((s) => s.key)
      .sort();
    const counts = new Map<string, number>();
    for (let i = 0; i < 30; i++) counts.set(types[i % types.length], (counts.get(types[i % types.length]) ?? 0) + 1);
    const force = (fleetId: number | null, ownerId: number | null): BForce => ({ fleetId, ownerId, commanderId: null, damageK: 1, hpK: 1, resist: 0, retreatAt: 1, priority: 'large', startPower: 1, withdrawing: null, gone: false });
    const a: BSide = { label: '进攻方', forces: [force(1, 1)], squads: [...counts].map(([k, n], i) => buildSquad(pack, { id: i + 1, fleetId: 1, ownerId: 1, typeKey: k, count: n })!), waves: [] };
    const b: BSide = { label: '守方', forces: [force(null, null)], squads: [], waves: [] };
    const st: BState = { round: 0, sides: [a, b], events: [], kills: [], replay: [], damageByOwner: {}, ended: null };
    const rand = seededRng(5);
    let now = 0;
    let state = freshDefense(max, cfg, now);
    let downAt: number | null = null;
    for (let r = 0; r < 360 && downAt == null && !st.ended; r++) {
      state = settleDefense(state, max, cfg, now);
      const sq = buildPlanetSquad(1, state, max, cfg)!;
      b.squads = [sq];
      planetDefenseFire(st, 1, sq, cfg);
      resolveRound(st, rand);
      now += 10_000;
      state = readPlanetSquad(sq, cfg, now);
      if (state.shield <= 0.5) downAt = now;
    }
    expect(downAt).not.toBeNull();
    const min = downAt! / 60_000;
    expect(min).toBeGreaterThanOrEqual(20);
    expect(min).toBeLessThanOrEqual(30);
    // 炮台还击确实造成了损失
    expect(st.kills.filter((k) => k.side === 0).length).toBeGreaterThan(0);
  });
});
