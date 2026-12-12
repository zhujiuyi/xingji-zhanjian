import type { BountyTargetType, ContractStatus, ContractType, ContractVisibility, ItemQuantity } from '@xj/shared/econ/types';
import type { Queryable } from '../db/db';
import type { ItemRow, LocationType } from '../db/rows';

/** 合同表里 details 列的内容：发布时的货物清单（托管物品不会再变）、交换要求的物品、运输体积和期限、发布费。 */
export interface ContractDetails {
  description?: string;
  items: ItemQuantity[];
  wantItems: ItemQuantity[];
  /** 运输委托：货物总体积 m³（= 密封货箱的实际体积） */
  volume?: number;
  /** 运输委托：接单后的完成期限（天） */
  deadlineDays?: number;
  /** 发布费（S04） */
  fee: number;
  /** 失败原因：overdue（超期由委托方宣告）/ crateLost（货箱被毁） */
  failReason?: 'overdue' | 'crateLost';
  employment?: { task: string; durationDays: number; worker: 'character' | 'corp'; workerCorpId?: number; targetName?: string; namedCorpId?: number };
}

export interface ContractRow {
  id: number;
  type: ContractType;
  issuer_id: number;
  visibility: ContractVisibility;
  assignee_id: number | null;
  acceptor_id: number | null;
  region_id: number;
  station_id: number;
  end_station_id: number | null;
  give_coins: number;
  want_coins: number;
  start_price: number | null;
  buyout: number | null;
  reward: number | null;
  collateral: number | null;
  crate_item_id: number | null;
  status: ContractStatus;
  issued_at: number;
  expires_at: number;
  accepted_at: number | null;
  due_at: number | null;
  finished_at: number | null;
  details: ContractDetails;
}

export type NewContract = Pick<
  ContractRow,
  | 'type'
  | 'issuer_id'
  | 'visibility'
  | 'assignee_id'
  | 'region_id'
  | 'station_id'
  | 'end_station_id'
  | 'give_coins'
  | 'want_coins'
  | 'start_price'
  | 'buyout'
  | 'reward'
  | 'collateral'
  | 'issued_at'
  | 'expires_at'
  | 'details'
>;

/** 可由 updateContract 修改的列。 */
type Patch = Partial<
  Pick<ContractRow, 'status' | 'acceptor_id' | 'crate_item_id' | 'accepted_at' | 'due_at' | 'finished_at' | 'expires_at' | 'details'>
>;
const PATCH_COLS = ['status', 'acceptor_id', 'crate_item_id', 'accepted_at', 'due_at', 'finished_at', 'expires_at', 'details'] as const;

/** jsonb 在不同驱动下可能是字符串，统一解析。 */
function norm(r: ContractRow): ContractRow {
  if (typeof r.details === 'string') r.details = JSON.parse(r.details) as ContractDetails;
  return r;
}

export async function insertContract(q: Queryable, c: NewContract): Promise<ContractRow> {
  const [r] = await q.query<ContractRow>(
    `insert into contract (type, issuer_id, visibility, assignee_id, region_id, station_id, end_station_id, give_coins, want_coins,
       start_price, buyout, reward, collateral, issued_at, expires_at, details)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb) returning *`,
    [
      c.type,
      c.issuer_id,
      c.visibility,
      c.assignee_id,
      c.region_id,
      c.station_id,
      c.end_station_id,
      c.give_coins,
      c.want_coins,
      c.start_price,
      c.buyout,
      c.reward,
      c.collateral,
      c.issued_at,
      c.expires_at,
      JSON.stringify(c.details),
    ],
  );
  return norm(r);
}

export async function getContract(q: Queryable, id: number): Promise<ContractRow | null> {
  const [r] = await q.query<ContractRow>(`select * from contract where id = $1`, [id]);
  return r ? norm(r) : null;
}

/** 加行锁读取（事务内）。 */
export async function lockContract(q: Queryable, id: number): Promise<ContractRow | null> {
  const [r] = await q.query<ContractRow>(`select * from contract where id = $1 for update`, [id]);
  return r ? norm(r) : null;
}

export async function updateContract(q: Queryable, id: number, patch: Patch): Promise<void> {
  const sets: string[] = [];
  const vals: unknown[] = [id];
  for (const col of PATCH_COLS) {
    if (!(col in patch)) continue;
    const v = patch[col];
    vals.push(col === 'details' ? JSON.stringify(v) : v);
    sets.push(`${col} = $${vals.length}${col === 'details' ? '::jsonb' : ''}`);
  }
  if (sets.length) await q.query(`update contract set ${sets.join(', ')} where id = $1`, vals);
}

/** 作为发起方、尚未结束（open / accepted）的合同数。 */
export async function countActiveIssued(q: Queryable, issuerId: number): Promise<number> {
  const [r] = await q.query<{ n: number }>(`select count(*)::int as n from contract where issuer_id = $1 and status in ('open', 'accepted')`, [issuerId]);
  return Number(r?.n ?? 0);
}

/** 到期待处理的合同编号（open 且 expires_at ≤ now）。 */
export async function dueContractIds(q: Queryable, now: number): Promise<number[]> {
  const rows = await q.query<{ id: number }>(`select id from contract where status = 'open' and expires_at <= $1 order by expires_at, id`, [now]);
  return rows.map((r) => Number(r.id));
}

/** 截止落在 (from, to] 的进行中拍卖顺延到 newExpiry（停机补偿，《系统流程补遗》1.3）。返回顺延的数量。 */
export async function extendAuctionsEndingIn(q: Queryable, from: number, to: number, newExpiry: number): Promise<number> {
  const rows = await q.query<{ id: number }>(
    `update contract set expires_at = $3 where type = 'auction' and status = 'open' and expires_at > $1 and expires_at <= $2 returning id`,
    [from, to, newExpiry],
  );
  return rows.length;
}

/** 接单中、货箱已不存在（随舰被毁或被销毁）的运输委托。 */
export async function lostCrateContractIds(q: Queryable): Promise<number[]> {
  const rows = await q.query<{ id: number }>(
    `select c.id from contract c where c.type = 'courier' and c.status = 'accepted' and c.crate_item_id is not null
       and not exists (select 1 from item i where i.id = c.crate_item_id) order by c.id`,
  );
  return rows.map((r) => Number(r.id));
}

/** 我的合同：我发起的、我接受的、我出过价的（编号倒序，最多 limit 条）。 */
export async function listMine(q: Queryable, charId: number, type: ContractType | null, limit = 200): Promise<ContractRow[]> {
  const rows = await q.query<ContractRow>(
    `select * from contract c
      where (c.issuer_id = $1 or c.acceptor_id = $1 or exists (select 1 from contract_bid b where b.contract_id = c.id and b.bidder_id = $1))
        and ($2::text is null or c.type = $2)
      order by c.id desc limit $3`,
    [charId, type, limit],
  );
  return rows.map(norm);
}

/** 可接的合同：进行中、未到期、不是我发起的；公开合同限本星域，指定角色合同限指定给我的。 */
export async function listAvailable(
  q: Queryable,
  charId: number,
  regionId: number | null,
  type: ContractType | null,
  now: number,
  limit = 200,
): Promise<ContractRow[]> {
  const rows = await q.query<ContractRow>(
    `select * from contract
      where status = 'open' and expires_at > $4 and issuer_id <> $1
        and ((visibility = 'public' and region_id = $2) or (visibility = 'private' and assignee_id = $1))
        and ($3::text is null or type = $3)
      order by id desc limit $5`,
    [charId, regionId, type, now, limit],
  );
  return rows.map(norm);
}

export interface BidRow {
  contract_id: number;
  bidder_id: number;
  amount: number;
  bid_at: number;
}

/** 当前最高出价（同额先到者优先）。 */
export async function topBid(q: Queryable, contractId: number): Promise<BidRow | null> {
  const [r] = await q.query<BidRow>(`select * from contract_bid where contract_id = $1 order by amount desc, bid_at asc limit 1`, [contractId]);
  return r ?? null;
}

export async function bidStats(q: Queryable, ids: number[]): Promise<Map<number, { top: number; count: number }>> {
  const m = new Map<number, { top: number; count: number }>();
  if (!ids.length) return m;
  const rows = await q.query<{ contract_id: number; top: number; n: number }>(
    `select contract_id, max(amount)::bigint as top, count(*)::int as n from contract_bid where contract_id = any($1::bigint[]) group by contract_id`,
    [ids],
  );
  for (const r of rows) m.set(Number(r.contract_id), { top: Number(r.top), count: Number(r.n) });
  return m;
}

export async function insertBid(q: Queryable, b: BidRow): Promise<void> {
  await q.query(`insert into contract_bid (contract_id, bidder_id, amount, bid_at) values ($1, $2, $3, $4)`, [b.contract_id, b.bidder_id, b.amount, b.bid_at]);
}

/** 加锁读取某托管位置里的全部物品（合同、货箱）。 */
export async function lockItemsAt(q: Queryable, lt: LocationType, lid: number): Promise<ItemRow[]> {
  return q.query<ItemRow>(`select * from item where location_type = $1 and location_id = $2 order by id for update`, [lt, lid]);
}

/** 加锁读取某角色在某站机库里的某类物品（交换合同核对接受方的物品）。 */
export async function lockHangarStacks(q: Queryable, charId: number, stationId: number, typeKey: string): Promise<ItemRow[]> {
  return q.query<ItemRow>(
    `select * from item where owner_type = 'character' and owner_id = $1 and location_type = 'hangar' and location_id = $2
       and tech_book(type_key)=tech_book($3) and tech_roll(type_key)>=tech_roll($3)
       and (split_part($3,'~',4)='' or type_key=$3)
      order by tech_roll(type_key),id for update`,
    [charId, stationId, typeKey],
  );
}

/**
 * 某角色名下的合同托管金额：自己发起的进行中交换合同给出的币、运输委托的报酬（未结束），
 * 加上自己接单的运输委托已付的押金。
 */
export async function contractEscrowOf(q: Queryable, charId: number): Promise<number> {
  const [r] = await q.query<{ s: number | null }>(
    `select coalesce(sum(case
        when issuer_id = $1 and type = 'exchange' and status = 'open' then give_coins
        when issuer_id = $1 and type = 'courier' and status in ('open', 'accepted') then reward
        else 0 end
      + case when acceptor_id = $1 and type = 'courier' and status = 'accepted' then coalesce(collateral, 0) else 0 end), 0)::bigint as s
      from contract where issuer_id = $1 or acceptor_id = $1`,
    [charId],
  );
  return Number(r?.s ?? 0);
}

/** 某角色作为当前最高出价者、在进行中拍卖里托管的出价合计。 */
export async function bidEscrowOf(q: Queryable, charId: number): Promise<number> {
  const [r] = await q.query<{ s: number | null }>(
    `select coalesce(sum(t.amount), 0)::bigint as s from contract c
       join lateral (select bidder_id, amount from contract_bid b where b.contract_id = c.id order by amount desc, bid_at asc limit 1) t on true
      where c.type = 'auction' and c.status = 'open' and t.bidder_id = $1`,
    [charId],
  );
  return Number(r?.s ?? 0);
}

// —— 角色 ——

export async function characterIdByName(q: Queryable, name: string): Promise<number | null> {
  const [r] = await q.query<{ id: number }>(`select id from character where name = $1`, [name]);
  return r ? Number(r.id) : null;
}

export async function characterNames(q: Queryable, ids: number[]): Promise<Map<number, string>> {
  const m = new Map<number, string>();
  const uniq = [...new Set(ids)];
  if (!uniq.length) return m;
  const rows = await q.query<{ id: number; name: string }>(`select id, name from character where id = any($1::bigint[])`, [uniq]);
  for (const r of rows) m.set(Number(r.id), r.name);
  return m;
}

// —— 悬赏 ——

export async function insertBounty(
  q: Queryable,
  b: { targetType: BountyTargetType; targetId: number; createdBy: number; amount: number; fee: number; at: number },
): Promise<number> {
  const [r] = await q.query<{ id: number }>(
    `insert into bounty (target_type, target_id, created_by, amount, fee, created_at) values ($1, $2, $3, $4, $5, $6) returning id`,
    [b.targetType, b.targetId, b.createdBy, b.amount, b.fee, b.at],
  );
  return Number(r.id);
}

export async function insertBountyPayout(
  q: Queryable,
  p: { targetType: BountyTargetType; targetId: number; killerId: number; shipId: number; lossValue: number; amount: number; at: number },
): Promise<void> {
  await q.query(`insert into bounty_payout (target_id, killer_id, ship_id, loss_value, amount, at, target_type) values ($1, $2, $3, $4, $5, $6, $7)`, [
    p.targetId,
    p.killerId,
    p.shipId,
    p.lossValue,
    p.amount,
    p.at,
    p.targetType,
  ]);
}

/** 悬赏池（钱包 owner_type = 'bounty'）：targetId 为空时列出全部余额 > 0 的池子，按余额降序。 */
const BOUNTY_TARGETS = { character: { table: 'character', wallet: 'bounty' }, corp: { table: 'corp', wallet: 'bountyCorp' },
  faction: { table: 'player_faction', wallet: 'bountyFaction' } } as const;

export const bountyWalletType = (type: BountyTargetType) => BOUNTY_TARGETS[type].wallet;

export async function bountyTargetId(q: Queryable, type: BountyTargetType, name: string): Promise<number | null> {
  const [row] = await q.query<{ id: number }>(`select id from ${BOUNTY_TARGETS[type].table} where name=$1 order by id desc limit 1`, [name]);
  return row ? Number(row.id) : null;
}

export async function bountyPools(q: Queryable, targetId: number | null, type: BountyTargetType = 'character', limit = 200): Promise<{ targetId: number; name: string; pool: number }[]> {
  const target = BOUNTY_TARGETS[type];
  const rows = await q.query<{ owner_id: number; name: string; balance: number }>(
    `select w.owner_id, c.name, w.balance from wallet w join ${target.table} c on c.id = w.owner_id
      where w.owner_type = $2 and w.division = 1 and ($1::bigint is null or w.owner_id = $1) and ($1::bigint is not null or w.balance > 0)
      order by w.balance desc, w.owner_id limit $3`,
    [targetId, target.wallet, limit],
  );
  return rows.map((r) => ({ targetId: Number(r.owner_id), name: r.name, pool: Number(r.balance) }));
}

/** 角色当前所在：驾驶的舰船所在星系；没有座舰时为克隆基地空间站（由调用方换算星系）。 */
export async function characterWhere(q: Queryable, charId: number): Promise<{ systemId: number | null; stationId: number | null }> {
  const [s] = await q.query<{ system_id: number }>(`select system_id from ship where pilot_character_id = $1`, [charId]);
  if (s) return { systemId: Number(s.system_id), stationId: null };
  const [c] = await q.query<{ clone_base_station_id: number }>(`select clone_base_station_id from character where id = $1`, [charId]);
  return { systemId: null, stationId: c ? Number(c.clone_base_station_id) : null };
}
