import type { FactionKey } from "@xj/shared/config/types";
import type {
  FiefHolderType,
  FiefKind,
  TributeBillStatus,
} from "@xj/shared/territory/types";
import type { Queryable } from "../db/db";
import type { ItemRow } from "../db/rows";

/**
 * 贡赋的仓储层（M5 任务 9）：tribute_bill 的读写、封地欠缴计数、贡献池余额加锁读取、领地仓库物品的加锁读取与合并堆叠、
 * 本周收到的留存汇总。封地归属的改动（收回）走 fiefService.releaseFief，不在这里写。
 */

const num = (v: unknown): number => Number(v);
const numOrNull = (v: unknown): number | null => (v == null ? null : Number(v));

/** 账单的资源部分：物品 key → 应缴 / 已缴 */
export type BillResources = Record<string, { due: number; paid: number }>;

export interface TributeBillRow {
  id: number;
  fief_id: number;
  holder_type: FiefHolderType;
  holder_id: number;
  week: number;
  multiplier: number;
  contribution_due: number;
  contribution_paid: number;
  resources: BillResources;
  status: TributeBillStatus;
  paid_at: number | null;
}

const BILL_COLS =
  "id, fief_id, holder_type, holder_id, week, multiplier, contribution_due, contribution_paid, resources, status, paid_at";
const BILL_COLS_B = BILL_COLS.split(", ")
  .map((c) => `b.${c}`)
  .join(", ");

function normResources(v: unknown): BillResources {
  const raw = (typeof v === "string" ? JSON.parse(v) : (v ?? {})) as Record<
    string,
    { due: unknown; paid: unknown }
  >;
  const out: BillResources = {};
  for (const [k, x] of Object.entries(raw))
    out[k] = { due: num(x.due), paid: num(x.paid) };
  return out;
}

const normBill = (r: TributeBillRow): TributeBillRow => ({
  ...r,
  id: num(r.id),
  fief_id: num(r.fief_id),
  holder_id: num(r.holder_id),
  week: num(r.week),
  multiplier: num(r.multiplier),
  contribution_due: num(r.contribution_due),
  contribution_paid: num(r.contribution_paid),
  resources: normResources(r.resources),
  paid_at: numOrNull(r.paid_at),
});

/** 账单全部缴清（贡献和每种资源） */
export const billPaidUp = (
  b: Pick<
    TributeBillRow,
    "contribution_due" | "contribution_paid" | "resources"
  >,
): boolean =>
  b.contribution_paid >= b.contribution_due &&
  Object.values(b.resources).every((r) => r.paid >= r.due);

export async function billById(
  q: Queryable,
  id: number,
  lock = false,
): Promise<TributeBillRow | null> {
  const [r] = await q.query<TributeBillRow>(
    `select ${BILL_COLS} from tribute_bill where id = $1${lock ? " for update" : ""}`,
    [id],
  );
  return r ? normBill(r) : null;
}

/** 已出账单里最晚的一周（没有为 null；weekly 防倒退） */
export async function latestBillWeek(q: Queryable): Promise<number | null> {
  const [r] = await q.query<{ w: number | null }>(
    `select max(week) as w from tribute_bill`,
  );
  return numOrNull(r?.w);
}

/** 某势力早于 week 的未缴清账单（加锁；周一转逾期） */
export async function openBillsBefore(
  q: Queryable,
  faction: FactionKey,
  week: number,
): Promise<TributeBillRow[]> {
  return (
    await q.query<TributeBillRow>(
      `select ${BILL_COLS_B} from tribute_bill b join fief f on f.id = b.fief_id
        where f.faction_key = $1 and b.status = 'open' and b.week < $2 order by b.id for update of b`,
      [faction, week],
    )
  ).map(normBill);
}

/** 有已封出封地的玩家势力键（M6 任务 6：每周贡赋结算在四个 NPC 势力之后逐个结算它们） */
export async function playerPolitiesWithHeldFiefs(q: Queryable): Promise<string[]> {
  return (
    await q.query<{ faction_key: string }>(
      `select distinct faction_key from fief where faction_key like 'pf:%' and holder_type is not null order by faction_key`,
    )
  ).map((r) => r.faction_key);
}

/** 持有封地的军团（一个军团一行；faction = 其封地所属的势力键，贡献池按它记账） */
export async function heldCorpFiefs(q: Queryable): Promise<{ corpId: number; faction: FactionKey }[]> {
  return (
    await q.query<{ holder_id: number; faction_key: FactionKey }>(
      `select distinct on (holder_id) holder_id, faction_key from fief where holder_type = 'corp' order by holder_id, faction_key`,
    )
  ).map((r) => ({ corpId: Number(r.holder_id), faction: r.faction_key }));
}

/** 军团贡献池的可用贡献（不加锁） */
export async function poolAvailableOf(q: Queryable, corpId: number, faction: FactionKey): Promise<number> {
  const [r] = await q.query<{ available: number }>(
    `select available from contribution_account where owner_type = 'corpPool' and owner_id = $1 and faction_key = $2`,
    [corpId, faction],
  );
  return r ? Number(r.available) : 0;
}

export interface NewBill {
  fiefId: number;
  holderType: FiefHolderType;
  holderId: number;
  multiplier: number;
  contributionDue: number;
  resources: BillResources;
  /** 出账即缴清（NPC 贵族总按时缴纳） */
  paid: boolean;
}

/** 批量出账单（同一块封地同一周只出一张：已有的跳过）；返回这次新建的账单 */
export async function insertBills(
  q: Queryable,
  week: number,
  rows: NewBill[],
  at: number,
): Promise<TributeBillRow[]> {
  if (!rows.length) return [];
  return (
    await q.query<TributeBillRow>(
      `insert into tribute_bill (fief_id, holder_type, holder_id, week, multiplier, contribution_due, contribution_paid, resources, status, paid_at, created_at, updated_at)
       select t.fid, t.ht, t.hid, $1, t.m, t.cd, case when t.pd then t.cd else 0 end, t.res::jsonb,
              case when t.pd then 'paid' else 'open' end, case when t.pd then $2::bigint else null end, $2, $2
         from unnest($3::bigint[], $4::text[], $5::bigint[], $6::float8[], $7::bigint[], $8::text[], $9::bool[]) as t(fid, ht, hid, m, cd, res, pd)
       on conflict (fief_id, week) do nothing
       returning ${BILL_COLS}`,
      [
        week,
        at,
        rows.map((r) => r.fiefId),
        rows.map((r) => r.holderType),
        rows.map((r) => r.holderId),
        rows.map((r) => r.multiplier),
        rows.map((r) => r.contributionDue),
        rows.map((r) => JSON.stringify(r.resources)),
        rows.map((r) => r.paid),
      ],
    )
  ).map(normBill);
}

/** 写回账单的已缴部分和状态 */
export async function updateBill(
  q: Queryable,
  b: Pick<
    TributeBillRow,
    "id" | "contribution_paid" | "resources" | "status" | "paid_at"
  >,
  at: number,
): Promise<void> {
  await q.query(
    `update tribute_bill set contribution_paid = $2, resources = $3::jsonb, status = $4, paid_at = $5, updated_at = $6 where id = $1`,
    [
      b.id,
      b.contribution_paid,
      JSON.stringify(b.resources),
      b.status,
      b.paid_at,
      at,
    ],
  );
}

export async function setBillStatus(
  q: Queryable,
  id: number,
  status: TributeBillStatus,
  at: number,
): Promise<void> {
  await q.query(
    `update tribute_bill set status = $2, updated_at = $3 where id = $1`,
    [id, status, at],
  );
}

/** 某持有方从 sinceWeek 起的账单（新的在前） */
export async function billsOfHolder(
  q: Queryable,
  type: FiefHolderType,
  id: number,
  sinceWeek: number,
): Promise<TributeBillRow[]> {
  return (
    await q.query<TributeBillRow>(
      `select ${BILL_COLS} from tribute_bill where holder_type = $1 and holder_id = $2 and week >= $3 order by week desc, id`,
      [type, id, sinceWeek],
    )
  ).map(normBill);
}

// ———————————————— 封地欠缴计数 ————————————————

/** 连续欠缴 +1（只在持有者仍是账单的缴纳方时）；返回新值，持有者已变时为 null */
export async function bumpOverdue(
  q: Queryable,
  fiefId: number,
  holder: { type: FiefHolderType; id: number },
  at: number,
): Promise<number | null> {
  const [r] = await q.query<{ n: number }>(
    `update fief set overdue_weeks = overdue_weeks + 1, updated_at = $4 where id = $1 and holder_type = $2 and holder_id = $3 returning overdue_weeks as n`,
    [fiefId, holder.type, holder.id, at],
  );
  return r ? num(r.n) : null;
}

/** 缴清后连续欠缴清零（只在持有者仍是账单的缴纳方时） */
export async function clearOverdue(
  q: Queryable,
  fiefId: number,
  holder: { type: FiefHolderType; id: number },
  at: number,
): Promise<void> {
  await q.query(
    `update fief set overdue_weeks = 0, updated_at = $4 where id = $1 and holder_type = $2 and holder_id = $3 and overdue_weeks <> 0`,
    [fiefId, holder.type, holder.id, at],
  );
}

// ———————————————— 贡献池 ————————————————

/** 军团贡献池可用贡献（加锁；没有账户为 0） */
export async function lockPoolAvailable(
  q: Queryable,
  corpId: number,
  faction: string,
): Promise<number> {
  const [r] = await q.query<{ available: number }>(
    `select available from contribution_account where owner_type = 'corpPool' and owner_id = $1 and faction_key = $2 for update`,
    [corpId, faction],
  );
  return num(r?.available ?? 0);
}

// ———————————————— 领地仓库物品 ————————————————

/** 领地仓库（军团机库分区）里某种物品的全部堆叠（加锁，先进先出） */
export async function lockWarehouseItems(
  q: Queryable,
  corpId: number,
  hangarDivisionId: number,
  typeKey: string,
): Promise<ItemRow[]> {
  return (
    await q.query<ItemRow>(
      `select * from item where owner_type = 'corp' and owner_id = $1 and location_type = 'corpHangar' and location_id = $2 and type_key = $3 order by id for update`,
      [corpId, hangarDivisionId, typeKey],
    )
  ).map((r) => ({
    ...r,
    id: num(r.id),
    quantity: num(r.quantity),
    owner_id: num(r.owner_id),
    location_id: num(r.location_id),
  }));
}

/** 领地仓库里可以合并的同类堆叠（未绑定、未打包；加锁） */
export async function stackInWarehouse(
  q: Queryable,
  corpId: number,
  hangarDivisionId: number,
  typeKey: string,
): Promise<ItemRow | null> {
  const [r] = await q.query<ItemRow>(
    `select * from item where owner_type = 'corp' and owner_id = $1 and location_type = 'corpHangar' and location_id = $2 and type_key = $3
        and packaged = false and bound = false order by id limit 1 for update`,
    [corpId, hangarDivisionId, typeKey],
  );
  return r
    ? {
        ...r,
        id: num(r.id),
        quantity: num(r.quantity),
        owner_id: num(r.owner_id),
        location_id: num(r.location_id),
      }
    : null;
}

/** 在军团机库分区新建一堆物品（未打包、未绑定；流水由调用方写，便于带上账单引用），返回物品编号 */
export async function insertCorpItem(
  q: Queryable,
  corpId: number,
  hangarDivisionId: number,
  typeKey: string,
  qty: number,
  at: number,
): Promise<number> {
  const [r] = await q.query<{ id: number }>(
    `insert into item (type_key, quantity, owner_type, owner_id, location_type, location_id, packaged, bound, created_at, updated_at)
     values ($1, $2, 'corp', $3, 'corpHangar', $4, false, false, $5, $5) returning id`,
    [typeKey, qty, corpId, hangarDivisionId, at],
  );
  return num(r.id);
}

export async function addItemQuantity(
  q: Queryable,
  itemId: number,
  qty: number,
  at: number,
): Promise<void> {
  await q.query(
    `update item set quantity = quantity + $2, updated_at = $3 where id = $1`,
    [itemId, qty, at],
  );
}

// ———————————————— 本周收到的留存（TributeQuery 汇总） ————————————————

/** 本周进军团贡献池的贡赋留存（贡献流水 source = tributeRetain） */
export async function retainedContributionSince(
  q: Queryable,
  accountKey: string,
  since: number,
): Promise<number> {
  const [r] = await q.query<{ s: number | null }>(
    `select coalesce(sum(delta_available), 0) as s from contribution_ledger where account_key = $1 and source = 'tributeRetain' and at >= $2`,
    [accountKey, since],
  );
  return num(r?.s ?? 0);
}

/** 本周进军团领地仓库的贡赋资源（物品流水 TRIBUTE 的正数部分，进军团机库） */
export async function retainedItemsSince(
  q: Queryable,
  corpId: number,
  since: number,
): Promise<Record<string, number>> {
  const rows = await q.query<{ type_key: string; s: number }>(
    `select type_key, coalesce(sum(delta), 0) as s from item_ledger
      where code = 'TRIBUTE' and delta > 0 and owner_id = $1 and to_loc like 'corpHangar:%' and at >= $2 group by type_key`,
    [corpId, since],
  );
  const out: Record<string, number> = {};
  for (const r of rows) out[r.type_key] = num(r.s);
  return out;
}

/** 封地的种类、目标和当前持有者（账单视图用） */
export async function fiefBriefs(
  q: Queryable,
  ids: number[],
): Promise<
  Map<
    number,
    {
      kind: FiefKind;
      target_id: number;
      holder_type: FiefHolderType | null;
      holder_id: number | null;
      overdue_weeks: number;
    }
  >
> {
  if (!ids.length) return new Map();
  const rows = await q.query<{
    id: number;
    kind: FiefKind;
    target_id: number;
    holder_type: FiefHolderType | null;
    holder_id: number | null;
    overdue_weeks: number;
  }>(
    `select id, kind, target_id, holder_type, holder_id, overdue_weeks from fief where id = any($1::bigint[])`,
    [ids],
  );
  return new Map(
    rows.map((r) => [
      num(r.id),
      {
        kind: r.kind,
        target_id: num(r.target_id),
        holder_type: r.holder_type,
        holder_id: numOrNull(r.holder_id),
        overdue_weeks: num(r.overdue_weeks),
      },
    ]),
  );
}
