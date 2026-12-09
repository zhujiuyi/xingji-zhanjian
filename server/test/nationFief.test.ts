import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FactionKey } from '@xj/shared/config/types';
import { WEEK_MS, weekStartOf } from '@xj/shared/formulas/faction';
import { strengthOf } from '@xj/shared/formulas/military';
import { contributionHirePerDay, nationForceCap, nationUpkeepPerDay } from '@xj/shared/formulas/nation';
import { devCapsOf } from '@xj/shared/formulas/territory';
import type { PlanetDef } from '@xj/shared/world/starMap';
import { playerStationIdOf } from '@xj/shared/formulas/structure';
import type { FleetLoanListView, ForceQuotaView, NationFiefEntry, NationView } from '@xj/shared/nation/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { auditOf } from '../src/audit/index';
import { openDb, type Db } from '../src/db/db';
import { addBalance, balanceOf } from '../src/db/repos/walletRepo';
import { addContribution } from '../src/faction/factionRepo';
import { GameServer } from '../src/game';
import { insertSquadron } from '../src/military/fleetRepo';
import { militaryOf } from '../src/military/index';
import { insertFactionFleet } from '../src/military/shipyardRepo';
import { nationOf } from '../src/nation/index';
import { controlOf, territoryOf } from '../src/territory/index';
import { devStates } from '../src/territory/planetDevRepo';
import { gmPoolAdd, gmRankSet } from '../src/tools/gmTerritory';
import { giveRank } from './factionHelpers';
import { makePlayer, map } from './gameHelpers';
import { pack, seededRng } from './helpers';
import type { BaronCorp } from './territoryHelpers';
import { addPlanets, foundNation, joinVassal, type NationFixture } from './warHelpers';

const HOUR = 3_600_000;
const DAY = 86_400_000;
let clock = Date.UTC(2026, 11, 22, 12, 0, 0);
let game: GameServer;
let db: Db;
const adv = (ms: number) => {
  clock += ms;
};

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(23), log: () => {}, now: () => clock });
  await game.start();
  await territoryOf(game).ensureInitialized();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const N = () => nationOf(game);
const PD = () => territoryOf(game).planetDev!;
const K = pack.nation;
const ok = <T>(r: T | Fail): T => {
  if (r && typeof r === 'object' && 'code' in (r as object) && typeof (r as Fail).code === 'string') throw new Error(JSON.stringify(r));
  return r as T;
};
/** 只加可用贡献（不动累计，免得爵位变化；流水来源 gm） */
const grantAvailable = (charId: number, faction: string, n: number) =>
  db.tx((q) => addContribution(q, { ownerType: 'character', ownerId: charId, faction: faction as FactionKey, deltaCumulative: 0, deltaAvailable: n, source: 'gm', at: clock }));
const available = async (ownerType: string, ownerId: number, key: string) =>
  Number((await db.query<{ available: number }>(`select available from contribution_account where owner_type = $1 and owner_id = $2 and faction_key = $3`, [ownerType, ownerId, key]))[0]?.available ?? 0);
const treasury = async (id: number) => Number(await balanceOf(db, 'playerFaction', id));
const arrears = async (id: number) => Number((await db.query<{ arrears: number }>(`select arrears from player_faction where id = $1`, [id]))[0].arrears);
/** 人口方向上限至少 3 级的星球（税收、兵力上限测试用） */
const popAtLeast3 = (p: PlanetDef) => devCapsOf(p.potentials, pack.planetDev).pop >= 3;
const spear = 'shuttle_spear';
const spearStr = () => strengthOf(pack.ships[spear].class);

let A: NationFixture;
let V: BaronCorp;

describe('M6 分封、贡赋、维持费与兵力', () => {
  it('player faction tribute to faction pool', async () => {
    A = await foundNation(game, adv);
    V = await joinVassal(game, A, { rank: 3 });
    const low = await joinVassal(game, A, { rank: 2 });
    const [p2] = await addPlanets(game, A.key, 1, popAtLeast3);
    const lead = A.corp.leader;
    // 爵位门槛：勋士军团长不能受封星球（男爵起）
    expect(await N().org.action(lead, { action: 'enfeoff', kind: 'planet', targetId: p2.id, corpId: low.corpId })).toMatchObject({ code: 'NO_PERMISSION', params: { reason: 'rank', need: 3 } });
    // 不是本势力控制的星球不能封
    const other = Object.values(map.planets).find((p) => controlOf(game).planetController(p.id) === 'xuanqiong')!;
    expect(await N().org.action(lead, { action: 'enfeoff', kind: 'planet', targetId: other.id, corpId: V.corpId })).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'notControlled' } });
    // 非领袖不能分封
    expect(await N().org.action(V.leader, { action: 'enfeoff', kind: 'planet', targetId: p2.id, corpId: V.corpId })).toMatchObject({ code: 'NO_PERMISSION' });
    const r = ok(await N().org.action(lead, { action: 'enfeoff', kind: 'planet', targetId: p2.id, corpId: V.corpId })) as { fiefs: NationFiefEntry[] };
    const e = r.fiefs.find((f) => f.kind === 'planet' && f.targetId === p2.id)!;
    expect(e).toMatchObject({ holder: { corpId: V.corpId }, standard: 500, range: { min: 250, max: 1_000 }, coinShare: 0, revokeAt: null });
    // 贡赋费率：贡献在标准的 0.5～2 倍内，游戏币比例 0～0.5
    expect(await N().org.action(lead, { action: 'tributeRate', fiefId: e.fiefId!, contribution: 2_000, coinShare: 0.2 })).toMatchObject({ code: 'INVALID_INPUT', params: { field: 'contribution' } });
    expect(await N().org.action(lead, { action: 'tributeRate', fiefId: e.fiefId!, contribution: 800, coinShare: 0.6 })).toMatchObject({ code: 'INVALID_INPUT', params: { field: 'coinShare' } });
    ok(await N().org.action(lead, { action: 'tributeRate', fiefId: e.fiefId!, contribution: 800, coinShare: 0.2 }));
    const v = ok(await N().service.view(lead)) as NationView;
    expect(v.fiefs!.find((f) => f.fiefId === e.fiefId)).toMatchObject({ tributeContribution: 800, coinShare: 0.2 });

    // 游戏币部分：封臣星球每小时的税收按 20% 即时转入金库
    await db.tx((q) => PD().setLevel(q, p2.id, 'pop', 3));
    adv(3 * HOUR);
    const corp0 = Number(await balanceOf(db, 'corp', V.corpId));
    const t0 = await treasury(A.id);
    await PD().settleTax(clock);
    const corpGain = Number(await balanceOf(db, 'corp', V.corpId)) - corp0;
    const tGain = (await treasury(A.id)) - t0;
    expect(tGain).toBeGreaterThan(0);
    expect(tGain).toBe(Math.floor((corpGain + tGain) * 0.2));

    // 贡献部分：下一个周一出账单，从封臣军团贡献池扣，直属上级是势力 → 全额进公共贡献库
    await gmPoolAdd(game, V.corpId, 1_000);
    clock = weekStartOf(clock) + WEEK_MS + 1_000;
    const pool0 = await N().service.poolAvailable(db, A.id);
    const rep = await territoryOf(game).tribute!.settleWeek(weekStartOf(clock));
    expect(rep.billIds.length).toBeGreaterThanOrEqual(1);
    expect((await N().service.poolAvailable(db, A.id)) - pool0).toBe(800);
    expect(await available('corpPool', V.corpId, A.key)).toBe(200);
    const [bill] = await db.query<{ status: string; contribution_due: number }>(`select status, contribution_due from tribute_bill where fief_id = $1`, [e.fiefId]);
    expect(bill).toMatchObject({ status: 'paid' });
    expect(Number(bill.contribution_due)).toBe(800);

    // 领袖收回：24 小时后生效，之后归势力直辖
    ok(await N().org.action(lead, { action: 'revoke', fiefId: e.fiefId! }));
    const fr = (await territoryOf(game).fiefs.fiefById(db, e.fiefId!))!;
    expect(fr.revoke_at).toBe(clock + K.tribute.revokeDelayS * 1_000);
    adv(DAY - 1_000);
    expect(await N().fiefs.revokesDue(clock)).toBe(0);
    adv(2_000);
    expect(await N().fiefs.revokesDue(clock)).toBe(1);
    expect((await territoryOf(game).fiefs.fiefById(db, e.fiefId!))!.holder_type).toBeNull();
    expect((await N().fiefs.directRule(db)).find((d) => d.factionId === A.id)!.planets.map((x) => x.planetId)).toContain(p2.id);

    const audit = await auditOf(game).audit.run(clock);
    expect(audit.alerts).toEqual([]);
  });

  it('upkeep S11 scales with planets', async () => {
    const [p3] = await addPlanets(game, A.key, 3, popAtLeast3);
    await db.tx((q) => PD().setLevel(q, p3.id, 'pop', 2));
    const n = (await controlOf(game).planetsOfQ(db, A.key)).length;
    expect(n).toBe(5);
    await db.tx((q) => addBalance(q, 'playerFaction', A.id, 1_000_000, 'F10', undefined, clock));
    const day = Math.floor(clock / DAY);
    const t0 = await treasury(A.id);
    await N().upkeep.settle(day);
    const due = nationUpkeepPerDay(K, 5);
    expect(due).toBe(Math.round(5 * 20_000 * (1 + 0.05 * 4)));
    expect(t0 - (await treasury(A.id))).toBe(due);
    // 同一天只扣一次
    await N().upkeep.settle(day);
    expect(t0 - (await treasury(A.id))).toBe(due);

    // 金库不足：先扣到 0，差额记欠款
    const left = await treasury(A.id);
    await db.tx((q) => addBalance(q, 'playerFaction', A.id, -(left - 50_000), 'S16', undefined, clock));
    await N().upkeep.settle(day + 1);
    expect(await treasury(A.id)).toBe(0);
    expect(await arrears(A.id)).toBe(due - 50_000);
    const v = ok(await N().service.view(A.corp.leader)) as NationView;
    expect(v.treasury).toEqual({ balance: 0, arrears: due - 50_000 });
    expect(v.upkeepPerDay).toBe(due);

    // 直辖星球的税收进金库，先抵欠款
    const owe0 = await arrears(A.id);
    adv(2 * HOUR);
    await PD().settleTax(clock);
    // 这段税收（直辖星球从上次结算起的几天）多于欠款：欠款抵清，余下的留在金库
    expect(owe0).toBeGreaterThan(0);
    expect(await arrears(A.id)).toBe(0);
    expect(await treasury(A.id)).toBeGreaterThan(0);

    // 兵力上限 = Σ（10 + 人口等级 × 10）
    const ids = await controlOf(game).planetsOfQ(db, A.key);
    const pop = new Map((await devStates(db, ids)).map((s) => [s.planet_id, s.levels.pop]));
    const cap = nationForceCap(ids.map((id) => pop.get(id) ?? 0));
    expect(cap).toBe(5 * 10 + 3 * 10 + 2 * 10);
    expect(v.force).toMatchObject({ cap, quotaAllocated: 0 });
  });

  it('quota respects rank tiers', async () => {
    await db.tx((q) => addBalance(q, 'playerFaction', A.id, 5_000_000, 'F10', undefined, clock));
    await N().upkeep.payArrears(db, A.id);
    await grantAvailable(V.leader, A.key, 1_000);
    const va0 = await available('character', V.leader, A.key);
    const spent = async () => va0 - (await available('character', V.leader, A.key));
    const price = K.quota.pricePerWeek.default;
    // 男爵：护卫档 6 兵力点
    const q0 = ok(await N().quota.handle(V.leader, { action: 'query' })) as ForceQuotaView;
    expect(q0).toMatchObject({ corpId: V.corpId, points: 0, maxPoints: 6 });
    expect(await N().quota.handle(V.leader, { action: 'apply', points: 7 })).toMatchObject({ code: 'INVALID_INPUT', params: { field: 'points', max: 6 } });
    let q1 = ok(await N().quota.handle(V.leader, { action: 'apply', points: 6 })) as ForceQuotaView;
    expect(q1).toMatchObject({ points: 6, pricePerWeek: price, paidUntil: clock + WEEK_MS });
    expect(await spent()).toBe(price * 6);
    // 子爵：中队档 40
    await gmRankSet(game, V.leader, 4);
    const va1 = await available('character', V.leader, A.key);
    q1 = ok(await N().quota.handle(V.leader, { action: 'apply', points: 40 })) as ForceQuotaView;
    expect(q1).toMatchObject({ points: 40, maxPoints: 40 });
    expect(va1 - (await available('character', V.leader, A.key))).toBe(price * 40);
    // 主体军团不申领
    expect(await N().quota.handle(A.corp.leader, { action: 'apply', points: 6 })).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'mainCorp' } });

    // 上限：另一个公爵附庸只能申领剩余部分
    const cap = await N().upkeep.forceCap(db, A.id);
    const W = await joinVassal(game, A, { rank: 7 });
    // 军团长的可用贡献只够付一周（续扣时付不起）
    const wHave = await available('character', W.leader, A.key);
    await db.tx((q) => addContribution(q, { ownerType: 'character', ownerId: W.leader, faction: A.key as FactionKey, deltaCumulative: 0, deltaAvailable: price * (cap - 40) - wHave, source: 'gm', at: clock }));
    expect(await N().quota.handle(W.leader, { action: 'apply', points: cap - 39 })).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'forceCap' } });
    ok(await N().quota.handle(W.leader, { action: 'apply', points: cap - 40 }));
    const v = ok(await N().service.view(A.corp.leader)) as NationView;
    expect(v.force).toMatchObject({ cap, quotaAllocated: cap });
    expect(v.corps.find((c) => c.corpId === V.corpId)?.quotaPoints).toBe(40);
    // 船坞招募的上限：直属可用 = 上限 − 配额；配额招募 = 该军团的配额
    expect(await N().upkeep.limitOf(db, A.id, null)).toEqual({ cap: 0, used: 0 });
    expect(await N().upkeep.limitOf(db, A.id, V.corpId)).toEqual({ cap: 40, used: 0 });

    // 一周后续扣：V 的军团长贡献够 → 续一周；W 的扣不到 → 取消
    const va2 = await available('character', V.leader, A.key);
    adv(WEEK_MS + 1_000);
    expect(await N().quota.renewDue(clock)).toBe(1);
    expect(ok(await N().quota.handle(V.leader, { action: 'query' })) as ForceQuotaView).toMatchObject({ points: 40, paidUntil: q1.paidUntil + WEEK_MS });
    expect(va2 - (await available('character', V.leader, A.key))).toBe(price * 40);
    expect(ok(await N().quota.handle(W.leader, { action: 'query' })) as ForceQuotaView).toMatchObject({ points: 0 });
  });

  it('fleet loan charges daily', async () => {
    const fleetId = await db.tx(async (q) => {
      const id = await insertFactionFleet(q, { factionId: A.id, name: '借用测试舰队', systemId: A.planet.systemId, stationId: playerStationIdOf(A.core), at: clock });
      await insertSquadron(q, { fleetId: id, typeKey: spear, count: 2, at: clock });
      return id;
    });
    const strength = 2 * spearStr();
    const price = K.loan.pricePerDay.default;
    const daily = price * strength;
    await grantAvailable(V.leader, A.key, daily * 3);
    const a0 = await available('character', V.leader, A.key);
    const list = ok(await N().loan.handle(V.leader, { action: 'query' })) as FleetLoanListView;
    expect(list.fleets.find((f) => f.fleetId === fleetId)).toMatchObject({ strength });
    expect(list).toMatchObject({ maxPoints: 40, pricePerDay: price, maxDays: K.loan.maxDays });
    expect(await N().loan.handle(V.leader, { action: 'borrow', fleetId, days: K.loan.maxDays + 1 })).toMatchObject({ code: 'INVALID_INPUT', params: { field: 'days' } });
    const r = ok(await N().loan.handle(V.leader, { action: 'borrow', fleetId, days: 2 })) as FleetLoanListView;
    const loan = r.loans.find((l) => l.fleetId === fleetId)!;
    expect(loan).toMatchObject({ borrowerId: V.leader, strength, pricePerDay: price, paidUntil: clock + DAY, status: 'active' });
    expect(a0 - (await available('character', V.leader, A.key))).toBe(daily);
    expect(await N().loan.borrowerOf(db, fleetId)).toBe(V.leader);
    // 同一支舰队不能同时借给两个人
    expect(await N().loan.handle(A.corp.leader, { action: 'borrow', fleetId, days: 1 })).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'onLoan' } });
    // 第二天续扣
    adv(DAY + 1_000);
    expect(await N().loan.renewDue(clock)).toBe(0);
    expect(a0 - (await available('character', V.leader, A.key))).toBe(daily * 2);
    // 借期到：结束，不再扣
    adv(DAY);
    expect(await N().loan.renewDue(clock)).toBe(1);
    expect(a0 - (await available('character', V.leader, A.key))).toBe(daily * 2);
    expect(await N().loan.borrowerOf(db, fleetId)).toBeNull();
    const done = ok(await N().loan.handle(V.leader, { action: 'query' })) as FleetLoanListView;
    expect(done.loans.find((l) => l.id === loan.id)?.status).toBe('expired');
  });

  it('contribution hire 10 per strength point', async () => {
    const p = await makePlayer(game, '贡献雇主');
    const id = p.characterId;
    await giveRank(game, id, 5);
    await grantAvailable(id, 'xuanqiong', 10_000);
    const F = militaryOf(game).fleets;
    const a0 = await available('character', id, 'xuanqiong');
    const w0 = Number(await balanceOf(db, 'character', id));
    const f = ok(await F.recruit(id, { typeKey: spear, count: 4, payWith: 'contribution' }));
    const per = (n: number) => contributionHirePerDay(K, n * spearStr());
    expect(per(4)).toBe(Math.max(100, 10 * 4 * spearStr()));
    expect(a0 - (await available('character', id, 'xuanqiong'))).toBe(per(4));
    expect(Number(await balanceOf(db, 'character', id))).toBe(w0);
    // 加船：只补差额
    ok(await F.recruit(id, { typeKey: spear, count: 2, fleetId: f.id }));
    expect(a0 - (await available('character', id, 'xuanqiong'))).toBe(per(6));
    // 次日续租按兵力点扣贡献
    adv(DAY + 1_000);
    await F.collectRent();
    expect(a0 - (await available('character', id, 'xuanqiong'))).toBe(per(6) * 2);
    expect(Number(await balanceOf(db, 'character', id))).toBe(w0);
    // 玩家势力成员不能用贡献雇佣
    expect(await F.recruit(V.leader, { typeKey: spear, count: 1, payWith: 'contribution' })).toMatchObject({ code: expect.any(String) });
    const audit = await auditOf(game).audit.run(clock);
    expect(audit.alerts).toEqual([]);
  });
});
