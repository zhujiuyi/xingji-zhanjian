import { createHash, randomBytes } from 'node:crypto';
import type { Fail } from '@xj/shared/protocol/errors';
import type { Db } from '../db/db';
import {
  deleteSession,
  findAccountByUsername,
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
/** 用户名 2～32 个字符，不含空白；密码不设强度要求（2026-12-11 拍板第 10 项），只限长度上限。 */
export const USERNAME_MIN = 2;
export const USERNAME_MAX = 32;
export const PASSWORD_MAX = 128;
/** GM 账号由运维创建，仍要求至少 10 位密码。 */
export const GM_MIN_PASSWORD = 10;

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
/** 用户名不区分大小写：统一去掉首尾空白并转小写后存储和查找。 */
export const normalizeUsername = (u: string) => u.trim().toLowerCase();
const validUsername = (u: string) => [...u].length >= USERNAME_MIN && [...u].length <= USERNAME_MAX && !/[\s\p{C}]/u.test(u);

export class AuthService {
  private readonly tickets = new Map<string, { accountId: number; expires: number }>();
  readonly limiter: LoginLimiter;

  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {
    this.limiter = new LoginLimiter(10, 60_000, now);
  }

  /** 注册：用户名 + 密码，开放注册，注册后即可登录。与登录共用同一 IP 限速，防止批量注册。 */
  async register(usernameRaw: string, password: string, ip: string): Promise<Fail | { accountId: number }> {
    if (!this.limiter.attempt(ip)) return { code: 'RATE_LIMITED' };
    const username = normalizeUsername(String(usernameRaw ?? ''));
    if (!validUsername(username)) return { code: 'INVALID_INPUT', params: { field: 'username', min: USERNAME_MIN, max: USERNAME_MAX } };
    if (typeof password !== 'string' || !password.length || password.length > PASSWORD_MAX) {
      return { code: 'INVALID_INPUT', params: { field: 'password', max: PASSWORD_MAX } };
    }
    const hash = await hashPassword(password);
    try {
      return await this.db.tx(async (q) => {
        if (await findAccountByUsername(q, username)) throw new AuthError({ code: 'ALREADY_TAKEN', params: { field: 'username' } });
        const acc = await insertAccount(q, { username, passwordHash: hash, status: 'active', role: 'player' });
        return { accountId: acc.id };
      });
    } catch (e) {
      if (e instanceof AuthError) return e.fail;
      if (isUniqueViolation(e)) return { code: 'ALREADY_TAKEN', params: { field: 'username' } };
      throw e;
    }
  }

  async login(usernameRaw: string, password: string, ip: string): Promise<Fail | { token: string; accountId: number }> {
    const account = await this.checkCredentials(usernameRaw, password, ip);
    if ('code' in account) return account;
    const token = randomBytes(32).toString('hex');
    await insertSession(this.db, account.id, sha256(token), this.now() + SESSION_TTL_MS, ip);
    return { token, accountId: account.id };
  }

  /** 共用密码校验和登录限速，调用方决定签发哪一种会话。 */
  async checkCredentials(usernameRaw: string, password: string, ip: string): Promise<Fail | { id: number; role: AccountRole }> {
    if (!this.limiter.attempt(ip)) return { code: 'RATE_LIMITED' };
    const acc = await findAccountByUsername(this.db, normalizeUsername(String(usernameRaw ?? '')));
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
    if (acc.status !== 'active') return { code: 'NO_PERMISSION', params: { reason: acc.status } };
    if (acc.failed_logins || acc.locked_until) await updateAccount(this.db, acc.id, { failed_logins: 0, locked_until: null });
    return { id: acc.id, role: acc.role };
  }

  /** 敏感操作前再次确认密码（删除角色、修改密码），与登录共用 IP 限速和错误锁定。 */
  async confirmPassword(accountId: number, password: string, ip: string): Promise<true | Fail> {
    const acc = await findAccountById(this.db, accountId);
    if (!acc) return { code: 'NO_PERMISSION' };
    const r = await this.checkCredentials(acc.username, password, ip);
    return 'code' in r ? r : true;
  }

  /** 改密：核对旧密码后写入新密码。GM 新密码至少 GM_MIN_PASSWORD 位且不能与旧密码相同；成功后清除强制改密标记。 */
  async changePassword(accountId: number, oldPassword: string, newPassword: string, ip: string): Promise<true | Fail> {
    const acc = await findAccountById(this.db, accountId);
    if (!acc) return { code: 'NO_PERMISSION' };
    const min = acc.role === 'player' ? 1 : GM_MIN_PASSWORD;
    if (typeof newPassword !== 'string' || newPassword.length < min || newPassword.length > PASSWORD_MAX || newPassword === oldPassword) {
      return { code: 'INVALID_INPUT', params: { field: 'newPassword', min, max: PASSWORD_MAX } };
    }
    const ok = await this.confirmPassword(accountId, oldPassword, ip);
    if (ok !== true) return ok;
    await updateAccount(this.db, accountId, { password_hash: await hashPassword(newPassword), must_change_password: false });
    return true;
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

const isUniqueViolation = (e: unknown) => (e as { code?: string } | null)?.code === '23505';

class AuthError extends Error {
  constructor(readonly fail: Fail) {
    super(fail.code);
  }
}
