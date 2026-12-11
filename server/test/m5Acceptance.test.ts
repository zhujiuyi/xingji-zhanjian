import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ColonyEditRequest, ColonyListView, ColonyTransferResult, ColonyView } from '@xj/shared/colony/types';
import type { JobView } from '@xj/shared/econ/types';
import { HOUR_MS } from '@xj/shared/formulas/colony';
import { WEEK_MS, weekStartOf } from '@xj/shared/formulas/faction';
import { playerStationIdOf, structureEntityIdOf } from '@xj/shared/formulas/structure';
import { devCapsOf, minNextBid } from '@xj/shared/formulas/territory';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import type { DevDirection, PlanetDevelopResult, TributePayResult } from '@xj/shared/territory/types';
import { auditOf } from '../src/audit/index';
import { maintenanceDayOf } from '../src/audit/daily';
import { colonyOf } from '../src/colony/index';
import { openDb, type Db } from '../src/db/db';
import { pilotedShip } from '../src/db/repos/shipRepo';
import { createItem } from '../src/db/repos/itemRepo';
import { addBalance, balanceOf } from '../src/db/repos/walletRepo';
import type { ItemRow } from '../src/db/rows';
import { checkContributionLedger } from '../src/faction/index';
import { GameServer } from '../src/game';
import { hasIndustry, industryOf } from '../src/industry/index';
import { marketOf } from '../src/market/index';
import { skillsOf } from '../src/skills/index';
import { structuresOf } from '../src/structure/index';
import { checkAuctionEscrow, territoryOf, tributeOf, type FiefRow } from '../src/territory/index';
import { lotById } from '../src/territory/auctionRepo';
import { taxForHours } from '../src/territory/planetDevCalc';
import { gmPoolAdd, gmWeekRoll } from '../src/tools/gmTerritory';
import { makePlayer, map, TestClient, tickUntil } from './gameHelpers';
import { pack, seededRng } from './helpers';
import { baronCorp, closeLot, grantFief, openLots, type BaronCorp } from './territoryHelpers';

/**
 * M5 整体验收（任务 19，《服务器架构与验收》4 M5）：一个游戏实例、注入时钟只往前走，五个场景按顺序跑：
 * 拍卖（含 NPC 贵族）→ 贡赋与收回 → 星球开发 → 玩家建筑全流程 → 殖民地链。每个场景结束时跑每日审计，无告警。
 */
const F = 'xuanqiong' as const;
const W0 = Date.UTC(2026, 11, 16, 12, 0, 0); // 周三 12:00 UTC；开服第一批拍品本周四 12:00 截止
const DAY = 86_400_000;
const A = pack.territory.auction;
const PD = pack.planetDev;

let clock = W0;
let game: GameServer;
let db: Db;
let port = 0;
/** 服务器日志：每个场景结束时检查没有监听或定时任务出错 */
const logs: string[] = [];
beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(19), log: (m) => logs.push(m), now: () => clock });
  port = await game.start();
  await territoryOf(game).ensureInitialized();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const advance = (t: number) => {
  clock = Math.max(clock, t);
};
const ok = <R>(r: R | Fail): R => {
  if (r && typeof r === 'object' && 'code' in (r as object) && typeof (r as Fail).code === 'string') throw new Error(JSON.stringify(r));
  return r as R;
};
const T = () => territoryOf(game).fiefs;
const AU = () => territoryOf(game).auction!;
const D = () => territoryOf(game).planetDev!;
const S = () => structuresOf(game);

/** 每日审计（钱包、物品、贡献、托管、训练点）无告警 */
async function auditClean(): Promise<void> {
  const r = await auditOf(game).audit.run(clock);
  expect(r.alerts).toEqual([]);
  expect(logs.filter((m) => /出错|异常/.test(m))).toEqual([]);
}

const pool = async (corpId: number) =>
  Number(
    (await db.query<{ available: number }>(`select available from contribution_account where owner_type = 'corpPool' and owner_id = $1 and faction_key = $2`, [corpId, F]))[0]
      ?.available ?? 0,
  );
const escrow = async (lotId: number) =>
  Number((await db.query<{ available: number }>(`select available from contribution_account where owner_type = 'auctionEscrow' and owner_id = $1`, [lotId]))[0]?.available ?? 0);

async function seedWarehouse(c: BaronCorp, items: Record<string, number>) {
  await db.tx(async (q) => {
    for (const [k, n] of Object.entries(items))
      if (n > 0) await createItem(q, { typeKey: k, quantity: n, ownerId: c.corpId, ownerType: 'corp', locationType: 'corpHangar', locationId: c.hid }, 'GM', clock);
  });
}
async function warehouse(c: BaronCorp): Promise<Record<string, number>> {
  const rows = await db.query<ItemRow>(`select * from item where owner_type = 'corp' and owner_id = $1 and location_type = 'corpHangar' and location_id = $2`, [c.corpId, c.hid]);
  const out: Record<string, number> = {};
  for (const r of rows) out[r.type_key] = (out[r.type_key] ?? 0) + Number(r.quantity);
  return out;
}
const poolAdd = (c: BaronCorp, n: number) => gmPoolAdd(game, c.corpId, n);

describe('M5 验收', () => {
  it('m5 acceptance: auction with nobles', async () => {
    const c = await baronCorp(game, { pool: 50_000 });
    expect(await pool(c.corpId)).toBe(50_000);
    const notes: { charId: number; level: string; text: string }[] = [];
    const orig = game.notify.bind(game);
    game.notify = (charId, level, text) => {
      notes.push({ charId, level, text });
      orig(charId, level, text);
    };

    // 开服第一批里有贵族参与、而且贵族够得着第一次跟价的星球拍品
    const start = pack.territory.fiefs.planet.startPrice;
    const lots = (await openLots(game, { kind: 'planet', nobles: 'some' })).filter((l) => Math.max(...l.nobles.map((n) => n.cap)) >= minNextBid(start, 0, A));
    expect(lots.length).toBeGreaterThan(0);
    const lot0 = lots[0];
    const caps = new Map(lot0.nobles.map((n) => [n.nobleId, n.cap]));
    expect(lot0.nobles.length).toBeLessThanOrEqual(pack.nobles.maxBiddersPerLot);

    // 男爵军团出起拍价：贡献从贡献池冻结进拍品托管账户
    const r1 = ok(await AU().bid(c.leader, { lotId: lot0.id, amount: start }));
    expect(r1.lot).toMatchObject({ myLeading: true, myFrozen: start });
    expect(await pool(c.corpId)).toBe(50_000 - start);
    expect(await escrow(lot0.id)).toBe(start);

    // 贵族在 1～10 分钟内跟价：玩家被超价，冻结的贡献全额退回，收到该势力的 NPC 模板消息
    const l1 = (await lotById(db, lot0.id))!;
    expect(l1.noble_next_at).not.toBeNull();
    expect(l1.noble_next_at! - clock).toBeLessThanOrEqual(10 * 60_000);
    advance(l1.noble_next_at!);
    expect(await AU().processNobles()).toBe(1);
    const l2 = (await lotById(db, lot0.id))!;
    expect(l2.top_bidder_type).toBe('noble');
    expect(l2.top_bid).toBe(minNextBid(start, start, A));
    expect(await pool(c.corpId)).toBe(50_000);
    expect(await escrow(lot0.id)).toBe(0);
    const lines = pack.npcMessages!.find((m) => m.event === 'auctionOutbid')!.lines[F]!;
    const note = notes.find((n) => n.charId === c.leader && n.level === 'important');
    expect(note).toBeTruthy();
    const planetName = map.planets[(await T().fiefById(db, lot0.fief_id))!.target_id].name;
    const [{ name: me }] = await db.query<{ name: string }>(`select name from character where id = $1`, [c.leader]);
    expect(lines.some((ln) => note!.text.includes(ln.replace('{玩家名}', me).replace('{星球名}', planetName)))).toBe(true);
    expect(note!.text).toContain('退回');

    // 加价直到贵族不再跟（贵族每一口价都不超过自己的上限）
    let myBids = 1;
    for (let i = 0; i < 100; i++) {
      const l = (await lotById(db, lot0.id))!;
      if (l.top_bidder_type === 'noble') {
        ok(await AU().bid(c.leader, { lotId: lot0.id, amount: minNextBid(l.top_bid, l.start_price, A) }));
        myBids++;
      }
      const after = (await lotById(db, lot0.id))!;
      if (after.noble_next_at == null) break;
      advance(after.noble_next_at);
      await AU().processNobles();
    }
    const lead = (await lotById(db, lot0.id))!;
    expect(lead).toMatchObject({ top_bidder_type: 'corp', top_bidder_id: c.corpId, noble_next_at: null });
    const price = lead.top_bid!;
    expect(minNextBid(price, lead.start_price, A)).toBeGreaterThan(Math.max(...caps.values()));
    for (const nb of await db.query<{ bidder_id: number; amount: number }>(`select bidder_id, amount from auction_bid where auction_id = $1 and bidder_type = 'noble'`, [lot0.id]))
      expect(Number(nb.amount)).toBeLessThanOrEqual(caps.get(Number(nb.bidder_id))!);
    expect(await pool(c.corpId)).toBe(50_000 - price);
    expect(await escrow(lot0.id)).toBe(price);
    expect(await checkAuctionEscrow(db, AU())).toEqual([]);

    // 截止结算：成交只结算一次，托管销毁，封地归男爵军团
    const done = await closeLot(game, lot0.id, advance);
    expect(done).toMatchObject({ status: 'settled', top_bidder_type: 'corp', top_bidder_id: c.corpId, top_bid: price });
    expect(await AU().settle(lot0.id, true)).toBeNull();
    expect(await escrow(lot0.id)).toBe(0);
    expect(await pool(c.corpId)).toBe(50_000 - price);
    expect(await T().fiefById(db, lot0.fief_id)).toMatchObject({ holder_type: 'corp', holder_id: c.corpId });
    expect(await T().holdingOf(db, c.corpId)).toMatchObject({ held: 1, leading: 0 });
    expect(notes.some((n) => n.charId === c.leader && n.text.includes(`赢得封地`))).toBe(true);

    // 流水：我方每口出价一条转入，被超的退回，最后一口成交销毁；贡献池一侧对称
    const bids = await db.query<{ bidder_type: string; escrow: string }>(`select bidder_type, escrow from auction_bid where auction_id = $1 order by id`, [lot0.id]);
    const mine = bids.filter((b) => b.bidder_type === 'corp');
    expect(mine).toHaveLength(myBids);
    expect(mine.map((b) => b.escrow)).toEqual([...Array(myBids - 1).fill('refunded'), 'settled']);
    const esc = await db.query<{ delta_available: number; source: string }>(`select delta_available, source from contribution_ledger where account_key = $1 order by id`, [
      `auctionEscrow:${lot0.id}:${F}`,
    ]);
    expect(esc.every((e) => e.source === 'auction')).toBe(true);
    expect(esc.filter((e) => Number(e.delta_available) > 0)).toHaveLength(myBids);
    expect(esc.filter((e) => Number(e.delta_available) < 0)).toHaveLength(myBids);
    expect(esc.reduce((s, e) => s + Number(e.delta_available), 0)).toBe(0);
    const [poolFlow] = await db.query<{ s: number; n: number }>(
      `select coalesce(sum(delta_available), 0)::bigint as s, count(*)::int as n from contribution_ledger where account_key = $1 and source = 'auction'`,
      [`corpPool:${c.corpId}:${F}`],
    );
    expect(Number(poolFlow.s)).toBe(-price);
    expect(Number(poolFlow.n)).toBe(2 * myBids - 1);
    expect(await checkContributionLedger(db)).toEqual([]);
    game.notify = orig;
    await auditClean();
  }, 120_000);

  it('m5 acceptance: tribute and revoke', async () => {
    // 星域封地在 NPC 贵族手里的封地区星域：星系封地给 B（星系领主），星系里的一块星球封地给 A（下级）
    const idx = await T().indexOfFaction(db, F);
    const openFiefs = new Set(
      (await db.query<{ fief_id: number }>(`select fief_id from fief_auction where status = 'open'`)).map((r) => Number(r.fief_id)),
    );
    let pick: { region: FiefRow; sys: FiefRow; planet: FiefRow } | null = null;
    for (const r of Object.values(map.regions).filter((x) => x.zone === 'fief' && x.quadrant === F)) {
      const region = idx.get('region', r.id);
      if (!region || region.holder_type !== 'noble') continue;
      for (const sid of r.systemIds) {
        const sys = idx.get('system', sid);
        if (!sys || openFiefs.has(sys.id) || sys.holder_type === 'corp') continue;
        const planet = map.systems[sid].planetIds.map((pid) => idx.get('planet', pid)).find((f) => !!f && !openFiefs.has(f.id) && f.holder_type !== 'corp');
        if (planet) {
          pick = { region, sys, planet };
          break;
        }
      }
      if (pick) break;
    }
    expect(pick).not.toBeNull();
    const { region, sys, planet } = pick!;
    // 星系里其他已封出的星球收回（只留 A 一个下级，账目好核对）
    const others = idx.rows.filter((f) => f.kind === 'planet' && f.holder_type && f.id !== planet.id && map.planets[f.target_id].systemId === sys.target_id);
    if (others.length) T().publish(await db.tx(async (q) => Promise.all(others.map((f) => T().releaseFief(q, f.id, 'gm')))));

    const a = await baronCorp(game);
    const b = await baronCorp(game);
    await grantFief(game, b.corpId, { fiefId: sys.id });
    await grantFief(game, a.corpId, { fiefId: planet.id });
    // A 的星球开发清零（免得每日维持先吃掉仓库里的贡赋资源）
    await db.tx(async (q) => {
      for (const d of ['pop', 'ind', 'res', 'def'] as DevDirection[]) await D().setLevel(q, planet.target_id, d, 0);
    });
    const pf = (await T().fiefById(db, planet.id))!;
    expect((await T().liegeChain(db, pf)).map((x) => `${x.lord.type}:${x.lord.id}`)).toEqual([`corp:${b.corpId}`, `noble:${region.holder_id}`, 'faction:0']);
    expect(pf.tribute_from).toBe(weekStartOf(clock) + WEEK_MS);

    const due = pack.territory.fiefs.planet;
    const retain = pack.territory.retainRatio;
    const billOf = async (fiefId: number, week: number) => {
      const [x] = await db.query<{ id: number; status: string; contribution_due: number; contribution_paid: number }>(`select * from tribute_bill where fief_id = $1 and week = $2`, [fiefId, week]);
      return x ? { ...x, id: Number(x.id), contribution_due: Number(x.contribution_due), contribution_paid: Number(x.contribution_paid) } : null;
    };
    const flowOf = async (billId: number) => {
      const contrib: Record<string, number> = {};
      for (const r of await db.query<{ account_key: string; s: number }>(
        `select account_key, sum(delta_available) as s from contribution_ledger where ref_type = 'tributeBill' and ref_id = $1 group by account_key`,
        [billId],
      ))
        contrib[r.account_key] = Number(r.s);
      const items: Record<string, number> = {};
      for (const r of await db.query<{ owner_id: number; type_key: string; s: number }>(
        `select owner_id, type_key, sum(delta) as s from item_ledger where code = 'TRIBUTE' and ref_type = 'tributeBill' and ref_id = $1 group by owner_id, type_key`,
        [billId],
      ))
        items[`${r.owner_id}:${r.type_key}`] = Number(r.s);
      return { contrib, items };
    };
    const acct = (c: BaronCorp) => `corpPool:${c.corpId}:${F}`;
    let week = weekStartOf(clock);
    const roll = async () => {
      week += WEEK_MS;
      advance(week + 60_000);
      const r = await gmWeekRoll(game, week);
      expect(r.audit.alerts).toEqual([]);
    };

    // 第 1 周：账单出账，A 只有贡献、没有资源 → 自动扣了贡献，账单未缴清；B 什么都没有
    await poolAdd(a, due.tributeContribution);
    await roll();
    let ba = (await billOf(planet.id, week))!;
    expect(ba).toMatchObject({ status: 'open', contribution_due: due.tributeContribution, contribution_paid: due.tributeContribution });
    expect((await billOf(sys.id, week))!.status).toBe('open');
    // 本周内补缴一次：资源放进领地仓库后手动缴清
    await seedWarehouse(a, due.tributeResources);
    const paid = ok(await tributeOf(game).pay(a.leader, ba.id)) as TributePayResult;
    expect(paid.bill).toMatchObject({ status: 'paid', overdueWeeks: 0 });
    expect(await warehouse(a)).toEqual({});
    // 逐级留存 30%：星系领主 B 实收贡献 150、资源 30%；其余上缴贵族（虚拟，不落账）
    const keep = Math.round(due.tributeContribution * retain);
    const items: Record<string, number> = {};
    for (const [k, n] of Object.entries(due.tributeResources)) {
      items[`${a.corpId}:${k}`] = -n;
      items[`${b.corpId}:${k}`] = Math.round(n * retain);
    }
    expect(await flowOf(ba.id)).toEqual({ contrib: { [acct(a)]: -due.tributeContribution, [acct(b)]: keep }, items });
    const [ret] = await db.query<{ c: number }>(`select coalesce(sum(delta_cumulative), 0) as c from contribution_ledger where source = 'tributeRetain'`);
    expect(Number(ret.c)).toBe(0);
    expect((await tributeOf(game).view(b.leader)).received.contribution).toBe(keep);

    // 第 2～3 周：A 按时缴纳；B 连续欠缴
    for (const n of [1, 2]) {
      await poolAdd(a, due.tributeContribution);
      await seedWarehouse(a, due.tributeResources);
      await roll();
      expect((await billOf(planet.id, week))!.status).toBe('paid');
      expect((await T().fiefById(db, sys.id))!.overdue_weeks).toBe(n);
      expect((await billOf(sys.id, week - WEEK_MS))!.status).toBe('overdue');
    }
    // 第 4 周：B 满 3 周欠缴，星系封地收回、进入下一批拍品；A 改挂更上一级（星域的贵族领主），本周贡赋不再经过 B
    await poolAdd(a, due.tributeContribution);
    await seedWarehouse(a, due.tributeResources);
    const poolB = await pool(b.corpId);
    await roll();
    expect(await T().fiefById(db, sys.id)).toMatchObject({ holder_type: null, holder_id: null, overdue_weeks: 0 });
    expect(await billOf(sys.id, week)).toBeNull();
    const reopened = await db.query<{ id: number; source: string }>(`select id, source from fief_auction where fief_id = $1 and status = 'open'`, [sys.id]);
    // 拍板 2：星系被星域封地覆盖，收回后由星域领主直接持有、不单独开拍（覆盖解除后再进批次）
    expect(reopened).toEqual([]);
    expect((await T().fiefById(db, sys.id))!.pending_source).toBe('revoked');
    expect(await T().isAuctionable(db, (await T().fiefById(db, sys.id))!)).toBe(false);
    expect((await T().coveredBy(db, (await T().fiefById(db, sys.id))!))?.id).toBe(region.id);
    expect((await T().liegeOf(db, (await T().fiefById(db, planet.id))!)).lord).toMatchObject({ type: 'noble', id: region.holder_id });
    ba = (await billOf(planet.id, week))!;
    expect(ba.status).toBe('paid');
    expect((await flowOf(ba.id)).contrib).toEqual({ [acct(a)]: -due.tributeContribution });
    expect(await pool(b.corpId)).toBe(poolB);
    expect((await T().fiefById(db, planet.id))!.overdue_weeks).toBe(0);
    expect(await checkContributionLedger(db)).toEqual([]);
    await auditClean();
  }, 300_000);

  it('m5 acceptance: planet development', async () => {
    // 新的一天 12:00（整点，每日维护之后）
    advance(Math.ceil((clock + DAY) / DAY) * DAY + 12 * HOUR_MS);
    const c = await baronCorp(game);
    ok(await skillsOf(game).service.gmSetLevels(c.leader, { [PD.governanceSkill]: 0 }));
    const f = await grantFief(game, c.corpId, { filter: (x) => devCapsOf(map.planets[x.target_id].potentials, PD).pop >= 1 });
    const pid = f.target_id;
    await db.tx(async (q) => {
      for (const d of ['pop', 'ind', 'res', 'def'] as DevDirection[]) await D().setLevel(q, pid, d, 0);
    });
    const d0 = maintenanceDayOf(clock);
    await D().settleDaily(d0);
    await D().settleTax(clock);

    // 投入人口 1 级：方向专用高级品和中级品从领地仓库扣，游戏币从主账户扣（S12）
    const row = PD.levels[0];
    await seedWarehouse(c, { [PD.specialItem.pop]: row.specialQty, ration: 30, medkit: row.midQty - 30 });
    await db.tx((q) => addBalance(q, 'corp', c.corpId, row.coins, 'F10', undefined, clock, 1));
    const r = ok(await D().develop(c.leader, { planetId: pid, direction: 'pop', midItems: { ration: 30, medkit: row.midQty - 30 } })) as PlanetDevelopResult;
    const endsAt = r.planet.project!.endsAt;
    expect(endsAt).toBe(clock + row.buildTimeS * 1000);
    expect(await warehouse(c)).toEqual({});
    expect(Number(await balanceOf(db, 'corp', c.corpId, 1))).toBe(0);
    const [s12] = await db.query<{ s: number }>(`select coalesce(sum(amount), 0)::bigint as s from wallet_ledger where wallet_key like $1 and code = 'S12'`, [`corp:${c.corpId}:%`]);
    expect(Number(s12.s)).toBe(-row.coins);
    const [devLed] = await db.query<{ s: number }>(`select coalesce(sum(delta), 0)::bigint as s from item_ledger where code = 'PLANET_DEV' and owner_id = $1`, [c.corpId]);
    expect(Number(devLed.s)).toBe(-row.specialQty - row.midQty);

    // 完工前的每日维护（第二天 05:00）：0 级不扣维持
    advance((d0 + 1) * DAY + 5 * HOUR_MS);
    await D().settleDaily(d0 + 1);
    expect(await D().completeDue(clock)).toBe(0);
    // 到期完工：人口 1 级
    advance(endsAt);
    await D().settleTax(clock);
    expect(await D().completeDue(clock)).toBe(1);
    const st = await db.query<{ dev_pop: number }>(`select dev_pop from planet_state where planet_id = $1`, [pid]);
    expect(Number(st[0].dev_pop)).toBe(1);

    // 按小时税收 F07 进军团主账户
    const f07 = async () =>
      (await db.query<{ amount: number }>(`select amount from wallet_ledger where wallet_key = $1 and code = 'F07' order by id`, [`corp:${c.corpId}:1`])).map((x) => Number(x.amount));
    advance(endsAt + HOUR_MS + 5 * 60_000);
    await D().settleTax(clock);
    expect(await f07()).toEqual([taxForHours(PD.popTaxPerDay[0], endsAt, endsAt + HOUR_MS)]);
    await D().settleTax(clock);
    expect(await f07()).toHaveLength(1);

    // 每日维持：备够一天（口粮 30、医疗包 12）→ 第三天 05:00 扣清、产出照常
    await seedWarehouse(c, PD.upkeepPerLevel.pop);
    const m2 = (d0 + 2) * DAY + 5 * HOUR_MS;
    advance(m2);
    await D().settleTax(clock);
    await D().settleDaily(d0 + 2);
    expect(await warehouse(c)).toEqual({});
    const [up] = await db.query<{ s: number }>(`select coalesce(sum(delta), 0)::bigint as s from item_ledger where code = 'UPKEEP' and owner_id = $1`, [c.corpId]);
    expect(Number(up.s)).toBe(-Object.values(PD.upkeepPerLevel.pop).reduce((x, y) => x + y, 0));
    expect((await db.query<{ short_pop: number }>(`select short_pop from planet_state where planet_id = $1`, [pid]))[0].short_pop).toBe(0);

    // 第四天 05:00 缺货：人口方向暂停产出，之后的小时不再发税
    const m3 = (d0 + 3) * DAY + 5 * HOUR_MS;
    advance(m3);
    await D().settleTax(clock);
    await D().settleDaily(d0 + 3);
    const v = ok(await D().query(c.leader, { planetId: pid })).planets[0];
    expect(v.levels.pop).toBe(1);
    expect(v.upkeep.pop).toMatchObject({ shortDays: 1, paused: true });
    expect(v.output.taxPerDay).toBe(0);
    const before = await f07();
    expect(before.reduce((x, y) => x + y, 0)).toBe(taxForHours(PD.popTaxPerDay[0], endsAt, m3));
    advance(m3 + 3 * HOUR_MS);
    await D().settleTax(clock);
    expect(await f07()).toEqual(before);
    expect(Number(await balanceOf(db, 'corp', c.corpId, 1))).toBe(taxForHours(PD.popTaxPerDay[0], endsAt, m3));
    await auditClean();
  }, 120_000);

  it('m5 acceptance: structure lifecycle', async () => {
    advance(Math.ceil((clock + DAY) / DAY) * DAY + 12 * HOUR_MS);
    const c = await baronCorp(game, { isk: 200_000_000 });
    const f = await grantFief(game, c.corpId, { filter: (x) => map.systems[map.planets[x.target_id].systemId].band !== 'high' });
    const planet = map.planets[f.target_id];
    const t = pack.structureTypes.stationSmall;
    const K = pack.structure;

    // 在核心商行站从 NPC 买小型空间站套件蓝图原件
    const capital = Object.values(map.systems).find((s) => s.faction === F && s.isCapital)!;
    const M = marketOf(game).market;
    const book = await M.query(c.leader, capital.regionId, `${t.kitItem}_bpo`);
    expect(book.sells.length).toBeGreaterThan(0);
    const hub = book.sells[0].stationId;
    expect(hasIndustry(game, hub)).toBe(true);
    await db.query(`update ship set station_id = $2, system_id = $3, space_state = 'docked' where pilot_character_id = $1`, [c.leader, hub, map.stations[hub].systemId]);
    expect(ok(await M.instant(c.leader, { typeKey: `${t.kitItem}_bpo`, isBuy: true, quantity: 1, limitPrice: book.sells[0].price })).filled).toBe(1);
    const fuelBook = await M.query(c.leader, capital.regionId, K.fuelItem);
    const fuelOrder = fuelBook.sells.find((o) => o.stationId === hub && o.quantityLeft >= 20)!;
    expect(fuelOrder).toBeTruthy();
    expect(ok(await M.instant(c.leader, { typeKey: K.fuelItem, isBuy: true, quantity: 20, limitPrice: fuelOrder.price })).filled).toBe(20);
    const hangar = async (key: string) =>
      (await db.query<ItemRow>(`select * from item where owner_type = 'character' and owner_id = $1 and location_type = 'hangar' and location_id = $2 and type_key = $3 order by id`, [c.leader, hub, key]));
    const bpo = (await hangar(`${t.kitItem}_bpo`))[0];
    expect(bpo).toBeTruthy();

    // 材料（GM 发）、开工：没有“建筑制造”技能不能开工，学到 1 级后可以；每次只能 1 批
    const recipe = pack.recipes[t.kitItem];
    for (const [k, n] of Object.entries(recipe.inputs)) await game.assets.grant(c.leader, k, n, hub, 'GM');
    ok(await skillsOf(game).service.gmSetLevels(c.leader, { structure_construction: 0 }));
    expect(await industryOf(game).jobs.start(c.leader, { blueprintItemId: bpo.id, runs: 1 })).toMatchObject({ code: 'SKILL_REQUIRED', params: { skill: 'structure_construction', level: 1, have: 0 } });
    ok(await skillsOf(game).service.gmSetLevels(c.leader, { structure_construction: 1 }));
    const job = ok(await industryOf(game).jobs.start(c.leader, { blueprintItemId: bpo.id, runs: 1 })) as JobView;
    expect(job.product).toBe(t.kitItem);
    expect(await industryOf(game).jobs.completeDue(job.endsAt - 1)).toBe(0);
    advance(job.endsAt);
    expect(await industryOf(game).jobs.completeDue(clock)).toBe(1);
    const kit = (await hangar(t.kitItem))[0];
    expect(Number(kit.quantity)).toBe(1);

    // 组装工业舰（铁驮）并换乘，套件和燃料棒装进货舱
    const tdItem = await game.assets.grant(c.leader, 'tieduo', 1, hub, 'GM');
    const { shipId } = ok(await game.assets.assemble(c.leader, tdItem));
    ok(await game.fitting.board(c.leader, shipId));
    ok(await game.assets.move(c.leader, kit.id, null, { kind: 'cargo', shipId }));
    const rod = (await hangar(K.fuelItem))[0];
    ok(await game.assets.move(c.leader, rod.id, null, { kind: 'cargo', shipId }));
    const cargo = async () => db.query<ItemRow>(`select * from item where location_type = 'cargo' and location_id = $1 order by id`, [shipId]);
    expect((await cargo()).map((x) => [x.type_key, Number(x.quantity)])).toEqual([
      [t.kitItem, 1],
      [K.fuelItem, 20],
    ]);

    // 运到本军团封地星球的设施位旁（航行本身由 M1 的跃迁、跳门覆盖，这里直接摆到位置上）
    const pos = S().slotPos(planet.id, null, 0);
    await db.query(`update ship set station_id = null, system_id = $2, space_state = 'active', pos_x = $3, pos_y = $4, pos_z = $5 where id = $1`, [
      shipId,
      planet.systemId,
      pos.x + 3_000,
      pos.y,
      pos.z,
    ]);
    await S().reloadRelations();
    const kitCargo = (await cargo()).find((x) => x.type_key === t.kitItem)!;
    const dep = ok(await S().deploy(c.leader, { itemId: kitCargo.id, planetId: planet.id, moonIndex: null, slot: 0 })).structure!;
    const lv = await skillsOf(game).levelOf(c.leader, K.deploySkill);
    expect(dep.state).toBe('deploying');
    expect(dep.deployEndsAt).toBe(clock + Math.round(t.deployTimeS * (1 - K.deploySkillReduction * lv)) * 1000);
    expect(dep.hp.structure).toBe(t.hp.structure * K.deployHpRatio);
    expect((await cargo()).map((x) => x.type_key)).toEqual([K.fuelItem]);

    // 读条完成：没有燃料 → 低功率
    advance(dep.deployEndsAt! - 1_000);
    await S().settleDue(clock);
    expect(((await S().query(c.leader, { structureId: dep.id })) as typeof dep).state).toBe('deploying');
    advance(dep.deployEndsAt!);
    await S().settleDue(clock);
    let v = (await S().query(c.leader, { structureId: dep.id })) as typeof dep;
    expect(v.state).toBe('lowPower');
    expect(v.hp.structure).toBe(t.hp.structure);
    expect(v.stationId).toBe(playerStationIdOf(dep.id));

    // 加燃料 → 运行
    const rodCargo = (await cargo())[0];
    v = ok(await S().fuel(c.leader, { structureId: dep.id, itemId: rodCargo.id, quantity: 20 })).structure!;
    expect(v.state).toBe('online');
    expect(v.fuel.rods).toBe(20);
    expect(v.fuel.hoursLeft).toBeCloseTo(20 / t.fuelPerHour);
    const fuelAt = clock;

    // 停靠（业主军团成员）：登录后座舰在建筑旁的太空里，发 Dock
    const cl = await TestClient.connect(port, c.username, c.password);
    try {
      await cl.waitFor((f) => f.type === MsgType.Welcome);
      const r = await cl.request(MsgType.Dock, { station: structureEntityIdOf(dep.id) });
      expect(r.type).toBe(MsgType.Ok);
      await tickUntil(game, () => game.sessions.get(c.leader)?.dockedStationId === playerStationIdOf(dep.id), 120);
      const [docked] = await db.query<{ station_id: number }>(`select station_id from ship where id = $1`, [shipId]);
      expect(Number(docked.station_id)).toBe(playerStationIdOf(dep.id));

      // 燃料烧完：进低功率，只保留停靠和存储
      advance(fuelAt + (20 / t.fuelPerHour) * HOUR_MS + 60_000);
      await S().settleDue(clock);
      v = (await S().query(c.leader, { structureId: dep.id })) as typeof dep;
      expect(v.state).toBe('lowPower');
      expect(v.fuel.rods).toBe(0);
      expect(v.fuel.emptySince).toBe(fuelAt + (20 / t.fuelPerHour) * HOUR_MS);
      const [still] = await db.query<{ station_id: number }>(`select station_id from ship where id = $1`, [shipId]);
      expect(Number(still.station_id)).toBe(playerStationIdOf(dep.id));
      const [fuelLed] = await db.query<{ s: number }>(`select coalesce(sum(delta), 0)::bigint as s from item_ledger where code = 'FUEL' and ref_type = 'structure' and ref_id = $1`, [dep.id]);
      // 燃料棒加进燃料仓时离开货舱（物品流水 FUEL −20），之后按小时耗量扣燃料仓的数值
      expect(Number(fuelLed.s)).toBe(-20);
    } finally {
      cl.close();
    }
    await auditClean();
  }, 180_000);

  it('m5 acceptance: colony chain', async () => {
    advance(Math.ceil((clock + DAY) / DAY) * DAY + 6 * HOUR_MS);
    const p = await makePlayer(game, '验收殖民者');
    const charId = p.characterId;
    await db.tx((q) => addBalance(q, 'character', charId, 50_000_000, 'F10', undefined, clock));
    const home = (await pilotedShip(db, charId))!.station_id!;
    const planet = map.systems[map.stations[home].systemId].planetIds.map((id) => map.planets[id]).find((x) => pack.colony.planetResources[x.type].length > 0)!;
    expect(planet).toBeTruthy();
    const svc = colonyOf(game);
    const edit = async (req: ColonyEditRequest): Promise<ColonyView> => ok(await svc.edit(charId, req)).colony!;
    const last = (v: ColonyView) => v.facilities[v.facilities.length - 1].id;

    // 建殖民地、仓储、开采头、初级加工厂、发射台（设施费 S12）
    const v0 = await edit({ op: 'establish', planetId: planet.id });
    await edit({ op: 'build', colonyId: v0.id, kind: 'storage' });
    const ex = last(await edit({ op: 'build', colonyId: v0.id, kind: 'extractor' }));
    const bp = last(await edit({ op: 'build', colonyId: v0.id, kind: 'basicPlant' }));
    await edit({ op: 'build', colonyId: v0.id, kind: 'launchpad' });
    const [s12] = await db.query<{ s: number }>(`select coalesce(sum(amount), 0)::bigint as s from wallet_ledger where wallet_key = $1 and code = 'S12'`, [`character:${charId}:1`]);
    const fc = pack.colony.facilities;
    expect(-Number(s12.s)).toBe(fc.storage.cost + fc.extractor.cost + fc.basicPlant.cost + fc.launchpad.cost);

    // 扫描浓度图，开采头放在浓度最高的格；初级加工厂设成该原料的初级品
    const res = pack.colony.planetResources[planet.type][0];
    const scan = ok(await svc.scan(charId, planet.id)).maps.find((m) => m.resource === res)!;
    const best = scan.cells.indexOf(Math.max(...scan.cells));
    await edit({ op: 'setExtractor', colonyId: v0.id, facilityId: ex, resource: res, cell: best, programDays: 1 });
    const product = Object.values(pack.planetaryRecipes).find((r) => r.tier === 1 && r.inputs[res])!;
    await edit({ op: 'setRecipe', colonyId: v0.id, facilityId: bp, recipeKey: product.key });

    // 12 小时后：原料开采出来，加工厂产出初级品（每周期 600 → 100）
    advance(clock + 12 * HOUR_MS);
    await svc.settleAll(clock);
    const view = (ok(await svc.list(charId)) as ColonyListView).colonies[0];
    const made = view.storage.items[product.key] ?? 0;
    expect(made).toBeGreaterThanOrEqual(product.outputQuantity);
    expect(made % product.outputQuantity).toBe(0);
    const [colLed] = await db.query<{ n: number }>(`select count(*)::int as n from item_ledger where code = 'COLONY' and to_loc = $1`, [`colonyStorage:${v0.id}`]);
    expect(Number(colLed.n)).toBeGreaterThan(0);

    // 仓储 → 发射台 → 轨道货站（出口税 NPC 直辖 5%，S13），5 分钟后到达
    const cur = await edit({ op: 'moveItems', colonyId: v0.id, to: 'launchpad', items: { [product.key]: made } });
    expect(cur.launchpad.items).toEqual({ [product.key]: made });
    const quote = ok(await svc.transfer(charId, { colonyId: v0.id, direction: 'up', items: { [product.key]: made }, quote: true })) as ColonyTransferResult;
    expect(quote.transfer).toBeNull();
    const r = ok(await svc.transfer(charId, { colonyId: v0.id, direction: 'up', items: { [product.key]: made } })) as ColonyTransferResult;
    expect(r.exportTax).toBe(quote.exportTax);
    expect(r.exportTax).toBe(Math.round(pack.items[product.key].basePrice * made * r.exportTaxRate));
    const [s13] = await db.query<{ s: number }>(`select coalesce(sum(amount), 0)::bigint as s from wallet_ledger where wallet_key = $1 and code = 'S13'`, [`character:${charId}:1`]);
    expect(Number(s13.s)).toBe(-r.exportTax);
    expect(await svc.completeDue(clock + pack.colony.transferS * 1000 - 1)).toBe(0);
    advance(clock + pack.colony.transferS * 1000);
    expect(await svc.completeDue(clock)).toBe(1);
    expect(ok(await svc.orbital(charId, planet.id)).items.map((x) => [x.typeKey, x.quantity])).toEqual([[product.key, made]]);
    await auditClean();
  }, 120_000);
});
