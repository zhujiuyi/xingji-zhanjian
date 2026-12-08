import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { strategicDistances, STRATEGIC_TICK_MS } from '@xj/shared/formulas/strategic';
import type { FleetInfo, RoutePreviewResult } from '@xj/shared/military/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { openDb, type Db } from '../src/db/db';
import { addBalance, balanceOf, walletKeyOf } from '../src/db/repos/walletRepo';
import { GameServer } from '../src/game';
import { battlesOf } from '../src/battle/index';
import { militaryOf } from '../src/military/index';
import { strategicOf } from '../src/strategic/index';
import { makePlayer, map } from './gameHelpers';
import { giveRank, M3_HIRE_RANK } from './factionHelpers';
import { pack, seededRng } from './helpers';

let clock = Date.UTC(2026, 11, 15, 12, 0, 0);
let game: GameServer;
let db: Db;
const newGame = async () => {
  const g = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(3), log: () => {}, now: () => clock });
  await g.start();
  return g;
};

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = await newGame();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const M = () => militaryOf(game);
const S = () => strategicOf(game);
const B = () => battlesOf(game);
const ok = <T>(r: T | Fail): T => {
  if (r && typeof r === 'object' && 'code' in (r as object)) throw new Error(JSON.stringify(r));
  return r as T;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let seq = 0;
async function player(money = 50_000_000) {
  const p = await makePlayer(game, `验收${++seq}`);
  await giveRank(game, p.characterId, M3_HIRE_RANK);
  await db.tx((q) => addBalance(q, 'character', p.characterId, money, 'F10'));
  return p.characterId;
}
const fleetOf = async (charId: number, id: number): Promise<FleetInfo> => (await M().fleets.overview(charId)).fleets.find((f) => f.id === id)!;
async function advance(pred: () => Promise<boolean>, n = 300) {
  for (let i = 0; i < n && !(await pred()); i++) {
    clock += STRATEGIC_TICK_MS;
    await S().advance();
    await B().tick();
  }
}
/** 重启服务器（同一个数据库）。 */
async function restart() {
  await game.shutdown();
  game = await newGame();
}

describe('M3 验收', () => {
  it('m3 acceptance: recruit and organize', async () => {
    const id = await player();
    const start = await balanceOf(db, 'character', id);
    // 船坞雇佣：6 梭镖 + 2 长戟编成一支舰队，首日租金 = 兵力点 × 2 万
    const f = ok(await M().fleets.recruit(id, { typeKey: 'shuttle_spear', count: 6, name: '主力' }));
    ok(await M().fleets.recruit(id, { typeKey: 'long_ji', count: 2, fleetId: f.id }));
    // 指挥官
    const [c] = await M().commanders.poolFor(id);
    ok(await M().commanders.hire(id, c.id));
    ok(await M().commanders.assign(id, { commanderId: c.id, fleetId: f.id }));
    // 模板与拆分
    const { templateId } = ok(await M().fleets.saveTemplate(id, { name: '标准', squadrons: [{ typeKey: 'shuttle_spear', count: 8 }, { typeKey: 'long_ji', count: 2 }] }));
    ok(await M().fleets.applyTemplate(id, { fleetId: f.id, templateId }));
    const sq = (await fleetOf(id, f.id)).squadrons.find((s) => s.typeKey === 'shuttle_spear')!;
    ok(await M().fleets.organize(id, { op: 'newFleet', fromSquadronId: sq.id, count: 3, name: '侦察队' }));
    const o = await M().fleets.overview(id);
    expect(o.fleets.map((x) => [x.name, x.squadrons.map((s) => `${s.typeKey}×${s.count}`).join(',')])).toEqual([
      ['主力', 'shuttle_spear×5,long_ji×2'],
      ['侦察队', 'shuttle_spear×3'],
    ]);
    expect(o.used).toEqual({ ships: 10, strength: 8 + 8 });
    expect(o.fleets[0].commanderId).toBe(c.id);
    const rentPaid = (8 * 1 + 2 * 4) * 20_000;
    expect(start - (await balanceOf(db, 'character', id))).toBe(rentPaid + 2_000);
    const s10 = await db.query<{ amount: number }>(`select amount from wallet_ledger where wallet_key = $1 and code = 'S10'`, [walletKeyOf('character', id)]);
    expect(s10.reduce((n, r) => n - r.amount, 0)).toBe(rentPaid + 2_000);
    // 重启后编制、指挥官、模板都在
    await restart();
    const again = await M().fleets.overview(id);
    expect(again.fleets).toEqual(o.fleets);
    expect(again.commanders).toEqual(o.commanders);
    expect(again.templates).toEqual(o.templates);
  });

  it('m3 acceptance: strategic orders', async () => {
    const id = await player();
    const f = ok(await M().fleets.recruit(id, { typeKey: 'shuttle_spear', count: 16 }));
    // 移动：到达时间按 4.4（护卫舰每跳 60 s）
    const d = strategicDistances(map, f.systemId);
    const target = [...d.entries()].filter(([, h]) => h === 3).sort((a, b) => a[0] - b[0])[0][0];
    const pv = ok<RoutePreviewResult>(await S().preview(id, f.id, { kind: 'move', systemId: target }));
    expect(pv).toMatchObject({ hops: 3, hopMs: 60_000, eta: clock + 180_000 });
    ok(await S().setOrders(id, { fleetIds: [f.id], order: { kind: 'move', systemId: target } }));
    // 到达后进攻当地的异常空间（Shift 排队）
    ok(await S().setOrders(id, { fleetIds: [f.id], order: { kind: 'attack', systemId: target }, append: true }));
    await advance(async () => !!B().battleIn(target));
    expect(clock).toBeGreaterThanOrEqual(pv.eta);
    expect(clock - pv.eta).toBeLessThan(STRATEGIC_TICK_MS);
    // 没有玩家在场：数值结算，结束后生成战报
    expect(B().battleIn(target)!.mode).toBe('numeric');
    await advance(async () => !B().battleIn(target));
    const [r] = await B().reportList(id);
    expect(r).toMatchObject({ systemId: target, mode: 'numeric', outcome: 'win' });
    // 驻守，再撤退回船坞
    ok(await S().setOrders(id, { fleetIds: [f.id], order: { kind: 'garrison', systemId: target } }));
    expect((await fleetOf(id, f.id)).status).toBe('garrison');
    ok(await S().setOrders(id, { fleetIds: [f.id], order: { kind: 'retreat' } }));
    await advance(async () => (await fleetOf(id, f.id)).status === 'docked');
    const back = await fleetOf(id, f.id);
    expect(back.status).toBe('docked');
    expect(back.squadrons.every((s) => s.hp === 1)).toBe(true);
  });

  it('battle in progress survives restart', async () => {
    const id = await player();
    const f = ok(await M().fleets.recruit(id, { typeKey: 'shuttle_spear', count: 16 }));
    ok(await S().setOrders(id, { fleetIds: [f.id], order: { kind: 'attack', systemId: f.systemId } }));
    for (let i = 0; i < 50 && !B().battleIn(f.systemId); i++) await sleep(10);
    for (let i = 0; i < 2; i++) {
      clock += 10_000;
      await B().tick();
    }
    const round = B().battleIn(f.systemId)!.saved.state.round;
    expect(round).toBe(2);
    await restart();
    const resumed = B().battleIn(f.systemId)!;
    expect(resumed.saved.state.round).toBe(round);
    expect((await fleetOf(id, f.id)).status).toBe('combat');
    await advance(async () => !B().battleIn(f.systemId));
    const [r] = await B().reportList(id);
    expect(r.outcome).toBe('win');
    expect((await fleetOf(id, f.id)).status).toBe('garrison');
  });
});
