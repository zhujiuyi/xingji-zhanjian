import type { Queryable } from '../db';

/** 钱包（角色 division = 1）。余额变化同时写流水，余额不能为负（表约束）。 */
export async function ensureWallet(q: Queryable, ownerType: string, ownerId: number): Promise<void> {
  await q.query(`insert into wallet (owner_type, owner_id, division, balance) values ($1, $2, 1, 0) on conflict do nothing`, [ownerType, ownerId]);
}

export async function balanceOf(q: Queryable, ownerType: string, ownerId: number): Promise<number> {
  const [r] = await q.query<{ balance: number }>(`select balance from wallet where owner_type = $1 and owner_id = $2 and division = 1`, [
    ownerType,
    ownerId,
  ]);
  return r?.balance ?? 0;
}

/** 改余额（amount 可正可负）。余额不足时返回 null 且不改动。 */
export async function addBalance(
  q: Queryable,
  ownerType: string,
  ownerId: number,
  amount: number,
  code: string,
  ref?: { type: string; id: number },
): Promise<number | null> {
  await ensureWallet(q, ownerType, ownerId);
  const rows = await q.query<{ balance: number }>(
    `update wallet set balance = balance + $3 where owner_type = $1 and owner_id = $2 and division = 1 and balance + $3 >= 0 returning balance`,
    [ownerType, ownerId, amount],
  );
  if (!rows.length) return null;
  await q.query(`insert into wallet_ledger (wallet_key, amount, balance_after, code, ref_type, ref_id, at) values ($1, $2, $3, $4, $5, $6, $7)`, [
    `${ownerType}:${ownerId}:1`,
    amount,
    rows[0].balance,
    code,
    ref?.type ?? null,
    ref?.id ?? null,
    Date.now(),
  ]);
  return rows[0].balance;
}
