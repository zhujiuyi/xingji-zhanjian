import { afterEach, describe, expect, it } from 'vitest';
import type { FactionKey } from '@xj/shared/config/types';
import type { MyCorpView } from '@xj/shared/corp/types';
import { WEEK_MS, weekStartOf } from '@xj/shared/formulas/faction';
import { minNextBid } from '@xj/shared/formulas/territory';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import type { AuctionBidResult, AuctionListView } from '@xj/shared/territory/types';
import { corpOf } from '../src/corp/index';
import { openDb, type Db } from '../src/db/db';
import { addBalance } from '../src/db/repos/walletRepo';
import { checkContributionLedger, factionOf } from '../src/faction/index';
import { GameServer } from '../src/game';
import { checkAuctionEscrow, territoryOf } from '../src/territory/index';
import type { LotRow } from '../src/territory/auction';
import { giveRank } from './factionHelpers';
import { makePlayer, map, TestClient } from './gameHelpers';
import { pack, seededRng } from './helpers';

const WED = Date.UTC(2026, 11, 16, 12, 0, 0); // 周三 12:00 UTC；本周截止 = 周四 12:00
const A = pack.territory.auction;

let clock = WED;
let db: Db | null = null;
let game: GameServer;
const newGame = () => new GameServer({ port: 0, pack, map, db: db!, tickMs: 0, rng: seededRng(7), log: () => {}, now: () => clock });

async function setup(): Promise<number> {
  clock = WED;
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = newGame();
  const port = await game.start();
  await AU().tick(); // 开服第一批开拍
  return port;
}
afterEach(async () => {
  await game?.shutdown();
  await db?.close();
  db = null;
});

const T = () => territoryOf(game).fiefs;
const AU = () => territoryOf(game).auction!;
const ok = <R>(r: R | Fail): R => {
  if (r && typeof r === 'object' && 'code' in (r as object)) throw new Error(JSON.stringify(r));
  return r as R;
};

let seq = 0;
/** 男爵军团长 + 军团（玄穹）+ 贡献池 pool 点（近 30 天转入 < 10,000 时持有上限 = 男爵基础 2） */
async function baronCorp(pool: number, rank = 3): Promise<{ leader: number; corpId: number; username: string; password: string }> {
  const p = await makePlayer(game, `拍客${++seq}`);
  await giveRank(game, p.characterId, rank);
  await db!.tx((q) => addBalance(q, 'character', p.characterId, 50_000_000, 'F10'));
  const v = ok((await corpOf(game).create(p.characterId, { name: `竞拍团${seq}`, ticker: `PM${seq}` })) as MyCorpView | Fail);
  if (pool > 0) {
    await db!.tx((q) => factionOf(game).grantContribution(q, p.characterId, pool, 'mission'));
    ok(await corpOf(game).poolTransfer(p.characterId, pool));
  }
  return { leader: p.characterId, corpId: v.corp!.id, username: p.username, password: p.password };
}

const pool = async (corpId: number, faction: FactionKey = 'xuanqiong') =>
  Number(
    (await db!.query<{ available: number }>(`select available from contribution_account where owner_type = 'corpPool' and owner_id = $1 and faction_key = $2`, [corpId, faction]))[0]
      ?.available ?? 0,
  );
const escrow = async (lotId: number) =>
  Number((await db!.query<{ available: number }>(`select available from contribution_account where owner_type = 'auctionEscrow' and owner_id = $1`, [lotId]))[0]?.available ?? 0);
const lot = async (id: number): Promise<LotRow> => {
  const [r] = await db!.query<LotRow>(`select * from fief_auction where id = $1`, [id]);
  return { ...r, id: Number(r.id), fief_id: Number(r.fief_id), ends_at: Number(r.ends_at), top_bid: r.top_bid == null ? null : Number(r.top_bid), top_bidder_id: r.top_bidder_id == null ? null : Number(r.top_bidder_id), noble_next_at: r.noble_next_at == null ? null : Number(r.noble_next_at) };
};
/** 玄穹进行中的星球拍品（按贵族人数筛） */
const planetLots = async (nobles: 'none' | 'some') => {
  const rows = await db!.query<{ id: number; nobles: { nobleId: number; cap: number }[] }>(
    `select a.id, a.nobles from fief_auction a join fief f on f.id = a.fief_id where a.status = 'open' and a.faction_key = 'xuanqiong' and f.kind = 'planet' order by a.id`,
  );
  return rows.filter((r) => (nobles === 'none' ? r.nobles.length === 0 : r.nobles.length > 0)).map((r) => ({ id: Number(r.id), nobles: r.nobles }));
};
/** 有贵族够得着第一次跟价的星球拍品 */
const respondingLots = async () =>
  (await planetLots('some')).filter((x) => Math.max(...x.nobles.map((n) => n.cap)) >= minNextBid(pack.territory.fiefs.planet.startPrice, 0, A));
const bid = (charId: number, lotId: number, amount: number) => AU().bid(charId, { lotId, amount });
const audit = async () => {
  expect(await checkContributionLedger(db!)).toEqual([]);
  expect(await checkAuctionEscrow(db!, AU())).toEqual([]);
};
/** 记下通知 */
function spyNotes(): { charId: number; level: string; text: string }[] {
  const notes: { charId: number; level: string; text: string }[] = [];
  const orig = game.notify.bind(game);
  game.notify = (charId, level, text) => {
    notes.push({ charId, level, text });
    orig(charId, level, text);
  };
  return notes;
}

describe('M5 封地竞拍与 NPC 贵族出价', () => {
  it('auction escrow balances after outbid and settle', async () => {
    await setup();
    const a = await baronCorp(9_000);
    const b = await baronCorp(9_000);
    const notes = spyNotes();
    const closed: unknown[] = [];
    game.events.on('auctionClosed', (e) => {
      closed.push(e);
    });
    const [{ id }] = await planetLots('none');
    const l0 = await lot(id);
    expect(l0.ends_at).toBe(AU().closeAtOfWeek(weekStartOf(WED)));
    expect(l0.source).toBe('initial');

    // A 出起拍价；B 超价（最低加价 5%，至少 100）；A 再超
    const start = pack.territory.fiefs.planet.startPrice;
    expect(await bid(a.leader, id, start - 1)).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'tooLow' } });
    const r1 = ok(await bid(a.leader, id, start));
    expect(r1).toMatchObject({ poolAvailable: 9_000 - start, lot: { myLeading: true, myFrozen: start, topBid: start, blocked: 'leading' } });
    expect(await bid(a.leader, id, 6_000)).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'leading' } });
    const b1 = minNextBid(start, start, A);
    expect(b1).toBe(start + 250);
    ok(await bid(b.leader, id, b1));
    expect(await pool(a.corpId)).toBe(9_000);
    expect(await pool(b.corpId)).toBe(9_000 - b1);
    expect(await escrow(id)).toBe(b1);
    expect(notes.some((n) => n.charId === a.leader && n.level === 'important' && n.text.includes('超过'))).toBe(true);
    const a2 = minNextBid(b1, start, A);
    ok(await bid(a.leader, id, a2));
    expect(await pool(a.corpId)).toBe(9_000 - a2);
    expect(await pool(b.corpId)).toBe(9_000);
    expect(await escrow(id)).toBe(a2);
    await audit();

    // 查询：出价记录 3 条（新的在前）
    const view = ok(await AU().query(b.leader, { lotId: id })) as AuctionListView;
    expect(view.bids!.map((x) => x.amount)).toEqual([a2, b1, start]);
    expect(view.lots[0]).toMatchObject({ myLeading: false, minNextBid: minNextBid(a2, start, A), bidCount: 3, blocked: null });

    // 截止后结算：托管销毁，封地归 A；B 的出价早已退回
    clock = l0.ends_at;
    expect(await AU().settleDue()).toBeGreaterThan(0);
    const l1 = await lot(id);
    expect(l1.status).toBe('settled');
    expect(await escrow(id)).toBe(0);
    expect(await pool(a.corpId)).toBe(9_000 - a2);
    expect(await pool(b.corpId)).toBe(9_000);
    expect(await T().fiefById(db!, l1.fief_id)).toMatchObject({ holder_type: 'corp', holder_id: a.corpId });
    const escrows = await db!.query<{ escrow: string }>(`select escrow from auction_bid where auction_id = $1 order by id`, [id]);
    expect(escrows.map((x) => x.escrow)).toEqual(['refunded', 'refunded', 'settled']);
    await new Promise((r) => setTimeout(r, 20));
    expect(closed.filter((e) => (e as { auctionId: number }).auctionId === id)).toEqual([{ auctionId: id, fiefId: l1.fief_id, result: 'settled', winner: { type: 'corp', id: a.corpId }, price: a2 }]);
    expect(await AU().settleDue()).toBe(0);
    await audit();
    // 贡献流水：拍品托管 = 3 次转入、2 次退回、1 次成交销毁
    const [{ n }] = await db!.query<{ n: number }>(`select count(*)::int as n from contribution_ledger where account_key = $1`, [`auctionEscrow:${id}:xuanqiong`]);
    expect(n).toBe(6);
  });

  it('a leading bid is refunded if the corp is in dissolution cooldown at settlement', async () => {
    await setup();
    const bidder = await baronCorp(9_000);
    const [{ id }] = await planetLots('none');
    const open = await lot(id);
    const amount = pack.territory.fiefs.planet.startPrice;
    ok(await bid(bidder.leader, id, amount));
    expect(await escrow(id)).toBe(amount);
    // 正常发起解散时会拦领先出价，这里准备已处于冷却且仍有冻结出价的存量状态。
    await db!.query('update corp set disband_at = $2 where id = $1', [bidder.corpId, open.ends_at + 3_600_000]);
    clock = open.ends_at;

    expect(await AU().settle(id)).toBe('unsold');
    expect(await lot(id)).toMatchObject({ status: 'unsold' });
    expect(await T().fiefById(db!, open.fief_id)).toMatchObject({ holder_type: null, pending_source: 'unsold' });
    expect(await pool(bidder.corpId)).toBe(9_000);
    expect(await escrow(id)).toBe(0);
    await audit();
  });

  it('unsold lots go to next batch and outbid notices', async () => {
    const port = await setup();
    const a = await baronCorp(30_000 - 1, 3);
    const notes = spyNotes();
    // 流拍：没人出价的拍品截止后流拍，待开拍来源记 unsold，下一个周一维护后重新开拍
    const [{ id }] = await planetLots('none');
    const l0 = await lot(id);
    clock = l0.ends_at + 1;
    await AU().settleDue();
    expect((await lot(id)).status).toBe('unsold');
    expect(await T().fiefById(db!, l0.fief_id)).toMatchObject({ holder_type: null, pending_source: 'unsold' });
    const monday = weekStartOf(WED) + WEEK_MS;
    clock = monday + 60_000;
    const opened = await AU().onWeekly(monday);
    expect(opened).toBeGreaterThan(0);
    expect(await AU().onWeekly(monday)).toBe(0); // 同一周只开一次
    const [re] = await db!.query<{ id: number; source: string; ends_at: number }>(`select id, source, ends_at from fief_auction where fief_id = $1 and status = 'open'`, [l0.fief_id]);
    expect(re.source).toBe('unsold');
    expect(Number(re.ends_at)).toBe(AU().closeAtOfWeek(monday));
    expect((await T().fiefById(db!, l0.fief_id))?.pending_source).toBeNull();

    // 网络：AuctionQuery 列出本势力拍品，AuctionBid 出价
    const cl = await TestClient.connect(port, a.username, a.password);
    const list = (await cl.request(MsgType.AuctionQuery, {})).payload as AuctionListView;
    expect(list.lots.length).toBeGreaterThan(0);
    expect(list.lots.every((x) => x.faction === 'xuanqiong' && x.status === 'open')).toBe(true);
    expect(list.holding).toMatchObject({ cap: pack.territory.holdingCapBase[3] + 2 });

    // 被贵族超价：给出价人发该势力的 NPC 模板消息
    const [withNobles] = await respondingLots();
    expect(withNobles).toBeTruthy();
    const res = (await cl.request(MsgType.AuctionBid, { lotId: withNobles.id, amount: pack.territory.fiefs.planet.startPrice })).payload as AuctionBidResult;
    expect(res.lot).toMatchObject({ myLeading: true });
    const l1 = await lot(withNobles.id);
    expect(l1.noble_next_at).not.toBeNull();
    clock = Math.max(clock, l1.noble_next_at!);
    expect(await AU().processNobles()).toBe(1);
    const l2 = await lot(withNobles.id);
    expect(l2.top_bidder_type).toBe('noble');
    expect(await escrow(withNobles.id)).toBe(0);
    const lines = pack.npcMessages!.find((m) => m.event === 'auctionOutbid')!.lines.xuanqiong!;
    const note = notes.find((n) => n.charId === a.leader && n.level === 'important');
    expect(note).toBeTruthy();
    const name = map.planets[(await T().fiefById(db!, l1.fief_id))!.target_id].name;
    expect(lines.some((ln) => note!.text.includes(ln.replace('{玩家名}', `拍客${seq}`).replace('{星球名}', name)))).toBe(true);
    // 客户端收到 TerritoryUpdate（拍品变化）
    await cl.waitFor((f) => f.type === MsgType.TerritoryUpdate);
    cl.close();
    await audit();
  });

  it('anti-snipe extends end', async () => {
    await setup();
    const a = await baronCorp(9_000);
    const b = await baronCorp(9_000);
    const [{ id }] = await planetLots('none');
    const end = (await lot(id)).ends_at;
    const start = pack.territory.fiefs.planet.startPrice;
    // 离截止还早：不延时
    clock = end - 3_600_000;
    ok(await bid(a.leader, id, start));
    expect((await lot(id)).ends_at).toBe(end);
    // 截止前 10 分钟内出价：推到出价后 10 分钟
    clock = end - 5 * 60_000;
    ok(await bid(b.leader, id, minNextBid(start, start, A)));
    const end2 = (await lot(id)).ends_at;
    expect(end2).toBe(clock + A.antiSnipeS * 1000);
    // 原截止时刻到了：这件还没截止，不结算
    clock = end;
    await AU().settleDue();
    expect((await lot(id)).status).toBe('open');
    expect(await bid(a.leader, id, minNextBid(minNextBid(start, start, A), start, A))).toMatchObject({ poolAvailable: expect.any(Number) });
    const end3 = (await lot(id)).ends_at;
    expect(end3).toBe(end + A.antiSnipeS * 1000);
    clock = end3;
    await AU().settleDue();
    expect((await lot(id)).status).toBe('settled');
    expect(await T().fiefById(db!, (await lot(id)).fief_id)).toMatchObject({ holder_type: 'corp', holder_id: a.corpId });
    expect(await bid(b.leader, id, 99_999)).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'closed' } });
    await audit();
  });

  it('nobles never exceed cap', async () => {
    await setup();
    const k = pack.nobles;
    // 每件拍品最多 3 名贵族；够爵位；出价上限 = 估值 × 性格，高于起拍价
    const all = await db!.query<{ id: number; nobles: { nobleId: number; cap: number }[]; kind: 'planet' | 'system' | 'region'; start_price: number; faction_key: FactionKey }>(
      `select a.id, a.nobles, f.kind, a.start_price, a.faction_key from fief_auction a join fief f on f.id = a.fief_id where a.status = 'open'`,
    );
    expect(all.length).toBeGreaterThan(0);
    const rankOf = new Map((await db!.query<{ id: number; rank: number }>(`select id, rank from npc_noble`)).map((r) => [Number(r.id), r.rank]));
    for (const l of all) {
      expect(l.nobles.length).toBeLessThanOrEqual(k.maxBiddersPerLot);
      for (const n of l.nobles) {
        expect(rankOf.get(n.nobleId)!).toBeGreaterThanOrEqual(pack.territory.fiefs[l.kind].minRank);
        expect(n.cap).toBeGreaterThan(Number(l.start_price));
      }
    }
    expect(all.some((l) => l.nobles.length > 0)).toBe(true);

    // 玩家一路加价，贵族跟到上限为止；贵族的每一口价都不超过自己的上限
    const a = await baronCorp(9_999);
    const big = await baronCorp(9_999);
    await db!.tx((q) => factionOf(game).grantContribution(q, big.leader, 200_000, 'mission'));
    ok(await corpOf(game).poolTransfer(big.leader, 200_000));
    const target = (await respondingLots())[0];
    const caps = new Map(target.nobles.map((n) => [n.nobleId, n.cap]));
    const maxCap = Math.max(...caps.values());
    for (let i = 0; i < 100; i++) {
      const l = await lot(target.id);
      if (l.top_bidder_type === 'noble' || l.top_bid == null) ok(await bid(big.leader, target.id, minNextBid(l.top_bid, Number(l.start_price), A)));
      const l2 = await lot(target.id);
      if (l2.noble_next_at == null) break;
      clock = Math.max(clock, l2.noble_next_at);
      await AU().processNobles();
    }
    const final = await lot(target.id);
    expect(final).toMatchObject({ top_bidder_type: 'corp', top_bidder_id: big.corpId, noble_next_at: null });
    expect(minNextBid(final.top_bid, Number(final.start_price), A)).toBeGreaterThan(maxCap);
    const nobleBids = await db!.query<{ bidder_id: number; amount: number }>(`select bidder_id, amount from auction_bid where auction_id = $1 and bidder_type = 'noble'`, [target.id]);
    expect(nobleBids.length).toBeGreaterThan(0);
    for (const nb of nobleBids) expect(Number(nb.amount)).toBeLessThanOrEqual(caps.get(Number(nb.bidder_id))!);

    // 贵族赢下的拍品：成交后持有当量不超过持有上限
    const other = (await respondingLots()).find((x) => x.id !== target.id)!;
    ok(await bid(a.leader, other.id, pack.territory.fiefs.planet.startPrice));
    const lo = await lot(other.id);
    clock = Math.max(clock, lo.noble_next_at!);
    expect(await AU().processNobles()).toBe(1);
    const won = await lot(other.id);
    expect(won.top_bidder_type).toBe('noble');
    clock = Math.max(clock, won.ends_at);
    await AU().settleDue();
    expect(await T().fiefById(db!, won.fief_id)).toMatchObject({ holder_type: 'noble', holder_id: won.top_bidder_id });
    const h = (await T().nobleHolding(db!, won.top_bidder_id!))!;
    expect(h.held).toBeLessThanOrEqual(h.cap);
    for (const r of await db!.query<{ holder_id: number }>(`select distinct holder_id from fief where holder_type = 'noble'`)) {
      const x = (await T().nobleHolding(db!, Number(r.holder_id)))!;
      expect(x.held).toBeLessThanOrEqual(x.cap);
    }
    await audit();
  });

  it('auction settles once across restart', async () => {
    await setup();
    const a = await baronCorp(9_000);
    const [{ id }, { id: id2 }] = await planetLots('none');
    const start = pack.territory.fiefs.planet.startPrice;
    ok(await bid(a.leader, id, start));
    const end = (await lot(id)).ends_at;
    const fiefId = (await lot(id)).fief_id;

    // 停机跨过截止：开服后顺延 30 分钟，再结算
    await db!.query(`update server_state set value = $1 where key = 'last_alive_at'`, [end - 60_000]);
    await game.shutdown();
    clock = end + 3_600_000;
    game = newGame();
    await game.start();
    expect((await lot(id)).ends_at).toBe(clock + A.shutdownGraceS * 1000);
    expect((await lot(id2)).ends_at).toBe(clock + A.shutdownGraceS * 1000);
    await AU().settleDue();
    expect((await lot(id)).status).toBe('open');
    clock += A.shutdownGraceS * 1000;
    await AU().tick();
    expect((await lot(id)).status).toBe('settled');
    const acquired = (await T().fiefById(db!, fiefId))!.acquired_at;

    // 结算后再重启、再扫描：不重复结算
    await game.shutdown();
    clock += 60_000;
    game = newGame();
    await game.start();
    await AU().tick();
    expect(await AU().settle(id, true)).toBeNull();
    expect(await T().fiefById(db!, fiefId)).toMatchObject({ holder_type: 'corp', holder_id: a.corpId, acquired_at: acquired });
    expect(await pool(a.corpId)).toBe(9_000 - start);
    const [{ n }] = await db!.query<{ n: number }>(
      `select count(*)::int as n from contribution_ledger where account_key = $1 and delta_available < 0`,
      [`auctionEscrow:${id}:xuanqiong`],
    );
    expect(n).toBe(1);
    expect(await T().holdingOf(db!, a.corpId)).toMatchObject({ held: 1, leading: 0 });
    await audit();
  });

  it('holding cap blocks bids', async () => {
    await setup();
    const a = await baronCorp(9_000); // 男爵：上限 2
    const b = await baronCorp(9_000);
    const lots = await planetLots('none');
    const start = pack.territory.fiefs.planet.startPrice;
    // 已持有 1 块（GM 把一块贵族的星球封地转给 A；开服第一批开拍后没有空闲的未封出星球）
    const [held] = await db!.query<{ id: number }>(`select id from fief where faction_key = 'xuanqiong' and kind = 'planet' and holder_type = 'noble' order by id limit 1`);
    const ch = await db!.tx((q) => T().assignFief(q, Number(held.id), { type: 'corp', id: a.corpId }, 'gm'));
    T().publish([ch]);
    // 领先 1 件：1 + 1 = 2，到上限
    ok(await bid(a.leader, lots[0].id, start));
    expect(await bid(a.leader, lots[1].id, start)).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'cap' } });
    const view = ok(await AU().query(a.leader, {})) as AuctionListView;
    expect(view.holding).toMatchObject({ held: 1, leading: 1, cap: 2 });
    expect(view.lots.find((x) => x.id === lots[1].id)?.blocked).toBe('cap');
    // 星系拍品看军团长爵位（男爵不够）
    const sys = view.lots.find((x) => x.kind === 'system');
    if (sys) {
      expect(sys.blocked).toBe('rank');
      expect(await bid(a.leader, sys.id, sys.minNextBid)).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'rank' } });
    }
    // 被 B 超价后不再领先，可以出价别的拍品
    ok(await bid(b.leader, lots[0].id, minNextBid(start, start, A)));
    expect(await pool(a.corpId)).toBe(9_000);
    ok(await bid(a.leader, lots[1].id, start));
    // 贡献池不够不能出价
    const c = await baronCorp(0);
    expect(await bid(c.leader, lots[2].id, start)).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'notEnoughContribution' } });
    await audit();
  });

  it('disbanding corp cannot bid or change fief settings', async () => {
    await setup();
    const a = await baronCorp(9_000);
    const [l] = await planetLots('none');
    ok(await corpOf(game).disband(a.leader, false)); // 进入解散冷却（disband_at 已写）
    expect(await bid(a.leader, l.id, pack.territory.fiefs.planet.startPrice)).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'corpDisbanding' } });
    expect(await T().updateSettings(a.leader, { marketSurcharge: 0.01 })).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'corpDisbanding' } });
    expect(await pool(a.corpId)).toBe(9_000);
    await audit();
  });
});
