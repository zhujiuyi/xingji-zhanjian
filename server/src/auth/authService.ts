import { createHash, randomBytes } from 'node:crypto';
import type { Fail } from '@xj/shared/protocol/errors';
import type { Db } from '../db/db';
import {
  consumeInvite,
  deleteSession,
  findAccountByEmail,
  findAccountById,
  findSession,
  insertAccount,
  insertSession,
  updateAccount,
} from '../db/repos/accountRepo';
import type { AccountRole } from '../db/rows';
import { hashPassword, verifyPassword } from './passwords';
import { LoginLimiter } from './loginLimiter';

/** 会话 30 天；连续 5 次密码错误锁 15 分钟；票据 30 秒一次性（《系统流程补遗》第 2 章）。 */
export const SESSION_TTL_MS = 30 * 24 * 3600_000;
export const LOCK_AFTER = 5;
export const LOCK_MS = 15 * 60_000;
export const TICKET_TTL_MS = 30_000;
export const MIN_PASSWORD = 10;

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
export const normalizeEmail = (e: string) => e.trim().toLowerCase();
const validEmail = (e: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length <= 200;

export class AuthService {
  private readonly tickets = new Map<string, { accountId: number; expires: number }>();
  readonly limiter: LoginLimiter;

  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {
    this.limiter = new LoginLimiter(10, 60_000, now);
  }

  /** 注册：邮箱 + 密码（≥10 位）+ 邀请码。新账号为 pending，GM 激活后才能登录。 */
  async register(emailRaw: string, password: string, invite: string): Promise<Fail | { accountId: number }> {
    const email = normalizeEmail(String(emailRaw ?? ''));
    if (!validEmail(email)) return { code: 'INVALID_INPUT', params: { field: 'email' } };
    if (typeof password !== 'string' || password.length < MIN_PASSWORD) {
      return { code: 'INVALID_INPUT', params: { field: 'password', min: MIN_PASSWORD } };
    }
    const hash = await hashPassword(password);
    try {
      return await this.db.tx(async (q) => {
        if (await findAccountByEmail(q, email)) throw new AuthError({ code: 'ALREADY_TAKEN', params: { field: 'email' } });
        const acc = await insertAccount(q, { email, passwordHash: hash, status: 'pending', role: 'player' });
        if (!(await consumeInvite(q, String(invite ?? '').trim(), acc.id))) {
          throw new AuthError({ code: 'INVALID_INPUT', params: { field: 'invite' } });
        }
        return { accountId: acc.id };
      });
    } catch (e) {
      if (e instanceof AuthError) return e.fail;
      throw e;
    }
  }

  async login(emailRaw: string, password: string, ip: string): Promise<Fail | { token: string; accountId: number }> {
    const account = await this.checkCredentials(emailRaw, password, ip);
    if ('code' in account) return account;
    const token = randomBytes(32).toString('hex');
    await insertSession(this.db, account.id, sha256(token), this.now() + SESSION_TTL_MS, ip);
    return { token, accountId: account.id };
  }

  /** 共用密码校验和登录限速，调用方决定签发哪一种会话。 */
  async checkCredentials(emailRaw: string, password: string, ip: string): Promise<Fail | { id: number; role: AccountRole }> {
    if (!this.limiter.attempt(ip)) return { code: 'RATE_LIMITED' };
    const email = normalizeEmail(String(emailRaw ?? ''));
    const acc = await findAccountByEmail(this.db, email);
    const t = this.now();
    if (!acc) return { code: 'NO_PERMISSION', params: { reason: 'badCredentials' } };
    if (acc.locked_until && acc.locked_until > t) {
      return { code: 'NO_PERMISSION', params: { reason: 'locked', until: acc.locked_until } };
    }
    if (!(await verifyPassword(acc.password_hash, String(password ?? '')))) {
      const fails = acc.failed_logins + 1;
      await updateAccount(this.db, acc.id, fails >= LOCK_AFTER ? { failed_logins: 0, locked_until: t + LOCK_MS } : { failed_logins: fails });
      return { code: 'NO_PERMISSION', params: { reason: fails >= LOCK_AFTER ? 'locked' : 'badCredentials' } };
    }
    if (acc.status === 'pending') return { code: 'NO_PERMISSION', params: { reason: 'pending' } };
    if (acc.status !== 'active') return { code: 'NO_PERMISSION', params: { reason: acc.status } };
    if (acc.failed_logins || acc.locked_until) await updateAccount(this.db, acc.id, { failed_logins: 0, locked_until: null });
    return { id: acc.id, role: acc.role };
  }

  async accountIsActive(id: number): Promise<boolean> {
    return (await findAccountById(this.db, id))?.status === 'active';
  }

  async verifySession(token: string | null | undefined): Promise<{ accountId: number; role: AccountRole } | null> {
    if (!token) return null;
    const s = await findSession(this.db, sha256(token));
    if (!s || s.expires_at < this.now()) return null;
    const acc = await findAccountById(this.db, s.account_id);
    if (!acc || acc.status !== 'active') return null;
    return { accountId: acc.id, role: acc.role };
  }

  async logout(token: string): Promise<void> {
    await deleteSession(this.db, sha256(token));
  }

  issueTicket(accountId: number): string {
    const t = randomBytes(16).toString('hex');
    this.tickets.set(t, { accountId, expires: this.now() + TICKET_TTL_MS });
    return t;
  }

  consumeTicket(ticket: string | null): number | null {
    if (!ticket) return null;
    const t = this.tickets.get(ticket);
    this.tickets.delete(ticket);
    if (!t || t.expires < this.now()) return null;
    return t.accountId;
  }

  revokeAccountTickets(accountId: number): void {
    for (const [token, ticket] of this.tickets) if (ticket.accountId === accountId) this.tickets.delete(token);
  }
}

class AuthError extends Error {
  constructor(readonly fail: Fail) {
    super(fail.code);
  }
}
