import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MyCorpView } from "@xj/shared/corp/types";
import { WEEK_MS, weekStartOf } from "@xj/shared/formulas/faction";
import type { Fail } from "@xj/shared/protocol/errors";
import { MsgType } from "@xj/shared/protocol/messages";
import type { TributePayResult, TributeView } from "@xj/shared/territory/types";
import { AuditService } from "../src/audit/auditService";
import { corpOf } from "../src/corp/index";
import { openDb, type Db } from "../src/db/db";
import { createItem } from "../src/db/repos/itemRepo";
import { addBalance } from "../src/db/repos/walletRepo";
import { addContribution } from "../src/faction/index";
import { GameServer } from "../src/game";
import { territoryOf, tributeOf, type FiefRow } from "../src/territory/index";
import { poolAvailable } from "../src/territory/repo";
import { TributeService } from "../src/territory/tributeService";
import { giveRank } from "./factionHelpers";
import { makePlayer, map, TestClient } from "./gameHelpers";
import { pack, seededRng } from "./helpers";

/**
 * M5 任务 9：贡赋、层级与收回。同一个游戏实例里按周推进（每周结算只能往后走）；每个场景用玄穹封地区的一个星域，
 * 各场景的断言只看自己账单的流水（贡献流水、物品流水按 ref = tributeBill 归集）。
 */
const F = "xuanqiong" as const;
let clock = Date.UTC(2026, 11, 16, 12, 0, 0); // 周三
let week = weekStartOf(clock); // 已结算到的周（开服这周没有账单：新封地从下一个周一开始）
let game: GameServer;
let db: Db;
let port = 0;

beforeAll(async () => {
  db = await openDb({ kind: "pglite", dataDir: null });
  game = new GameServer({
    port: 0,
    pack,
    map,
    db,
    tickMs: 0,
    rng: seededRng(9),
    log: () => {},
    now: () => clock,
  });
  port = await game.start();
  await territoryOf(game).ensureInitialized();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const T = () => territoryOf(game).fiefs;
const ok = <R>(r: R | Fail): R => {
  if (r && typeof r === "object" && "code" in (r as object))
    throw new Error(JSON.stringify(r));
  return r as R;
};
const cfg = pack.territory;

/** 推进到下一个周一维护后并结算（viaEvent：走 weekly 事件） */
async function nextWeek(viaEvent = false) {
  week += WEEK_MS;
  clock = week + 3_600_000;
  if (viaEvent)
    await game.events.emit("weekly", {
      weekStart: week,
      day: Math.floor(week / 86_400_000),
    });
  return tributeOf(game).settleWeek(week);
}

let seq = 0;
interface Corp {
  leader: number;
  corpId: number;
  hid: number;
}
/** 男爵军团 + 领地仓库（创建军团时所在空间站的办公室，分区 1） */
async function corp(): Promise<Corp> {
  const p = await makePlayer(game, `贡赋${++seq}`);
  await giveRank(game, p.characterId, 3);
  await db.tx((q) =>
    addBalance(q, "character", p.characterId, 50_000_000, "F10"),
  );
  const v = ok(
    (await corpOf(game).create(p.characterId, {
      name: `贡赋团${seq}`,
      ticker: `TB${seq}`,
    })) as MyCorpView | Fail,
  );
  const station = (await game.characterOf(p.characterId)).clone_base_station_id;
  ok(
    await T().updateSettings(p.characterId, {
      warehouse: { stationId: station, division: 1 },
    }),
  );
  const wh = (await T().warehouseOf(db, v.corp!.id))!;
  return {
    leader: p.characterId,
    corpId: v.corp!.id,
    hid: wh.hangarDivisionId,
  };
}

/** 往贡献池加可用贡献（流水 pool）、往领地仓库放资源 */
async function fund(
  c: Corp,
  contribution: number,
  res: Record<string, number> = {},
) {
  await db.tx(async (q) => {
    if (contribution > 0)
      await addContribution(q, {
        ownerType: "corpPool",
        ownerId: c.corpId,
        faction: F,
        deltaCumulative: contribution,
        deltaAvailable: contribution,
        source: "pool",
        at: clock,
      });
    for (const [k, n] of Object.entries(res))
      if (n > 0)
        await createItem(
          q,
          {
            typeKey: k,
            quantity: n,
            ownerId: c.corpId,
            ownerType: "corp",
            locationType: "corpHangar",
            locationId: c.hid,
          },
          "GM",
          clock,
        );
  });
}
const pool = (c: Corp) => poolAvailable(db, c.corpId, F);
const stock = async (c: Corp, key: string) =>
  Number(
    (
      await db.query<{ s: number }>(
        `select coalesce(sum(quantity), 0) as s from item where owner_type = 'corp' and owner_id = $1 and location_type = 'corpHangar' and location_id = $2 and type_key = $3`,
        [c.corpId, c.hid, key],
      )
    )[0].s,
  );

/** 一张账单引起的流水：贡献（账户 → 可用变化）、物品（`军团:物品` → 数量变化） */
async function flowOf(billId: number) {
  const contrib: Record<string, number> = {};
  for (const r of await db.query<{ account_key: string; s: number }>(
    `select account_key, sum(delta_available) as s from contribution_ledger where ref_type = 'tributeBill' and ref_id = $1 group by account_key`,
    [billId],
  ))
    contrib[r.account_key] = Number(r.s);
  const items: Record<string, number> = {};
  for (const r of await db.query<{
    owner_id: number;
    type_key: string;
    s: number;
  }>(
    `select owner_id, type_key, sum(delta) as s from item_ledger where code = 'TRIBUTE' and ref_type = 'tributeBill' and ref_id = $1 group by owner_id, type_key`,
    [billId],
  ))
    items[`${r.owner_id}:${r.type_key}`] = Number(r.s);
  return { contrib, items };
}
const acct = (c: Corp) => `corpPool:${c.corpId}:${F}`;

async function billOf(fiefId: number, w = week) {
  const [b] = await db.query<{
    id: number;
    status: string;
    multiplier: number;
    contribution_due: number;
    contribution_paid: number;
    holder_type: string;
  }>(`select * from tribute_bill where fief_id = $1 and week = $2`, [
    fiefId,
    w,
  ]);
  return b
    ? {
        ...b,
        id: Number(b.id),
        contribution_due: Number(b.contribution_due),
        contribution_paid: Number(b.contribution_paid),
      }
    : null;
}

/** 玄穹封地区第 i 个星域：星域封地、其中一个星系封地、星系里的一块星球封地（pred 选星系） */
const regions = Object.values(map.regions)
  .filter((r) => r.zone === "fief" && r.quadrant === F)
  .map((r) => r.id);
async function pick(
  i: number,
  pred: (
    sys: FiefRow,
    idx: Awaited<ReturnType<ReturnType<typeof T>["indexOfFaction"]>>,
  ) => boolean = () => true,
) {
  const idx = await T().indexOfFaction(db, F);
  const rid = regions[i];
  const region = idx.get("region", rid)!;
  for (const sid of map.regions[rid].systemIds) {
    const sys = idx.get("system", sid);
    if (!sys || !pred(sys, idx)) continue;
    const planet = map.systems[sid].planetIds
      .map((pid) => idx.get("planet", pid))
      .find((f) => !!f);
    if (planet) return { region, sys, planet, idx };
  }
  throw new Error(`星域 ${rid} 找不到合适的星系`);
}

const inRegion = (f: FiefRow, i: number) => {
  const rid = regions[i];
  return f.kind === "region"
    ? f.target_id === rid
    : f.kind === "system"
      ? map.systems[f.target_id].regionId === rid
      : map.systems[map.planets[f.target_id].systemId].regionId === rid;
};

/** 把星域里除 keep 以外的已封出封地收回（隔离场景） */
async function clearRegion(i: number, keep: number[]) {
  const idx = await T().indexOfFaction(db, F);
  const ch = await db.tx(async (q) => {
    const out = [];
    for (const f of idx.rows)
      if (f.holder_type && inRegion(f, i) && !keep.includes(f.id))
        out.push(await T().releaseFief(q, f.id, "gm"));
    return out;
  });
  T().publish(ch);
}

async function give(fiefId: number, c: Corp) {
  const ch = await db.tx((q) =>
    T().assignFief(q, fiefId, { type: "corp", id: c.corpId }, "gm"),
  );
  T().publish([ch]);
}

const planetDue = cfg.fiefs.planet;

describe("M5 贡赋、层级与收回", () => {
  it("tribute chain retains 30% per level", async () => {
    const { region, sys, planet } = await pick(0);
    const [a, b, c] = [await corp(), await corp(), await corp()];
    await give(region.id, c);
    await give(sys.id, b);
    await give(planet.id, a);
    await clearRegion(0, [region.id, sys.id, planet.id]);
    expect(
      (await T().liegeChain(db, (await T().fiefById(db, planet.id))!)).map(
        (x) => `${x.lord.type}:${x.lord.id}`,
      ),
    ).toEqual([`corp:${b.corpId}`, `corp:${c.corpId}`, "faction:0"]);
    await fund(a, 1_000, { fuel_rod: 100, ration: 200 });

    // 取得当周没有账单；下一个周一出账单并立即自动扣
    const rep = await nextWeek();
    expect(rep.skipped).toBe(false);
    const bill = (await billOf(planet.id))!;
    expect(bill).toMatchObject({
      status: "paid",
      multiplier: 1,
      contribution_due: planetDue.tributeContribution,
      contribution_paid: planetDue.tributeContribution,
    });
    expect(rep.billIds).toContain(bill.id);
    expect(await pool(a)).toBe(1_000 - 500);
    expect(await stock(a, "fuel_rod")).toBe(0);
    expect(await stock(a, "ration")).toBe(0);

    // 星球 → 星系（留 30%）→ 星域（留 70% 的 30%）→ 势力（剩 49% 销毁）
    const flow = await flowOf(bill.id);
    expect(flow.contrib).toEqual({
      [acct(a)]: -500,
      [acct(b)]: 150,
      [acct(c)]: 105,
    });
    expect(flow.items).toEqual({
      [`${a.corpId}:fuel_rod`]: -100,
      [`${a.corpId}:ration`]: -200,
      [`${b.corpId}:fuel_rod`]: 30,
      [`${b.corpId}:ration`]: 60,
      [`${c.corpId}:fuel_rod`]: 21,
      [`${c.corpId}:ration`]: 42,
    });
    const toFaction = 500 - 150 - 105;
    expect(toFaction / 500).toBeCloseTo(0.49, 10);
    // 贡赋留存只加可用贡献，不加累计贡献
    const [retain] = await db.query<{ c: number }>(
      `select coalesce(sum(delta_cumulative), 0) as c from contribution_ledger where source = 'tributeRetain'`,
    );
    expect(Number(retain.c)).toBe(0);

    // 本周查询：上级看得到收到的留存
    const view = await tributeOf(game).view(b.leader);
    expect(view.received.contribution).toBeGreaterThanOrEqual(150);
    expect(view.received.resources.fuel_rod).toBeGreaterThanOrEqual(30);

    // 重启后重跑同一周：不重复出账、不重复扣
    const again = await new TributeService(game, T()).settleWeek(week);
    expect(again.billIds).toEqual([]);
    expect(await pool(a)).toBe(500);
    expect(await flowOf(bill.id)).toEqual(flow);
  });

  it("three overdue weeks revoke fief", async () => {
    const { region, sys, planet } = await pick(1);
    const [d, e, f] = [await corp(), await corp(), await corp()];
    await give(region.id, f);
    await give(sys.id, d);
    await give(planet.id, e);
    await clearRegion(1, [region.id, sys.id, planet.id]);
    const revoked: number[] = [];
    game.events.on("tributeSettled", (x) => {
      revoked.push(...x.revokedFiefIds);
    });
    const rc = cfg.fiefs.region;
    const topUp = async () => {
      await fund(e, planetDue.tributeContribution, planetDue.tributeResources);
      await fund(f, rc.tributeContribution, rc.tributeResources);
    };

    // 第 1 周：星系领主 d 什么都没有 → 账单未缴清；e、f 缴清
    await topUp();
    await nextWeek();
    expect((await billOf(sys.id))!.status).toBe("open");
    expect((await billOf(planet.id))!.status).toBe("paid");
    expect((await billOf(region.id))!.status).toBe("paid");
    // 第 2、3 周：欠缴 1、2（第 2 周走 weekly 事件）
    await topUp();
    await nextWeek(true);
    expect(
      (
        await db.query<{ status: string }>(
          `select status from tribute_bill where fief_id = $1 and week = $2`,
          [sys.id, week - WEEK_MS],
        )
      )[0].status,
    ).toBe("overdue");
    expect((await T().fiefById(db, sys.id))!.overdue_weeks).toBe(1);
    await topUp();
    await nextWeek();
    expect((await T().fiefById(db, sys.id))!.overdue_weeks).toBe(2);
    // 下级 e 的贡赋这时还经过 d
    const before = await flowOf((await billOf(planet.id))!.id);
    expect(before.contrib).toEqual({
      [acct(e)]: -500,
      [acct(d)]: 150,
      [acct(f)]: 105,
    });

    // 第 4 周：满 3 周收回，进入下一批拍品；本周不再给 d 出账单
    await topUp();
    const rep = await nextWeek();
    expect(rep.revokedFiefIds).toContain(sys.id);
    expect(revoked).toContain(sys.id);
    expect(await T().fiefById(db, sys.id)).toMatchObject({
      holder_type: null,
      holder_id: null,
      pending_source: "revoked",
      overdue_weeks: 0,
    });
    expect(await billOf(sys.id)).toBeNull();
    // 上级被收回：星球改挂更上一级（星域领主 f），本周 e 的贡赋直接交给 f
    expect(
      (await T().liegeOf(db, (await T().fiefById(db, planet.id))!)).lord,
    ).toMatchObject({ type: "corp", id: f.corpId });
    const after = await flowOf((await billOf(planet.id))!.id);
    expect(after.contrib).toEqual({ [acct(e)]: -500, [acct(f)]: 150 });
    expect(after.items[`${f.corpId}:fuel_rod`]).toBe(30);
    // 按时缴纳的 e、f 没有欠缴
    expect((await T().fiefById(db, planet.id))!.overdue_weeks).toBe(0);
    expect((await T().fiefById(db, region.id))!.overdue_weeks).toBe(0);
  });

  it("nth fief multiplier", async () => {
    const idx = await T().indexOfFaction(db, F);
    const planets = idx.rows
      .filter((r) => r.kind === "planet" && !r.holder_type && inRegion(r, 2))
      .slice(0, 3);
    const g = await corp();
    for (const p of planets) await give(p.id, g);
    const held = await T().fiefsOfHolder(db, { type: "corp", id: g.corpId });
    expect(held.map((h) => h.nth)).toEqual([1, 2, 3]);
    await nextWeek();
    const bills = await tributeOf(game).billsOf(db, {
      type: "corp",
      id: g.corpId,
    });
    expect(bills).toHaveLength(3);
    const byFief = new Map(bills.map((b) => [b.fiefId, b]));
    held.forEach((h, i) => {
      const b = byFief.get(h.id)!;
      const m = 1 + cfg.nthMultiplierStep * i;
      expect(b.multiplier).toBeCloseTo(m, 10);
      expect(b.multiplier).toBeCloseTo(h.multiplier, 10);
      expect(b.contribution).toEqual({
        due: Math.round(planetDue.tributeContribution * m),
        paid: 0,
      });
      expect(
        Object.fromEntries(b.resources.map((r) => [r.typeKey, r.due])),
      ).toEqual({
        fuel_rod: Math.round(planetDue.tributeResources.fuel_rod * m),
        ration: Math.round(planetDue.tributeResources.ration * m),
      });
      expect(b.status).toBe("open");
    });
    expect(bills.map((b) => b.contribution.due).sort((x, y) => x - y)).toEqual([
      500, 575, 650,
    ]);
  });

  it("noble vassal pays player liege", async () => {
    const { sys, idx } = await pick(3, (s, ix) =>
      map.systems[s.target_id].planetIds.some(
        (pid) => ix.get("planet", pid)?.holder_type === "noble",
      ),
    );
    const vassals = map.systems[sys.target_id].planetIds
      .map((pid) => idx.get("planet", pid))
      .filter((x): x is FiefRow => x?.holder_type === "noble");
    expect(vassals.length).toBeGreaterThan(0);
    const h = await corp();
    await give(sys.id, h);
    for (const v of vassals)
      expect((await T().liegeOf(db, v)).lord).toMatchObject({
        type: "corp",
        id: h.corpId,
      });
    await nextWeek();

    // 贵族总按时缴纳：账单出账即缴清；玩家上级实收 30%（贡献进贡献池、资源进领地仓库）
    let expC = 0;
    const expR: Record<string, number> = {};
    for (const v of vassals) {
      const b = (await billOf(v.id))!;
      expect(b).toMatchObject({ holder_type: "noble", status: "paid" });
      expect(b.contribution_paid).toBe(b.contribution_due);
      const flow = await flowOf(b.id);
      const keep = Math.round(b.contribution_due * cfg.retainRatio);
      expect(flow.contrib).toEqual({ [acct(h)]: keep }); // 贵族的贡献是虚拟的，只有玩家实收落账
      expC += keep;
      for (const [k, n] of Object.entries(planetDue.tributeResources)) {
        const due = Math.round(n * b.multiplier);
        expect(flow.items[`${h.corpId}:${k}`]).toBe(
          Math.round(due * cfg.retainRatio),
        );
        expR[k] = (expR[k] ?? 0) + Math.round(due * cfg.retainRatio);
      }
    }
    // TributeQuery：本周收到的留存
    const v = await tributeOf(game).view(h.leader);
    expect(v.received).toEqual({ week, contribution: expC, resources: expR });
  });

  it("manual pay within the week, then past bills are closed", async () => {
    const idx = await T().indexOfFaction(db, F);
    const p = idx.rows.find(
      (r) => r.kind === "planet" && !r.holder_type && inRegion(r, 2),
    )!;
    const j = await corp();
    await give(p.id, j);
    await nextWeek();
    const bill = (await billOf(p.id))!;
    expect(bill.status).toBe("open");

    // 先只补贡献：贡献缴清、资源仍欠
    await fund(j, 2_000);
    const r1 = ok(
      await tributeOf(game).pay(j.leader, bill.id),
    ) as TributePayResult;
    expect(r1.bill).toMatchObject({
      status: "open",
      contribution: { due: 500, paid: 500 },
    });
    expect(await pool(j)).toBe(1_500);
    // 什么都扣不到时报错
    expect(await tributeOf(game).pay(j.leader, bill.id)).toMatchObject({
      code: "NOT_ENOUGH_CONTRIBUTION",
    });
    // 补资源后再缴：缴清
    await fund(j, 0, planetDue.tributeResources);
    const r2 = ok(
      await tributeOf(game).pay(j.leader, bill.id),
    ) as TributePayResult;
    expect(r2.bill).toMatchObject({ status: "paid", overdueWeeks: 0 });
    expect(r2.bill.resources.every((x) => x.paid === x.due)).toBe(true);
    expect(await stock(j, "fuel_rod")).toBe(0);
    expect(await tributeOf(game).pay(j.leader, bill.id)).toMatchObject({
      code: "INVALID_INPUT",
    });

    // 下一周：新账单自动扣（贡献池里还有 1,500，资源没有 → 未缴清）；上周的账单不能再补
    await nextWeek();
    const b2 = (await billOf(p.id))!;
    expect(b2).toMatchObject({ status: "open", contribution_paid: 500 });
    expect((await T().fiefById(db, p.id))!.overdue_weeks).toBe(0);
    expect(await tributeOf(game).pay(j.leader, bill.id)).toMatchObject({
      code: "INVALID_INPUT",
    });
    const view = (await tributeOf(game).view(j.leader)) as TributeView;
    expect(view.bills.map((b) => b.id)).toEqual([b2.id, bill.id]);
  });

  it("TributeQuery and TributePay over the network; audit has no alerts", async () => {
    const idx = await T().indexOfFaction(db, F);
    const p = idx.rows.find(
      (r) => r.kind === "planet" && !r.holder_type && inRegion(r, 2),
    )!;
    const pl = await makePlayer(game, `网缴${++seq}`);
    await giveRank(game, pl.characterId, 3);
    await db.tx((q) =>
      addBalance(q, "character", pl.characterId, 50_000_000, "F10"),
    );
    const v = ok(
      (await corpOf(game).create(pl.characterId, {
        name: `网缴团${seq}`,
        ticker: `TN${seq}`,
      })) as MyCorpView | Fail,
    );
    const station = (await game.characterOf(pl.characterId))
      .clone_base_station_id;
    ok(
      await T().updateSettings(pl.characterId, {
        warehouse: { stationId: station, division: 1 },
      }),
    );
    const k: Corp = {
      leader: pl.characterId,
      corpId: v.corp!.id,
      hid: (await T().warehouseOf(db, v.corp!.id))!.hangarDivisionId,
    };
    await give(p.id, k);
    await nextWeek();
    await fund(k, 500, planetDue.tributeResources);
    const cl = await TestClient.connect(port, pl.username, pl.password);
    const q1 = (await cl.request(MsgType.TributeQuery, {}))
      .payload as TributeView;
    expect(q1.bills).toHaveLength(1);
    expect(q1.bills[0]).toMatchObject({
      fiefId: p.id,
      status: "open",
      kind: "planet",
    });
    const r = await cl.request(MsgType.TributePay, { billId: q1.bills[0].id });
    expect(r.type).toBe(MsgType.Ok);
    expect((r.payload as TributePayResult).bill.status).toBe("paid");
    cl.close();

    // 每日审计：贡献账本、物品流水都对得上
    const audit = await new AuditService(db, () => {}).run(clock);
    expect(
      audit.alerts.filter((a) =>
        ["contributionMismatch", "itemMismatch", "negativeItem"].includes(
          a.kind,
        ),
      ),
    ).toEqual([]);
  });
});
