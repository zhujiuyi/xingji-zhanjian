import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { GmIdentity } from '@xj/shared/admin/types';
import { hashPassword } from '../src/auth/passwords';
import { DELETE_COOLDOWN_MS } from '../src/account/lifecycle';
import { insertAccount } from '../src/db/repos/accountRepo';
import { startGame, stopGame } from './gameHelpers';

let state: Awaited<ReturnType<typeof startGame>>;
beforeEach(async () => { state = await startGame({ tickMs: 0 }); });
afterEach(async () => { if (state) await stopGame(state); });

async function http<T = Record<string, unknown>>(path: string, body?: object, cookie?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (cookie) headers.cookie = cookie;
  const res = await fetch(`http://localhost:${state.port}${path}`, { method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, value: (await res.json()) as T, cookie: res.headers.get('set-cookie')?.split(';')[0] ?? '' };
}

async function pilot(username: string, name: string) {
  expect((await http('/api/register', { username, password: 'pw' })).status).toBe(200);
  const cookie = (await http('/api/login', { username, password: 'pw' })).cookie;
  expect((await http('/api/character', { name, faction: 'xuanqiong', background: 'military' }, cookie)).status).toBe(200);
  return cookie;
}

describe('character and account lifecycle', () => {
  it('deletes a character after the 7-day cooldown, can be cancelled, and the account can create a new character', async () => {
    const cookie = await pilot('lifecycle-a', '冷静期试航');
    const asked = await http<{ executeAt: number; withAccount: boolean }>('/api/character/delete', { password: 'pw', withAccount: false }, cookie);
    expect(asked.status).toBe(200);
    expect(asked.value.withAccount).toBe(false);
    expect((await http<{ deletion: unknown }>('/api/me', undefined, cookie)).value.deletion).toMatchObject({ executeAt: asked.value.executeAt });
    expect((await http('/api/character/delete/cancel', {}, cookie)).status).toBe(200);
    expect((await http<{ deletion: unknown }>('/api/me', undefined, cookie)).value.deletion).toBeNull();

    expect((await http('/api/character/delete', { password: 'pw', withAccount: false }, cookie)).status).toBe(200);
    expect(await state.game.lifecycle.runDue(state.game.now() + DELETE_COOLDOWN_MS - 60_000)).toBe(0);
    expect(await state.game.lifecycle.runDue(state.game.now() + DELETE_COOLDOWN_MS + 1)).toBe(1);
    expect((await http<{ character: unknown }>('/api/me', undefined, cookie)).value.character).toBeNull();
    expect((await http('/api/character', { name: '冷静期试航', faction: 'yaoguang', background: 'military' }, cookie)).status).toBe(200);
  });

  it('closes the account together with the character when requested', async () => {
    const cookie = await pilot('lifecycle-b', '注销试航');
    expect((await http('/api/character/delete', { password: 'pw', withAccount: true }, cookie)).status).toBe(200);
    expect(await state.game.lifecycle.runDue(state.game.now() + DELETE_COOLDOWN_MS + 1)).toBe(1);
    expect((await http('/api/me', undefined, cookie)).status).toBe(401);
    expect((await http('/api/login', { username: 'lifecycle-b', password: 'pw' })).status).toBe(401);
    expect((await http('/api/register', { username: 'lifecycle-b', password: 'new' })).status).toBe(200);
  });

  it('requires a GM to change the initial password before using the console', async () => {
    await insertAccount(state.db, { username: 'first-gm', role: 'gmAdmin', status: 'active', passwordHash: await hashPassword('initial-pass-1'), mustChangePassword: true });
    const login = await http<GmIdentity>('/api/gm/login', { username: 'first-gm', password: 'initial-pass-1' });
    expect(login.value.mustChangePassword).toBe(true);
    expect((await http('/api/gm/accounts', undefined, login.cookie)).status).toBe(403);
    const changed = await http<GmIdentity>('/api/gm/password', { oldPassword: 'initial-pass-1', newPassword: 'changed-pass-2' }, login.cookie);
    expect(changed.status).toBe(200);
    expect(changed.value.mustChangePassword).toBe(false);
    expect((await http('/api/gm/accounts', undefined, login.cookie)).status).toBe(200);
    expect((await http('/api/gm/login', { username: 'first-gm', password: 'changed-pass-2' })).status).toBe(200);
  });
});
