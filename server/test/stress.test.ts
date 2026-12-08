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

/** 战略层推进一轮的预算（每 10 s 一轮，含推送） */
const STRATEGIC_BUDGET_MS = 500;
/** 50 场数值战斗推进一轮的预算（每 2 s 扫一次，每场 10 s 一轮） */
const BATTLE_BUDGET_MS = 1_500;
