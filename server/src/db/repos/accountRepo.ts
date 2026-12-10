import type { Queryable } from '../db';
import { createHash } from 'node:crypto';
import type { AccountRole, AccountRow, AccountStatus } from '../rows';

export async function findAccountByEmail(q: Queryable, email: string): Promise<AccountRow | null> {
  const [r] = await q.query<AccountRow>(`select * from account where email = $1`, [email]);
  return r ?? null;
}

export async function findAccountById(q: Queryable, id: number): Promise<AccountRow | null> {
  const [r] = await q.query<AccountRow>(`select * from account where id = $1`, [id]);
  return r ?? null;
}

export async function insertAccount(
  q: Queryable,
  a: { email: string; passwordHash: string; status: AccountStatus; role: AccountRole },
): Promise<AccountRow> {
  const now = Date.now();
  const [r] = await q.query<AccountRow>(
    `insert into account (email, password_hash, status, role, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $5) returning *`,
    [a.email, a.passwordHash, a.status, a.role, now],
  );
  return r;
}

export async function updateAccount(
  q: Queryable,
  id: number,
  patch: Partial<Pick<AccountRow, 'status' | 'role' | 'failed_logins' | 'locked_until' | 'password_hash'>>,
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

// —— 邀请码 ——

export async function insertInvite(q: Queryable, code: string, createdBy: number | null, expiresAt: number): Promise<void> {
  await q.query(`insert into invite_code (code, created_by, expires_at, created_at) values ($1, $2, $3, $4)`, [
    code,
    createdBy,
    expiresAt,
    Date.now(),
  ]);
}

/** 用掉邀请码：未用过且未过期才成功（加行锁，防止并发重复使用）。 */
export async function consumeInvite(q: Queryable, code: string, accountId: number): Promise<boolean> {
  if(code.startsWith('sha256:'))return false;
  const rows = await q.query<{ code: string }>(
    `update invite_code set used_by = $2 where code in ($1,$4) and used_by is null and expires_at > $3 returning code`,
    [code, accountId, Date.now(),inviteDigest(code)],
  );
  return rows.length === 1;
}
export const inviteDigest=(code:string)=>'sha256:'+createHash('sha256').update(code).digest('hex');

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
