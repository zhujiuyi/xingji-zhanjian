import type { Queryable } from '../db';

/** 钱包键（wallet_ledger.wallet_key）：`<ownerType>:<ownerId>:<division>`。 */
export const walletKeyOf = (ownerType: string, ownerId: number, division = 1): string => `${ownerType}:${ownerId}:${division}`;

/** 钱包（角色 division = 1）。余额变化同时写流水，余额不能为负（表约束）。 */
export async function ensureWallet(q: Queryable, ownerType: string, ownerId: number, division = 1): Promise<void> {
  await q.query(`insert into wallet (owner_type, owner_id, division, balance) values ($1, $2, $3, 0) on conflict do nothing`, [ownerType, ownerId, division]);
}

export async function balanceOf(q: Queryable, ownerType: string, ownerId: number, division = 1): Promise<number> {
  const [r] = await q.query<{ balance: number }>(`select balance from wallet where owner_type = $1 and owner_id = $2 and division = $3`, [
    ownerType,
    ownerId,
    division,
  ]);
  return r?.balance ?? 0;
}

/**
 * 按钱包键升序给多个钱包加行锁（事务内使用；跨钱包操作先调它，避免死锁，M2 全局约束“串行”）。
 * 不存在的钱包先建出来。
 */
export async function lockWallets(q: Queryable, keys: { ownerType: string; ownerId: number; division?: number }[]): Promise<void> {
  const uniq = new Map<string, { ownerType: string; ownerId: number; division?: number }>();
  for (const k of keys) uniq.set(walletKeyOf(k.ownerType, k.ownerId, k.division ?? 1), k);
  const sorted = [...uniq.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  for (const [, k] of sorted) {
    await ensureWallet(q, k.ownerType, k.ownerId, k.division ?? 1);
    await q.query(`select balance from wallet where owner_type = $1 and owner_id = $2 and division = $3 for update`, [k.ownerType, k.ownerId, k.division ?? 1]);
  }
}

/**
 * 改余额（amount 为整数，可正可负）并写一条流水。余额不足时返回 null 且不改动。
 * at = 流水时间（UTC 毫秒），经济模块传 game.now()；不传为 Date.now()。
 */
export async function addBalance(
  q: Queryable,
  ownerType: string,
  ownerId: number,
  amount: number,
  code: string,
  ref?: { type: string; id: number },
  at?: number,
  /** 钱包分部（军团 1～4，角色只有 1） */
  division = 1,
): Promise<number | null> {
  if (!Number.isSafeInteger(amount)) throw new Error(`金额必须是整数：${amount}`);
  await ensureWallet(q, ownerType, ownerId, division);
  const rows = await q.query<{ balance: number }>(
    `update wallet set balance = balance + $3 where owner_type = $1 and owner_id = $2 and division = $4 and balance + $3 >= 0 returning balance`,
    [ownerType, ownerId, amount, division],
  );
  if (!rows.length) return null;
  await q.query(`insert into wallet_ledger (wallet_key, amount, balance_after, code, ref_type, ref_id, at) values ($1, $2, $3, $4, $5, $6, $7)`, [
    walletKeyOf(ownerType, ownerId, division),
    amount,
    rows[0].balance,
    code,
    ref?.type ?? null,
    ref?.id ?? null,
    at ?? Date.now(),
  ]);
  return rows[0].balance;
}

export interface WalletLedgerRow {
  id: number;
  wallet_key: string;
  amount: number;
  balance_after: number;
  code: string;
  ref_type: string | null;
  ref_id: number | null;
  at: number;
}

/**
 * 按编号倒序取一个钱包的流水：before 为上一页最后一条的编号（不含）；codeFilter 按分组过滤
 * （income = F 开头，expense = S 开头，transfer = T）。
 */
export async function ledgerPage(
  q: Queryable,
  walletKey: string,
  opts: { before?: number | null; group?: 'income' | 'expense' | 'transfer' | null; limit: number },
): Promise<WalletLedgerRow[]> {
  const like = opts.group === 'income' ? 'F%' : opts.group === 'expense' ? 'S%' : opts.group === 'transfer' ? 'T' : null;
  return q.query<WalletLedgerRow>(
    `select * from wallet_ledger
      where wallet_key = $1 and ($2::bigint is null or id < $2) and ($3::text is null or code like $3)
      order by id desc limit $4`,
    [walletKey, opts.before ?? null, like, opts.limit],
  );
}

/** 一组托管钱包（同一 owner_type）的余额合计。 */
export async function sumBalances(q: Queryable, ownerType: string, ownerIds: number[]): Promise<number> {
  if (!ownerIds.length) return 0;
  const [r] = await q.query<{ s: number | null }>(
    `select coalesce(sum(balance), 0)::bigint as s from wallet where owner_type = $1 and owner_id = any($2::bigint[]) and division = 1`,
    [ownerType, ownerIds],
  );
  return Number(r?.s ?? 0);
}
