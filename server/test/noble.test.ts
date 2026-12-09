import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FactionKey } from '@xj/shared/config/types';
import { coinsOf } from '@xj/shared/formulas/economy';
import { WEEK_MS, weekStartOf } from '@xj/shared/formulas/faction';
import { devCapsOf, fiefEquiv } from '@xj/shared/formulas/territory';
import type { TradeResult } from '@xj/shared/econ/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { AuditService } from '../src/audit/auditService';
import { openDb, type Db } from '../src/db/db';
import { GameServer } from '../src/game';
import { marketOf } from '../src/market/index';
import { depotCell } from '../src/npcEconomy/depotRepo';
import { territoryOf, NOBLE_NPC_TIER, type FiefRow } from '../src/territory/index';
import { makePlayer, map } from './gameHelpers';
import { pack, seededRng } from './helpers';

// 周三 12:00 UTC（每日维护 05:00 之后）
const T0 = Date.UTC(2026, 11, 16, 12, 0, 0);
const DAY = 86_400_000;
const PD = pack.planetDev;
const NC = pack.nobles;

let clock = T0;
let game: GameServer;
let db: Db;
beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(11), log: () => {}, now: () => clock });
  await game.start();
  await territoryOf(game).ensureInitialized();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const T = () => territoryOf(game).fiefs;
const NB = () => territoryOf(game).nobles!;
const ok = <R>(r: R | Fail): R => {
  if (r && typeof r === 'object' && 'code' in (r as object)) throw new Error(JSON.stringify(r));
  return r as R;
};
const audit = async () => (await new AuditService(db, () => {}).run(clock)).alerts;
const rankOf = async (id: number) => Number((await db.query<{ rank: number }>(`select rank from npc_noble where id = $1`, [id]))[0].rank);
/** 等 fiefChanged 监听跑完 */
const settle = async () => {
  await new Promise((r) => setTimeout(r, 0));
  await NB().idle();
};
const nobleFiefs = (faction: FactionKey) =>
  db.query<FiefRow>(`select * from fief where faction_key = $1 and holder_type = 'noble' order by id`, [faction]).then((rows) =>
    rows.map((r) => ({ ...r, id: Number(r.id), holder_id: Number(r.holder_id), target_id: Number(r.target_id) })),
  );

describe('M5 NPC 贵族经营', () => {
  it('noble buy order advances development', async () => {
    const rep = await NB().tick(clock);
    expect(rep.opened).toBeGreaterThan(0);
    // 一块贵族的星球封地：采购计划挂在本星域首府商行站，方向 = 潜力最高的方向
    const planetFiefs = (await nobleFiefs('xuanqiong')).filter((f) => f.kind === 'planet');
    let plan = null as Awaited<ReturnType<ReturnType<typeof NB>['plans']>>[number] | null;
    for (const f of planetFiefs) {
      [plan] = await NB().plans(db, { fiefId: f.id, state: 'open' });
      if (plan) break;
    }
    expect(plan).toBeTruthy();
    const p = plan!;
    const planet = map.planets[p.planetId];
    const [st] = await db.query<Record<string, number>>(`select * from planet_state where planet_id = $1`, [p.planetId]);
    const lv = { pop: Number(st.dev_pop), ind: Number(st.dev_ind), res: Number(st.dev_res), def: Number(st.dev_def) };
    const caps = devCapsOf(planet.potentials, PD);
    const open = (['pop', 'ind', 'res', 'def'] as const).filter((d) => lv[d] < caps[d]);
    expect(Math.max(...open.map((d) => planet.potentials[d]))).toBe(planet.potentials[p.direction]);
    expect(p.targetLevel).toBe(lv[p.direction] + 1);
    expect(p.regionId).toBe(map.systems[planet.systemId].regionId);
    expect(map.systems[map.stations[p.stationId].systemId].id).toBe(map.regions[p.regionId].capitalSystemId);
    expect(p.premium).toBeGreaterThanOrEqual(NC.buyOrderPremium.min);
    expect(p.premium).toBeLessThanOrEqual(NC.buyOrderPremium.max);
    const row = PD.levels[p.targetLevel - 1];
    const special = p.orders.find((o) => o.typeKey === PD.specialItem[p.direction])!;
    const mid = p.orders.find((o) => o.typeKey !== special.typeKey)!;
    expect(special.qty).toBe(row.specialQty);
    expect(PD.midItems).toContain(mid.typeKey);
    expect(mid.qty).toBe(row.midQty);
    for (const o of p.orders) expect(o.price).toBe(Math.round(pack.items[o.typeKey].basePrice * p.premium * 100));
    const [mo] = await db.query<{ npc_tier: number; character_id: number | null; range: string; station_id: number }>(`select * from market_order where id = $1`, [special.orderId]);
    expect(mo).toMatchObject({ npc_tier: NOBLE_NPC_TIER, character_id: null, range: 'station' });
    // 再扫一次不重复开
    expect((await NB().plans(db, { fiefId: p.fiefId, state: 'open' })).length).toBe(1);

    // 玩家在首府商行站把物资卖给采购单：卖方记 F03，区域物资库按经济类别进货。
    const seller = await makePlayer(game, '供货商');
    await db.query(`update ship set system_id = $2, station_id = $3 where pilot_character_id = $1`, [seller.characterId, map.stations[p.stationId].systemId, p.stationId]);
    await db.query(`update character set clone_base_station_id = $2 where id = $1`, [seller.characterId, p.stationId]);
    const market = marketOf(game).market;
    const categories = new Set(p.orders.map((order) => pack.npcEconomy.items[order.typeKey].category));
    const stockBefore = new Map(await Promise.all([...categories].map(async (category) =>
      [category, (await depotCell(db, 'xuanqiong', p.regionId, category))?.stock ?? 0] as const)));
    // 同一商行站可能有别的贵族计划收同一种物品（价高的先成交）：按本计划价格把价格不低于它的贵族买单一起卖满
    const sell = async (o: typeof special) => {
      const [{ s }] = await db.query<{ s: number }>(
        `select coalesce(sum(qty_left), 0)::bigint as s from market_order where region_id = $1 and type_key = $2 and is_buy and state = 'open' and npc_tier = $3 and price >= $4`,
        [p.regionId, o.typeKey, NOBLE_NPC_TIER, o.price],
      );
      const qty = Number(s);
      expect(qty).toBeGreaterThanOrEqual(o.qty);
      const itemId = await game.assets.grant(seller.characterId, o.typeKey, qty, p.stationId, 'GM');
      const r = ok((await market.instant(seller.characterId, { typeKey: o.typeKey, isBuy: false, quantity: qty, limitPrice: o.price, stationId: p.stationId, itemId })) as TradeResult | Fail);
      expect(r.filled).toBe(qty);
      expect(r.avgPrice).toBeGreaterThanOrEqual(o.price);
      return r;
    };
    const soldSpecial = await sell(special);
    // 只交了一半：计划还开着
    clock += 60_000;
    expect((await NB().tick(clock)).started).toBe(0);
    expect((await NB().plans(db, { fiefId: p.fiefId, state: 'open' }))[0]?.id).toBe(p.id);
    const soldMid = await sell(mid);
    const f03 = await db.query<{ s: number }>(`select coalesce(sum(amount), 0)::bigint as s from wallet_ledger where wallet_key = $1 and code = 'F03'`, [`character:${seller.characterId}:1`]);
    const trades = await db.query<{ s: number }>(`select coalesce(sum(amount), 0)::bigint as s from market_trade where seller_id = $1`, [seller.characterId]);
    expect(Number(f03[0].s)).toBe(Number(trades[0].s));
    expect(Number(f03[0].s)).toBeGreaterThanOrEqual(coinsOf(special.price, special.qty) + coinsOf(mid.price, mid.qty));
    const [npcBuy] = await db.query<{ s: number }>(`select coalesce(sum(delta), 0)::bigint as s from item_ledger where code='NPC_BUY' and owner_id=$1 and to_loc=$2`,
      [seller.characterId, `npcDepot:${p.regionId}`]);
    expect(Number(npcBuy.s)).toBe(-(soldSpecial.filled + soldMid.filled));
    const received = new Map<string, number>();
    for (const [order, trade] of [[special, soldSpecial], [mid, soldMid]] as const) {
      const { category, factor } = pack.npcEconomy.items[order.typeKey];
      received.set(category, (received.get(category) ?? 0) + trade.filled * factor);
    }
    for (const [category, delta] of received) {
      expect((await depotCell(db, 'xuanqiong', p.regionId, category))?.stock).toBeCloseTo(stockBefore.get(category)! + delta);
    }

    // 收齐后开工（物资与游戏币虚拟），买单关为 filled，完工后等级 +1
    clock += 60_000;
    expect((await NB().tick(clock)).started).toBeGreaterThanOrEqual(1);
    const [done] = await NB().plans(db, { fiefId: p.fiefId, planetId: p.planetId });
    expect(done.state).toBe('started');
    expect(done.orders.map((o) => o.state)).toEqual(['filled', 'filled']);
    const [pj] = await db.query<{ holder_type: string; holder_id: number; target_level: number; direction: string }>(
      `select * from planet_dev_project where id = $1`,
      [done.projectId],
    );
    expect(pj).toMatchObject({ holder_type: 'noble', direction: p.direction, target_level: p.targetLevel });
    expect(Number(pj.holder_id)).toBe(p.nobleId);
    expect(await territoryOf(game).planetDev!.finishNow(p.planetId)).toBe(true);
    const [st2] = await db.query<Record<string, number>>(`select * from planet_state where planet_id = $1`, [p.planetId]);
    expect(Number(st2[`dev_${p.direction}`])).toBe(p.targetLevel);
    // NPC 商人回补不动贵族采购单
    expect(await marketOf(game).npc.replenish(clock)).toBeTruthy();
    const [after] = await db.query<{ qty_left: number; state: string }>(`select qty_left, state from market_order where id = $1`, [special.orderId]);
    expect({ left: Number(after.qty_left), state: after.state }).toEqual({ left: 0, state: 'filled' });
    // 审计无告警
    expect(await audit()).toEqual([]);
  });

  it('noble demoted after losing all fiefs', async () => {
    const fiefs = await nobleFiefs('yaoguang');
    const by = new Map<number, typeof fiefs>();
    for (const f of fiefs) by.set(f.holder_id, [...(by.get(f.holder_id) ?? []), f]);
    const ranks = new Map((await db.query<{ id: number; rank: number }>(`select id, rank from npc_noble where faction_key = 'yaoguang'`)).map((r) => [Number(r.id), Number(r.rank)]));
    const planned = new Set((await NB().plans(db, { state: 'open' }, 10_000)).map((x) => x.nobleId));
    const nobleId = [...by.keys()].find((id) => (ranks.get(id) ?? 0) >= 4 && by.get(id)!.length >= 2 && planned.has(id))!;
    expect(nobleId).toBeTruthy();
    const rank0 = ranks.get(nobleId)!;
    const own = by.get(nobleId)!;
    await NB().tick(clock);
    const openBefore = await NB().plans(db, { nobleId, state: 'open' });
    expect(openBefore.length).toBeGreaterThan(0);

    // 失去一块：不降级
    const c1 = await db.tx((q) => T().releaseFief(q, own[0].id, 'gm'));
    T().publish([c1]);
    await settle();
    expect(await rankOf(nobleId)).toBe(rank0);
    // 失去全部：降 1 级，采购计划取消、买单关闭
    const rest = await db.tx(async (q) => {
      const out = [];
      for (const f of own.slice(1)) out.push(await T().releaseFief(q, f.id, 'gm'));
      return out;
    });
    T().publish(rest);
    await settle();
    expect(await rankOf(nobleId)).toBe(rank0 - 1);
    expect(await NB().plans(db, { nobleId, state: 'open' })).toEqual([]);
    for (const p of openBefore) {
      const [v] = await NB().plans(db, { fiefId: p.fiefId, planetId: p.planetId, nobleId });
      expect(v.state).toBe('cancelled');
      for (const o of v.orders) expect(['cancelled', 'filled']).toContain(o.state);
    }
    // 只降一次
    expect(await NB().demoteIfFiefless(nobleId)).toBeNull();
    expect(await rankOf(nobleId)).toBe(rank0 - 1);
    // 重新取得再失去：再降一次
    const back = await db.tx((q) => T().assignFief(q, own[0].id, { type: 'noble', id: nobleId }, 'gm'));
    T().publish([back]);
    await settle();
    const lost = await db.tx((q) => T().releaseFief(q, own[0].id, 'gm'));
    T().publish([lost]);
    await settle();
    expect(await rankOf(nobleId)).toBe(Math.max(3, rank0 - 2));
    expect(await audit()).toEqual([]);
  });

  it('noble promoted every 60 days when a rank is vacant', async () => {
    const faction: FactionKey = 'nomos';
    const rows = (await db.query<{ id: number; rank: number }>(`select id, rank from npc_noble where faction_key = $1 and removed_at is null order by id`, [faction])).map((r) => ({
      id: Number(r.id),
      rank: Number(r.rank),
    }));
    const held = new Map<number, number>();
    for (const f of await nobleFiefs(faction)) held.set(f.holder_id, (held.get(f.holder_id) ?? 0) + fiefEquiv(pack.territory, f.kind));
    // 制造一个侯爵空缺：一名侯爵改成伯爵（判定期未到）
    const marquis = rows.find((r) => r.rank === 6)!;
    await db.query(`update npc_noble set rank = 5 where id = $1`, [marquis.id]);
    // 伯爵里持有最多的 C 和另一名 D 判定期到了，其余没到
    const counts = rows.filter((r) => r.rank === 5).sort((a, b) => (held.get(b.id) ?? 0) - (held.get(a.id) ?? 0) || a.id - b.id);
    const [c, d] = counts;
    expect(held.get(c.id) ?? 0).toBeGreaterThanOrEqual(NB().promoteThreshold(5));
    await db.query(`update npc_noble set last_rank_check_at = $2 where faction_key = $1`, [faction, clock]);
    await db.query(`update npc_noble set last_rank_check_at = $2 where id = any($1::bigint[])`, [[c.id, d.id], clock - NC.promoteEveryDays * DAY]);
    // 没到期的先跑一次：其他势力也可能到期，只看本势力
    const rep = await NB().checkPromotions(clock);
    const mine = rep.promoted.filter((x) => x.faction === faction);
    expect(mine).toEqual([{ nobleId: c.id, faction, from: 5, to: 6 }]);
    expect(await rankOf(c.id)).toBe(6);
    expect(await rankOf(d.id)).toBe(5);
    // 侯爵满员：之后到期也不再升
    await db.query(`update npc_noble set last_rank_check_at = $2 where id = $1`, [d.id, clock - NC.promoteEveryDays * DAY]);
    expect((await NB().checkPromotions(clock)).promoted.filter((x) => x.faction === faction)).toEqual([]);
    // 刚判定过的不再判定
    expect((await NB().checkPromotions(clock + DAY)).promoted.filter((x) => x.faction === faction)).toEqual([]);
  });

  it('noble weekly virtual contribution', async () => {
    const week = weekStartOf(clock) + WEEK_MS; // 开服封地从下一个周一开始出账
    const fiefs = await nobleFiefs('oseria');
    const id = fiefs[0].holder_id;
    const want = fiefs.filter((f) => f.holder_id === id && f.tribute_from != null && Number(f.tribute_from) <= week).reduce((a, f) => a + pack.territory.fiefs[f.kind].tributeContribution, 0);
    const vc = async () => Number((await db.query<{ v: number }>(`select virtual_contribution as v from npc_noble where id = $1`, [id]))[0].v);
    const before = await vc();
    expect(await NB().weeklyIncome(week)).toBeGreaterThan(0);
    expect(await vc()).toBe(before + want);
    expect(want).toBeGreaterThan(0);
    expect(await NB().weeklyIncome(week)).toBe(0);
    expect(await vc()).toBe(before + want);
  });
});
