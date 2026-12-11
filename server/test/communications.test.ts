import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FactionKey } from '@xj/shared/config/types';
import type { BattleSideReport } from '@xj/shared/military/types';
import type { NotificationQueryResult, OfflineSummary } from '@xj/shared/notify/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { SYSTEM_LOCAL, type ChatChannel, type ChatPush, type ChatSendResult, type ChatView } from '@xj/shared/social/chat';
import type { MailArrivedPayload, MailQueryResult, MailReadResult } from '@xj/shared/social/mail';
import { insertReport } from '../src/battle/battleRepo';
import { deleteMember, insertCorp, insertMember } from '../src/corp/corpRepo';
import { openDb, type Db } from '../src/db/db';
import { shipById, updateShip } from '../src/db/repos/shipRepo';
import { GameServer } from '../src/game';
import { makePlayer, map, TestClient } from './gameHelpers';
import { pack, seededRng } from './helpers';

const LOCAL: ChatChannel = { kind: 'local' };
const SYSTEM: ChatChannel = { kind: 'system' };
const CORP: ChatChannel = { kind: 'corp' };
const FACTION: ChatChannel = { kind: 'faction' };

let db: Db;
let game: GameServer;
let port: number;
let now = Date.UTC(2026, 11, 20, 12);
const logs: string[] = [];
type Player = Awaited<ReturnType<typeof makePlayer>>;

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, now: () => now, rng: seededRng(44), log: (line) => logs.push(line) });
  port = await game.start();
});

afterAll(async () => {
  await game?.shutdown();
  await db?.close();
});


async function connected(p: Player): Promise<TestClient> {
  const c = await TestClient.connect(port, p.username, p.password);
  await c.waitFor((f) => f.type === MsgType.SystemEnter);
  return c;
}

async function player(name: string, faction: FactionKey = 'xuanqiong') {
  const profile = await makePlayer(game, name, faction, { skills: 'starter' });
  return { ...profile, client: await connected(profile) };
}

async function ok<T>(client: TestClient, type: MsgType, payload?: unknown): Promise<T> {
  const frame = await client.request(type, payload);
  expect(frame.type, JSON.stringify({ frame, logs: logs.slice(-3) })).toBe(MsgType.Ok);
  return frame.payload as T;
}

async function denied(client: TestClient, type: MsgType, payload?: unknown, code = 'NO_PERMISSION') {
  const frame = await client.request(type, payload);
  expect(frame.type).toBe(MsgType.Error);
  expect(frame.payload).toMatchObject({ code });
}

async function heard(client: TestClient, text: string): Promise<ChatPush> {
  const frame = await client.waitFor((f) => f.type === MsgType.ChatMessage && (f.payload as ChatPush).message.text === text);
  return frame.payload as ChatPush;
}

function unheard(client: TestClient, text: string) {
  expect(client.frames.some((f) => f.type === MsgType.ChatMessage && (f.payload as ChatPush).message.text === text)).toBe(false);
}

async function corpFor(leader: Player, member: Player, ticker: string): Promise<number> {
  return db.tx(async (q) => {
    const corp = await insertCorp(q, { name: `通讯军团${ticker}`, ticker, faction: 'xuanqiong', leaderId: leader.characterId, description: '', at: now });
    await insertMember(q, leader.characterId, corp.id, [], now);
    await insertMember(q, member.characterId, corp.id, [], now);
    return corp.id;
  });
}

async function moveInSpace(player: Player, systemId: number, x: number) {
  const session = game.sessions.get(player.characterId)!;
  const shipId = session.shipId!;
  const pos = { x, y: 0, z: 0 };
  game.universe.removeShip(shipId);
  await updateShip(db, shipId, { system_id: systemId, pos_x: x, pos_y: 0, pos_z: 0 });
  const ship = game.placeInSpace((await shipById(db, shipId))!, pos);
  game.enterSpace(session, systemId, ship);
}

describe('M7c gameplay communications', () => {
  it('chat channels deliver by proximity and membership, with blocking and persisted reports', async () => {
    const a = await player('通讯甲');
    const b = await player('通讯乙');
    const c = await player('通讯丙', 'yaoguang');
    const corp = await corpFor(a, b, 'TX1');
    await ok(a.client, MsgType.ChatSend, { channel: LOCAL, text: '同站消息' });
    const note = await heard(b.client, '同站消息');
    expect(note.room.channel).toEqual(LOCAL);
    await denied(c.client, MsgType.ChatReport, { source: 'chat', id: note.message.id, reason: '不在现场' });
    expect(await ok(b.client, MsgType.ChatReport, { source: 'chat', id: note.message.id, reason: '重复广播' })).toEqual({ reported: true });
    expect(await ok(b.client, MsgType.ChatReport, { source: 'chat', id: note.message.id, reason: '重复提交' })).toEqual({ reported: false });
    const [report] = await db.query<{ evidence: unknown }>('select evidence from communication_report where reporter_id = $1', [b.characterId]);
    expect(report.evidence).toMatchObject({ body: '同站消息' });
    await denied(a.client, MsgType.ChatSend, { channel: LOCAL, text: '发送过快' }, 'RATE_LIMITED');

    await ok(b.client, MsgType.ChatLeave, { channel: LOCAL });
    now += 2000;
    await ok(a.client, MsgType.ChatSend, { channel: LOCAL, text: '退订期间' });
    expect(await ok<ChatView>(b.client, MsgType.ChatQuery, { channel: LOCAL })).toMatchObject({ joined: false, messages: [] });
    unheard(b.client, '退订期间');
    expect(await ok<ChatView>(b.client, MsgType.ChatJoin, { channel: LOCAL })).toMatchObject({ joined: true, messages: [] });

    const home = game.sessions.get(a.characterId)!.systemId;
    await ok(a.client, MsgType.Undock);
    await ok(b.client, MsgType.Undock);
    await moveInSpace(a, home, 1_000_000);
    await moveInSpace(b, home, 1_500_001);
    now += 2000;
    await ok(a.client, MsgType.ChatSend, { channel: LOCAL, text: '超出五百公里' });
    const nearby = await ok<ChatView>(b.client, MsgType.ChatQuery, { channel: LOCAL });
    expect(nearby.room.name).toBe('附近');
    expect(nearby.members.map((p) => p.charId)).toEqual([b.characterId]);
    unheard(b.client, '超出五百公里');
    const local = await ok<ChatView>(b.client, MsgType.ChatQuery, { channel: SYSTEM_LOCAL });
    expect(local.room).toMatchObject({ name: '本地', channel: SYSTEM_LOCAL });
    expect(local.members.map((p) => p.charId)).toEqual(expect.arrayContaining([a.characterId, b.characterId]));
    await ok(a.client, MsgType.ChatSend, { channel: SYSTEM_LOCAL, text: '全星系本地广播' });
    const live = await heard(b.client, '全星系本地广播');
    expect(live.room.channel).toEqual(SYSTEM_LOCAL);
    expect(await ok(b.client, MsgType.ChatReport, { source: 'chat', id: live.message.id, reason: '记录频道实收' })).toEqual({ reported: true });
    expect(await ok<ChatView>(b.client, MsgType.ChatQuery, { channel: SYSTEM_LOCAL })).toMatchObject({ messages: [], hasMore: false });
    expect(await db.query('select id from chat_message where id = $1', [live.message.id])).toEqual([]);
    await ok(a.client, MsgType.ChatSend, { channel: SYSTEM, text: '星系广播' });
    await heard(b.client, '星系广播');
    expect((await ok<ChatView>(b.client, MsgType.ChatQuery, { channel: SYSTEM })).messages.map((m) => m.text)).toContain('星系广播');
    for (const [channel, text] of [[CORP, '军团发言'], [FACTION, '势力发言']] as const) {
      await ok(a.client, MsgType.ChatSend, { channel, text });
      await heard(b.client, text);
      unheard(c.client, text);
    }
    await denied(c.client, MsgType.ChatQuery, { channel: CORP });
    await db.tx((q) => deleteMember(q, b.characterId, corp, now));
    await denied(b.client, MsgType.ChatQuery, { channel: CORP });

    const direct = { kind: 'private', peerId: b.characterId } as const;
    await ok(a.client, MsgType.ChatSend, { channel: direct, text: '私人通话' });
    expect((await heard(b.client, '私人通话')).room.channel).toEqual({ kind: 'private', peerId: a.characterId });
    await ok(b.client, MsgType.ContactBlock, { charId: a.characterId, blocked: true });
    await denied(a.client, MsgType.ChatSend, { channel: direct, text: '已被屏蔽' });
    await denied(a.client, MsgType.MailSend, { recipients: { kind: 'characters', ids: [b.characterId] }, subject: '已被屏蔽', body: '已被屏蔽' });
    a.client.close();
    b.client.close();
    c.client.close();
  });

  it('shows only speakers from the current rift visit in each local channel', async () => {
    const a = await player('裂隙甲');
    const b = await player('裂隙乙');
    const home = game.sessions.get(a.characterId)!.systemId;
    const rift = 2_099_999_999;
    game.universe.riftLayouts.set(rift, { layout: { ...game.universe.layoutFor(home), systemId: rift, name: '未知星系', celestials: [], anomalies: [] }, modsFor: () => [] });
    await ok(a.client, MsgType.Undock);
    await ok(b.client, MsgType.Undock);
    await moveInSpace(a, rift, 0);
    await moveInSpace(b, rift, 1000);
    expect((await ok<ChatView>(a.client, MsgType.ChatQuery, { channel: LOCAL })).members).toEqual([]);
    const riftView = await ok<ChatView>(a.client, MsgType.ChatQuery, { channel: SYSTEM_LOCAL });
    expect(riftView.members).toEqual([]);
    expect(riftView.channels.some((room) => room.channel.kind === 'system')).toBe(false);
    await denied(a.client, MsgType.ChatQuery, { channel: SYSTEM });
    await ok(a.client, MsgType.ChatSend, { channel: LOCAL, text: '深空发言' });
    await heard(b.client, '深空发言');
    expect((await ok<ChatView>(b.client, MsgType.ChatQuery, { channel: LOCAL })).members.map((p) => p.charId)).toEqual([a.characterId]);
    expect((await ok<ChatView>(b.client, MsgType.ChatQuery, { channel: SYSTEM_LOCAL })).members).toEqual([]);
    await moveInSpace(b, rift, 800_001);
    let since = b.client.frames.length;
    await ok(a.client, MsgType.ChatSend, { channel: SYSTEM_LOCAL, text: '裂隙全星系发言' });
    await heard(b.client, '裂隙全星系发言');
    await b.client.waitFor((f) => f.type === MsgType.ChatRosterChanged && (f.payload as { systemId: number }).systemId === rift, 5000, since);
    expect((await ok<ChatView>(b.client, MsgType.ChatQuery, { channel: SYSTEM_LOCAL })).members.map((p) => p.charId)).toEqual([a.characterId]);
    since = b.client.frames.length;
    await moveInSpace(a, home, 0);
    await b.client.waitFor((f) => f.type === MsgType.ChatRosterChanged && (f.payload as { systemId: number }).systemId === rift, 5000, since);
    await moveInSpace(a, rift, 0);
    expect((await ok<ChatView>(b.client, MsgType.ChatQuery, { channel: LOCAL })).members).toEqual([]);
    expect(await ok<ChatView>(b.client, MsgType.ChatQuery, { channel: SYSTEM_LOCAL })).toMatchObject({ messages: [], members: [] });
    await moveInSpace(a, home, 0);
    await moveInSpace(b, home, 0);
    game.universe.removeSystem(rift);
    game.universe.riftLayouts.delete(rift);
    a.client.close();
    b.client.close();
  });

  it('mail send and read, per-recipient labels, and the battle report folder', async () => {
    const a = await player('邮件甲');
    const b = await player('邮件乙');
    await corpFor(a, b, 'TX2');
    const { id } = await ok<{ id: number }>(a.client, MsgType.MailSend, { recipients: { kind: 'corp' }, subject: '舰队集合', body: '先补给\n再出发' });
    const arrived = await b.client.waitFor((f) => f.type === MsgType.MailArrived);
    expect(arrived.payload as MailArrivedPayload).toEqual({ id, unread: 1 });
    await denied(b.client, MsgType.MailSend, { recipients: { kind: 'corp' }, subject: '越权群发', body: '越权群发' });
    await denied(a.client, MsgType.MailRead, { folder: 'inbox', id });
    const inbox = await ok<MailQueryResult>(b.client, MsgType.MailQuery, { folder: 'inbox', search: '再出发' });
    expect(inbox.items).toMatchObject([{ id, subject: '舰队集合', readAt: null }]);
    expect(await ok<MailReadResult>(b.client, MsgType.MailRead, { folder: 'inbox', id })).toMatchObject({ mail: { body: '先补给\n再出发', readAt: now }, unread: 0 });
    await ok(b.client, MsgType.MailMark, { folder: 'inbox', id, action: 'addLabel', label: '战备' });
    expect(await ok<MailQueryResult>(b.client, MsgType.MailQuery, { folder: 'inbox', label: '战备' })).toMatchObject({ items: [{ id, labels: ['战备'] }], labels: ['战备'] });
    expect(await ok<MailQueryResult>(a.client, MsgType.MailQuery, { folder: 'sent' })).toMatchObject({ items: [{ id, labels: [] }] });
    expect(await ok(b.client, MsgType.ChatReport, { source: 'mail', id, reason: '测试举报' })).toEqual({ reported: true });

    const systemId = game.sessions.get(b.characterId)!.systemId;
    const [battle] = await db.query<{ id: number }>(`insert into battle (system_id, mode, started_at, ended_at) values ($1, 'numeric', $2, $2) returning id`, [systemId, now]);
    const side = (ownerIds: number[]): BattleSideReport => ({ label: '舰队', ownerIds, fleetIds: [], startShips: 1, endShips: 1, startStrength: 1, endStrength: 1, losses: [], commanderXp: [] });
    const reportId = await insertReport(db, { battleId: battle.id, systemId, ownerIds: [b.characterId], at: now, payload: {
      battleId: battle.id, systemId, mode: 'numeric', startedAt: now, endedAt: now, winner: 'draw', sides: [side([b.characterId]), side([])], events: [], bounty: 0, replay: [],
    } });
    expect(await ok<MailQueryResult>(b.client, MsgType.MailQuery, { folder: 'reports' })).toMatchObject({ reports: [{ id: reportId, systemId }], items: [] });
    expect(await ok<MailQueryResult>(a.client, MsgType.MailQuery, { folder: 'reports' })).toMatchObject({ reports: [] });
    a.client.close();
    b.client.close();
  });

  it('offline summary counts mail including offline private messages', async () => {
    const a = await player('摘要甲');
    const b = await player('摘要乙');
    b.client.close();
    await vi.waitFor(() => expect(game.sessions.has(b.characterId)).toBe(false));
    const { id } = await ok<{ id: number }>(a.client, MsgType.MailSend, { recipients: { kind: 'characters', ids: [b.characterId] }, subject: '离线补给', body: '补给已配齐' });
    const channel = { kind: 'private', peerId: b.characterId } as const;
    expect(await ok<ChatSendResult>(a.client, MsgType.ChatSend, { channel, text: '离线私聊内容' })).toEqual({ sentAsMail: true });
    const again = await connected(b);
    expect(await ok<OfflineSummary>(again, MsgType.OfflineSummaryQuery)).toMatchObject({ unreadMail: 2 });
    const inbox = await ok<MailQueryResult>(again, MsgType.MailQuery, { folder: 'inbox' });
    expect(inbox.items.map((p) => p.kind)).toEqual(['offlineChat', 'player']);
    expect(await ok<NotificationQueryResult>(again, MsgType.NotificationQuery, { type: 'mailReceived' })).toMatchObject({
      items: [{ type: 'mailReceived' }, { type: 'mailReceived', goto: `window:mail:${id}` }],
    });
    await ok(again, MsgType.MailRead, { folder: 'inbox', id });
    expect(await ok<OfflineSummary>(again, MsgType.OfflineSummaryQuery)).toMatchObject({ unreadMail: 1 });
    again.close();
    a.client.close();
  });
});
