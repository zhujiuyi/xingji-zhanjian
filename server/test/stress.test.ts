import { describe, expect, it } from 'vitest';
import { shipById, updateShip } from '../src/db/repos/shipRepo';
import type { ItemRow } from '../src/db/rows';
import { STEP_BUDGET_MS, type GameServer } from '../src/game';
import { miningOf } from '../src/mining/index';
import type { M2Events } from '../src/services';
import { systemBelts } from '../src/space/asteroids';
import type { AsteroidEntity, ShipEntity } from '../src/space/entity';
import { makePlayer, map, startGame, stopGame } from './gameHelpers';
import { pack } from './helpers';

const ok = <T>(r: T): Exclude<T, { code: string }> => {
  if (r && typeof r === 'object' && 'code' in (r as object)) throw new Error(`失败：${JSON.stringify(r)}`);
  return r as Exclude<T, { code: string }>;
};

/** 新角色：组装出生送的掘蚁、装两个采矿器、换乘。返回舰船编号。 */
async function antOf(game: GameServer, name: string): Promise<{ charId: number; shipId: number }> {
  const { characterId: charId } = await makePlayer(game, name);
  const station = (await game.characterOf(charId)).clone_base_station_id;
  const items = () =>
    game.db.query<ItemRow>(`select * from item where owner_id = $1 and location_type = 'hangar' and location_id = $2 order by id`, [charId, station]);
  const { shipId } = ok(await game.assets.assemble(charId, (await items()).find((i) => i.type_key === 'mining_ant')!.id));
  for (let i = 0; i < 2; i++) ok(await game.fitting.fit(charId, shipId, (await items()).find((i) => i.type_key === 'miner_std')!.id, { kind: 'weapon', index: i }));
  ok(await game.fitting.board(charId, shipId));
  return { charId, shipId };
}

describe('M2 压测', () => {
  it('mining belt with 50 miners under budget', async () => {
    // 1 个星系、4 条小行星带、约 200 颗小行星
    const sysDef = Object.values(map.systems)
      .filter((s) => s.beltIds.length === 4)
      .map((s) => ({ s, n: systemBelts(map, pack, s.id).reduce((a, b) => a + b.seeds.length, 0) }))
      .sort((a, b) => Math.abs(a.n - 200) - Math.abs(b.n - 200))[0];
    expect(sysDef.n).toBeGreaterThanOrEqual(190);
    const SYS = sysDef.s.id;
    const g = await startGame({ tickMs: 0 });
    const { game, db } = g;
    try {
      const sys = game.universe.activate(SYS);
      const asteroids = [...sys.entities.values()].filter((e): e is AsteroidEntity => e.kind === 'asteroid');
      expect(asteroids.length).toBe(sysDef.n);
      expect(new Set(asteroids.map((a) => a.beltId)).size).toBe(4);

      // 50 名玩家各开一艘掘蚁（2 个采矿器），分散到 4 条带的 50 颗小行星旁
      const ships: { ship: ShipEntity; ast: AsteroidEntity }[] = [];
      const step = Math.floor(asteroids.length / 50);
      for (let i = 0; i < 50; i++) {
        const { shipId } = await antOf(game, `压测矿工${i}`);
        const ast = asteroids[i * step];
        const pos = { x: ast.pos.x - ast.radius - 2_000, y: ast.pos.y, z: ast.pos.z };
        await updateShip(db, shipId, { station_id: null, space_state: 'active', system_id: SYS, pos_x: pos.x, pos_y: pos.y, pos_z: pos.z });
        await game.loadModules(shipId);
        ships.push({ ship: game.placeInSpace((await shipById(db, shipId))!, pos), ast });
      }
      await miningOf(game).idle();
      for (const { ship, ast } of ships) expect(sys.lock(ship.id, ast.id)).toBeNull();
      await game.tick();
      await game.tick();
      for (const { ship, ast } of ships) for (const m of ship.modules) expect(sys.activateModule(ship.id, m.slot, ast.id)).toBeNull();

      // 记录每次采矿写库的起止时刻，和每一步的起止时刻
      const svc = miningOf(game);
      const persist = svc.persist.bind(svc);
      const writes: { start: number; end: number }[] = [];
      svc.persist = async (e: M2Events['harvest']) => {
        const w = { start: performance.now(), end: Infinity };
        writes.push(w);
        try {
          await persist(e);
        } finally {
          w.end = performance.now();
        }
      };
      let harvested = 0;
      let cycles = 0;
      game.events.on('harvest', (e) => {
        harvested += e.events.reduce((s, h) => s + h.units, 0);
        cycles += e.events.length;
      });
      const ticks: { start: number; end: number; harvest: boolean }[] = [];
      const steps0 = game.stepTimes.length;
      for (let i = 0; i < 125; i++) {
        const before = harvested;
        const t = { start: performance.now(), end: 0, harvest: false };
        await game.tick();
        t.end = performance.now();
        await new Promise((r) => setImmediate(r));
        t.harvest = harvested > before;
        ticks.push(t);
      }
      await svc.idle();

      // 两个循环：每艘船每个采矿器各出两次矿
      const harvestTicks = ticks.filter((t) => t.harvest);
      expect(harvestTicks.length).toBeGreaterThanOrEqual(2);
      expect(writes.length).toBe(harvestTicks.length);
      const [{ s }] = await db.query<{ s: number }>(`select coalesce(sum(delta), 0)::bigint as s from item_ledger where code = 'MINE'`);
      expect(Number(s)).toBe(harvested);
      expect(cycles).toBe(50 * 2 * 2);
      // 单步（模拟）≤ 600 ms，整步（含步后处理）也 ≤ 600 ms
      const simMax = Math.max(...game.stepTimes.slice(steps0));
      const tickMax = Math.max(...ticks.map((t) => t.end - t.start));
      expect(simMax).toBeLessThan(STEP_BUDGET_MS);
      expect(tickMax).toBeLessThan(STEP_BUDGET_MS);
      // 写库不阻塞模拟步：出矿那一步在写库完成之前就结束了
      for (let i = 0; i < harvestTicks.length; i++) expect(harvestTicks[i].end).toBeLessThan(writes[i].end);
      console.log(`采矿压测：模拟步最长 ${simMax.toFixed(1)} ms，整步最长 ${tickMax.toFixed(1)} ms，写库 ${writes.map((w) => (w.end - w.start).toFixed(0)).join('/')} ms`);
    } finally {
      await stopGame(g);
    }
  }, 120_000);
});

// —— M3 压测（任务 14）——
describe('M3 压测', () => {
  it('strategic layer 200 fleets under budget', async () => {
    const { openDb } = await import('../src/db/db');
    const { GameServer } = await import('../src/game');
    const { strategicOf } = await import('../src/strategic/index');
    const { insertFleet, insertSquadron } = await import('../src/military/fleetRepo');
    const { strategicDistances, wanxiangSystems, STRATEGIC_TICK_MS } = await import('@xj/shared/formulas/strategic');
    const { seededRng } = await import('./helpers');
    let clock = Date.UTC(2026, 11, 16, 12, 0, 0);
    const db = await openDb({ kind: 'pglite', dataDir: null });
    const game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(5), log: () => {}, now: () => clock });
    await game.start();
    try {
      const wx = wanxiangSystems(map);
      const systems = Object.values(map.systems).filter((s) => !wx.has(s.id)).map((s) => s.id);
      const fleets: { owner: number; id: number }[] = [];
      for (let o = 0; o < 20; o++) {
        const { characterId } = await makePlayer(game, `行军压测${o}`);
        for (let k = 0; k < 10; k++) {
          const sys = systems[(o * 10 + k) * 7 % systems.length];
          const f = await insertFleet(db, { ownerId: characterId, name: `压测${k}`, systemId: sys, stationId: null, at: clock, rentPaidUntil: clock + 86_400_000 });
          await insertSquadron(db, { fleetId: f.id, typeKey: k % 3 === 0 ? 'long_ji' : 'shuttle_spear', count: 5, at: clock });
          fleets.push({ owner: characterId, id: f.id });
        }
      }
      const S = strategicOf(game);
      for (const f of fleets) {
        const [row] = await db.query<{ system_id: number }>(`select system_id from fleet where id = $1`, [f.id]);
        const d = strategicDistances(map, Number(row.system_id));
        const target = [...d.entries()].find(([, h]) => h >= 4 && h <= 6)?.[0];
        if (target != null) ok(await S.setOrders(f.owner, { fleetIds: [f.id], order: { kind: 'move', systemId: target } }));
      }
      // 出发时间错开：每支舰队的第一跳到达时间不同（真实情况下下令有先后）
      await db.query(`update fleet set next_arrive_at = next_arrive_at + (id % 9) * 10000 where status = 'marching'`);
      const marching = async () => Number((await db.query<{ n: number }>(`select count(*)::int as n from fleet where status = 'marching'`))[0].n);
      expect(await marching()).toBeGreaterThanOrEqual(190);
      let worst = 0;
      let hops = 0;
      for (let i = 0; i < 120 && (await marching()) > 0; i++) {
        clock += STRATEGIC_TICK_MS;
        const t0 = performance.now();
        hops += await S.advance();
        await S.pushUpdates();
        worst = Math.max(worst, performance.now() - t0);
      }
      console.log(`战略层压测：200 支舰队，共到达 ${hops} 跳，推进一轮最长 ${worst.toFixed(1)} ms`);
      expect(await marching()).toBe(0);
      expect(worst).toBeLessThan(STRATEGIC_BUDGET_MS);
    } finally {
      await game.shutdown();
      await db.close();
    }
  }, 120_000);

  it('strategic layer with npc fleets under budget', async () => {
    const { capital, systemDistance } = await import('@xj/shared/capital/travel');
    const { openDb } = await import('../src/db/db');
    const { GameServer } = await import('../src/game');
    const { strategicOf } = await import('../src/strategic/index');
    const { insertFleet, insertSquadron, squadronsOf, updateFleet } = await import('../src/military/fleetRepo');
    const { HOP_BASE_MS, strategicDistances, wanxiangSystems, STRATEGIC_TICK_MS } = await import('@xj/shared/formulas/strategic');
    const { seededRng } = await import('./helpers');
    let clock = Date.UTC(2026, 11, 16, 12, 0, 0);
    const db = await openDb({ kind: 'pglite', dataDir: null });
    const game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(5), log: () => {}, now: () => clock });
    await game.start();
    try {
      const wx = wanxiangSystems(map);
      const systems = Object.values(map.systems).filter((s) => !wx.has(s.id)).map((s) => s.id);
      const fleets: { owner: number; id: number; systemId: number }[] = [];
      for (let o = 0; o < 20; o++) {
        const { characterId } = await makePlayer(game, `行军压测${o}`);
        for (let k = 0; k < 10; k++) {
          const sys = systems[(o * 10 + k) * 7 % systems.length];
          const f = await insertFleet(db, { ownerId: characterId, name: `压测${k}`, systemId: sys, stationId: null, at: clock, rentPaidUntil: clock + 86_400_000 });
          await insertSquadron(db, { fleetId: f.id, typeKey: k % 3 === 0 ? 'long_ji' : 'shuttle_spear', count: 5, at: clock });
          fleets.push({ owner: characterId, id: f.id, systemId: sys });
        }
      }
      const S = strategicOf(game);
      const npc = await db.query<{ id: number; owner_id: number; system_id: number }>(`select id, owner_id, system_id from fleet where owner_type = 'npcFaction' order by id`);
      expect(npc.length).toBeGreaterThanOrEqual(36);
      for (const f of npc) fleets.push({ owner: Number(f.owner_id), id: Number(f.id), systemId: Number(f.system_id) });
      const capitalFleets = new Set((await squadronsOf(db, npc.map(f => Number(f.id))))
        .filter(s => capital(pack.ships[s.type_key])).map(s => s.fleet_id));
      expect(capitalFleets.size).toBeGreaterThanOrEqual(12);
      const targets = new Map<number, number>();
      const startAt = clock;
      const stagger = (id: number) => (id % (HOP_BASE_MS / STRATEGIC_TICK_MS)) * STRATEGIC_TICK_MS;
      fleets.sort((a, b) => stagger(a.id) - stagger(b.id));
      for (const f of fleets) {
        clock = startAt + stagger(f.id);
        const distances = strategicDistances(map, f.systemId);
        let target = [...distances].find(([, h]) => h >= 4 && h <= 6)?.[0];
        if (capitalFleets.has(f.id)) {
          // 核心区母港未必有可达的合规信标。旗舰和随行舰从己方低安集结点开始分路行军。
          const routes = Object.values(map.systems)
            .filter(s => s.faction === map.systems[f.systemId].faction && s.band === 'low')
            .flatMap(s => [...strategicDistances(map, s.id)]
              .filter(([id, hops]) => hops >= 4 && hops <= 6 && map.systems[id].band !== 'high' && systemDistance(map, s.id, id) <= 5)
              .map(([id]) => ({ from: s.id, to: id })));
          expect(routes.length).toBeGreaterThan(0);
          const { from, to } = routes[f.id % routes.length];
          await updateFleet(db, f.id, { status: 'garrison', station_id: null, system_id: from }, clock);
          const { march } = ok(await S.preview(f.owner, f.id, { kind: 'move', systemId: to }));
          expect(march?.capitals).toHaveLength(1);
          expect(march?.gates.length).toBeGreaterThanOrEqual(4);
          target = to;
        }
        expect(target).toBeDefined();
        ok(await S.setOrders(f.owner, { fleetIds: [f.id], order: { kind: 'move', systemId: target! } }));
        targets.set(f.id, target!);
      }
      const [{ n: scouts }] = await db.query<{ n: number }>(`select count(*)::int as n from fleet_scout_beacon`);
      const distinctCapitalTargets = new Set(fleets.filter(f => capitalFleets.has(f.id)).map(f => `${f.owner}:${targets.get(f.id)}`)).size;
      expect(scouts).toBeGreaterThanOrEqual(distinctCapitalTargets);
      const marching = async () => Number((await db.query<{ n: number }>(`select count(*)::int as n from fleet where status = 'marching'`))[0].n);
      expect(await marching()).toBe(fleets.length + scouts);
      let worst = 0;
      let hops = 0;
      for (let i = 0; i < 200 && (await marching()) > 0; i++) {
        clock += STRATEGIC_TICK_MS;
        const t0 = performance.now();
        hops += await S.advance();
        await S.pushUpdates();
        worst = Math.max(worst, performance.now() - t0);
      }
      console.log(`战略层压测：${fleets.length} 支舰队（含 ${npc.length} 支 NPC、${capitalFleets.size} 支旗舰混编），另 ${scouts} 支先导舰，共到达 ${hops} 跳，推进一轮最长 ${worst.toFixed(1)} ms`);
      expect(await marching()).toBe(0);
      const arrivals = await db.query<{ id: number; system_id: number }>(`select id, system_id from fleet where id = any($1::bigint[])`, [fleets.map(f => f.id)]);
      expect(arrivals).toHaveLength(fleets.length);
      expect(arrivals.every(f => targets.get(Number(f.id)) === Number(f.system_id))).toBe(true);
      expect(worst).toBeLessThan(STRATEGIC_BUDGET_MS);
    } finally {
      await game.shutdown();
      await db.close();
    }
  }, 120_000);

  it('strategic layer with 20 jump bridges and 50 fleets under budget', async () => {
    const { JUMP_BRIDGE_RANGE_LY, systemDistance } = await import('@xj/shared/capital/travel');
    const { openDb } = await import('../src/db/db');
    const { GameServer } = await import('../src/game');
    const { strategicOf } = await import('../src/strategic/index');
    const { structuresOf } = await import('../src/structure/index');
    const { insertRow, rowEx, updateRow } = await import('../src/structure/repo');
    const { addBridgeFuel, replacePair } = await import('../src/capital/repo');
    const { insertCorp, insertMember } = await import('../src/corp/corpRepo');
    const { controlOf } = await import('../src/territory/control');
    const { insertFleet, insertSquadron } = await import('../src/military/fleetRepo');
    const { strategicDistances, wanxiangSystems, STRATEGIC_TICK_MS } = await import('@xj/shared/formulas/strategic');
    const { seededRng } = await import('./helpers');
    let clock = Date.UTC(2026, 11, 16, 12, 0, 0);
    const db = await openDb({ kind: 'pglite', dataDir: null });
    const game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(5), log: () => {}, now: () => clock });
    await game.start();
    try {
      const owners: number[] = [];
      for (let o = 0; o < 10; o++) owners.push((await makePlayer(game, `架桥压测${o}`, 'xuanqiong')).characterId);
      const corp = await db.tx(async (q) => {
        const c = await insertCorp(q, { name: '架桥压测团', ticker: 'BRDG', faction: 'xuanqiong', leaderId: owners[0], description: '', at: clock });
        for (const id of owners) await insertMember(q, id, c.id, [], clock);
        return c.id;
      });
      // 10 对跳跃桥：有势力控制的非高安星系，首府星球封给本军团，两端在跳跃桥射程内
      const control = controlOf(game);
      const free = Object.values(map.systems).filter((s) => s.band !== 'high' && control.planetController(s.capitalPlanetId) != null);
      const pairs: [number, number][] = [];
      const used = new Set<number>();
      for (const a of free) {
        if (pairs.length >= 10) break;
        if (used.has(a.id)) continue;
        const b = free.find((x) => x.id !== a.id && !used.has(x.id) && systemDistance(map, a.id, x.id) <= JUMP_BRIDGE_RANGE_LY);
        if (!b) continue;
        used.add(a.id).add(b.id);
        pairs.push([a.id, b.id]);
      }
      expect(pairs).toHaveLength(10);
      const S = structuresOf(game);
      const type = pack.structureTypes.jumpBridge;
      for (const pair of pairs) {
        const ids: number[] = [];
        for (const systemId of pair) {
          const planetId = map.systems[systemId].capitalPlanetId;
          await db.query(
            `insert into fief (kind, target_id, faction_key, holder_type, holder_id, acquired_at, created_at, updated_at)
             values ('planet', $1, $4, 'corp', $2, $3, $3, $3)
             on conflict (kind, target_id) do update set holder_type = 'corp', holder_id = excluded.holder_id`,
            [planetId, corp, clock, control.planetController(planetId)],
          );
          const row = await insertRow(db, { typeKey: 'jumpBridge', corpId: corp, systemId, planetId, moonIndex: null, slot: 0, deployEndsAt: clock,
            hp: { shield: type.hp.shield, armor: type.hp.armor, structure: type.hp.structure }, settings: { name: '' } as never, miningOre: null, deployedBy: owners[0], at: clock });
          await updateRow(db, row.id, { state: 'online', fuel: 500 }, clock);
          await addBridgeFuel(db, row.id, 1_000_000);
          S.cache.set(row.id, (await rowEx(db, row.id))!);
          ids.push(row.id);
        }
        expect(await replacePair(db, ids[0], ids[1])).toBe(true);
      }
      await S.reloadRelations();
      const wx = wanxiangSystems(map);
      const systems = Object.values(map.systems).filter((s) => !wx.has(s.id)).map((s) => s.id);
      const strategic = strategicOf(game);
      for (let k = 0; k < 50; k++) {
        const owner = owners[k % owners.length];
        const sys = systems[k * 11 % systems.length];
        const f = await insertFleet(db, { ownerId: owner, name: `架桥${k}`, systemId: sys, stationId: null, at: clock, rentPaidUntil: clock + 86_400_000 });
        await insertSquadron(db, { fleetId: f.id, typeKey: 'shuttle_spear', count: 5, at: clock });
        const target = [...strategicDistances(map, sys).entries()].find(([, h]) => h >= 4 && h <= 6)?.[0];
        if (target != null) ok(await strategic.setOrders(owner, { fleetIds: [f.id], order: { kind: 'move', systemId: target } }));
      }
      await db.query(`update fleet set next_arrive_at = next_arrive_at + (id % 9) * 10000 where status = 'marching'`);
      const marching = async () => Number((await db.query<{ n: number }>(`select count(*)::int as n from fleet where status = 'marching'`))[0].n);
      expect(await marching()).toBeGreaterThanOrEqual(45);
      let worst = 0;
      let hops = 0;
      for (let i = 0; i < 120 && (await marching()) > 0; i++) {
        clock += STRATEGIC_TICK_MS;
        const t0 = performance.now();
        hops += await strategic.advance();
        await strategic.pushUpdates();
        worst = Math.max(worst, performance.now() - t0);
      }
      console.log(`跳跃桥压测：20 座跳跃桥、50 支舰队，共到达 ${hops} 跳，推进一轮最长 ${worst.toFixed(1)} ms`);
      expect(await marching()).toBe(0);
      expect(worst).toBeLessThan(STRATEGIC_BUDGET_MS);
    } finally {
      await game.shutdown();
      await db.close();
    }
  }, 180_000);

  it('npc economy hourly under budget', async () => {
    const { openDb } = await import('../src/db/db');
    const { GameServer } = await import('../src/game');
    const { npcEconomyOf } = await import('../src/npcEconomy/index');
    const { seededRng } = await import('./helpers');
    let clock = Date.UTC(2026, 11, 16, 12, 0, 0);
    const db = await openDb({ kind: 'pglite', dataDir: null });
    const game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(9), log: () => {}, now: () => clock });
    await game.start();
    try {
      const E = npcEconomyOf(game);
      await E.ensureInitialized();
      let worst = 0;
      for (let i = 0; i < 3; i++) {
        clock += 3_600_000;
        const t0 = performance.now();
        expect(await E.settle(clock)).toBe(1);
        worst = Math.max(worst, performance.now() - t0);
      }
      console.log(`NPC 经济压测：${E.depots().length} 个物资库，每小时结算最长 ${worst.toFixed(1)} ms`);
      expect(worst).toBeLessThan(1_500);
    } finally {
      await game.shutdown();
      await db.close();
    }
  }, 120_000);

  it('strategy ai round under budget', async () => {
    const { openDb } = await import('../src/db/db');
    const { GameServer } = await import('../src/game');
    const { strategyAiOf } = await import('../src/strategyAi/index');
    const { FACTIONS } = await import('@xj/shared/config/types');
    const { seededRng } = await import('./helpers');
    const clock = Date.UTC(2026, 11, 16, 12, 0, 0);
    const db = await openDb({ kind: 'pglite', dataDir: null });
    const game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(11), log: () => {}, now: () => clock });
    await game.start();
    try {
      const S = strategyAiOf(game).service;
      await S.ensureStates();
      await S.daily(clock);
      let worst = 0;
      for (const f of FACTIONS) {
        const t0 = performance.now();
        await S.runRound(f, clock);
        worst = Math.max(worst, performance.now() - t0);
      }
      console.log(`战略 AI 压测：一轮最长 ${worst.toFixed(1)} ms`);
      expect(worst).toBeLessThan(STRATEGIC_BUDGET_MS);
    } finally {
      await game.shutdown();
      await db.close();
    }
  }, 120_000);

  it('siege tick 50 planets under budget', async () => {
    const { openDb } = await import('../src/db/db');
    const { GameServer } = await import('../src/game');
    const { siegeOf } = await import('../src/siege/index');
    const { upsertCapture } = await import('../src/siege/repo');
    const { territoryOf, controlOf } = await import('../src/territory/index');
    const { seededRng } = await import('./helpers');
    let clock = Date.UTC(2026, 11, 16, 12, 0, 0);
    const db = await openDb({ kind: 'pglite', dataDir: null });
    const game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(13), log: () => {}, now: () => clock });
    await game.start();
    try {
      await territoryOf(game).ensureInitialized();
      // 50 颗封地区星球同时处于攻占进度推进中（装置已部署完毕）
      const planets = Object.values(map.planets).filter((p) => map.regions[map.systems[p.systemId].regionId].zone === 'fief' && controlOf(game).planetController(p.id) != null).slice(0, 50);
      await db.tx(async (q) => {
        for (const p of planets)
          await upsertCapture(q, { planet_id: p.id, attacker: 'pf:901', corp_id: null, war_id: null, progress: 0.1, duration_s: 36_000, state: 'advancing', device_entity_id: null, device_hp: { shield: 1000, armor: 1000, structure: 1000 }, deployed_at: clock - 600_000, last_tick_at: clock, completed_at: null, participants: {}, created_at: clock, updated_at: clock });
      });
      const S = siegeOf(game);
      await S.reload();
      expect(S.captures.size).toBe(50);
      let worst = 0;
      for (let i = 0; i < 6; i++) {
        clock += 10_000;
        const t0 = performance.now();
        await S.tick(clock);
        worst = Math.max(worst, performance.now() - t0);
      }
      console.log(`攻占压测：50 颗星球，每 10 秒一轮最长 ${worst.toFixed(1)} ms`);
      expect(worst).toBeLessThan(STRATEGIC_BUDGET_MS);
    } finally {
      await game.shutdown();
      await db.close();
    }
  }, 120_000);

  it('notify fanout 1000 events under budget', async () => {
    const { openDb } = await import('../src/db/db');
    const { GameServer } = await import('../src/game');
    const { notifyOf } = await import('../src/notify/index');
    const { seededRng } = await import('./helpers');
    const clock = Date.UTC(2026, 11, 16, 12, 0, 0);
    const db = await openDb({ kind: 'pglite', dataDir: null });
    const game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(17), log: () => {}, now: () => clock });
    await game.start();
    try {
      const chars: number[] = [];
      for (let i = 0; i < 20; i++) chars.push((await makePlayer(game, `通知压测${i}`)).characterId);
      const N = notifyOf(game);
      const t0 = performance.now();
      for (let i = 0; i < 1000; i++) {
        await N.emit(i % 3 ? 'structureAttacked' : 'controlChanged', [{ kind: 'character', id: chars[i % chars.length] }], { title: '压测', text: `第 ${i} 条`, data: { i } }, `stress:${i % 50}`);
      }
      const ms = performance.now() - t0;
      console.log(`通知压测：1000 条事件、20 名收件人，共 ${ms.toFixed(0)} ms（每条 ${(ms / 1000).toFixed(2)} ms）`);
      expect(ms / 1000).toBeLessThan(20);
    } finally {
      await game.shutdown();
      await db.close();
    }
  }, 120_000);

  it('numeric battles 50 concurrent under budget', async () => {
    const { openDb } = await import('../src/db/db');
    const { GameServer } = await import('../src/game');
    const { battlesOf } = await import('../src/battle/index');
    const { insertFleet, insertSquadron } = await import('../src/military/fleetRepo');
    const { wanxiangSystems } = await import('@xj/shared/formulas/strategic');
    const { seededRng } = await import('./helpers');
    let clock = Date.UTC(2026, 11, 17, 12, 0, 0);
    const db = await openDb({ kind: 'pglite', dataDir: null });
    const game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(6), log: () => {}, now: () => clock });
    await game.start();
    try {
      const wx = wanxiangSystems(map);
      const systems = Object.values(map.systems).filter((s) => !wx.has(s.id)).map((s) => s.id);
      const B = battlesOf(game);
      for (let k = 0; k < 50; k++) {
        const { characterId } = await makePlayer(game, `战斗压测${k}`);
        const f = await insertFleet(db, { ownerId: characterId, name: '压测', systemId: systems[k * 5], stationId: null, at: clock, rentPaidUntil: clock + 86_400_000 });
        await insertSquadron(db, { fleetId: f.id, typeKey: 'shuttle_spear', count: 16, at: clock });
        expect(await B.onEncounter({ systemId: systems[k * 5], fleetIds: [f.id] })).not.toBeNull();
      }
      expect(B.live.size).toBe(50);
      let worst = 0;
      for (let i = 0; i < 60 && B.live.size > 0; i++) {
        clock += 10_000;
        const t0 = performance.now();
        await B.tick();
        worst = Math.max(worst, performance.now() - t0);
      }
      console.log(`数值结算压测：50 场同时进行，推进一轮最长 ${worst.toFixed(1)} ms`);
      expect(B.live.size).toBe(0);
      expect(worst).toBeLessThan(BATTLE_BUDGET_MS);
    } finally {
      await game.shutdown();
      await db.close();
    }
  }, 120_000);
});

/** 100 个任务实例：任务巡视一轮的预算（每 5 s 一轮，MISSION_WATCH_EVERY_MS；暂定 = 模拟单步 600 ms） */
const MISSION_WATCH_BUDGET_MS = STEP_BUDGET_MS;
/** 100 个任务实例各推进一步（进度写库 + 推送）的预算（暂定，同时到达的最坏情况） */
const MISSION_PROGRESS_BUDGET_MS = 2_000;
/** 277 个星系补足信号一轮的预算（暂定：开服或长时间无人后全图补足；平时按需单星系） */
const SIGNAL_REFRESH_BUDGET_MS = 5_000;

// —— M4 压测（M4 计划任务 20）——
describe('M4 压测', () => {
  it('100 players missions under budget', async () => {
    const { openDb } = await import('../src/db/db');
    const { GameServer } = await import('../src/game');
    const { missionsOf } = await import('../src/missions/index');
    const { seededRng } = await import('./helpers');
    const clock = Date.UTC(2026, 11, 16, 12, 0, 0);
    const db = await openDb({ kind: 'pglite', dataDir: null });
    const game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(31), log: () => {}, now: () => clock });
    await game.start();
    try {
      const M = missionsOf(game);
      // 100 个角色各接一个任务（新手站代理人的第一个任务）
      const taken: { charId: number; missionId: number }[] = [];
      for (let i = 0; i < 100; i++) {
        const { characterId } = await makePlayer(game, `任务压测${i}`, undefined, { skills: 'starter' });
        const v = ok(await M.agents(characterId));
        const a = v.agents.find((x) => x.offer && !x.blocked)!;
        const m = ok(await M.accept(characterId, a.offer!.missionId));
        taken.push({ charId: characterId, missionId: m.id });
      }
      // 任务巡视一轮（100 个进行中的实例）
      let watchMax = 0;
      for (let i = 0; i < 3; i++) {
        const t0 = performance.now();
        await M.watch!.tick();
        watchMax = Math.max(watchMax, performance.now() - t0);
      }
      // 100 个实例同时推进一步
      const t1 = performance.now();
      const rs = await Promise.all(taken.map((t) => M.applyOutcome(t.charId, t.missionId, { result: 'progress', progress: {}, step: 1 })));
      const progressMs = performance.now() - t1;
      expect(rs.every((r) => r == null)).toBe(true);
      const [{ n }] = await db.query<{ n: number }>(`select count(*)::int as n from task_instance where status = 'active' and step >= 1`);
      expect(Number(n)).toBe(100);
      console.log(`任务压测：100 个实例，巡视一轮最长 ${watchMax.toFixed(1)} ms，同时推进 ${progressMs.toFixed(1)} ms`);
      expect(watchMax).toBeLessThan(MISSION_WATCH_BUDGET_MS);
      expect(progressMs).toBeLessThan(MISSION_PROGRESS_BUDGET_MS);
    } finally {
      await game.shutdown();
      await db.close();
    }
  }, 300_000);

  it('signal refresh 277 systems under budget', async () => {
    const { openDb } = await import('../src/db/db');
    const { GameServer } = await import('../src/game');
    const { explorationOf } = await import('../src/exploration/index');
    const { seededRng } = await import('./helpers');
    let clock = Date.UTC(2026, 11, 16, 12, 0, 0);
    const db = await openDb({ kind: 'pglite', dataDir: null });
    const game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(37), log: () => {}, now: () => clock });
    await game.start();
    try {
      const X = explorationOf(game);
      const systems = Object.values(map.systems).map((s) => s.id);
      expect(systems.length).toBe(277);
      const round = async () => {
        const t0 = performance.now();
        let n = 0;
        for (const id of systems) n += (await db.tx((q) => X.ensureSignals(q, id, clock))).length;
        return { ms: performance.now() - t0, n };
      };
      // 第一轮全图生成；过了最长寿命后第二轮全部到期重刷
      const first = await round();
      clock += (pack.signals.lifetimeH.max + 1) * 3_600_000;
      const second = await round();
      expect(first.n).toBeGreaterThan(0);
      expect(second.n).toBeGreaterThan(0);
      // 裂隙通道与临时裂隙星系由世界事件调度结算，本轮只刷新常规星图。
      const [{ n }] = await db.query<{ n: number }>(
        `select count(*)::int as n from signal
         where expires_at <= $1 and system_id = any($2::bigint[]) and kind <> 'riftEntry'`,
        [clock, systems],
      );
      expect(Number(n)).toBe(0);
      console.log(`信号压测：277 个星系，首轮 ${first.n} 个 ${first.ms.toFixed(0)} ms，到期重刷 ${second.n} 个 ${second.ms.toFixed(0)} ms`);
      expect(Math.max(first.ms, second.ms)).toBeLessThan(SIGNAL_REFRESH_BUDGET_MS);
    } finally {
      await game.shutdown();
      await db.close();
    }
  }, 300_000);
});

/** 战略层推进一轮的预算（每 10 s 一轮，含推送） */
const STRATEGIC_BUDGET_MS = 500;
/** 50 场数值战斗推进一轮的预算（每 2 s 扫一次，每场 10 s 一轮） */
const BATTLE_BUDGET_MS = 1_500;

// —— M5 压测（任务 19）——
describe('M5 压测', () => {
  it('500 colonies hourly settle under budget', async () => {
    const { openDb } = await import('../src/db/db');
    const { GameServer } = await import('../src/game');
    const { colonyOf } = await import('../src/colony/index');
    const R = await import('../src/colony/colonyRepo');
    const { territoryOf } = await import('../src/territory/index');
    const { seededRng } = await import('./helpers');
    const HOUR = 3_600_000;
    const T0 = Date.UTC(2026, 11, 16, 6, 0, 0); // 整点、每日维护之后
    let clock = T0;
    const db = await openDb({ kind: 'pglite', dataDir: null });
    const game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(21), log: () => {}, now: () => clock });
    await game.start();
    try {
      await territoryOf(game).ensureInitialized();
      // 25 名殖民者；100 颗有原料的星球，每颗 5 个殖民地（殖民者互不相同）：仓储 + 开采头 + 初级加工厂
      const owners: number[] = [];
      for (let i = 0; i < 25; i++) owners.push((await makePlayer(game, `殖民压测${i}`)).characterId);
      const planets = Object.values(map.planets)
        .filter((p) => pack.colony.planetResources[p.type].length > 0)
        .sort((a, b) => a.id - b.id);
      const step = Math.floor(planets.length / 100);
      const chosen = Array.from({ length: 100 }, (_, i) => planets[i * step]);
      for (const [i, p] of chosen.entries()) {
        const res = pack.colony.planetResources[p.type][0];
        const recipe = Object.values(pack.planetaryRecipes).find((r) => r.tier === 1 && r.inputs[res])!;
        await db.tx(async (q) => {
          for (let j = 0; j < 5; j++) {
            const c = await R.insertColony(q, owners[(i * 5 + j) % owners.length], p.id, T0, T0);
            await R.insertFacility(q, c.id, 'storage', T0);
            const ex = await R.insertFacility(q, c.id, 'extractor', T0);
            await R.setExtractor(q, ex.id, { resource: res, cell: j, programDays: 7, startedAt: T0, endsAt: T0 + 7 * 86_400_000 }, T0);
            const bp = await R.insertFacility(q, c.id, 'basicPlant', T0);
            await R.setPlant(q, bp.id, recipe.key, null, T0);
          }
        });
      }
      const C = colonyOf(game);
      const [{ n: colonies }] = await db.query<{ n: number }>(`select count(*)::int as n from colony`);
      expect(colonies).toBe(500);
      // 首次结算补齐浓度图（不计时）
      await C.settleAll(T0);
      const times: number[] = [];
      for (let h = 1; h <= 3; h++) {
        clock = T0 + h * HOUR + 30_000;
        const t0 = performance.now();
        const settled = await C.settleAll(clock);
        times.push(performance.now() - t0);
        expect(settled).toBe(500);
      }
      // 每个殖民地的仓储里都有开采出来的原料
      const [{ n: produced }] = await db.query<{ n: number }>(`select count(distinct location_id)::int as n from item where location_type = 'colonyStorage'`);
      expect(produced).toBe(500);
      const worst = Math.max(...times);
      console.log(`殖民地压测：500 个殖民地（100 颗星球）每小时结算 ${times.map((t) => t.toFixed(0)).join('/')} ms`);
      expect(worst).toBeLessThan(COLONY_HOURLY_BUDGET_MS);
    } finally {
      await game.shutdown();
      await db.close();
    }
  }, 300_000);

  it('weekly tribute and auction batch under budget', async () => {
    const { openDb } = await import('../src/db/db');
    const { GameServer } = await import('../src/game');
    const { territoryOf } = await import('../src/territory/index');
    const { weekStartOf, WEEK_MS } = await import('@xj/shared/formulas/faction');
    const { FACTIONS } = await import('@xj/shared/config/types');
    const { createItem } = await import('../src/db/repos/itemRepo');
    const { baronCorp, grantFief } = await import('./territoryHelpers');
    const { seededRng } = await import('./helpers');
    let clock = Date.UTC(2026, 11, 16, 12, 0, 0); // 周三
    const db = await openDb({ kind: 'pglite', dataDir: null });
    const logs: string[] = [];
    const game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(22), log: (m) => logs.push(m), now: () => clock });
    await game.start();
    try {
      const T = territoryOf(game);
      await T.ensureInitialized();
      await T.auction!.tick(); // 开服第一批开拍
      // 每个势力一个玩家军团，持有 2 块星球封地，贡献和资源备足（账单出账即自动扣清）
      for (const faction of FACTIONS) {
        const c = await baronCorp(game, { faction, pool: 10_000 });
        for (let i = 0; i < 2; i++) await grantFief(game, c.corpId, { faction });
        await db.tx(async (q) => {
          for (const [k, n] of Object.entries(pack.territory.fiefs.planet.tributeResources))
            await createItem(q, { typeKey: k, quantity: n * 3, ownerId: c.corpId, ownerType: 'corp', locationType: 'corpHangar', locationId: c.hid }, 'GM', clock);
        });
      }
      // 第一批到周四截止：都没人出价，流拍进下一批
      const [{ n: firstLots }] = await db.query<{ n: number }>(`select count(*)::int as n from fief_auction where status = 'open'`);
      clock = T.auction!.closeAtOfWeek(weekStartOf(clock)) + 1;
      await T.auction!.settleDue();
      const [{ n: stillOpen }] = await db.query<{ n: number }>(`select count(*)::int as n from fief_auction where status = 'open'`);
      expect(stillOpen).toBe(0);
      // 下周一维护后：weekly（四个势力全部已封出封地出账单 + 本周批次开拍）
      const week = weekStartOf(clock) + WEEK_MS;
      clock = week + 60_000;
      const [{ n: held }] = await db.query<{ n: number }>(`select count(*)::int as n from fief where holder_type is not null`);
      const t0 = performance.now();
      await game.events.emit('weekly', { weekStart: week, day: Math.floor(week / 86_400_000) });
      const ms = performance.now() - t0;
      const [{ n: bills }] = await db.query<{ n: number }>(`select count(*)::int as n from tribute_bill where week = $1`, [week]);
      const [{ n: lots }] = await db.query<{ n: number }>(`select count(*)::int as n from fief_auction where status = 'open' and week = $1`, [week]);
      const [{ n: paid }] = await db.query<{ n: number }>(`select count(*)::int as n from tribute_bill where week = $1 and status = 'paid'`, [week]);
      expect(bills).toBe(held);
      expect(paid).toBe(held);
      expect(lots).toBeGreaterThan(0);
      expect(logs.filter((m) => m.includes('出错'))).toEqual([]);
      console.log(`周维护压测：已封出 ${held} 块封地出账单（缴清 ${paid}），开拍 ${lots} 件（上周第一批 ${firstLots} 件流拍），weekly 用时 ${ms.toFixed(0)} ms`);
      expect(ms).toBeLessThan(WEEKLY_BUDGET_MS);
    } finally {
      await game.shutdown();
      await db.close();
    }
  }, 300_000);

  it('200 structures fuel tick under budget', async () => {
    const { openDb } = await import('../src/db/db');
    const { GameServer } = await import('../src/game');
    const { structuresOf } = await import('../src/structure/index');
    const { insertCorp, insertMember } = await import('../src/corp/corpRepo');
    const { createItem } = await import('../src/db/repos/itemRepo');
    const { seededRng } = await import('./helpers');
    let clock = Date.UTC(2026, 11, 16, 12, 0, 0);
    const db = await openDb({ kind: 'pglite', dataDir: null });
    const game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(23), log: () => {}, now: () => clock });
    await game.start();
    try {
      const S = structuresOf(game);
      const K = pack.structure;
      const { characterId: charId } = await makePlayer(game, '建筑压测');
      const corp = await db.tx(async (q) => {
        const c = await insertCorp(q, { name: '建筑压测团', ticker: 'JZYC', faction: 'xuanqiong', leaderId: charId, description: '', at: clock });
        await insertMember(q, charId, c.id, [], clock);
        return Number(c.id);
      });
      const [ship] = await db.query<{ id: number }>(`select id from ship where pilot_character_id = $1`, [charId]);
      const shipId = Number(ship.id);
      await db.query(`update ship set type_key = 'tieduo', station_id = null, space_state = 'active' where id = $1`, [shipId]);
      // 非高安星球：星球 3 个设施位 + 每颗卫星 1 个；本军团持有这些星球封地；建筑类型轮流取
      const planets = Object.values(map.planets)
        .filter((p) => map.systems[p.systemId].band !== 'high')
        .sort((a, b) => a.id - b.id);
      // 势力核心有建国专属条件（M6 任务 5：军团长男爵、每个军团 1 座、无主或本军团封地星球），不参与通用建筑压测
      const kinds = Object.values(pack.structureTypes).filter((t) => !t.later && pack.items[t.kitItem] && t.key !== pack.nation.coreStructureType);
      const ids: number[] = [];
      const bridgeSystems = new Set<number>();
      for (const p of planets) {
        if (ids.length >= 200) break;
        await db.query(
          `insert into fief (kind, target_id, faction_key, holder_type, holder_id, acquired_at, created_at, updated_at)
           values ('planet', $1, 'xuanqiong', 'corp', $2, $3, $3, $3)
           on conflict (kind, target_id) do update set holder_type = 'corp', holder_id = excluded.holder_id`,
          [p.id, corp, clock],
        );
        await db.query(`update ship set system_id = $2 where id = $1`, [shipId, p.systemId]);
        await S.reloadRelations();
        const controlsSystem = p.id === map.systems[p.systemId].capitalPlanetId;
        const slots: [number | null, number][] = [
          ...Array.from({ length: K.slotsPerPlanet }, (_, s) => [null, s] as [null, number]),
          ...p.moons.map((_, m) => [m, 0] as [number, number]),
        ];
        for (const [moon, slot] of slots) {
          if (ids.length >= 200) break;
          const placement = moon == null ? 'planet' : 'moon';
          const fit = kinds.filter((t) => t.placements.includes(placement)
            && (t.key !== 'beaconTower' || controlsSystem)
            && (t.key !== 'jumpBridge' || (controlsSystem && !bridgeSystems.has(p.systemId))));
          const t = fit[ids.length % fit.length];
          const pos = S.slotPos(p.id, moon, slot);
          await db.query(`update ship set pos_x = $2, pos_y = $3, pos_z = $4 where id = $1`, [shipId, pos.x + 3_000, pos.y, pos.z]);
          const kit = await db.tx((q) => createItem(q, { typeKey: t.kitItem, quantity: 1, ownerId: charId, locationType: 'cargo', locationId: shipId }, 'GM'));
          const r = ok(await S.deploy(charId, { itemId: Number(kit.id), planetId: p.id, moonIndex: moon, slot }));
          const id = r.structure!.id;
          if (t.key === 'jumpBridge') bridgeSystems.add(p.systemId);
          const rod = await db.tx((q) => createItem(q, { typeKey: K.fuelItem, quantity: 500, ownerId: charId, locationType: 'cargo', locationId: shipId }, 'GM'));
          ok(await S.fuel(charId, { structureId: id, itemId: Number(rod.id), quantity: 500 }));
          await S.finishTimers(id);
          ids.push(id);
        }
      }
      expect(ids).toHaveLength(200);
      const [{ n: online }] = await db.query<{ n: number }>(`select count(*)::int as n from structure where state = 'online'`);
      expect(online).toBe(200);
      // 定时任务每 10 s 扫一次；燃料每 60 s 扣一次（200 座全部到期）
      const snap = () => db.query<{ id: number; fuel: number; fuel_frac: number }>(`select id, fuel, fuel_frac from structure order by id`);
      const before = await snap();
      const times: number[] = [];
      for (let i = 0; i < 18; i++) {
        clock += 10_000;
        const t0 = performance.now();
        await S.settleDue(clock);
        times.push(performance.now() - t0);
      }
      const after = await snap();
      const burned = after.filter((a, i) => Number(a.fuel) !== Number(before[i].fuel) || Number(a.fuel_frac) !== Number(before[i].fuel_frac)).length;
      expect(burned).toBe(200);
      const worst = Math.max(...times);
      console.log(`建筑燃料压测：200 座建筑，每 10 s 扫描用时 ${times.map((t) => t.toFixed(0)).join('/')} ms`);
      expect(worst).toBeLessThan(FUEL_TICK_BUDGET_MS);
    } finally {
      await game.shutdown();
      await db.close();
    }
  }, 300_000);
});

/** 500 个殖民地每小时结算一轮的预算（暂定；每小时一次的后台任务） */
const COLONY_HOURLY_BUDGET_MS = 10_000;
/** 周一维护后 weekly（全部已封出封地出账单 + 本周拍品开拍）的预算（暂定；每周一次） */
const WEEKLY_BUDGET_MS = 10_000;
/** 200 座建筑燃料扫描一轮的预算（暂定；每 10 s 扫一次，到期的每 60 s 扣一次） */
const FUEL_TICK_BUDGET_MS = 2_000;
