import type { FactionKey } from '@xj/shared/config/types';
import type { AuctionSource, AuctionStatus, FiefHolderType, FiefKind } from '@xj/shared/territory/types';
import type { Queryable } from '../db/db';

/**
 * 竞拍的仓储层（M5 任务 6）：fief_auction（拍品）、auction_bid（出价记录，只增）、每周批次的防重标记（server_state），
 * 以及审计核对托管余额用的查询。贡献账户的增减走 faction/factionRepo 的 addContribution（写贡献流水）。
 */

const num = (v: unknown): number => Number(v);
const numOrNull = (v: unknown): number | null => (v == null ? null : Number(v));

/** 开拍时选中的贵族和他对这件拍品的出价上限（估值 × 性格） */
export interface LotNoble {
  nobleId: number;
  cap: number;
}

export interface LotRow {
  id: number;
  fief_id: number;
  faction_key: FactionKey;
  week: number;
  source: AuctionSource;
  status: AuctionStatus;
  starts_at: number;
  ends_at: number;
  start_price: number;
  top_bid: number | null;
  top_bidder_type: FiefHolderType | null;
  top_bidder_id: number | null;
  nobles: LotNoble[];
  noble_next_at: number | null;
  settled_at: number | null;
}

const LOT_COLS = 'id, fief_id, faction_key, week, source, status, starts_at, ends_at, start_price, top_bid, top_bidder_type, top_bidder_id, nobles, noble_next_at, settled_at';
const normLot = (r: LotRow): LotRow => ({
  ...r,
  id: num(r.id),
  fief_id: num(r.fief_id),
  week: num(r.week),
  starts_at: num(r.starts_at),
  ends_at: num(r.ends_at),
  start_price: num(r.start_price),
  top_bid: numOrNull(r.top_bid),
  top_bidder_id: numOrNull(r.top_bidder_id),
  nobles: (typeof r.nobles === 'string' ? (JSON.parse(r.nobles) as LotNoble[]) : (r.nobles ?? [])).map((n) => ({ nobleId: num(n.nobleId), cap: num(n.cap) })),
  noble_next_at: numOrNull(r.noble_next_at),
  settled_at: numOrNull(r.settled_at),
});

export interface NewLot {
  fiefId: number;
  faction: FactionKey;
  week: number;
  source: AuctionSource;
  startsAt: number;
  endsAt: number;
  startPrice: number;
  nobles: LotNoble[];
}

/** 批量开拍（一条语句）；返回新拍品编号（与输入顺序一致） */
export async function insertLots(q: Queryable, rows: NewLot[], at: number): Promise<number[]> {
  if (!rows.length) return [];
  const r = await q.query<{ id: number; fief_id: number }>(
    `insert into fief_auction (fief_id, faction_key, week, source, starts_at, ends_at, start_price, nobles, created_at, updated_at)
     select t.fid, t.fk, t.wk, t.src, t.sa, t.ea, t.sp, t.nb::jsonb, $9, $9
       from unnest($1::bigint[], $2::text[], $3::bigint[], $4::text[], $5::bigint[], $6::bigint[], $7::bigint[], $8::text[]) as t(fid, fk, wk, src, sa, ea, sp, nb)
     returning id, fief_id`,
    [
      rows.map((x) => x.fiefId),
      rows.map((x) => x.faction),
      rows.map((x) => x.week),
      rows.map((x) => x.source),
      rows.map((x) => x.startsAt),
      rows.map((x) => x.endsAt),
      rows.map((x) => x.startPrice),
      rows.map((x) => JSON.stringify(x.nobles)),
      at,
    ],
  );
  const byFief = new Map(r.map((x) => [num(x.fief_id), num(x.id)]));
  return rows.map((x) => byFief.get(x.fiefId)!);
}

export async function lotById(q: Queryable, id: number, lock = false): Promise<LotRow | null> {
  const [r] = await q.query<LotRow>(`select ${LOT_COLS} from fief_auction where id = $1${lock ? ' for update' : ''}`, [id]);
  return r ? normLot(r) : null;
}

export async function lotsByIds(q: Queryable, ids: number[]): Promise<LotRow[]> {
  if (!ids.length) return [];
  return (await q.query<LotRow>(`select ${LOT_COLS} from fief_auction where id = any($1::bigint[]) order by id`, [ids])).map(normLot);
}

/** 某势力进行中的拍品（截止早的在前） */
export async function openLotsOfFaction(q: Queryable, faction: FactionKey): Promise<LotRow[]> {
  return (await q.query<LotRow>(`select ${LOT_COLS} from fief_auction where status = 'open' and faction_key = $1 order by ends_at, id`, [faction])).map(normLot);
}

/** 到期待结算的拍品编号：截止早的在前，同一时刻先结算星球、再星系、再星域（小封地的赢家先落地，成为后成交上级的下级） */
export async function dueLotIds(q: Queryable, now: number): Promise<number[]> {
  const r = await q.query<{ id: number }>(
    `select a.id from fief_auction a join fief f on f.id = a.fief_id
      where a.status = 'open' and a.ends_at <= $1
      order by a.ends_at, case f.kind when 'planet' then 0 when 'system' then 1 else 2 end, a.id`,
    [now],
  );
  return r.map((x) => num(x.id));
}

/** 贵族跟价到期的拍品编号 */
export async function nobleDueLotIds(q: Queryable, now: number): Promise<number[]> {
  const r = await q.query<{ id: number }>(
    `select id from fief_auction where status = 'open' and noble_next_at is not null and noble_next_at <= $1 and ends_at > $1 order by noble_next_at, id`,
    [now],
  );
  return r.map((x) => num(x.id));
}

/** 出价后更新拍品：领先价、领先者、截止（防卡秒后）、贵族下一次跟价时刻 */
export async function updateLotTop(
  q: Queryable,
  id: number,
  o: { topBid: number; bidder: { type: FiefHolderType; id: number }; endsAt: number; nobleNextAt: number | null },
  at: number,
): Promise<void> {
  await q.query(
    `update fief_auction set top_bid = $2, top_bidder_type = $3, top_bidder_id = $4, ends_at = $5, noble_next_at = $6, updated_at = $7 where id = $1`,
    [id, o.topBid, o.bidder.type, o.bidder.id, o.endsAt, o.nobleNextAt, at],
  );
}

export async function setNobleNextAt(q: Queryable, id: number, at: number | null, now: number): Promise<void> {
  await q.query(`update fief_auction set noble_next_at = $2, updated_at = $3 where id = $1`, [id, at, now]);
}

/** 截止结算：成交 / 流拍（只结算一次：调用方已锁行并确认 status = open） */
export async function closeLot(q: Queryable, id: number, status: 'settled' | 'unsold', at: number): Promise<void> {
  await q.query(`update fief_auction set status = $2, settled_at = $3, noble_next_at = null, updated_at = $3 where id = $1 and status = 'open'`, [id, status, at]);
}

/** 停机顺延（《系统流程补遗》1.3）：截止落在 (from, to] 的进行中拍品顺延到 newEnd。返回顺延的数量 */
export async function extendLotsEndingIn(q: Queryable, from: number, to: number, newEnd: number): Promise<number> {
  const r = await q.query<{ id: number }>(
    `update fief_auction set ends_at = $3, updated_at = $3 where status = 'open' and ends_at > $1 and ends_at <= $2 returning id`,
    [from, to, newEnd],
  );
  return r.length;
}

// ———————————————— 出价记录 ————————————————

export type BidEscrow = 'held' | 'refunded' | 'settled';

export interface BidRow {
  id: number;
  auction_id: number;
  bidder_type: FiefHolderType;
  bidder_id: number;
  amount: number;
  escrow: BidEscrow | null;
  character_id: number | null;
  at: number;
}

const normBid = (r: BidRow): BidRow => ({
  ...r,
  id: num(r.id),
  auction_id: num(r.auction_id),
  bidder_id: num(r.bidder_id),
  amount: num(r.amount),
  character_id: numOrNull(r.character_id),
  at: num(r.at),
});

export async function insertBid(
  q: Queryable,
  b: { auctionId: number; bidder: { type: FiefHolderType; id: number }; amount: number; escrow: BidEscrow | null; characterId: number | null; at: number },
): Promise<number> {
  const [r] = await q.query<{ id: number }>(
    `insert into auction_bid (auction_id, bidder_type, bidder_id, amount, escrow, character_id, at) values ($1, $2, $3, $4, $5, $6, $7) returning id`,
    [b.auctionId, b.bidder.type, b.bidder.id, b.amount, b.escrow, b.characterId, b.at],
  );
  return num(r.id);
}

/** 这件拍品冻结中的玩家出价（最多一条：当前领先的那条） */
export async function heldBid(q: Queryable, auctionId: number): Promise<BidRow | null> {
  const [r] = await q.query<BidRow>(`select * from auction_bid where auction_id = $1 and escrow = 'held' order by id desc limit 1`, [auctionId]);
  return r ? normBid(r) : null;
}

export async function setBidEscrow(q: Queryable, bidId: number, escrow: BidEscrow): Promise<void> {
  await q.query(`update auction_bid set escrow = $2 where id = $1`, [bidId, escrow]);
}

/** 出价记录（新的在前） */
export async function bidsOf(q: Queryable, auctionId: number, limit = 100): Promise<BidRow[]> {
  return (await q.query<BidRow>(`select * from auction_bid where auction_id = $1 order by id desc limit $2`, [auctionId, limit])).map(normBid);
}

/** 各拍品的出价次数 */
export async function bidCounts(q: Queryable, auctionIds: number[]): Promise<Map<number, number>> {
  if (!auctionIds.length) return new Map();
  const r = await q.query<{ auction_id: number; n: number }>(
    `select auction_id, count(*)::int as n from auction_bid where auction_id = any($1::bigint[]) group by auction_id`,
    [auctionIds],
  );
  return new Map(r.map((x) => [num(x.auction_id), num(x.n)]));
}

/** 军团是否有进行中的出价（领先中的拍品；军团解散前提，任务 13 用） */
export async function corpHasOpenBids(q: Queryable, corpId: number): Promise<boolean> {
  const [r] = await q.query(`select 1 as x from fief_auction where status = 'open' and top_bidder_type = 'corp' and top_bidder_id = $1 limit 1`, [corpId]);
  return !!r;
}

/** 贵族领先中的拍品（持有上限计入），可排除一件 */
export async function nobleLeadingLots(q: Queryable, nobleIds: number[]): Promise<{ id: number; noble_id: number; kind: FiefKind }[]> {
  if (!nobleIds.length) return [];
  return (
    await q.query<{ id: number; noble_id: number; kind: FiefKind }>(
      `select a.id, a.top_bidder_id as noble_id, f.kind from fief_auction a join fief f on f.id = a.fief_id
        where a.status = 'open' and a.top_bidder_type = 'noble' and a.top_bidder_id = any($1::bigint[])`,
      [nobleIds],
    )
  ).map((r) => ({ id: num(r.id), noble_id: num(r.noble_id), kind: r.kind }));
}

/** 一批贵族已持有封地（只取类型，算持有当量） */
export async function nobleHeldKinds(q: Queryable, nobleIds: number[]): Promise<{ holder_id: number; kind: FiefKind }[]> {
  if (!nobleIds.length) return [];
  return (
    await q.query<{ holder_id: number; kind: FiefKind }>(`select holder_id, kind from fief where holder_type = 'noble' and holder_id = any($1::bigint[])`, [nobleIds])
  ).map((r) => ({ holder_id: num(r.holder_id), kind: r.kind }));
}

// ———————————————— 每周批次防重 ————————————————

const batchKey = (faction: FactionKey) => `auctionBatch:${faction}`;

/** 锁住并读取某势力最近一次开批次的周（没有为 null） */
export async function lockBatchMark(q: Queryable, faction: FactionKey): Promise<number | null> {
  await q.query(`insert into server_state (key, value) values ($1, -1) on conflict (key) do nothing`, [batchKey(faction)]);
  const [r] = await q.query<{ value: number }>(`select value from server_state where key = $1 for update`, [batchKey(faction)]);
  const v = num(r.value);
  return v < 0 ? null : v;
}

export async function setBatchMark(q: Queryable, faction: FactionKey, week: number): Promise<void> {
  await q.query(`update server_state set value = $2 where key = $1`, [batchKey(faction), week]);
}

// ———————————————— 审计 ————————————————

/**
 * 托管核对（全局约束“托管余额 = 各拍品当前玩家领先价”）：每个 auctionEscrow 账户的可用余额应等于
 * 拍品进行中且领先者是玩家时的领先价，其余（成交、流拍、贵族领先）为 0。只返回对不上的。
 */
export async function escrowMismatches(q: Queryable): Promise<{ auction_id: number; available: number; expected: number; status: string | null }[]> {
  const r = await q.query<{ auction_id: number; available: number; expected: number; status: string | null }>(
    `select coalesce(a.id, c.owner_id) as auction_id, coalesce(c.available, 0) as available,
            case when a.status = 'open' and a.top_bidder_type = 'corp' then a.top_bid else 0 end as expected, a.status
       from fief_auction a
       full join (select owner_id, sum(available) as available from contribution_account where owner_type = 'auctionEscrow' group by owner_id) c on c.owner_id = a.id
      where coalesce(c.available, 0) <> case when a.status = 'open' and a.top_bidder_type = 'corp' then a.top_bid else 0 end
      order by 1`,
  );
  return r.map((x) => ({ auction_id: num(x.auction_id), available: num(x.available), expected: num(x.expected), status: x.status }));
}

/** 角色名（被超价通知的模板占位） */
export async function characterName(q: Queryable, charId: number): Promise<string | null> {
  const [r] = await q.query<{ name: string }>(`select name from character where id = $1`, [charId]);
  return r?.name ?? null;
}
