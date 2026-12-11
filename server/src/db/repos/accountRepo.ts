import type { Queryable } from '../db';
import type { AccountRole, AccountRow, AccountStatus } from '../rows';

export async function findAccountByUsername(q: Queryable, username: string): Promise<AccountRow | null> {
  const [r] = await q.query<AccountRow>(`select * from account where username = $1`, [username]);
  return r ?? null;
}

export async function findAccountById(q: Queryable, id: number): Promise<AccountRow | null> {
  const [r] = await q.query<AccountRow>(`select * from account where id = $1`, [id]);
  return r ?? null;
}

export async function insertAccount(
  q: Queryable,
  a: { username: string; passwordHash: string; status: AccountStatus; role: AccountRole; mustChangePassword?: boolean },
): Promise<AccountRow> {
  const now = Date.now();
  const [r] = await q.query<AccountRow>(
    `insert into account (username, password_hash, status, role, must_change_password, created_at, updated_at)
     values ($1, $2, $3, $4, $6, $5, $5) returning *`,
    [a.username, a.passwordHash, a.status, a.role, now, a.mustChangePassword ?? false],
  );
  return r;
}

export async function updateAccount(
  q: Queryable,
  id: number,
  patch: Partial<Pick<AccountRow, 'status' | 'role' | 'failed_logins' | 'locked_until' | 'password_hash' | 'must_change_password'>>,
): Promise<void> {
  const keys = Object.keys(patch) as (keyof typeof patch)[];
  if (!keys.length) return;
  const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(', ');
  await q.query(`update account set ${sets}, updated_at = $${keys.length + 2} where id = $1`, [
    id,
    ...keys.map((k) => patch[k]),
    Date.now(),
  ]);
}

// —— 会话 ——

export async function insertSession(q: Queryable, accountId: number, tokenHash: string, expiresAt: number, ip: string | null) {
  await q.query(`insert into session (account_id, token_hash, expires_at, ip, created_at) values ($1, $2, $3, $4, $5)`, [
    accountId,
    tokenHash,
    expiresAt,
    ip,
    Date.now(),
  ]);
}

export async function findSession(q: Queryable, tokenHash: string): Promise<{ account_id: number; expires_at: number } | null> {
  const [r] = await q.query<{ account_id: number; expires_at: number }>(
    `select account_id, expires_at from session where token_hash = $1`,
    [tokenHash],
  );
  return r ?? null;
}

export async function deleteSession(q: Queryable, tokenHash: string): Promise<void> {
  await q.query(`delete from session where token_hash = $1`, [tokenHash]);
}
