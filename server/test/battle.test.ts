import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildSquad, resolveRound, type BForce, type BSide, type BState } from '@xj/shared/formulas/battle';
import type { BattleReport, FleetInfo } from '@xj/shared/military/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { strategicDistances } from '@xj/shared/formulas/strategic';
import { openDb, type Db } from '../src/db/db';
import { addBalance, balanceOf, walletKeyOf } from '../src/db/repos/walletRepo';
import { GameServer } from '../src/game';
import { battlesOf } from '../src/battle/index';
import { militaryOf } from '../src/military/index';
import { strategicOf } from '../src/strategic/index';
import { makePlayer, map } from './gameHelpers';
import { giveRank, M3_HIRE_RANK } from './factionHelpers';
import { makeSystem, offset, origin, pack, seededRng } from './helpers';

let clock = Date.UTC(2026, 11, 12, 12, 0, 0);
let game: GameServer;
let db: Db;

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(3), log: () => {}, now: () => clock });
  await game.start();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const B = () => battlesOf(game);
const F = () => militaryOf(game).fleets;
const S = () => strategicOf(game);
const ok = <T>(r: T | Fail): T => {
  if (r && typeof r === 'object' && 'code' in (r as object)) throw new Error(JSON.stringify(r));
  return r as T;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(pred: () => boolean | Promise<boolean>, n = 100) {
  for (let i = 0; i < n && !(await pred()); i++) await sleep(10);
}
let seq = 0;
async function player(money = 50_000_000) {
  const p = await makePlayer(game, `战将${++seq}`);
  await giveRank(game, p.characterId, M3_HIRE_RANK);
  await db.tx((q) => addBalance(q, 'character', p.characterId, money, 'F10'));
  return p.characterId;
}
const fleetOf = async (charId: number, id: number): Promise<FleetInfo | undefined> => (await F().overview(charId)).fleets.find((f) => f.id === id);
/** 推进时钟，每次 10 s：战略层行军 + 战斗一轮。 */
async function advance(pred: () => Promise<boolean>, n = 200) {
  for (let i = 0; i < n && !(await pred()); i++) {
    clock += 10_000;
    await S().advance();
    await B().tick();
  }
}

// —— 标定：同一批对局的实时模拟（AI 对 AI）和数值结算（7.6） ——
const fitOf = (t: string) => Object.values(pack.fittings).find((f) => f.shipType === t && f.key.endsWith('_std'))?.key ?? Object.values(pack.fittings).find((f) => f.shipType === t)!.key;
const npcOf = (t: string) => Object.values(pack.npcs).find((n) => pack.fittings[n.fitting].shipType === t)!;

function realtime(a: [string, number], b: [string, number], seed: number) {
  const sys = makeSystem(seededRng(seed));
  const sa = sys.ai.createSquadron(sys, { name: 'a', owner: 1, side: 'player', fitting: fitOf(a[0]), count: a[1], pos: origin(), skillLevel: 3 });
  const npc = npcOf(b[0]);
  const sb = sys.ai.createSquadron(sys, { name: 'b', owner: null, side: 'unflagged', fitting: npc.fitting, count: b[1], pos: offset(15_000), npcKey: npc.key, skillLevel: npc.crewGrade === 'recruit' ? 2 : 3, crewGrade: npc.crewGrade });
  const aliveOf = (ids: number[]) => ids.filter((id) => sys.ship(id)).length;
  const hpSum = () => [...sa.shipIds, ...sb.shipIds].reduce((n, id) => { const s = sys.ship(id); return n + (s ? s.hp.shield + s.hp.armor + s.hp.structure : 0); }, 0);
  const full = hpSum();
  let t0: number | null = null;
  let t = 0;
  for (; t < 1800; t++) {
    sys.step(1);
    if (t0 == null && hpSum() < full - 1) t0 = t;
    if (!aliveOf(sa.shipIds) || !aliveOf(sb.shipIds)) break;
  }
  return { a: aliveOf(sa.shipIds), b: aliveOf(sb.shipIds), t: t - (t0 ?? 0) };
}

function numeric(a: [string, number], b: [string, number], seed: number) {
  const force = (fleetId: number | null, ownerId: number | null): BForce => ({ fleetId, ownerId, commanderId: null, damageK: 1, hpK: 1, resist: 0, retreatAt: 1, priority: 'large', startPower: 1, withdrawing: null, gone: false });
  const side = (t: string, n: number, fleetId: number | null, ownerId: number | null): BSide => ({
    label: '', forces: [force(fleetId, ownerId)],
    squads: [buildSquad(pack, { id: fleetId ?? -1, fleetId, ownerId, typeKey: t, count: n, npcKey: fleetId == null ? npcOf(t).key : undefined })!],
    waves: [],
  });
  const st: BState = { round: 0, sides: [side(a[0], a[1], 1, 1), side(b[0], b[1], null, null)], events: [], kills: [], replay: [], damageByOwner: {}, ended: null, startDistance: 15_000 };
  let s = seed;
  const rand = () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648;
  while (!resolveRound(st, rand) && st.round < 200);
  return { a: st.sides[0].squads[0].ships.length, b: st.sides[1].squads[0].ships.length, t: (st.finishedAt ?? st.round * 10) - (st.firstDamageAt ?? 0) };
}

describe('M3 数值结算与战报', () => {
  it('resolve matches realtime within tolerance', () => {
    const cases: [[string, number], [string, number]][] = [
      [['shuttle_spear', 20], ['waylayer', 20]],
      [['shuttle_spear', 20], ['blade_tooth', 10]],
    ];
    for (const [a, b] of cases) {
      const rt = Array.from({ length: 12 }, (_, i) => realtime(a, b, i + 1));
      const nu = Array.from({ length: 12 }, (_, i) => numeric(a, b, i + 1));
      const win = (r: { a: number; b: number }) => (r.b === 0 && r.a > 0 ? 'a' : 'b');
      const avg = (xs: number[]) => xs.reduce((x, y) => x + y, 0) / xs.length;
      // 胜方一致率 ≥ 90%
      const rtWin = rt.map(win);
      const same = nu.map(win).filter((w, i) => w === rtWin[i]).length / rt.length;
      expect(same).toBeGreaterThanOrEqual(0.9);
      // 损失占比（我方损失 / 双方损失之和）偏差 ≤ 15 个百分点；时长偏差 ≤ 25%（实时从第一次命中算起）
      const share = (rs: { a: number; b: number }[]) => avg(rs.map((r) => (a[1] - r.a) / (a[1] - r.a + b[1] - r.b)));
      expect(Math.abs(share(rt) - share(nu))).toBeLessThanOrEqual(0.15);
      const tr = avg(rt.map((r) => r.t));
      expect(Math.abs(avg(nu.map((r) => r.t)) - tr) / tr).toBeLessThanOrEqual(0.25);
    }
  });

  it('pve attack resolves numerically pays bounty and writes report', async () => {
    const id = await player();
    const f = ok(await F().recruit(id, { typeKey: 'shuttle_spear', count: 16 }));
    const [cmd] = await militaryOf(game).commanders.poolFor(id);
    ok(await militaryOf(game).commanders.hire(id, cmd.id));
    ok(await militaryOf(game).commanders.assign(id, { commanderId: cmd.id, fleetId: f.id }));
    const before = await balanceOf(db, 'character', id);
    ok(await S().setOrders(id, { fleetIds: [f.id], order: { kind: 'attack', systemId: f.systemId } }));
    await until(() => !!B().battleIn(f.systemId));
    expect(B().battleIn(f.systemId)?.mode).toBe('numeric');
    expect((await fleetOf(id, f.id))!.status).toBe('combat');
    const ended: { reportId: number; winner: string }[] = [];
    game.events.on('battleEnded', (e) => {
      ended.push(e);
    });
    await advance(async () => ended.length > 0);
    expect(ended[0].winner).toBe('a');
    expect(B().siteAvailable(f.systemId)).toBe(false);
    const after = (await fleetOf(id, f.id))!;
    expect(after.status).toBe('garrison');
    // 两波 NPC：4 劫掠艇 + 2 截道者，然后 4 刃齿
    const bounty = 4 * 600 + 2 * 600 + 4 * 1200;
    const [paid] = await db.query<{ amount: number }>(`select amount from wallet_ledger where wallet_key = $1 and code = 'F01'`, [walletKeyOf('character', id)]);
    expect(paid.amount).toBe(bounty);
    expect((await balanceOf(db, 'character', id)) - before).toBe(bounty);
    const list = await B().reportList(id);
    expect(list[0]).toMatchObject({ outcome: 'win', mode: 'numeric', theirLossShips: 10 });
    const r = (await B().report(id, list[0].id)) as BattleReport;
    expect(r.sides[1].label).toBe('无旗者');
    expect(r.sides[1].startShips).toBe(10);
    expect(r.sides[0].startShips).toBe(16);
    expect(r.kills?.filter((kill) => kill.side === 'b')).toHaveLength(10);
    expect(r.kills?.some((kill) => kill.wreckId != null)).toBe(true);
    expect(r.kills?.find((kill) => kill.wreckId != null)?.loot).toEqual(expect.any(Array));
    expect(r.sides[1].lostValue).toBe(r.sides[1].startValue);
    expect(r.sides[0].squadrons?.[0]).toMatchObject({ start: 16, damageDealt: expect.any(Number) });
    expect(r.sides[0].endShips).toBe(after.squadrons.reduce((n, s) => n + s.count, 0));
    expect(r.events.some((e) => e.text.includes('增援到达'))).toBe(true);
    expect(r.replay.length).toBeGreaterThan(2);
    expect(r.sides[0].commanderXp).toEqual([{ commanderId: cmd.id, xp: expect.any(Number) }]);
    expect((await F().overview(id)).commanders[0].xp).toBe(r.sides[0].commanderXp[0].xp);
  });

  it('losing fleet retreats at its threshold and docks', async () => {
    const a = await player();
    const b = await player();
    const fa = ok(await F().recruit(a, { typeKey: 'shuttle_spear', count: 20 }));
    const fb = ok(await F().recruit(b, { typeKey: 'shuttle_spear', count: 6 }));
    ok(await F().setTactics(b, { fleetId: fb.id, tactics: { retreatAt: 0.3 } }));
    const d = strategicDistances(map, fa.systemId);
    const low = [...d.entries()].filter(([s]) => map.systems[s].band === 'low').sort((x, y) => x[1] - y[1] || x[0] - y[0])[0][0];
    ok(await S().setOrders(b, { fleetIds: [fb.id], order: { kind: 'move', systemId: low } }));
    await advance(async () => (await fleetOf(b, fb.id))!.systemId === low && (await fleetOf(b, fb.id))!.status === 'garrison');
    ok(await S().setOrders(a, { fleetIds: [fa.id], order: { kind: 'attack', targetFleetId: fb.id } }));
    await advance(async () => !!B().battleIn(low));
    expect(B().battleIn(low)).toBeDefined();
    await advance(async () => !B().battleIn(low));
    const reports = await B().reportList(b);
    expect(reports[0]).toMatchObject({ outcome: 'loss' });
    const r = (await B().report(b, reports[0].id))!;
    expect(r.events.some((e) => e.text.includes('触发撤退'))).toBe(true);
    const left = await fleetOf(b, fb.id);
    expect(left).toBeDefined();
    expect(left!.squadrons[0].count).toBeLessThan(6);
    await advance(async () => (await fleetOf(b, fb.id))!.status === 'docked');
    expect((await fleetOf(b, fb.id))!.status).toBe('docked');
    expect((await B().reportList(a))[0]).toMatchObject({ outcome: 'win', id: reports[0].id });
  });
});
