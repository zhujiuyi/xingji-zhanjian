import { afterAll, beforeAll, expect, it } from 'vitest';
import { MsgType } from '@xj/shared/protocol/messages';
import type { ChatPush, ChatView } from '@xj/shared/social/chat';
import type { MailReadResult } from '@xj/shared/social/mail';
import { referenceText } from '@xj/shared/social/references';
import { shipById } from '../src/db/repos/shipRepo';
import { makePlayer, map, startGame, stopGame, TestClient } from './gameHelpers';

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
  await client.waitFor((f) => f.type === MsgType.SystemEnter);
  return { charId: p.characterId, client };
}

async function ok<T>(client: TestClient, type: MsgType, payload?: unknown): Promise<T> {
  const r = await client.request(type, payload);
  expect(r.type, JSON.stringify(r.payload)).toBe(MsgType.Ok);
  return r.payload as T;
}

it('self-created chat and mail groups deliver references to joined members', async () => {
  const host = await player('频道主持人');
  const guest = await player('频道参与人');
  const local = await ok<ChatView>(host.client, MsgType.ChatQuery, { channel: { kind: 'local' } });
  expect(local.npcs?.some((member) => member.npc && member.name.includes('通讯官'))).toBe(true);
  await g.game.events.emit('diplomacyChanged', { a: 'xuanqiong', b: 'yaoguang', from: 'war', to: 'truce', warId: null });
  const npc = await guest.client.waitFor((f) => f.type === MsgType.ChatMessage && !!(f.payload as ChatPush).message.sender.npc);
  expect((npc.payload as ChatPush).room.channel.kind).toBe('faction');
  const factionHistory = await ok<ChatView>(guest.client, MsgType.ChatQuery, { channel: { kind: 'faction' } });
  expect(factionHistory.messages).toContainEqual((npc.payload as ChatPush).message);
  const chatGroup = await ok<{ id: number }>(host.client, MsgType.CommunicationGroupAction, { action: 'create', kind: 'chat', name: '星图研讨', access: 'invite', retentionDays: 1 });
  await ok(host.client, MsgType.CommunicationGroupAction, { action: 'invite', id: chatGroup.id, charId: guest.charId });
  await ok(guest.client, MsgType.CommunicationGroupAction, { action: 'join', id: chatGroup.id });
  const custom = { kind: 'custom', groupId: chatGroup.id };
  const systemId = Object.keys(map.systems)[0];
  const flown = await shipById(g.db, g.game.sessions.get(host.charId)!.shipId!);
  const saved = await ok<{ id: number }>(host.client, MsgType.SaveFitting, { name: '远行方案', shipType: flown!.type_key, slots: {} });
  const shared = await ok<{ token: string }>(host.client, MsgType.FittingShare, { fittingId: saved.id });
  const text = `会合于 ${referenceText({ kind: 'system', id: systemId })}，采用 ${referenceText({ kind: 'fitting', id: shared.token })}`;
  await ok(host.client, MsgType.ChatSend, { channel: custom, text });
  const pushed = await guest.client.waitFor((f) => f.type === MsgType.ChatMessage && (f.payload as ChatPush).message.text === text);
  expect((pushed.payload as ChatPush).room.key).toBe(`custom:${chatGroup.id}`);
  const view = await ok<ChatView>(guest.client, MsgType.ChatQuery, { channel: custom });
  expect(view.messages.map((message) => message.text)).toContain(text);
  expect(view.channels.map((room) => room.name)).toEqual(expect.arrayContaining(['新手', '万象', '星图研讨']));
  const mail = await ok<{ id: number }>(host.client, MsgType.CommunicationGroupAction, { action: 'create', kind: 'mail', name: '远行邮报', access: 'public' });
  await ok(guest.client, MsgType.CommunicationGroupAction, { action: 'join', id: mail.id });
  const sent = await ok<{ id: number }>(host.client, MsgType.MailSend, { recipients: { kind: 'group', groupId: mail.id }, subject: '会合点', body: text });
  const received = await ok<MailReadResult>(guest.client, MsgType.MailRead, { id: sent.id, folder: 'inbox' });
  expect(received.mail.body).toBe(text);
  expect(await ok(guest.client, MsgType.FittingShareQuery, { token: shared.token })).toMatchObject({ name: '远行方案' });
});
