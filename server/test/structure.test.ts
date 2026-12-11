import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { burnFuel, structureEntityIdOf } from '@xj/shared/formulas/structure';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import type { StructureResult, StructureView } from '@xj/shared/structure/types';
import type { WreckView } from '@xj/shared/wreck/types';
import type { PlanetDef } from '@xj/shared/world/starMap';
import { auditOf } from '../src/audit/index';
import { insertCorp, insertMember } from '../src/corp/corpRepo';
import { openDb, type Db } from '../src/db/db';
import { createItem } from '../src/db/repos/itemRepo';
import { GameServer } from '../src/game';
import { skillsOf } from '../src/skills/index';
import { isStructure, type StructureEntity } from '../src/space/entity';
import type { StarSystem } from '../src/space/starSystem';
import { structuresOf } from '../src/structure/index';
import type { WreckRow } from '../src/wreck/repo';
import { makePlayer, map, TestClient } from './gameHelpers';
import { pack, seededRng, spawnNpc } from './helpers';

let clock = Date.UTC(2026, 11, 21, 12, 0, 0);
let game: GameServer;
let db: Db;
let port: number;
beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(11), log: () => {}, now: () => clock });
  port = await game.start();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const S = () => structuresOf(game);
const K = pack.structure;
const ok = <T>(r: T | Fail): T => {
  if (r && typeof r === 'object' && 'code' in (r as object) && typeof (r as Fail).code === 'string') throw new Error(JSON.stringify(r));
  return r as T;
};
const isFail = (r: unknown): r is Fail => !!r && typeof r === 'object' && 'code' in (r as object) && typeof (r as Fail).code === 'string';

/** 非高安、有卫星的星球（按顺序给每个测试一颗，互不影响） */
const planets: PlanetDef[] = Object.values(map.planets).filter((p) => map.systems[p.systemId].band !== 'high' && p.moons.length > 0);
let planetSeq = 0;
let seq = 0;

interface Ctx {
  charId: number;
  username: string;
  password: string;
  corpId: number;
  shipId: number;
  planet: PlanetDef;
}

/** 军团长 + 军团 + 本军团持有的星球封地 + 停在星球旁边的运输舰（货舱 40,000 m³） */
async function setup(): Promise<Ctx> {
  const planet = planets[planetSeq++ * 7];
  const p = await makePlayer(game, `建筑师${++seq}`);
  const corp = await db.tx(async (q) => {
    const c = await insertCorp(q, { name: `建筑团${seq}`, ticker: `JZ${seq}`, faction: 'xuanqiong', leaderId: p.characterId, description: '', at: clock });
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
  await db.query(`update ship set type_key = 'tieduo', station_id = null, system_id = $2, space_state = 'active' where id = $1`, [ship.id, planet.systemId]);
  await S().reloadRelations();
  return { charId: p.characterId, username: p.username, password: p.password, corpId: Number(corp.id), shipId: Number(ship.id), planet };
}

/** 把座舰挪到某个设施位旁边（建筑在设施位上，离星球 / 卫星表面 25 / 15 km） */
async function moveNear(c: Ctx, moon: number | null, slot: number, distance = 3_000): Promise<void> {
  const pos = S().slotPos(c.planet.id, moon, slot);
  await db.query(`update ship set pos_x = $2, pos_y = $3, pos_z = $4 where id = $1`, [c.shipId, pos.x + distance, pos.y, pos.z]);
}

async function give(c: Ctx, typeKey: string, quantity: number): Promise<number> {
  const it = await db.tx((q) => createItem(q, { typeKey, quantity, ownerId: c.charId, locationType: 'cargo', locationId: c.shipId }, 'GM'));
  return Number(it.id);
}

async function deploy(c: Ctx, typeKey: string, moon: number | null, slot: number): Promise<StructureView> {
  await moveNear(c, moon, slot);
  const kit = await give(c, pack.structureTypes[typeKey].kitItem, 1);
  const r = ok(await S().deploy(c.charId, { itemId: kit, planetId: c.planet.id, moonIndex: moon, slot }));
  return r.structure!;
}

async function addFuel(c: Ctx, id: number, n: number): Promise<StructureView> {
  const rod = await give(c, K.fuelItem, n);
  return ok(await S().fuel(c.charId, { structureId: id, itemId: rod, quantity: n })).structure!;
}

/** 部署、加油、读条推到现在 → 运行 */
async function online(c: Ctx, typeKey: string, moon: number | null, slot: number, fuel: number): Promise<StructureView> {
  const v = await deploy(c, typeKey, moon, slot);
  if (fuel) await addFuel(c, v.id, fuel);
  await S().finishTimers(v.id);
  return (await row(c, v.id))!;
}

async function row(c: Ctx, id: number): Promise<StructureView | null> {
  const r = await S().query(c.charId, { structureId: id });
  return isFail(r) ? null : (r as StructureView);
}

async function raw(id: number) {
  const [r] = await db.query<Record<string, unknown>>(`select * from structure where id = $1`, [id]);
  return r;
}

async function waitUntil(pred: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('条件没有成立');
}

const entity = (sys: StarSystem, id: number): StructureEntity | undefined => {
  const e = sys.get(structureEntityIdOf(id));
  return isStructure(e) ? e : undefined;
};

describe('M5 玩家建筑', () => {
  it('deploy timer and half hp', async () => {
    const c = await setup();
    ok(await skillsOf(game).service.gmSetLevels(c.charId, { [K.deploySkill]: 2 }));
    const t = pack.structureTypes.stationSmall;
    const v = await deploy(c, 'stationSmall', null, 0);
    // 部署时间 × (1 − 5% × 2)；血量 50%；套件已扣
    expect(v.state).toBe('deploying');
    expect(v.deployEndsAt).toBe(clock + Math.round(t.deployTimeS * 0.9) * 1000);
    expect(v.hp).toEqual({ shield: t.hp.shield / 2, armor: t.hp.armor / 2, structure: t.hp.structure / 2 });
    expect(v.hpMax.shield).toBe(t.hp.shield / 2);
    const [kits] = await db.query<{ n: number }>(`select count(*)::int as n from item where type_key = $1 and owner_id = $2`, [t.kitItem, c.charId]);
    expect(Number(kits.n)).toBe(0);
    // 同一设施位不能再部署；设施位查询显示占用
    const kit2 = await give(c, t.kitItem, 1);
    expect(await S().deploy(c.charId, { itemId: kit2, planetId: c.planet.id, moonIndex: null, slot: 0 })).toMatchObject({ code: 'ALREADY_TAKEN' });
    const slots = ok(await S().slots(c.charId, c.planet.id));
    expect(slots.blocked).toBeNull();
    expect(slots.slots.find((s) => s.moonIndex === null && s.slot === 0)?.structureId).toBe(v.id);
    expect(slots.slots.filter((s) => s.moonIndex === null)).toHaveLength(K.slotsPerPlanet);
    // 部署中可以加燃料
    await addFuel(c, v.id, 10);
    // 读条没到：仍在部署
    clock = v.deployEndsAt! - 1_000;
    await S().settleDue(clock);
    expect((await row(c, v.id))!.state).toBe('deploying');
    // 到期：运行、满血
    clock = v.deployEndsAt! + 1_000;
    await S().settleDue(clock);
    const after = (await row(c, v.id))!;
    expect(after.state).toBe('online');
    expect(after.hp).toEqual({ shield: t.hp.shield, armor: t.hp.armor, structure: t.hp.structure });
    expect(after.hpMax.structure).toBe(t.hp.structure);
    expect(after.stationId).toBe(61_000_000 + v.id);
  });

  it('destroyed during deploy loses kit', async () => {
    const c = await setup();
    const v = await deploy(c, 'heavyTurret', 0, 0);
    const sys = game.universe.activate(c.planet.systemId);
    const e = entity(sys, v.id)!;
    expect(e.state).toBe('deploying');
    expect(e.hp.structure).toBe(pack.structureTypes.heavyTurret.hp.structure * K.deployHpRatio);
    // 别人的舰船锁定并开火：建筑掉血（部署中不能还击）
    const attacker = sys.spawnShip({ fitting: 'fit_spear_std', side: 'player', owner: 999_001, isPlayerShip: true, pos: { x: e.pos.x + e.radius + 5_000, y: e.pos.y, z: e.pos.z } });
    expect(sys.lock(attacker.id, e.id)).toBeNull();
    for (let i = 0; i < 10; i++) sys.step(1);
    for (const m of attacker.modules) sys.activateModule(attacker.id, m.slot, e.id);
    const before = e.hp.shield + e.hp.armor + e.hp.structure;
    let turretFired = false;
    for (let i = 0; i < 30; i++) {
      const r = sys.step(1);
      if (r.combat.some((ev) => ev.kind === 'fire' && ev.src === e.id)) turretFired = true;
    }
    expect(e.hp.shield + e.hp.armor + e.hp.structure).toBeLessThan(before);
    expect(turretFired).toBe(false);
    expect(e.aggressors.has(999_001)).toBe(true);
    // 打掉：删行，套件不退
    sys.structures.damage(sys, attacker, attacker.id, e, { kin: 1e9, therm: 0, exp: 0, cor: 0 }, new Set());
    expect(sys.get(e.id)).toBeUndefined();
    await waitUntil(async () => !(await raw(v.id)));
    const kits = await db.query(`select 1 from item where type_key = $1 and owner_id = $2`, [pack.structureTypes.heavyTurret.kitItem, c.charId]);
    expect(kits).toHaveLength(0);
    const led = await db.query<{ delta: number; code: string }>(`select delta, code from item_ledger where type_key = $1 and code = 'STRUCTURE' and ref_id = $2`, [pack.structureTypes.heavyTurret.kitItem, v.id]);
    expect(led.map((l) => Number(l.delta))).toEqual([-1]);
    sys.removeEntity(attacker.id);
  });

  it('fuel burn and low power', async () => {
    const c = await setup();
    const t = pack.structureTypes.stationSmall; // 10 根 / 小时 = 6 分钟 1 根
    const v = await online(c, 'stationSmall', null, 1, 1);
    expect(v.state).toBe('online');
    expect(v.fuel.rods).toBe(1);
    expect(v.fuel.hoursLeft).toBeCloseTo(1 / t.fuelPerHour);
    const start = clock;
    clock = start + 5 * 60_000 + 30_000;
    await S().settleDue(clock);
    let r = await raw(v.id);
    expect(Number(r.fuel)).toBe(1);
    expect(Math.round(Number(r.fuel_frac) * 60)).toBe(50);
    clock = start + 6 * 60_000 + 30_000;
    await S().settleDue(clock);
    r = await raw(v.id);
    expect(r.state).toBe('lowPower');
    expect(Number(r.fuel)).toBe(0);
    expect(Number(r.empty_since)).toBe(start + 6 * 60_000);
    const view = (await row(c, v.id))!;
    expect(view.fuel.emptySince).toBe(start + 6 * 60_000);
    // 模拟里同步为低功率（炮台不开火）
    const sys = game.universe.activate(c.planet.systemId);
    expect(entity(sys, v.id)!.state).toBe('lowPower');
    // 再加油：恢复运行，从现在起重新计时
    const back = await addFuel(c, v.id, 3);
    expect(back.state).toBe('online');
    expect(back.fuel.emptySince).toBeNull();
    expect(entity(sys, v.id)!.state).toBe('online');
  });

  it('fuel burn catch-up is idempotent', async () => {
    const c = await setup();
    const v = await online(c, 'stationSmall', null, 2, 100);
    const r0 = await raw(v.id);
    const start = Number(r0.fuel_settled_at);
    // 停机 3 小时 30 分 30 秒：210 个整 tick × 10/60 = 35 根
    clock = start + (3 * 3600 + 30 * 60 + 30) * 1000;
    await S().settleDue(clock);
    const a = await raw(v.id);
    await S().settleDue(clock);
    await S().settleOne(v.id, clock);
    const b = await raw(v.id);
    expect(Number(a.fuel)).toBe(65);
    expect(Number(a.fuel_settled_at)).toBe(start + 210 * 60_000);
    expect([b.fuel, b.fuel_frac, b.fuel_settled_at, b.state]).toEqual([a.fuel, a.fuel_frac, a.fuel_settled_at, a.state]);
    // 分多次结算与一次结算相同
    let s = { fuel: 100, frac60: 0, settledAt: 0 };
    for (let m = 7; m <= 210; m += 7) s = burnFuel(s, 25, m * 60_000 + 500, 60_000);
    const once = burnFuel({ fuel: 100, frac60: 0, settledAt: 0 }, 25, 210 * 60_000 + 500, 60_000);
    expect({ fuel: s.fuel, frac60: s.frac60, settledAt: s.settledAt }).toEqual({ fuel: once.fuel, frac60: once.frac60, settledAt: once.settledAt });
  });

  it('seven days without fuel self-destructs and leaves recoverable mining stock', async () => {
    const c = await setup();
    const v = await online(c, 'miningFacility', 0, 0, 0);
    expect(v.state).toBe('lowPower');
    const empty = v.fuel.emptySince!;
    const stock = await db.tx((q) => createItem(q, {
      typeKey: v.mining!.oreKey, quantity: 50, ownerId: c.corpId, ownerType: 'corp',
      locationType: 'structureMining', locationId: v.id,
    }, 'GM'));
    clock = empty + K.selfDestructDays * 86_400_000 - 60_000;
    await S().settleDue(clock);
    expect(await raw(v.id)).toBeTruthy();

    await moveNear(c, 0, 0, 1_000);
    const conn = await TestClient.connect(port, c.username, c.password);
    try {
      await conn.waitFor((f) => f.type === MsgType.Welcome);
      await conn.waitFor((f) => f.type === MsgType.SystemEnter);
      const { sys } = game.universe.locate(c.shipId)!;
      clock = empty + K.selfDestructDays * 86_400_000;
      await S().settleDue(clock);
      await S().settleDue(clock);
      expect(await raw(v.id)).toBeUndefined();
      expect(await row(c, v.id)).toBeNull();

      const receipts = await db.query<WreckRow>('select * from wreck where origin = $1', [`structure:${v.id}`]);
      expect(receipts).toHaveLength(1);
      const [wreck] = receipts;
      expect(wreck).toMatchObject({ owner: null, system_id: c.planet.systemId, salvaged_at: clock });
      expect(wreck.expires_at).toBe(clock + pack.wreck.lifetimeS * 1000);
      const container = [...sys.entities.values()].find((e) => e.kind === 'wreck' && e.wreckId === wreck.id)!;
      expect(container).toMatchObject({ kind: 'wreck', salvageable: false, visual: '货柜' });
      const response = await conn.request(MsgType.WreckQuery, { entityId: container.id });
      expect(response.type).toBe(MsgType.Ok);
      expect((response.payload as WreckView).loot).toEqual([
        { source: 'item', id: stock.id, typeKey: stock.type_key, quantity: 50, reservedUntil: null },
      ]);

      const moved = await db.query('select * from item where id = $1', [stock.id]);
      expect(moved).toEqual([{
        ...stock, owner_type: 'npc', owner_id: 0, location_type: 'wreck', location_id: wreck.id, updated_at: clock,
      }]);
      const ledger = await db.query(
        "select owner_id, delta from item_ledger where item_id = $1 and code = 'ESCROW_IN' and ref_type = 'wreck' and ref_id = $2 order by id",
        [stock.id, wreck.id],
      );
      expect(ledger).toEqual([{ owner_id: c.corpId, delta: -50 }, { owner_id: 0, delta: 50 }]);

      const take = await conn.request(MsgType.WreckTake, { entityId: container.id, source: 'item', id: stock.id });
      expect(take.type).toBe(MsgType.Ok);
      expect(take.payload).toEqual({ suspectUntil: null });
      expect(await db.query('select owner_type, owner_id, location_type, location_id, quantity from item where id = $1', [stock.id]))
        .toEqual([{ owner_type: 'character', owner_id: c.charId, location_type: 'cargo', location_id: c.shipId, quantity: 50 }]);
      expect((await auditOf(game).audit.run(clock)).alerts).toEqual([]);
    } finally {
      conn.close();
    }
  });

  it('unanchor returns kit and remaining fuel to cargo', async () => {
    const c = await setup();
    const t = pack.structureTypes.listeningPost;
    const v = await online(c, 'listeningPost', 0, 0, 5);
    const coverage = S().listeningCoverage(c.corpId).systemIds;
    expect(coverage).toContain(c.planet.systemId);
    const outside = Object.values(map.systems).find((s) => !coverage.includes(s.id))!;
    expect(S().newlyListeningCorps(outside.id, c.planet.systemId)).toContain(c.corpId);
    const res = ok(await S().unanchor(c.charId, v.id));
    expect(res.structure!.state).toBe('unanchoring');
    expect(res.structure!.unanchorEndsAt).toBe(clock + t.deployTimeS * K.unanchorTimeRatio * 1000);
    // 拆除期间监听站不提供视野
    expect(S().listeningCoverage(c.corpId).systemIds).toHaveLength(0);
    clock = res.structure!.unanchorEndsAt! + 1_000;
    await S().settleDue(clock);
    expect(await raw(v.id)).toBeUndefined();
    const cargo = await db.query<{ type_key: string; quantity: number }>(`select type_key, quantity from item where location_type = 'cargo' and location_id = $1 and type_key in ($2, $3) order by type_key`, [c.shipId, t.kitItem, K.fuelItem]);
    expect(cargo.map((i) => [i.type_key, Number(i.quantity)])).toEqual(
      [
        [t.kitItem, 1],
        [K.fuelItem, 5],
      ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    );
  });

  it('transfer only to a corp of the same faction', async () => {
    const c = await setup();
    const v = await online(c, 'aaTurret', 0, 0, 2);
    const other = await setup();
    const foreign = await db.tx(async (q) => insertCorp(q, { name: '外邦团', ticker: 'WB', faction: 'yaoguang', leaderId: other.charId, description: '', at: clock }));
    expect(await S().transfer(c.charId, { structureId: v.id, toCorpId: Number(foreign.id) })).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'otherFaction' } });
    const r = ok<StructureResult>(await S().transfer(c.charId, { structureId: v.id, toCorpId: other.corpId }));
    expect(r.structure).toBeNull();
    expect(Number((await raw(v.id)).owner_corp_id)).toBe(other.corpId);
    expect((await row(other, v.id))!.ownerCorpId).toBe(other.corpId);
    // 原业主不能再操作
    expect(await S().manage(c.charId, { structureId: v.id, settings: { name: 'x' } })).toMatchObject({ code: 'NO_PERMISSION' });
  });

  it('turrets engage hostile npc and aggressors per rules', async () => {
    const c = await setup();
    const v = await online(c, 'heavyTurret', 0, 0, 50);
    const sys = game.universe.activate(c.planet.systemId);
    const e = entity(sys, v.id)!;
    expect(e.state).toBe('online');
    // 敌对 NPC 进入射程：锁定 5 s 后开火
    const npc = spawnNpc(sys, 'npc_raider', { x: e.pos.x + 40_000, y: e.pos.y, z: e.pos.z });
    const fired = (n: number, dst: number) => {
      let k = 0;
      for (let i = 0; i < n; i++) k += sys.step(1).combat.filter((ev) => ev.kind === 'fire' && ev.src === e.id && ev.dst === dst).length;
      return k;
    };
    expect(fired(12, npc.id)).toBeGreaterThan(0);
    // 关掉“敌对 NPC”：不再开火
    ok(await S().manage(c.charId, { structureId: v.id, settings: { turretRules: { aggressors: true, hostileTagged: true, hostileNpc: false } } }));
    expect(entity(sys, v.id)!.rules.hostileNpc).toBe(false);
    expect(fired(12, npc.id)).toBe(0);
    sys.removeEntity(npc.id);
    // 中立玩家不打；攻击过本建筑后算攻击者
    const other = await makePlayer(game, `路人${++seq}`);
    const ship = sys.spawnShip({ fitting: 'fit_spear_std', side: 'player', owner: other.characterId, isPlayerShip: true, pos: { x: e.pos.x + e.radius + 8_000, y: e.pos.y, z: e.pos.z } });
    expect(fired(12, ship.id)).toBe(0);
    expect(sys.lock(ship.id, e.id)).toBeNull();
    for (let i = 0; i < 10; i++) sys.step(1);
    for (const m of ship.modules) sys.activateModule(ship.id, m.slot, e.id);
    expect(fired(20, ship.id)).toBeGreaterThan(0);
    // 本军团成员永远不打
    const mate = sys.spawnShip({ fitting: 'fit_spear_std', side: 'player', owner: c.charId, isPlayerShip: true, pos: { x: e.pos.x + 30_000, y: e.pos.y, z: e.pos.z } });
    e.aggressors.set(c.charId, sys.time);
    expect(fired(12, mate.id)).toBe(0);
    sys.removeEntity(ship.id);
    sys.removeEntity(mate.id);
    // 受击的血量会写库
    await S().flushHp();
    expect(Number((await raw(v.id)).shield_hp)).toBeLessThan(pack.structureTypes.heavyTurret.hp.shield + 1);
  });

  it('mining facility produces hourly into storage and can be taken', async () => {
    const c = await setup();
    const v = await online(c, 'miningFacility', 0, 0, 25); // 10 根 / 小时：2.5 小时后断油
    const ore = v.mining!.oreKey;
    const vol = pack.items[ore].volume;
    const start = Number((await raw(v.id)).mining_settled_at);
    clock = start + 5 * 3_600_000;
    await S().settleDue(clock);
    await S().settleDue(clock);
    const r = await raw(v.id);
    expect(r.state).toBe('lowPower');
    // 断油前只有 2 个整小时
    const view = (await row(c, v.id))!;
    expect(view.mining!.storedM3).toBeCloseTo(Math.floor((2 * K.mining.m3PerHour) / vol) * vol);
    const got = ok(await S().miningTake(c.charId, { structureId: v.id }));
    expect(got.taken).toBe(Math.floor((2 * K.mining.m3PerHour) / vol));
    const [it] = await db.query<{ quantity: number }>(`select quantity from item where location_type = 'cargo' and location_id = $1 and type_key = $2`, [c.shipId, ore]);
    expect(Number(it.quantity)).toBe(got.taken);
    expect((await row(c, v.id))!.mining!.storedM3).toBe(0);
  });
});
