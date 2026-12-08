import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FactionKey } from '@xj/shared/config/types';
import type { ContributionLedgerPage, FactionDonateResult, FactionShopView, FactionView } from '@xj/shared/faction/types';
import { DAY_MS, donationValue, hireLimitOf, WEEK_MS, weekStartOf } from '@xj/shared/formulas/faction';
import { MsgType } from '@xj/shared/protocol/messages';
import type { Fail } from '@xj/shared/protocol/errors';
import { whereIs } from '../src/asset/assetService';
import { openDb, type Db } from '../src/db/db';
import { addBalance, balanceOf, walletKeyOf } from '../src/db/repos/walletRepo';
import { checkContributionLedger, factionOf } from '../src/faction/index';
import { GameServer } from '../src/game';
import { militaryOf } from '../src/military/index';
import { makePlayer, map, TestClient } from './gameHelpers';
import { pack, seededRng } from './helpers';

let clock = Date.UTC(2026, 11, 16, 12, 0, 0);
let game: GameServer;
let db: Db;
let port = 0;
const notes: { charId: number; text: string }[] = [];
const rankEvents: { charId: number; faction: FactionKey; from: number; to: number }[] = [];

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(3), log: () => {}, now: () => clock });
  port = await game.start();
  const notify = game.notify.bind(game);
  game.notify = (charId, level, text) => {
    notes.push({ charId, text });
    notify(charId, level, text);
  };
  game.events.on('rankChanged', (e) => {
    rankEvents.push(e);
  });
});
afterAll(async () => {
  await factionOf(game).idle();
  await game.shutdown();
  await db.close();
});

const F = () => factionOf(game);
const S = () => factionOf(game).service;
const ok = <T>(r: T | Fail): T => {
  if (r && typeof r === 'object' && 'code' in (r as object) && typeof (r as Fail).code === 'string') throw new Error(JSON.stringify(r));
  return r as T;
};
const failOf = (r: unknown): Fail => {
  if (!(r && typeof r === 'object' && 'code' in r)) throw new Error(`应当失败：${JSON.stringify(r)}`);
  return r as Fail;
};
let seq = 0;
async function player(faction: FactionKey = 'xuanqiong', money = 0) {
  const p = await makePlayer(game, `效忠${++seq}`, faction);
  if (money) await db.tx((q) => addBalance(q, 'character', p.characterId, money, 'F10'));
  return p;
}
const grant = (id: number, n: number) => S().gmGrant(id, n);
const stationOf = async (id: number) => (await whereIs(db, id)).docked!;
const bpoCount = async (id: number) => {
  const rows = await db.query<{ n: number }>(
    `select count(*)::int as n from item where owner_type = 'character' and owner_id = $1 and type_key like '%\\_bpo' and bound`,
    [id],
  );
  return rows[0].n;
};
const ledgerOf = (id: number) => db.query<{ source: string; delta_cumulative: number; delta_available: number }>(
  `select source, delta_cumulative, delta_available from contribution_ledger where account_key like $1 order by id`,
  [`character:${id}:%`],
);
const frigateOf = (f: FactionKey) => Object.values(pack.ships).find((s) => s.faction === f && s.class === 'frigate' && !s.npcOnly)!;

describe('M4 效忠、贡献、爵位、商店', () => {
  it('new character loyalty initializes on online and queries over the wire', async () => {
    const p = await player('yaoguang');
    const [before] = await db.query<{ loyalty: string | null }>(`select loyalty from character where id = $1`, [p.characterId]);
    expect(before.loyalty).toBeNull();
    // 未初始化时按出身势力
    expect(await F().loyaltyOf(p.characterId)).toBe('yaoguang');
    const c = await TestClient.connect(port, p.email, p.password);
    await c.waitFor((f) => f.type === MsgType.Welcome);
    const v = await c.request(MsgType.FactionQuery, {});
    expect(v.type).toBe(MsgType.Ok);
    const view = v.payload as FactionView;
    expect(view.loyalty).toBe('yaoguang');
    expect(view.rank).toBe(0);
    expect(view.rankName).toBe('平民');
    expect(view.standings.yaoguang).toBe(pack.faction.factionStanding.originInitial);
    expect(view.next).toEqual({ rank: 1, name: '公民', threshold: 1000 });
    expect(view.donation).toEqual({ weekUsed: 0, weekCap: 500 });
    const l = await c.request(MsgType.ContributionLedgerQuery, {});
    // 上线即完成教程第 1 步“苏醒”（任务 14），只有这一条教程贡献
    expect((l.payload as ContributionLedgerPage).entries.map((e) => [e.source, e.deltaCumulative])).toEqual([['tutorial', pack.tutorial![0].contribution]]);
    c.close();
    await F().idle();
    const [after] = await db.query<{ loyalty: string | null; loyalty_changed_at: number | null }>(
      `select loyalty, loyalty_changed_at from character where id = $1`,
      [p.characterId],
    );
    expect(after).toEqual({ loyalty: 'yaoguang', loyalty_changed_at: null });
  });

  it('rank promotes automatically at thresholds with notice and unlocks', async () => {
    const p = await player('xuanqiong');
    const id = p.characterId;
    await grant(id, 999);
    expect(await F().rankOf(id)).toBe(0);
    expect(rankEvents.filter((e) => e.charId === id)).toEqual([]);
    // 回滚的事务：不入账、不通知
    await db
      .tx(async (q) => {
        await F().grantContribution(q, id, 5000, 'mission', { type: 'task', id: 1 });
        throw new Error('rollback');
      })
      .catch(() => undefined);
    await F().idle();
    expect(await F().rankOf(id)).toBe(0);
    expect(rankEvents.filter((e) => e.charId === id)).toEqual([]);

    await grant(id, 1);
    expect(await F().rankOf(id)).toBe(1);
    expect(rankEvents.filter((e) => e.charId === id)).toEqual([{ charId: id, faction: 'xuanqiong', from: 0, to: 1 }]);
    expect(notes.some((n) => n.charId === id && n.text.includes('爵位晋升：公民'))).toBe(true);
    const v = ok(await S().view(id));
    expect(v.rank).toBe(1);
    expect(v.contribution).toEqual({ cumulative: 1000, available: 1000 });
    expect(v.unlocks.some((u) => u.text.includes('势力商店'))).toBe(true);
    expect(v.unlocks.some((u) => u.text.includes('创建军团'))).toBe(false);
    // 一次跨两级：1000 → 20000 = 男爵（3）
    await grant(id, 19_000);
    expect(await F().rankOf(id)).toBe(3);
    expect(rankEvents.filter((e) => e.charId === id).at(-1)).toEqual({ charId: id, faction: 'xuanqiong', from: 1, to: 3 });
    const u = ok(await S().view(id)).unlocks.map((x) => x.text);
    expect(u.some((t) => t.includes('创建军团'))).toBe(true);
    expect(ok(await S().view(id)).unlocks.find((x) => x.text.includes('竞拍星球封地'))?.later).toBeFalsy();
  });

  it('exclusive blueprints are granted by rank only once', async () => {
    const p = await player('nomos');
    const id = p.characterId;
    const r1 = S().blueprintsFor('nomos', 0, 1);
    const r3 = S().blueprintsFor('nomos', 1, 3);
    expect(r1.length).toBeGreaterThan(0);
    expect(r3.length).toBeGreaterThan(0);
    await grant(id, 1000);
    expect(await bpoCount(id)).toBe(r1.length);
    const st = await stationOf(id);
    const [b] = await db.query<{ location_type: string; location_id: number; bound: boolean }>(
      `select location_type, location_id, bound from item where owner_id = $1 and type_key = $2`,
      [id, r1[0]],
    );
    expect(b).toEqual({ location_type: 'hangar', location_id: st, bound: true });
    // 同级再加贡献、再上线结算：不重复发
    await grant(id, 500);
    await S().onOnline(id);
    await F().idle();
    expect(await bpoCount(id)).toBe(r1.length);
    await grant(id, 18_500);
    expect(await F().rankOf(id)).toBe(3);
    expect(await bpoCount(id)).toBe(r1.length + r3.length);
    await S().onOnline(id);
    await F().idle();
    expect(await bpoCount(id)).toBe(r1.length + r3.length);
    // 别的势力的蓝图一份也没有
    const other = await db.query(`select 1 from item where owner_id = $1 and type_key = any($2::text[])`, [id, S().blueprintsFor('xuanqiong', 0, 7)]);
    expect(other).toHaveLength(0);
  });

  it('donation follows weekly cap and lower of reference and base price', async () => {
    // 估价取低：参考价高于基准价按基准价，低于基准价按参考价（单价 0.01 币）
    expect(donationValue(150_00, 100, 10)).toBe(1000);
    expect(donationValue(80_00, 100, 10)).toBe(800);
    const p = await player('xuanqiong');
    const id = p.characterId;
    const st = await stationOf(id);
    expect(map.stations[st].ownerFaction).toBe('xuanqiong');
    const type = Object.values(pack.items).find((t) => t.category === 'module' && t.tradable && !t.faction && t.basePrice >= 50_000 && t.stackable)!;
    const qty = Math.ceil(4_000_000 / type.basePrice);
    const itemId = await game.assets.grant(id, type.key, qty, st, 'GM');
    // 估价（没有成交时参考价 = NPC 常态价 = 基准价）
    const quote = ok(await S().donate(id, { items: [{ itemId, quantity: 7 }] }, false)) as FactionDonateResult;
    expect(quote.valuation).toBe(type.basePrice * 7);
    expect(quote.points).toBe(Math.floor((type.basePrice * 7) / 7000));
    expect(quote.weekCap).toBe(500);
    // 一次捐很多：按周上限 500 截断
    const r = ok(await S().donate(id, { items: [{ itemId, quantity: qty - 1 }] }, true)) as FactionDonateResult;
    expect(r.points).toBe(500);
    expect(r.weekUsed).toBe(500);
    expect((await F().contributionOf(id)).cumulative).toBe(500);
    const [left] = await db.query<{ quantity: number }>(`select quantity from item where id = $1`, [itemId]);
    expect(left.quantity).toBe(1);
    // 本周已满：拒绝，物品不动
    const capped = failOf(await S().donate(id, { items: [{ itemId, quantity: 1 }] }, true));
    expect(capped.params?.reason).toBe('weeklyCap');
    // 下周重置
    clock = weekStartOf(clock) + WEEK_MS + 3_600_000;
    const r2 = ok(await S().donate(id, { items: [{ itemId, quantity: 1 }] }, true)) as FactionDonateResult;
    expect(r2.points).toBe(Math.floor(type.basePrice / 7000));
    expect(r2.weekUsed).toBe(r2.points);
    const sources = (await ledgerOf(id)).map((l) => l.source);
    expect(sources).toEqual(['donation', 'donation']);
    // 绑定物品不能捐
    const bound = await db.query<{ id: number }>(`select id from item where owner_id = $1 and bound limit 1`, [id]);
    if (bound.length) expect(failOf(await S().donate(id, { items: [{ itemId: bound[0].id, quantity: 1 }] }, false)).code).toBe('INVALID_INPUT');
  });

  it('shop spends available contribution and writes ledger while cumulative stays', async () => {
    const p = await player('xuanqiong', 10_000_000);
    const id = p.characterId;
    const ship = frigateOf('xuanqiong');
    const entry = pack.factionShop[`ship_${ship.key}`];
    expect(entry).toBeDefined();
    // 平民买不了（公民起）
    expect(failOf(await S().buy(id, { key: entry.key, count: 1 })).code).toBe('RANK_REQUIRED');
    await grant(id, 1000);
    const shop = ok(await S().shop(id)) as FactionShopView;
    expect(shop.items.find((i) => i.key === entry.key)?.blocked).toBeNull();
    // 别的势力的专属舰不在本势力商店
    expect(shop.items.some((i) => i.key === `ship_${frigateOf('yaoguang').key}`)).toBe(false);
    const before = await balanceOf(db, 'character', id);
    const r = ok(await S().buy(id, { key: entry.key, count: 1 }));
    expect(r.contribution).toEqual({ cumulative: 1000, available: 1000 - entry.contribution });
    expect(await balanceOf(db, 'character', id)).toBe(before - entry.coins);
    const [w] = await db.query<{ code: string; amount: number }>(
      `select code, amount from wallet_ledger where wallet_key = $1 order by id desc limit 1`,
      [walletKeyOf('character', id)],
    );
    expect(w).toEqual({ code: 'S07', amount: -entry.coins });
    const [it] = await db.query<{ type_key: string; packaged: boolean; location_id: number }>(
      `select type_key, packaged, location_id from item where id = $1`,
      [r.itemId],
    );
    expect(it).toEqual({ type_key: ship.key, packaged: true, location_id: await stationOf(id) });
    const last = (await ledgerOf(id)).at(-1)!;
    expect(last).toEqual({ source: 'shop', delta_cumulative: 0, delta_available: -entry.contribution });
    expect(await F().rankOf(id)).toBe(1);
    // 可用贡献不够
    const big = Object.values(pack.factionShop).find((e) => (e.faction === 'all' || e.faction === 'xuanqiong') && e.minRank <= 1 && !e.dept && e.contribution > 1000 - entry.contribution);
    if (big) expect(failOf(await S().buy(id, { key: big.key, count: 1 })).code).toBe('NOT_ENOUGH_CONTRIBUTION');
    // 部门商店要部门声望
    const dept = Object.values(pack.factionShop).find((e) => e.dept && e.minRank <= 1 && (e.deptLevel ?? 0) > 0)!;
    expect(failOf(await S().buy(id, { key: dept.key, count: 1 })).params?.reason).toBe('deptStanding');
    await db.tx((q) => F().addDeptStanding(q, id, 'xuanqiong', dept.dept!, dept.deptLevel!));
    ok(await S().buy(id, { key: dept.key, count: 1 }));
  });

  it('join and leave respect 30 day cooldown with freeze and restore', async () => {
    const p = await player('xuanqiong', 10_000_000);
    const id = p.characterId;
    await grant(id, 1500);
    const ship = frigateOf('xuanqiong');
    const bought = ok(await S().buy(id, { key: `ship_${ship.key}`, count: 1 }));
    const asm = ok(await game.assets.assemble(id, bought.itemId)) as { shipId: number };
    const r1 = S().blueprintsFor('xuanqiong', 0, 1).length;
    expect(await bpoCount(id)).toBe(r1);
    const money = await balanceOf(db, 'character', id);

    // 退籍：从没变过效忠，不受冷却限制
    const v = ok(await S().leave(id));
    expect(v.loyalty).toBeNull();
    expect(v.rankName).toBe('自由人');
    expect(v.frozen).toEqual([{ faction: 'xuanqiong', rank: 1, cumulative: 1500 }]);
    expect(v.rejoinCooldownUntil).toBe(clock + 30 * DAY_MS);
    expect(v.standings.xuanqiong).toBe(pack.faction.factionStanding.originInitial - pack.faction.factionStanding.leavePenalty);
    // 专属舰收回、补偿 50%，蓝图作废
    expect(await db.query(`select 1 from ship where id = $1`, [asm.shipId])).toHaveLength(0);
    expect(await balanceOf(db, 'character', id)).toBe(money + Math.floor(pack.items[ship.key].basePrice * 0.5));
    expect(await bpoCount(id)).toBe(0);
    // 自由人不获得贡献，没有爵位
    expect(await db.tx((q) => F().grantContribution(q, id, 100, 'mission'))).toBe(0);
    expect(await F().rankOf(id)).toBe(-1);
    // 30 天内不能重新效忠
    const cd = failOf(await S().join(id, 'xuanqiong'));
    expect(cd.code).toBe('ON_COOLDOWN');
    clock += 30 * DAY_MS + 1000;
    // 回归原势力：累计贡献全部恢复，可用从 0 开始，爵位和蓝图恢复
    const back = ok(await S().join(id, 'xuanqiong'));
    expect(back.loyalty).toBe('xuanqiong');
    expect(back.rank).toBe(1);
    expect(back.contribution).toEqual({ cumulative: 1500, available: 0 });
    expect(back.frozen).toEqual([]);
    expect(back.standings.xuanqiong).toBe(0);
    await F().idle();
    expect(await bpoCount(id)).toBe(r1);
    expect(notes.some((n) => n.charId === id && n.text.includes('恢复爵位：公民'))).toBe(true);
    expect((await ledgerOf(id)).at(-1)).toEqual({ source: 'restore', delta_cumulative: 0, delta_available: -(1500 - 300) });
    // 转投：冷却中不行，30 天后可以；原势力冻结，新势力从头开始
    expect(failOf(await S().join(id, 'yaoguang')).code).toBe('ON_COOLDOWN');
    clock += 30 * DAY_MS + 1000;
    const moved = ok(await S().join(id, 'yaoguang'));
    expect(moved.loyalty).toBe('yaoguang');
    expect(moved.rank).toBe(0);
    expect(moved.contribution).toEqual({ cumulative: 0, available: 0 });
    expect(moved.frozen).toEqual([{ faction: 'xuanqiong', rank: 1, cumulative: 1500 }]);
    await F().idle();
    expect(await bpoCount(id)).toBe(0);
    await grant(id, 1000);
    expect(await F().rankOf(id)).toBe(1);
    expect(await bpoCount(id)).toBe(S().blueprintsFor('yaoguang', 0, 1).length);
  });

  it('dept standing clamps and raises rewards 2 percent per level', async () => {
    const p = await player('oseria');
    const id = p.characterId;
    await db.tx((q) => F().addDeptStanding(q, id, 'oseria', 'military', 3.5));
    expect(await F().deptStandingOf(id, 'oseria', 'military')).toBe(3.5);
    expect(await F().deptRewardMultOf(id, 'oseria', 'military')).toBeCloseTo(1.06, 10);
    await db.tx((q) => F().addDeptStanding(q, id, 'oseria', 'military', 20));
    expect(await F().deptStandingOf(id, 'oseria', 'military')).toBe(10);
    expect(await F().deptRewardMultOf(id, 'oseria', 'military')).toBeCloseTo(1.2, 10);
    await db.tx((q) => F().addDeptStanding(q, id, 'oseria', 'military', -30));
    expect(await F().deptStandingOf(id, 'oseria', 'military')).toBe(0);
    // 任务按阶加：一阶 0.05
    await db.tx((q) => F().addDeptStanding(q, id, 'oseria', 'research', pack.faction.deptStanding.gainByTier[0]));
    const v = ok(await S().view(id));
    expect(v.deptStandings).toEqual({ military: 0, logistics: 0, works: 0, research: 0.05, intel: 0 });
    // 势力声望：效忠期间对本势力不低于 0；对别的势力 −10～+10
    await db.tx((q) => F().addFactionStanding(q, id, 'oseria', -50));
    expect(await F().factionStandingOf(id, 'oseria')).toBe(0);
    await db.tx((q) => F().addFactionStanding(q, id, 'nomos', -50));
    expect(await F().factionStandingOf(id, 'nomos')).toBe(-10);
    await db.tx((q) => F().addFactionStanding(q, id, 'wanxiang', 0.32));
    expect(await F().factionStandingOf(id, 'wanxiang')).toBe(0.32);
    // 每日回升 0.02（不超过 0）
    await S().recoverStandings();
    expect(await F().factionStandingOf(id, 'nomos')).toBe(-9.98);
  });

  it('hire limit follows rank', async () => {
    const lim = (r: number) => hireLimitOf(pack.faction, r, pack.military.limits);
    expect(lim(0)).toEqual({ tier: 'escort', reduced: true, strength: 3, ships: 3 });
    expect(lim(1)).toEqual(lim(0));
    expect(lim(-1)).toEqual(lim(0));
    expect(lim(2)).toMatchObject({ tier: 'escort', reduced: false, strength: 6 });
    expect(lim(4)).toMatchObject({ tier: 'squadron', strength: 40 });
    expect(lim(5)).toEqual({ tier: 'fleet', reduced: false, strength: 200, ships: 60 });
    expect(lim(7)).toMatchObject({ tier: 'grandFleet', strength: 600 });

    const p = await player('xuanqiong', 50_000_000);
    const id = p.characterId;
    const M = militaryOf(game).fleets;
    const frig = pack.military.hireable.find((k) => pack.ships[k].class === 'frigate')!;
    expect(failOf(await M.recruit(id, { typeKey: frig, count: 4 })).params?.reason).toBe('limit');
    ok(await M.recruit(id, { typeKey: frig, count: 3 }));
    expect((await M.overview(id)).limits).toEqual({ ships: 3, strength: 3 });
    await grant(id, 5000);
    expect((await M.overview(id)).limits).toEqual({ ships: 6, strength: 6 });
    ok(await M.recruit(id, { typeKey: frig, count: 3 }));
    expect(failOf(await M.recruit(id, { typeKey: frig, count: 1 })).params?.reason).toBe('limit');
  });

  it('contribution ledger sums match accounts', async () => {
    await F().idle();
    expect(await db.tx((q) => checkContributionLedger(q))).toEqual([]);
    const p = await player('nomos');
    await grant(p.characterId, 300);
    await db.query(`update contribution_account set available = available + 7 where owner_type = 'character' and owner_id = $1`, [p.characterId]);
    const alerts = await db.tx((q) => checkContributionLedger(q));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      kind: 'contributionMismatch',
      target: `contribution:character:${p.characterId}:nomos`,
      details: { available: 307, ledgerSumAvailable: 300, chars: [p.characterId] },
    });
    await db.query(`update contribution_account set available = available - 7 where owner_type = 'character' and owner_id = $1`, [p.characterId]);
    expect(await db.tx((q) => checkContributionLedger(q))).toEqual([]);
  });
});
