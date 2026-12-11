import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FactionKey } from '@xj/shared/config/types';
import { combatPower } from '@xj/shared/formulas/battle';
import { hullCombatOf } from '@xj/shared/formulas/military';
import { DAY_MS } from '@xj/shared/formulas/war';
import type { PolityKey } from '@xj/shared/nation/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import type { WarPartyKey } from '@xj/shared/war/types';
import { auditOf } from '../src/audit/index';
import { openDb, type Db } from '../src/db/db';
import { addBalance, balanceOf } from '../src/db/repos/walletRepo';
import { GameServer } from '../src/game';
import { controlOf } from '../src/territory/control';
import { territoryOf } from '../src/territory/index';
import { warOf, type WarRow } from '../src/war/index';
import { map, TestClient } from './gameHelpers';
import { pack, seededRng } from './helpers';
import { baronCorp, type BaronCorp } from './territoryHelpers';

/**
 * M6 任务 9：外交与宣战。一个游戏实例、注入时钟只往前走；玩家势力直接按骨架约定写 player_faction（任务 5 并行实现中）。
 */
const W0 = Date.UTC(2026, 11, 16, 12, 0, 0);
const HOUR = 3_600_000;
const CFG = pack.war;

let clock = W0;
let game: GameServer;
let db: Db;
let port = 0;
const logs: string[] = [];

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(9), log: (m) => logs.push(m), now: () => clock });
  port = await game.start();
  await territoryOf(game).ensureInitialized();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const M = () => warOf(game);
const C = () => controlOf(game);
const isFail = (r: unknown): r is Fail => !!r && typeof r === 'object' && 'code' in (r as object) && typeof (r as Fail).code === 'string';
const ok = <R>(r: R | Fail): R => {
  if (isFail(r)) throw new Error(JSON.stringify(r));
  return r as R;
};
const advance = async (ms: number) => {
  clock += ms;
  await M().scan(clock);
  await M().idle();
};

interface Nation extends BaronCorp {
  id: number;
  key: `pf:${number}`;
}
let nseq = 0;
/** 玩家势力：男爵军团 + player_faction 行（主体军团、领袖效忠 pf:<编号>）；founded 缺省为 8 天前；金库 treasury */
async function nation(o: { founded?: number; treasury?: number } = {}): Promise<Nation> {
  const c = await baronCorp(game, { name: `领袖${++nseq}` });
  const founded = o.founded ?? clock - 8 * DAY_MS;
  const [r] = await db.query<{ id: number }>(
    `insert into player_faction (name, leader_id, main_corp_id, founding_kind, founded_at, created_at, updated_at) values ($1, $2, $3, 'unowned', $4, $4, $4) returning id`,
    [`测试国${nseq}`, c.leader, c.corpId, founded],
  );
  const id = Number(r.id);
  const key = `pf:${id}` as const;
  await db.query(`update corp set faction_key = $2 where id = $1`, [c.corpId, key]);
  await db.query(`update character set loyalty = $2 where id = $1`, [c.leader, key]);
  if (o.treasury) await fund(id, o.treasury);
  return { ...c, id, key };
}
const fund = (id: number, n: number) => db.tx((q) => addBalance(q, 'playerFaction', id, n, 'F10', undefined, clock));
const treasury = (id: number) => balanceOf(db, 'playerFaction', id);

/** 还没有控制者、不锁定、不是首府的星球 */
const used = new Set<number>();
function freePlanets(n: number, opts: { capital?: boolean } = {}): number[] {
  const out: number[] = [];
  for (const p of Object.values(map.planets)) {
    const sys = map.systems[p.systemId];
    if (used.has(p.id) || C().planetController(p.id) != null || C().isLocked(p.systemId)) continue;
    const isCap = sys.capitalPlanetId === p.id;
    if (!!opts.capital !== isCap) continue;
    if (isCap && map.regions[sys.regionId].capitalSystemId === sys.id) continue;
    out.push(p.id);
    used.add(p.id);
    if (out.length === n) break;
  }
  return out;
}
/** 某 NPC 势力封地区的普通星球 */
function npcPlanet(f: FactionKey): number {
  const p = Object.values(map.planets).find((x) => {
    const sys = map.systems[x.systemId];
    return !used.has(x.id) && C().planetController(x.id) === f && map.regions[sys.regionId].zone === 'fief' && sys.capitalPlanetId !== x.id && !C().isLocked(sys.id);
  })!;
  used.add(p.id);
  return p.id;
}
async function setController(ids: number[], to: PolityKey, reason: 'gm' | 'capture'): Promise<void> {
  const u = await db.tx((q) => C().setPlanetsController(q, ids, to, reason, clock));
  C().publish(u);
  await M().idle();
}
const warRow = async (id: number) => (await db.query<WarRow>(`select * from war where id = $1`, [id]))[0];
async function auditClean(): Promise<void> {
  const r = await auditOf(game).audit.run(clock);
  expect(r.alerts).toEqual([]);
  expect(logs.filter((m) => /出错|异常/.test(m))).toEqual([]);
}
/** 宣战并推进到开战（准备金先充好） */
async function startWar(a: Nation, target: PolityKey): Promise<number> {
  const fee = target.startsWith('pf:') ? CFG.declare.nation.fee : CFG.declare.npc.fee;
  await fund(a.id, fee);
  const r = ok(await M().diplomacy.declareWar(a.leader, target));
  await advance(CFG.declare.npc.prepareS * 1000);
  expect((await warRow(r.warId)).status).toBe('active');
  return r.warId;
}

describe('外交与宣战（M6 任务 9）', () => {
  it('declare war on npc needs 7 days and 10m', async () => {
    const n = await nation({ founded: clock });
    // 成立不满 7 天
    expect((await M().diplomacy.declareWar(n.leader, 'xuanqiong')) as Fail).toMatchObject({ code: 'ON_COOLDOWN', params: { reason: 'nationTooYoung' } });
    await advance(7 * DAY_MS);
    // 金库不够 1,000 万
    await fund(n.id, CFG.declare.npc.fee - 1);
    expect((await M().diplomacy.declareWar(n.leader, 'xuanqiong')) as Fail).toMatchObject({ code: 'NOT_ENOUGH_MONEY' });
    await fund(n.id, 1);
    // 只有领袖能宣战
    const c = await TestClient.connect(port, n.username, n.password);
    const f = await c.request(MsgType.DiplomacyAction, { action: 'declareWar', target: 'xuanqiong' });
    expect(f.type).toBe(MsgType.Ok);
    const { warId, startsAt, fee } = f.payload as { warId: number; startsAt: number; fee: number };
    expect(fee).toBe(10_000_000);
    expect(startsAt).toBe(clock + 24 * HOUR);
    expect(await treasury(n.id)).toBe(0);
    const [led] = await db.query<{ amount: number; code: string; ref_type: string }>(
      `select amount, code, ref_type from wallet_ledger where wallet_key = $1 and code = 'S14'`,
      [`playerFaction:${n.id}:1`],
    );
    expect(led).toMatchObject({ amount: -10_000_000, code: 'S14', ref_type: 'war' });
    // 准备期 24 小时：之前不交战，之后交战
    expect(M().relation(n.key, 'xuanqiong')).toBe('preparing');
    clock += 24 * HOUR - 1;
    expect(M().atWar(n.key, 'xuanqiong')).toBe(false);
    clock += 1;
    expect(M().atWar(n.key, 'xuanqiong')).toBe(true);
    await M().scan(clock);
    expect((await warRow(warId)).status).toBe('active');
    expect(M().relation(n.key, 'xuanqiong')).toBe('war');
    // 重复宣战被拒
    await fund(n.id, CFG.declare.npc.fee);
    expect((await M().diplomacy.declareWar(n.leader, 'xuanqiong')) as Fail).toMatchObject({ code: 'ALREADY_TAKEN' });
    // 战争查询
    const wq = await c.request(MsgType.WarQuery, { warId });
    expect(wq.type).toBe(MsgType.Ok);
    expect((wq.payload as { wars: { status: string; weariness: number }[] }).wars[0]).toMatchObject({ status: 'active', weariness: 0 });
    c.close();
    await auditClean();
  });

  it('war score symmetric per 8.5', async () => {
    const A = await nation();
    const B = await nation();
    const [pa] = freePlanets(1);
    const [pb] = freePlanets(1);
    const [capB] = freePlanets(1, { capital: true });
    await setController([pa], A.key, 'gm');
    await setController([pb, capB], B.key, 'gm');
    const warId = await startWar(A, B.key);
    const w0 = await warRow(warId);
    const sideA = w0.side_a === A.key ? 'score_a' : 'score_b';
    const sideB = sideA === 'score_a' ? 'score_b' : 'score_a';
    // 攻占普通星球：攻方 +10；失去同样的目标对方得同样的分
    await setController([pb], A.key, 'capture');
    await setController([pa], B.key, 'capture');
    let w = await warRow(warId);
    expect(Number(w[sideA])).toBe(10);
    expect(Number(w[sideB])).toBe(10);
    // 星系首府 30
    await setController([capB], A.key, 'capture');
    w = await warRow(warId);
    expect(Number(w[sideA])).toBe(40);
    // 击毁：每 1,000 战力值 1 分，双方对称
    const typeKey = Object.keys(pack.ships).find((k) => hullCombatOf(pack, k) && combatPower(hullCombatOf(pack, k)!.ehp, hullCombatOf(pack, k)!.dps) > 0)!;
    const h = hullCombatOf(pack, typeKey)!;
    const pts = Math.round((combatPower(h.ehp, h.dps) / CFG.score.killPerPower) * 1000) / 1000;
    await game.events.emit('shipDestroyed', { shipId: 900_001, ownerId: B.leader, typeKey, fitted: [], systemId: 30_000_001, attackers: [{ charId: A.leader, damage: 1 }] });
    await game.events.emit('shipDestroyed', { shipId: 900_002, ownerId: A.leader, typeKey, fitted: [], systemId: 30_000_001, attackers: [{ charId: B.leader, damage: 1 }] });
    // 同一艘船的事件重复到达只计一次
    await game.events.emit('shipDestroyed', { shipId: 900_002, ownerId: A.leader, typeKey, fitted: [], systemId: 30_000_001, attackers: [{ charId: B.leader, damage: 1 }] });
    await M().idle();
    w = await warRow(warId);
    expect(Number(w[sideA])).toBeCloseTo(40 + pts, 6);
    expect(Number(w[sideB])).toBeCloseTo(10 + pts, 6);
    // 不在交战的双方不计分；GM / 和约割让（原因不是 capture）不计分
    const [pc] = freePlanets(1);
    await setController([pc], B.key, 'gm');
    await setController([pc], A.key, 'gm');
    expect(Number((await warRow(warId))[sideA])).toBeCloseTo(40 + pts, 6);
    await auditClean();
  });

  it('weariness accrues per 8.5', async () => {
    const n = await nation();
    await db.query(`insert into npc_faction_state (faction_key, power, updated_at) values ('yaoguang', 100000, $1) on conflict (faction_key) do update set power = 100000`, [clock]);
    const warId = await startWar(n, 'yaoguang');
    const start = Number((await warRow(warId)).starts_at);
    expect(Number((await warRow(warId)).weariness)).toBe(0);
    // 失去一颗星球 +3（玩家 +10 分、难度计数 +1）
    clock = start + HOUR;
    const t1 = clock;
    await setController([npcPlanet('yaoguang')], n.key, 'capture');
    let w = await warRow(warId);
    expect(Number(w.weariness)).toBeCloseTo(3, 6);
    expect(Number(w.planets_taken_a) + Number(w.planets_taken_b)).toBe(1);
    // 国力每损失 1% +2
    await M().recordNpcPowerLoss(warId, 1000);
    expect(Number((await warRow(warId)).weariness)).toBeCloseTo(5, 6);
    // 战争每持续 7 天 +5
    clock = start + 7 * DAY_MS;
    await M().scan(clock);
    expect(Number((await warRow(warId)).weariness)).toBeCloseTo(10, 6);
    // 连续 7 天没有交战 −10
    clock = t1 + 7 * DAY_MS;
    await M().scan(clock);
    expect(Number((await warRow(warId)).weariness)).toBeCloseTo(0, 6);
    // 第二周满 +5；查询视图与库一致
    clock = start + 14 * DAY_MS;
    await M().scan(clock);
    w = await warRow(warId);
    expect(Number(w.weariness)).toBeCloseTo(5, 6);
    const views = await M().warsOf(n.key);
    expect(views.find((v) => v.id === warId)?.weariness).toBeCloseTo(5, 6);
    await auditClean();
  });

  it('peace accepted per weariness rules', async () => {
    // —— 玩家领先：厌战度 < 40 拒绝，≥ 40 接受；NPC 赔款记 F08，停战 14 天 ——
    const n = await nation();
    const warId = await startWar(n, 'nomos');
    let w = await warRow(warId);
    const me = w.side_a === n.key ? 'a' : 'b';
    await M().recordScore(warId, me, 'gm', 20);
    const addW = (d: number) =>
      M().diplomacy.sys(async (q, fx, now) => {
        const row = (await q.query<WarRow>(`select * from war where id = $1 for update`, [warId]))[0];
        await M().state.addWeariness(q, fx, row, d, 'gm', now);
      });
    await addW(30);
    const demand = [{ kind: 'reparation' as const, payer: 'nomos' as const, payee: n.key, amount: 2_000_000 }];
    expect(ok(await M().treaty.proposePeace(n.leader, warId, demand)).status).toBe('rejected');
    // 要的超过领先分数（20 分 = 200 万）也拒绝
    await addW(15);
    expect(ok(await M().treaty.proposePeace(n.leader, warId, [{ ...demand[0], amount: 2_100_000 }])).status).toBe('rejected');
    const before = await treasury(n.id);
    expect(ok(await M().treaty.proposePeace(n.leader, warId, demand)).status).toBe('executed');
    expect(await treasury(n.id)).toBe(before + 2_000_000);
    w = await warRow(warId);
    expect(w).toMatchObject({ status: 'ended', end_kind: 'peace' });
    expect(M().relation(n.key, 'nomos')).toBe('truce');
    await fund(n.id, CFG.declare.npc.fee);
    expect((await M().diplomacy.declareWar(n.leader, 'nomos')) as Fail).toMatchObject({ code: 'ON_COOLDOWN', params: { reason: 'truce' } });
    clock += CFG.truceDays.npc * DAY_MS;
    await M().scan(clock);
    expect(M().relation(n.key, 'nomos')).toBe('neutral');

    // —— NPC 领先：厌战度 < 70 拒绝；≥ 70 由 NPC 开条件（先要赔款），玩家领袖接受后付 S14 ——
    const m = await nation({ treasury: 5_000_000 });
    const war2 = await startWar(m, 'oseria');
    const w2 = await warRow(war2);
    const me2 = w2.side_a === m.key ? 'a' : 'b';
    await M().recordScore(war2, me2 === 'a' ? 'b' : 'a', 'gm', 30);
    const addW2 = (d: number) =>
      M().diplomacy.sys(async (q, fx, now) => {
        const row = (await q.query<WarRow>(`select * from war where id = $1 for update`, [war2]))[0];
        await M().state.addWeariness(q, fx, row, d, 'gm', now);
      });
    await addW2(65);
    expect(ok(await M().treaty.proposePeace(m.leader, war2, [])).status).toBe('rejected');
    await addW2(10);
    const r = ok(await M().treaty.proposePeace(m.leader, war2, []));
    expect(r.status).toBe('countered');
    const [counter] = await db.query<{ proposer: string; terms: unknown }>(`select proposer, terms from treaty where id = $1`, [r.treatyId]);
    expect(counter.proposer).toBe('oseria');
    expect(counter.terms).toEqual([
      { kind: 'reparation', payer: m.key, payee: 'oseria', amount: 3_000_000 },
      { kind: 'truce', days: 14 },
    ]);
    const bal = await treasury(m.id);
    expect(ok(await M().treaty.respond(m.leader, r.treatyId, true)).status).toBe('executed');
    expect(await treasury(m.id)).toBe(bal - 3_000_000);
    expect((await warRow(war2)).status).toBe('ended');
    await auditClean();
  });

  it('treaty cedes planets once', async () => {
    const A = await nation();
    const B = await nation();
    const [p1, p2] = freePlanets(2);
    await setController([p1, p2], B.key, 'gm');
    const warId = await startWar(A, B.key);
    const w = await warRow(warId);
    await M().recordScore(warId, w.side_a === A.key ? 'a' : 'b', 'gm', 20);
    const events: string[] = [];
    game.events.on('controlChanged', (e) => {
      if (e.level === 'planet' && e.targetId === p1) events.push(`${e.reason}:${e.to}`);
    });
    const ended: number[] = [];
    game.events.on('warEnded', (e) => {
      if (e.warId === warId) ended.push(e.treatyId ?? 0);
    });
    const p = ok(
      await M().treaty.proposePeace(A.leader, warId, [
        { kind: 'cedePlanet', planetId: p1, from: B.key, to: A.key },
        { kind: 'truce', days: 10 },
      ]),
    );
    expect(p.status).toBe('proposed');
    // 只有接收方领袖能接受
    expect((await M().treaty.respond(A.leader, p.treatyId, true)) as Fail).toMatchObject({ code: 'NO_PERMISSION' });
    expect(ok(await M().treaty.respond(B.leader, p.treatyId, true)).status).toBe('executed');
    await M().idle();
    expect(C().planetController(p1)).toBe(A.key);
    expect(C().planetController(p2)).toBe(B.key);
    // 重复执行、重复接受都是空操作
    expect(await M().treaty.executeTreaty(p.treatyId)).toBe(false);
    expect((await M().treaty.respond(B.leader, p.treatyId, true)) as Fail).toMatchObject({ code: 'ALREADY_TAKEN' });
    // 新开一个实例（同一个库，模拟重启）再执行一次，也不会重复割让
    const g2 = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(10), log: (m) => logs.push(m), now: () => clock });
    await warOf(g2).ensureLoaded();
    expect(await warOf(g2).treaty.executeTreaty(p.treatyId)).toBe(false);
    await g2.shutdown();
    await M().idle();
    expect(events).toEqual([`treaty:${A.key}`]);
    expect(ended).toEqual([p.treatyId]);
    const [t] = await db.query<{ status: string }>(`select status from treaty where id = $1`, [p.treatyId]);
    expect(t.status).toBe('executed');
    // 割让不计战争分数；进入协商的停战期 10 天
    const w2 = await warRow(warId);
    expect(Number(w2.score_a) + Number(w2.score_b)).toBe(20);
    expect(M().relation(A.key, B.key)).toBe('truce');
    clock += 10 * DAY_MS;
    expect(M().relation(A.key, B.key)).toBe('neutral');
    await M().scan(clock);
    await auditClean();
  });

  it('amnesty merges territory', async () => {
    const n = await nation();
    const ps = freePlanets(2);
    await setController(ps, n.key, 'gm');
    const warId = await startWar(n, 'xuanqiong');
    const w = await warRow(warId);
    // 条件不满足时 NPC 不提出招安；分数领先 100 后可以
    expect(await M().offerAmnesty('xuanqiong', n.key)).toBeNull();
    await M().recordScore(warId, w.side_a === n.key ? 'a' : 'b', 'gm', CFG.amnesty.scoreLead);
    const tid = (await M().offerAmnesty('xuanqiong', n.key))!;
    expect(tid).toBeGreaterThan(0);
    const c = await TestClient.connect(port, n.username, n.password);
    const f = await c.request(MsgType.AmnestyRespond, { treatyId: tid, accept: true });
    expect(f.type).toBe(MsgType.Ok);
    c.close();
    await M().idle();
    // 领土并入、成为主体军团的封地
    for (const pid of ps) expect(C().planetController(pid)).toBe('xuanqiong');
    const fiefs = await db.query<{ target_id: number; faction_key: string; holder_type: string; holder_id: number }>(
      `select target_id, faction_key, holder_type, holder_id from fief where kind = 'planet' and target_id = any($1::bigint[]) order by target_id`,
      [ps],
    );
    expect(fiefs.map((f) => [Number(f.target_id), f.faction_key, f.holder_type, Number(f.holder_id)])).toEqual(
      [...ps].sort((a, b) => a - b).map((pid) => [pid, 'xuanqiong', 'corp', n.corpId]),
    );
    // 军团与领袖改效忠，领袖爵位下限侯爵
    const [corp] = await db.query<{ faction_key: string }>(`select faction_key from corp where id = $1`, [n.corpId]);
    expect(corp.faction_key).toBe('xuanqiong');
    const [ch] = await db.query<{ loyalty: string }>(`select loyalty from character where id = $1`, [n.leader]);
    expect(ch.loyalty).toBe('xuanqiong');
    const [rr] = await db.query<{ rank: number; frozen: boolean }>(`select rank, frozen from rank_record where character_id = $1 and faction_key = 'xuanqiong'`, [n.leader]);
    expect(Number(rr.rank)).toBeGreaterThanOrEqual(CFG.amnesty.leaderRank);
    expect(rr.frozen).toBe(false);
    // 玩家势力解散、战争以招安结束、只执行一次
    const [pf] = await db.query<{ status: string }>(`select status from player_faction where id = $1`, [n.id]);
    expect(pf.status).toBe('dissolved');
    expect(await warRow(warId)).toMatchObject({ status: 'ended', end_kind: 'amnesty' });
    expect(M().atWar(n.key, 'xuanqiong')).toBe(false);
    expect(await M().diplomacy.sys((q, fx, now) => M().treaty.executeAmnesty(q, fx, tid, now))).toBe(false);
    await auditClean();
  });

  it('corp war legal after 24h', async () => {
    const a = await baronCorp(game, { name: '宣战团长' });
    const b = await baronCorp(game, { name: '被宣战团长' });
    await db.tx((q) => addBalance(q, 'corp', a.corpId, 600_000, 'F10', undefined, clock, 1));
    const c = await TestClient.connect(port, a.username, a.password);
    const f = await c.request(MsgType.CorpWarAction, { action: 'declare', targetCorpId: b.corpId });
    expect(f.type).toBe(MsgType.Ok);
    c.close();
    const { warId } = f.payload as { warId: number };
    expect(await balanceOf(db, 'corp', a.corpId, 1)).toBe(100_000);
    const [led] = await db.query<{ amount: number; code: string }>(`select amount, code from wallet_ledger where wallet_key = $1 and code = 'S15'`, [`corp:${a.corpId}:1`]);
    expect(led).toMatchObject({ amount: -500_000, code: 'S15' });
    const ka: WarPartyKey = `corp:${a.corpId}`;
    const kb: WarPartyKey = `corp:${b.corpId}`;
    // 24 小时准备期后双方互为合法目标
    clock += 24 * HOUR - 1;
    expect(M().isHostile(ka, kb)).toBe(false);
    clock += 1;
    expect(M().isHostile(ka, kb)).toBe(true);
    expect(M().isHostileParties([a.faction, ka], [b.faction, kb])).toBe(true);
    await M().scan(clock);
    expect((await warRow(warId)).status).toBe('active');
    // 持续 7 天，到期恢复中立（续期要再付 50 万）
    expect((await M().corpWar.renew(a.leader, warId)) as Fail).toMatchObject({ code: 'NOT_ENOUGH_MONEY' });
    clock += 7 * DAY_MS;
    expect(M().isHostile(ka, kb)).toBe(false);
    await M().scan(clock);
    expect(await warRow(warId)).toMatchObject({ status: 'ended', end_kind: 'expired' });
    await auditClean();
  });

  it('corporations agree to paid peace and transfer the exact proposed amount', async () => {
    const a = await baronCorp(game, { name: '和谈发起团' });
    const b = await baronCorp(game, { name: '停战申请团' });
    await db.tx(async (q) => {
      await addBalance(q, 'corp', a.corpId, 600_000, 'F10', undefined, clock, 1);
      await addBalance(q, 'corp', b.corpId, 70_000, 'F10', undefined, clock, 1);
    });
    const war = ok(await M().corpWar.declare(a.leader, b.corpId));
    clock += 24 * HOUR;
    await M().scan(clock);
    ok(await M().corpWar.action(b.leader, { action: 'offerPeace', warId: war.warId, amount: 30_000, surrender: false }));
    const offers = ok(await M().corpWar.action(a.leader, { action: 'listPeace' }));
    if (!('offers' in offers)) throw new Error('未返回和谈提议');
    const offer = offers.offers.find((p) => p.warId === war.warId)!;
    const aBefore = await balanceOf(db, 'corp', a.corpId);
    const bBefore = await balanceOf(db, 'corp', b.corpId);
    ok(await M().corpWar.action(a.leader, { action: 'respondPeace', treatyId: offer.id, accept: true }));
    expect(await balanceOf(db, 'corp', a.corpId)).toBe(aBefore + 30_000);
    expect(await balanceOf(db, 'corp', b.corpId)).toBe(bBefore - 30_000);
    expect(await warRow(war.warId)).toMatchObject({ status: 'ended', end_kind: 'peace' });
  });
});
