import { afterAll, beforeAll, expect, it } from 'vitest';
import type { GmAction } from '@xj/shared/admin/types';
import type { ContractView } from '@xj/shared/econ/types';
import { MsgType, type SystemEnterPayload } from '@xj/shared/protocol/messages';
import type { ChatPush } from '@xj/shared/social/chat';
import type { MailReadResult } from '@xj/shared/social/mail';
import { hashPassword } from '../src/auth/passwords';
import { insertAccount } from '../src/db/repos/accountRepo';
import { addBalance } from '../src/db/repos/walletRepo';
import { makePlayer, startGame, stopGame, TestClient } from './gameHelpers';

let g: Awaited<ReturnType<typeof startGame>>;
const clients: TestClient[] = [];

beforeAll(async () => { g = await startGame({ tickMs: 0 }); });
afterAll(async () => {
  for (const client of clients) client.close();
  await stopGame(g);
});

async function player(name: string) {
  const p = await makePlayer(g.game, name, 'xuanqiong', { skills: 'starter' });
  const client = await TestClient.connect(g.port, p.username, p.password);
  clients.push(client);
  const enter = await client.waitFor((f) => f.type === MsgType.SystemEnter);
  return { charId: p.characterId, client, station: (enter.payload as SystemEnterPayload).dockedStationId! };
}

async function ok<T>(client: TestClient, type: MsgType, data?: unknown): Promise<T> {
  const reply = await client.request(type, data);
  expect(reply.type, JSON.stringify(reply.payload)).toBe(MsgType.Ok);
  return reply.payload as T;
}

it('an audited GM word edit filters persisted chat, mail and contract descriptions', async () => {
  const password = 'fixture-password-938';
  const admin = await insertAccount(g.db, { username: 'word-admin@test.local', role: 'gmAdmin', status: 'active', passwordHash: await hashPassword(password) });
  const origin = `http://localhost:${g.port}`;
  const auth = await fetch(`${origin}/api/gm/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: admin.username, password }) });
  expect(auth.status, await auth.text()).toBe(200);
  const cookie = auth.headers.get('set-cookie')!.split(';')[0];
  const word = '验收.词';
  const alter = async (kind: 'sensitiveWordSet' | 'sensitiveWordRemove', nonce: string) => {
    const action: GmAction = { kind, word, reason: '用例验收' };
    const res = await fetch(`${origin}/api/gm/action`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ requestKey: nonce.repeat(32), action }) });
    const reply = await res.json();
    expect(res.status, JSON.stringify(reply)).toBe(200);
    expect(reply).toMatchObject({ auditId: expect.any(Number), result: { word } });
  };
  await alter('sensitiveWordSet', '1');
  const rows = await fetch(`${origin}/api/gm/sensitive-words`, { headers: { cookie } });
  expect(await rows.json()).toMatchObject([{ word }]);

  const writer = await player('词条发送员');
  const reader = await player('词条收件员');
  const original = `内容 ${word} 好`;
  const safe = '内容 **** 好';
  await ok(writer.client, MsgType.ChatSend, { channel: { kind: 'local' }, text: original });
  const chat = await reader.client.waitFor((f) => f.type === MsgType.ChatMessage && (f.payload as ChatPush).message.text === safe);
  expect((chat.payload as ChatPush).message.text).toBe(safe);
  const mail = await ok<{ id: number }>(writer.client, MsgType.MailSend, { recipients: { kind: 'characters', ids: [reader.charId] }, subject: original, body: original });
  const read = await ok<MailReadResult>(reader.client, MsgType.MailRead, { folder: 'inbox', id: mail.id });
  expect(read.mail).toMatchObject({ subject: safe, body: safe });

  await addBalance(g.db, 'character', writer.charId, 50_000, 'F10');
  const contract = await ok<ContractView>(writer.client, MsgType.ContractCreate, {
    type: 'exchange', stationId: writer.station, itemIds: [], giveCoins: 500, wantCoins: 0, wantItems: [], visibility: 'public', durationDays: 3, description: original,
  });
  expect(contract.description).toBe(safe);
  await alter('sensitiveWordRemove', '2');
  const after = await fetch(`${origin}/api/gm/sensitive-words`, { headers: { cookie } });
  expect(await after.json()).toEqual([]);
});
