process.env.ARGON2_MEMORY_KIB = '1024'; // 测试时调小 argon2 内存以加快速度

import { afterEach, describe, expect, it } from 'vitest';
import { AuthService } from '../src/auth/authService';
import { openDb, type Db } from '../src/db/db';
import { runMigrations } from '../src/db/migrate';
import { findAccountByEmail, insertInvite, updateAccount } from '../src/db/repos/accountRepo';

const dbs: Db[] = [];
afterEach(async () => {
  for (const d of dbs.splice(0)) await d.close();
});

export async function testDb(): Promise<Db> {
  const db = await openDb({ kind: 'pglite', dataDir: null });
  await runMigrations(db);
  dbs.push(db);
  return db;
}

async function setup(now: () => number = Date.now) {
  const db = await testDb();
  const auth = new AuthService(db, now);
  await insertInvite(db, 'INV-1', null, Date.now() + 86_400_000);
  await insertInvite(db, 'INV-2', null, Date.now() + 86_400_000);
  return { db, auth };
}

async function activeAccount(db: Db, auth: AuthService, email = 'a@x.com', invite = 'INV-1') {
  const r = await auth.register(email, 'password123', invite);
  if ('code' in r) throw new Error(r.code);
  await updateAccount(db, r.accountId, { status: 'active' });
  return r.accountId;
}

describe('auth', () => {
  it('register consumes invite once', async () => {
    const { auth } = await setup();
    expect('accountId' in (await auth.register('A@X.com', 'password123', 'INV-1'))).toBe(true);
    const again = await auth.register('b@x.com', 'password123', 'INV-1');
    expect(again).toMatchObject({ code: 'INVALID_INPUT', params: { field: 'invite' } });
    expect(await auth.register('c@x.com', 'short', 'INV-2')).toMatchObject({ params: { field: 'password' } });
  });

  it('email is normalized to lower case', async () => {
    const { db, auth } = await setup();
    await auth.register('  MiXed@X.COM ', 'password123', 'INV-1');
    expect(await findAccountByEmail(db, 'mixed@x.com')).not.toBeNull();
  });

  it('pending account cannot login until activated', async () => {
    const { db, auth } = await setup();
    const r = await auth.register('a@x.com', 'password123', 'INV-1');
    expect(await auth.login('a@x.com', 'password123', '1.1.1.1')).toMatchObject({ params: { reason: 'pending' } });
    await updateAccount(db, (r as { accountId: number }).accountId, { status: 'active' });
    const ok = await auth.login('a@x.com', 'password123', '1.1.1.1');
    expect('token' in ok).toBe(true);
    const s = await auth.verifySession((ok as { token: string }).token);
    expect(s?.role).toBe('player');
  });

  it('five wrong passwords lock for 15 minutes', async () => {
    let t = Date.now();
    const { db, auth } = await setup(() => t);
    await activeAccount(db, auth);
    for (let i = 0; i < 5; i++) await auth.login('a@x.com', 'wrong-password', `10.0.0.${i}`);
    expect(await auth.login('a@x.com', 'password123', '10.0.1.1')).toMatchObject({ params: { reason: 'locked' } });
    t += 15 * 60_000 + 1;
    expect('token' in (await auth.login('a@x.com', 'password123', '10.0.1.2'))).toBe(true);
  });

  it('ip limited to 10 attempts per minute', async () => {
    let t = Date.now();
    const { db, auth } = await setup(() => t);
    await activeAccount(db, auth);
    for (let i = 0; i < 10; i++) await auth.login('nobody@x.com', 'password123', '9.9.9.9');
    expect(await auth.login('a@x.com', 'password123', '9.9.9.9')).toMatchObject({ code: 'RATE_LIMITED' });
    t += 60_001;
    expect('token' in (await auth.login('a@x.com', 'password123', '9.9.9.9'))).toBe(true);
  });

  it('ticket is single use and expires after 30 s', async () => {
    let t = 1_000_000;
    const { auth } = await setup(() => t);
    const a = auth.issueTicket(7);
    expect(auth.consumeTicket(a)).toBe(7);
    expect(auth.consumeTicket(a)).toBeNull();
    const b = auth.issueTicket(7);
    t += 30_001;
    expect(auth.consumeTicket(b)).toBeNull();
  });

  it('logout invalidates session', async () => {
    const { db, auth } = await setup();
    await activeAccount(db, auth);
    const ok = (await auth.login('a@x.com', 'password123', '1.2.3.4')) as { token: string };
    await auth.logout(ok.token);
    expect(await auth.verifySession(ok.token)).toBeNull();
  });
});
