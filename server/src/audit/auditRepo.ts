import type { Queryable } from '../db/db';

/**
 * 审计、每日维护、经济报表和 GM 命令用到的 SQL（仓储层）。全部是只读查询，写入只有 audit_run、audit_alert、
 * server_state.last_daily_day 和 GM 的作业到期改写。
 */

// —— 审计记录 ——

export interface AuditRunDetails {
  /** 本次核对到的物品表最大编号（下次从它之后核对“新建但没有流水”的物品） */
  itemIdTo: number;
  counts: { wallets: number; items: number; transfers: number };
  alerts: number;
}

export interface AuditRunRow {
  id: number;
  at: number;
  ok: boolean;
  wallet_ledger_to: number;
  item_ledger_to: number;
  details: AuditRunDetails;
}

const parse = <T>(v: T | string): T => (typeof v === 'string' ? (JSON.parse(v) as T) : v);

export async function lastAuditRun(q: Queryable): Promise<AuditRunRow | null> {
  const [r] = await q.query<AuditRunRow>(`select * from audit_run order by id desc limit 1`);
  return r ? { ...r, details: parse(r.details) } : null;
}

export async function insertAuditRun(
  q: Queryable,
  r: { at: number; ok: boolean; walletTo: number; itemTo: number; details: AuditRunDetails },
): Promise<number> {
  const [row] = await q.query<{ id: number }>(
    `insert into audit_run (at, ok, wallet_ledger_to, item_ledger_to, details) values ($1, $2, $3, $4, $5::jsonb) returning id`,
    [r.at, r.ok, r.walletTo, r.itemTo, JSON.stringify(r.details)],
  );
  return Number(row.id);
}

export async function insertAuditAlert(q: Queryable, runId: number, a: { kind: string; target: string; details: Record<string, unknown> }): Promise<void> {
  await q.query(`insert into audit_alert (run_id, kind, target, details) values ($1, $2, $3, $4::jsonb)`, [runId, a.kind, a.target, JSON.stringify(a.details)]);
}

export interface AuditAlertRow {
  id: number;
  run_id: number;
  kind: string;
  target: string;
  details: Record<string, unknown>;
  resolved_at: number | null;
}

/** 未处理的告警（编号倒序）。 */
export async function openAlerts(q: Queryable, limit = 100): Promise<AuditAlertRow[]> {
  const rows = await q.query<AuditAlertRow>(`select * from audit_alert where resolved_at is null order by id desc limit $1`, [limit]);
  return rows.map((r) => ({ ...r, details: parse(r.details) }));
}

/** 把冻结了某角色的未处理告警标为已处理。返回处理的条数。 */
export async function resolveAlertsOf(q: Queryable, charId: number, at: number): Promise<number> {
  const rows = await q.query<{ id: number }>(
    `update audit_alert set resolved_at = $2 where resolved_at is null and details->'chars' @> $1::jsonb returning id`,
    [JSON.stringify([charId]), at],
  );
  return rows.length;
}

/** 当前的流水最大编号和物品表最大编号。 */
/**
 * 本次增量核对的上界：只算时间早于“提交水位”的流水（M6 任务 24，工程决定 23）。
 * 水位 = 其他还没结束的事务里最早的开始时刻；没有未完成事务（或 PGlite 单连接）时不设上限。
 * 未完成事务写的流水时间不早于它的开始时刻，所以水位之前的流水都已提交或已回滚；晚提交的那笔留到下一轮核对。
 */
export async function commitWatermark(q: Queryable): Promise<number> {
  // 用保存点包住：不支持 pg_stat_activity 的库（PGlite）报错时只回滚到保存点，不废掉外层事务
  await q.query('savepoint audit_watermark');
  try {
    const [r] = await q.query<{ t: number | null }>(
      `select (extract(epoch from min(xact_start)) * 1000)::bigint as t from pg_stat_activity
        where datname = current_database() and pid <> pg_backend_pid() and xact_start is not null and backend_type = 'client backend'`,
    );
    await q.query('release savepoint audit_watermark');
    return r?.t == null ? Number.MAX_SAFE_INTEGER : Number(r.t);
  } catch {
    await q.query('rollback to savepoint audit_watermark');
    return Number.MAX_SAFE_INTEGER;
  }
}

export async function highWater(q: Queryable, watermark: number = Number.MAX_SAFE_INTEGER): Promise<{ wallet: number; item: number; itemId: number }> {
  const [r] = await q.query<{ w: number; i: number; it: number }>(
    `select (select coalesce(max(id), 0) from wallet_ledger where at < $1)::bigint as w,
            (select coalesce(max(id), 0) from item_ledger where at < $1)::bigint as i,
            (select coalesce(max(id), 0) from item where created_at < $1)::bigint as it`,
    [watermark],
  );
  return { wallet: Number(r.w), item: Number(r.i), itemId: Number(r.it) };
}

// —— ① 钱包 ——

export interface WalletCheckRow {
  wallet_key: string;
  owner_type: string | null;
  owner_id: number | null;
  /** 钱包表里的余额；钱包行不存在为 null */
  balance: number | null;
  /** 该键全部流水 amount 之和（只在增量核对时有） */
  total: number | null;
  /** 最后一条流水的 balance_after；没有流水为 null */
  last: number | null;
}

/** 本段流水 (from, to] 涉及的钱包键数。 */
export async function countWalletKeys(q: Queryable, from: number, to: number): Promise<number> {
  const [r] = await q.query<{ n: number }>(`select count(distinct wallet_key)::int as n from wallet_ledger where id > $1 and id <= $2`, [from, to]);
  return Number(r?.n ?? 0);
}

/** 本段流水涉及的钱包里，余额 ≠ 全部流水之和、或 ≠ 最后一条 balance_after、或钱包行不存在的。 */
export async function walletSumMismatches(q: Queryable, from: number, to: number): Promise<WalletCheckRow[]> {
  return q.query<WalletCheckRow>(
    `select * from (
       select k.wallet_key, w.owner_type, w.owner_id, w.balance,
              (select coalesce(sum(l.amount), 0) from wallet_ledger l where l.wallet_key = k.wallet_key)::bigint as total,
              (select l.balance_after from wallet_ledger l where l.wallet_key = k.wallet_key order by l.id desc limit 1) as last
         from (select distinct wallet_key from wallet_ledger where id > $1 and id <= $2) k
         left join wallet w on w.owner_type = split_part(k.wallet_key, ':', 1)
                           and w.owner_id = split_part(k.wallet_key, ':', 2)::bigint
                           and w.division = split_part(k.wallet_key, ':', 3)::int
     ) x
     where x.balance is null or x.balance <> x.total or x.balance <> x.last
     order by x.wallet_key`,
    [from, to],
  );
}

/** 全部钱包：余额 ≠ 最后一条流水的 balance_after（没有流水时应为 0）。走 wallet_ledger_key 索引，每个钱包一次查找。 */
export async function walletLastMismatches(q: Queryable): Promise<WalletCheckRow[]> {
  return q.query<WalletCheckRow>(
    `select w.owner_type || ':' || w.owner_id || ':' || w.division as wallet_key, w.owner_type, w.owner_id, w.balance,
            null::bigint as total, l.balance_after as last
       from wallet w
       left join lateral (select balance_after from wallet_ledger x
                           where x.wallet_key = w.owner_type || ':' || w.owner_id || ':' || w.division
                           order by x.id desc limit 1) l on true
      where w.balance <> coalesce(l.balance_after, 0)
      order by 1`,
  );
}

/** 钱包所关联的角色：character → 本人；order → 挂单人（NPC 为 null）；contract → 发起方；其他为 null。 */
export async function walletOwnerChar(q: Queryable, ownerType: string, ownerId: number): Promise<number | null> {
  if (ownerType === 'character') return ownerId;
  if (ownerType === 'order') {
    const [o] = await q.query<{ character_id: number | null }>(`select character_id from market_order where id = $1`, [ownerId]);
    return o?.character_id != null ? Number(o.character_id) : null;
  }
  if (ownerType === 'contract') {
    const [c] = await q.query<{ issuer_id: number }>(`select issuer_id from contract where id = $1`, [ownerId]);
    return c ? Number(c.issuer_id) : null;
  }
  return null;
}

// —— ② 转移 ——

/** 本段 T 流水涉及的 (ref_type, ref_id) 组数。 */
export async function countTransferGroups(q: Queryable, from: number, to: number): Promise<number> {
  const [r] = await q.query<{ n: number }>(
    `select count(*)::int as n from (select distinct ref_type, ref_id from wallet_ledger where code = 'T' and id > $1 and id <= $2) g`,
    [from, to],
  );
  return Number(r?.n ?? 0);
}

export interface TransferCheckRow {
  ref_type: string | null;
  ref_id: number | null;
  total: number;
  wallet_keys: string[];
}

/** 本段 T 流水涉及的组里，全部 T 流水合计 ≠ 0 的（没有关联对象的 T 流水单独算一组）。 */
export async function transferImbalances(q: Queryable, from: number, to: number): Promise<TransferCheckRow[]> {
  return q.query<TransferCheckRow>(
    `with g as (select distinct ref_type, ref_id from wallet_ledger
                 where code = 'T' and id > $1 and id <= $2 and ref_type is not null and ref_id is not null)
     select g.ref_type, g.ref_id, sum(l.amount)::bigint as total, array_agg(distinct l.wallet_key) as wallet_keys
       from g join wallet_ledger l on l.code = 'T' and l.ref_type = g.ref_type and l.ref_id = g.ref_id
      group by g.ref_type, g.ref_id
     having sum(l.amount) <> 0
     union all
     select null::text, null::bigint, sum(amount)::bigint, array_agg(distinct wallet_key) from wallet_ledger
      where code = 'T' and (ref_type is null or ref_id is null)
     having count(*) > 0 and sum(amount) <> 0`,
    [from, to],
  );
}

// —— ③ 物品 ——

export interface ItemCheckRow {
  item_id: number;
  /** 现存行的数量；行已删除为 null */
  quantity: number | null;
  type_key: string | null;
  owner_type: string | null;
  owner_id: number | null;
  /** 该编号全部流水 delta 之和 */
  total: number;
  /** 最后一条流水记的所有者（行已删除时用来找相关角色） */
  ledger_owner: number | null;
  ledger_type: string | null;
}

const TOUCHED_ITEMS = `select distinct item_id from item_ledger where id > $1 and id <= $2
                       union select id from item where id > $3 and id <= $4`;

/** 本段物品流水涉及的物品编号 + 上次之后新建的物品行，共多少个。 */
export async function countTouchedItems(q: Queryable, from: number, to: number, idFrom: number, idTo: number): Promise<number> {
  const [r] = await q.query<{ n: number }>(`select count(*)::int as n from (${TOUCHED_ITEMS}) t`, [from, to, idFrom, idTo]);
  return Number(r?.n ?? 0);
}

/** 上述物品里，现存行的数量 ≠ 流水之和、或行已删除但流水之和 ≠ 0 的。 */
export async function itemSumMismatches(q: Queryable, from: number, to: number, idFrom: number, idTo: number): Promise<ItemCheckRow[]> {
  return q.query<ItemCheckRow>(
    `select * from (
       select t.item_id, i.quantity, i.type_key, i.owner_type, i.owner_id,
              (select coalesce(sum(l.delta), 0) from item_ledger l where l.item_id = t.item_id)::bigint as total,
              (select l.owner_id from item_ledger l where l.item_id = t.item_id order by l.id desc limit 1) as ledger_owner,
              (select l.type_key from item_ledger l where l.item_id = t.item_id order by l.id desc limit 1) as ledger_type
         from (${TOUCHED_ITEMS}) t
         left join item i on i.id = t.item_id
     ) x
     where coalesce(x.quantity, 0) <> x.total
     order by x.item_id`,
    [from, to, idFrom, idTo],
  );
}

/** 全表数量 ≤ 0 的物品行（表约束本应挡住，审计再查一遍）。 */
export async function nonPositiveItems(q: Queryable): Promise<{ id: number; type_key: string; quantity: number; owner_type: string; owner_id: number }[]> {
  return q.query(`select id, type_key, quantity, owner_type, owner_id from item where quantity <= 0 order by id`);
}

// —— ④ 托管：市场 ——

export interface BuyEscrowRow {
  id: number;
  character_id: number;
  price: number;
  qty_left: number;
  balance: number;
}

/** 进行中的玩家买单及其托管钱包余额。 */
export async function openPlayerBuyOrders(q: Queryable): Promise<BuyEscrowRow[]> {
  return q.query<BuyEscrowRow>(
    `select o.id, o.character_id, o.price, o.qty_left, coalesce(w.balance, 0)::bigint as balance
       from market_order o
       left join wallet w on w.owner_type = 'order' and w.owner_id = o.id and w.division = 1
      where o.state = 'open' and o.is_buy and o.character_id is not null
      order by o.id`,
  );
}

/** 余额不为 0、但不属于进行中玩家买单的订单钱包。 */
export async function strayOrderWallets(q: Queryable): Promise<{ id: number; balance: number; character_id: number | null; state: string | null }[]> {
  return q.query(
    `select w.owner_id as id, w.balance, o.character_id, o.state
       from wallet w left join market_order o on o.id = w.owner_id
      where w.owner_type = 'order' and w.division = 1 and w.balance <> 0
        and not coalesce(o.state = 'open' and o.is_buy and o.character_id is not null, false)
      order by w.owner_id`,
  );
}

/** 进行中的卖单（含 NPC 卖档）里，剩余数量 ≠ 托管物品数量的。 */
export async function sellOrderMismatches(q: Queryable): Promise<{ id: number; character_id: number | null; type_key: string; qty_left: number; held: number }[]> {
  return q.query(
    `select o.id, o.character_id, o.type_key, o.qty_left, coalesce(sum(i.quantity), 0)::bigint as held
       from market_order o
       left join item i on i.location_type = 'order' and i.location_id = o.id and i.type_key = o.type_key
      where o.state = 'open' and not o.is_buy
      group by o.id
     having o.qty_left <> coalesce(sum(i.quantity), 0)
      order by o.id`,
  );
}

export interface StrayItemRow {
  id: number;
  type_key: string;
  quantity: number;
  owner_type: string;
  owner_id: number;
  location_type: string;
  location_id: number;
}

/** 放在订单位置、却不属于同种物品的进行中卖单的物品。 */
export async function strayOrderItems(q: Queryable): Promise<StrayItemRow[]> {
  return q.query<StrayItemRow>(
    `select i.id, i.type_key, i.quantity, i.owner_type, i.owner_id, i.location_type, i.location_id
       from item i
      where i.location_type = 'order'
        and not exists (select 1 from market_order o where o.id = i.location_id and o.state = 'open' and not o.is_buy and o.type_key = i.type_key)
      order by i.id`,
  );
}

// —— ④ 托管：合同、悬赏 ——

export interface ContractCheckRow {
  id: number;
  type: string;
  status: string;
  issuer_id: number;
  acceptor_id: number | null;
  give_coins: number;
  reward: number | null;
  collateral: number | null;
  crate_item_id: number | null;
  details: { items?: { typeKey: string; quantity: number }[] };
  balance: number;
  top_bid: number | null;
}

/** 进行中（open / accepted）的合同，以及余额不为 0 的已结束合同，带合同钱包余额和最高出价。 */
export async function contractsToCheck(q: Queryable): Promise<ContractCheckRow[]> {
  const rows = await q.query<ContractCheckRow>(
    `select c.id, c.type, c.status, c.issuer_id, c.acceptor_id, c.give_coins, c.reward, c.collateral, c.crate_item_id, c.details,
            coalesce(w.balance, 0)::bigint as balance,
            (select b.amount from contract_bid b where b.contract_id = c.id order by b.amount desc, b.bid_at asc limit 1) as top_bid
       from contract c
       left join wallet w on w.owner_type = 'contract' and w.owner_id = c.id and w.division = 1
      where c.status in ('open', 'accepted') or coalesce(w.balance, 0) <> 0
      order by c.id`,
  );
  return rows.map((r) => ({ ...r, details: parse(r.details) }));
}

/** 余额不为 0、却没有对应合同行的合同钱包。 */
export async function orphanContractWallets(q: Queryable): Promise<{ id: number; balance: number }[]> {
  return q.query(
    `select w.owner_id as id, w.balance from wallet w
      where w.owner_type = 'contract' and w.division = 1 and w.balance <> 0
        and not exists (select 1 from contract c where c.id = w.owner_id)
      order by w.owner_id`,
  );
}

/** 合同、货箱位置上的全部物品。 */
export async function contractEscrowItems(q: Queryable): Promise<StrayItemRow[]> {
  return q.query<StrayItemRow>(
    `select id, type_key, quantity, owner_type, owner_id, location_type, location_id from item
      where location_type in ('contract', 'crate') order by id`,
  );
}

/** 悬赏池：钱包余额 ≠ 累计发布 − 累计支付 的对象角色。 */
export async function bountyMismatches(q: Queryable): Promise<{ owner_type: string; target_id: number; balance: number; placed: number; paid: number }[]> {
  return q.query(
    `with balances as (select owner_type,owner_id as target_id,balance from wallet
       where owner_type in ('bounty','bountyCorp','bountyFaction') and division=1),
     placed as (select case target_type when 'corp' then 'bountyCorp' when 'faction' then 'bountyFaction' else 'bounty' end as owner_type,
       target_id, sum(amount) as total from bounty group by target_type,target_id),
     payouts as (select case target_type when 'corp' then 'bountyCorp' when 'faction' then 'bountyFaction' else 'bounty' end as owner_type,
       target_id, sum(amount) as total from bounty_payout group by target_type,target_id)
     select owner_type,target_id,coalesce(w.balance,0)::bigint as balance,coalesce(b.total,0)::bigint as placed,coalesce(p.total,0)::bigint as paid
       from balances w full join placed b using (owner_type,target_id) full join payouts p using (owner_type,target_id)
      where coalesce(w.balance, 0) <> coalesce(b.total, 0) - coalesce(p.total, 0)
      order by owner_type,target_id`,
  );
}

// —— ④ 托管：工业 ——

export interface ActiveJobRow {
  id: number;
  character_id: number;
  blueprint_item_id: number;
  materials: Record<string, number>;
}

export async function activeJobs(q: Queryable): Promise<ActiveJobRow[]> {
  const rows = await q.query<ActiveJobRow>(
    `select id, character_id, blueprint_item_id, materials from industry_job where status = 'active' order by id`,
  );
  return rows.map((r) => ({ ...r, materials: parse(r.materials) }));
}

/** 工业位置上的全部物品。 */
export async function industryItems(q: Queryable): Promise<StrayItemRow[]> {
  return q.query<StrayItemRow>(
    `select id, type_key, quantity, owner_type, owner_id, location_type, location_id from item where location_type = 'industry' order by id`,
  );
}

/** 按编号取物品的种类（蓝图核对用）。 */
export async function itemTypesOf(q: Queryable, ids: number[]): Promise<Map<number, string>> {
  const m = new Map<number, string>();
  if (!ids.length) return m;
  const rows = await q.query<{ id: number; type_key: string }>(`select id, type_key from item where id = any($1::bigint[])`, [ids]);
  for (const r of rows) m.set(Number(r.id), r.type_key);
  return m;
}

// —— 每日维护 ——

export async function lastDailyDay(q: Queryable): Promise<number | null> {
  const [r] = await q.query<{ value: number }>(`select value from server_state where key = 'last_daily_day'`);
  return r ? Number(r.value) : null;
}

/** 写最近一次每日维护的日序号（只会变大）。 */
export async function setLastDailyDay(q: Queryable, day: number): Promise<void> {
  await q.query(
    `insert into server_state (key, value) values ('last_daily_day', $1)
       on conflict (key) do update set value = greatest(server_state.value, excluded.value)`,
    [day],
  );
}

// —— 经济报表（《经济与产业设计》11.4）——

export interface ReportRow {
  day: number;
  code: string;
  total: number;
  count: number;
}

/** 钱包流水按 UTC 日、代码汇总；ownerType 非空时只算该类钱包（例如 character）。at ∈ [fromAt, toAt)。 */
export async function walletLedgerReport(q: Queryable, fromAt: number, toAt: number, ownerType: string | null): Promise<ReportRow[]> {
  const rows = await q.query<ReportRow>(
    `select (at / 86400000)::int as day, code, sum(amount)::bigint as total, count(*)::int as count
       from wallet_ledger
      where at >= $1 and at < $2 and ($3::text is null or wallet_key like $3 || ':%')
      group by 1, 2 order by 1, 2`,
    [fromAt, toAt, ownerType],
  );
  return rows.map((r) => ({ day: Number(r.day), code: r.code, total: Number(r.total), count: Number(r.count) }));
}

export interface ItemReportRow extends ReportRow {
  typeKey: string;
}

/** 物品流水按 UTC 日、代码、物品种类汇总（total = 数量变化之和）。at ∈ [fromAt, toAt)。 */
export async function itemLedgerReport(q: Queryable, fromAt: number, toAt: number): Promise<ItemReportRow[]> {
  const rows = await q.query<{ day: number; code: string; type_key: string; total: number; count: number }>(
    `select (at / 86400000)::int as day, code, type_key, sum(delta)::bigint as total, count(*)::int as count
       from item_ledger
      where at >= $1 and at < $2
      group by 1, 2, 3 order by 1, 2, 3`,
    [fromAt, toAt],
  );
  return rows.map((r) => ({ day: Number(r.day), code: r.code, typeKey: r.type_key, total: Number(r.total), count: Number(r.count) }));
}

// —— GM ——

/** 把某角色进行中、尚未到期的作业改为 now 到期（GM job-finish）。返回改动的作业号。 */
export async function finishJobsNow(q: Queryable, charId: number, now: number): Promise<number[]> {
  const rows = await q.query<{ id: number }>(
    `update industry_job set ends_at = $2 where character_id = $1 and status = 'active' and ends_at > $2 returning id`,
    [charId, now],
  );
  return rows.map((r) => Number(r.id));
}

/** 角色名下（机库物品或已组装舰船）有没有某种舰船。 */
export async function ownsShipType(q: Queryable, charId: number, typeKey: string): Promise<boolean> {
  const [r] = await q.query<{ n: number }>(
    `select ((select count(*) from item where owner_type = 'character' and owner_id = $1 and type_key = $2)
           + (select count(*) from ship where owner_character_id = $1 and type_key = $2 and space_state <> 'gone'))::int as n`,
    [charId, typeKey],
  );
  return Number(r?.n ?? 0) > 0;
}
