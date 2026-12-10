import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { STRATEGIC_TICK_MS, strategicDistances, wanxiangSystems } from '@xj/shared/formulas/strategic';
import type { FleetInfo, RoutePreviewResult } from '@xj/shared/military/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { planRoute } from '@xj/shared/world/route';
import { openDb, type Db } from '../src/db/db';
import { addBalance } from '../src/db/repos/walletRepo';
import { GameServer } from '../src/game';
import { militaryOf } from '../src/military/index';
import { insertFleet, insertSquadron, updateFleet } from '../src/military/fleetRepo';
import { strategicOf } from '../src/strategic/index';
import { makePlayer, map } from './gameHelpers';
import { giveRank, M3_HIRE_RANK } from './factionHelpers';
import { pack, seededRng } from './helpers';

let clock = Date.UTC(2026, 11, 11, 12, 0, 0);
let game: GameServer;
let db: Db;
const arrivals: { fleetId: number; systemId: number }[] = [];
const encounters: { systemId: number; fleetIds: number[] }[] = [];

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(3), log: () => {}, now: () => clock });
  await game.start();
  game.events.on('fleetArrived', (e) => {
    arrivals.push(e);
  });
  game.events.on('encounter', (e) => {
    encounters.push(e);
  });
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const S = () => strategicOf(game);
const F = () => militaryOf(game).fleets;
const ok = <T>(r: T | Fail): T => {
  if (r && typeof r === 'object' && 'code' in (r as object)) throw new Error(JSON.stringify(r));
  return r as T;
};
let seq = 0;
async function player() {
  const p = await makePlayer(game, `行军${++seq}`);
  await giveRank(game, p.characterId, M3_HIRE_RANK);
  await db.tx((q) => addBalance(q, 'character', p.characterId, 10_000_000, 'F10'));
  return p.characterId;
}
const fleetOf = async (charId: number, id: number) => (await F().overview(charId)).fleets.find((f) => f.id === id)!;
/** 推进时钟直到 pred 成立（每次 10 s，最多 n 次）。返回推进的毫秒数。 */
async function advanceUntil(pred: () => Promise<boolean>, n = 400): Promise<number> {
  const start = clock;
  for (let i = 0; i < n && !(await pred()); i++) {
    clock += STRATEGIC_TICK_MS;
    await S().advance();
  }
  return clock - start;
}
/** 从 from 出发、正好 hops 跳（绕开万象）的一个星系，按条件筛选。 */
function systemAt(from: number, hops: number, pred: (id: number) => boolean = () => true): number {
  const d = strategicDistances(map, from);
  const id = [...d.entries()].filter(([s, h]) => h === hops && pred(s)).map(([s]) => s).sort((a, b) => a - b)[0];
  if (id == null) throw new Error(`找不到 ${hops} 跳的星系`);
  return id;
}

describe('M3 战略层', () => {
  it('march eta per 4.4', async () => {
    const id = await player();
    const f = ok(await F().recruit(id, { typeKey: 'shuttle_spear', count: 2 }));
    ok(await F().recruit(id, { typeKey: 'long_ji', count: 1, fleetId: f.id }));
    const target = systemAt(f.systemId, 6);
    const order = { kind: 'move' as const, systemId: target };
    const pv = ok<RoutePreviewResult>(await S().preview(id, f.id, order));
    expect(pv.hops).toBe(6);
    expect(pv.hopMs).toBe(90_000); // 最慢是长戟（巡洋 1.5）
    expect(pv.eta).toBe(clock + 6 * 90_000);
    ok(await S().setOrders(id, { fleetIds: [f.id], order }));
    expect((await fleetOf(id, f.id)).status).toBe('marching');
    const before = arrivals.length;
    await advanceUntil(async () => (await fleetOf(id, f.id)).systemId === target);
    // 到达时间不晚于预计到达后一个推进周期
    expect(clock).toBeGreaterThanOrEqual(pv.eta);
    expect(clock - pv.eta).toBeLessThan(STRATEGIC_TICK_MS);
    expect(arrivals.slice(before).filter((a) => a.fleetId === f.id).map((a) => a.systemId)).toEqual(pv.path.slice(1));
    const after = await fleetOf(id, f.id);
    expect(after.status).toBe('garrison');
    expect(after.orders).toEqual([]);
  });

  it('strategic route avoids wanxiang region', async () => {
    const id = await player();
    const f = ok(await F().recruit(id, { typeKey: 'shuttle_spear', count: 1 }));
    const wx = wanxiangSystems(map);
    // 找一个普通寻路会经过万象星域的目标
    const target = Object.values(map.systems)
      .map((s) => s.id)
      .filter((s) => !wx.has(s))
      .find((s) => (planRoute(map, f.systemId, s, { preference: 'shortest' }) ?? []).some((x) => wx.has(x)))!;
    expect(target).toBeDefined();
    const pv = ok<RoutePreviewResult>(await S().preview(id, f.id, { kind: 'move', systemId: target }));
    expect(pv.path.some((x) => wx.has(x))).toBe(false);
    expect(pv.hops).toBeGreaterThan(planRoute(map, f.systemId, target, { preference: 'shortest' })!.length - 1);
  });

  it('order queue runs in sequence and garrison stays as standing order', async () => {
    const id = await player();
    const f = ok(await F().recruit(id, { typeKey: 'shuttle_spear', count: 1 }));
    const a = systemAt(f.systemId, 1);
    const b = systemAt(a, 1, (s) => s !== f.systemId);
    ok(await S().setOrders(id, { fleetIds: [f.id], order: { kind: 'move', systemId: a } }));
    ok(await S().setOrders(id, { fleetIds: [f.id], order: { kind: 'garrison', systemId: b }, append: true }));
    expect((await fleetOf(id, f.id)).orders.map((o) => o.kind)).toEqual(['move', 'garrison']);
    await advanceUntil(async () => (await fleetOf(id, f.id)).systemId === b);
    const g = await fleetOf(id, f.id);
    expect(g.status).toBe('garrison');
    expect(g.orders).toEqual([expect.objectContaining({ kind: 'garrison', systemId: b })]);
    ok(await S().cancel(id, [f.id]));
    expect((await fleetOf(id, f.id)).orders).toEqual([]);
  });

  it('attack order on a fleet triggers encounter in lowsec', async () => {
    const a = await player();
    const b = await player();
    const fa = ok(await F().recruit(a, { typeKey: 'shuttle_spear', count: 3 }));
    const fb = ok(await F().recruit(b, { typeKey: 'shuttle_spear', count: 2 }));
    const low = systemAt(fa.systemId, [...strategicDistances(map, fa.systemId).entries()].filter(([s]) => map.systems[s].band === 'low').map(([, h]) => h).sort((x, y) => x - y)[0], (s) => map.systems[s].band === 'low');
    ok(await S().setOrders(b, { fleetIds: [fb.id], order: { kind: 'move', systemId: low } }));
    await advanceUntil(async () => (await fleetOf(b, fb.id)).systemId === low);
    const n = encounters.length;
    ok(await S().setOrders(a, { fleetIds: [fa.id], order: { kind: 'attack', targetFleetId: fb.id } }));
    await advanceUntil(async () => encounters.length > n);
    expect(encounters.at(-1)).toEqual({ systemId: low, fleetIds: [fa.id, fb.id] });
  });

  it('fog of war shows enemies only in sight and remembers last position', async () => {
    const a = await player();
    const b = await player();
    const fa = ok(await F().recruit(a, { typeKey: 'shuttle_spear', count: 1 }));
    const fb = ok(await F().recruit(b, { typeKey: 'shuttle_spear', count: 1 }));
    const far = systemAt(fb.systemId, 3);
    ok(await S().setOrders(b, { fleetIds: [fb.id], order: { kind: 'move', systemId: far } }));
    await advanceUntil(async () => (await fleetOf(b, fb.id)).systemId === far);
    const seen = async () => (await S().visibleFor(a)).fleets.find((v) => v.fleetId === fb.id);
    expect(await seen()).toBeUndefined();
    ok(await S().setOrders(a, { fleetIds: [fa.id], order: { kind: 'move', systemId: far } }));
    await advanceUntil(async () => (await fleetOf(a, fa.id)).systemId === far);
    const v = (await seen())!;
    expect(v).toMatchObject({ systemId: far, ships: 1, strength: 1, relation: 'neutral', lastSeenAt: null });
    expect((await S().visibleFor(a)).fleets.find((x) => x.fleetId === fa.id)!.relation).toBe('own');
    // a 离开后，b 的舰队只显示最后已知位置
    ok(await S().setOrders(a, { fleetIds: [fa.id], order: { kind: 'move', systemId: fa.systemId } }));
    await advanceUntil(async () => (await fleetOf(a, fa.id)).systemId === fa.systemId);
    const mem = (await seen())!;
    expect(mem.systemId).toBe(far);
    expect(mem.lastSeenAt).not.toBeNull();
    S().forgetViewer(a);
    expect(await seen()).toMatchObject({ systemId: far, lastSeenAt: mem.lastSeenAt });
  });

  it('retreat docks at nearest own station and repairs', async () => {
    const id = await player();
    const f = ok(await F().recruit(id, { typeKey: 'shuttle_spear', count: 2 }));
    const out = systemAt(f.systemId, 2);
    ok(await S().setOrders(id, { fleetIds: [f.id], order: { kind: 'move', systemId: out } }));
    await advanceUntil(async () => (await fleetOf(id, f.id)).systemId === out);
    const sq = (await fleetOf(id, f.id)).squadrons[0];
    await db.query(`update squadron set hp_pool = '{"shield":0,"armor":100,"hull":500}'::jsonb where id = $1`, [sq.id]);
    expect((await fleetOf(id, f.id)).squadrons[0].hp).toBeLessThan(1);
    ok(await S().setOrders(id, { fleetIds: [f.id], order: { kind: 'retreat' } }));
    await advanceUntil(async () => (await fleetOf(id, f.id)).status === 'docked');
    const g: FleetInfo = await fleetOf(id, f.id);
    expect(g.stationId).not.toBeNull();
    expect(F().hasShipyard(g.stationId!)).toBe(true);
    expect(g.squadrons[0].hp).toBe(1);
  });

  it('resumes a returned fleet’s retreat with its owner absent from the diplomacy cache', async () => {
    const id = await player();
    const station = (await game.characterOf(id)).clone_base_station_id;
    const systemId = map.stations[station].systemId;
    const fleet = await db.tx(async (q) => {
      const row = await insertFleet(q, { ownerId: id, name: '战后撤退', systemId, stationId: null, at: clock, rentPaidUntil: clock + 86_400_000 });
      await insertSquadron(q, { fleetId: row.id, typeKey: 'shuttle_spear', count: 2, at: clock });
      await updateFleet(q, row.id, { status: 'garrison', orders: [{ kind: 'retreat' }] }, clock);
      return row;
    });
    expect(S().polity.partiesOf(id)).toEqual([]);

    await S().resume(fleet.id);

    const returned = await fleetOf(id, fleet.id);
    expect(returned).toMatchObject({ status: 'docked', systemId });
    expect(F().hasShipyard(returned.stationId!)).toBe(true);
  });
});
