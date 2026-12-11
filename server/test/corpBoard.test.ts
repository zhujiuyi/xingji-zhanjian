import { afterAll, beforeAll, expect, it } from 'vitest';
import type { CorpBoardView } from '@xj/shared/corp/board';
import type { ContactsView } from '@xj/shared/social/types';
import { MsgType, type NotifyPayload } from '@xj/shared/protocol/messages';
import { openDb, type Db } from '../src/db/db';
import { addBalance } from '../src/db/repos/walletRepo';
import { corpOf } from '../src/corp/index';
import { GameServer } from '../src/game';
import { giveRank } from './factionHelpers';
import { makePlayer, map, TestClient } from './gameHelpers';
import { pack, seededRng } from './helpers';

let now = Date.UTC(2026, 11, 20, 12, 0, 0);
let db: Db;
let game: GameServer;
let port: number;
const clients: TestClient[] = [];

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(9), now: () => now });
  port = await game.start();
});

afterAll(async () => {
  const closing = [...game.sessions.values()].map((session) => new Promise<void>((resolve) => session.ws.once('close', () => resolve())));
  for (const client of clients) client.close();
  await Promise.all(closing);
  await game.shutdown();
  await db.close();
});

async function connect(player: Awaited<ReturnType<typeof makePlayer>>) {
  const client = await TestClient.connect(port, player.username, player.password);
  clients.push(client);
  await client.waitFor((f) => f.type === MsgType.SystemEnter);
  return client;
}

it('publishes a login announcement, registers an event response and delivers one station notice', async () => {
  const chief = await makePlayer(game, '公告主理人', 'xuanqiong', { skills: 'starter' });
  await giveRank(game, chief.characterId, 2);
  await db.tx((q) => addBalance(q, 'character', chief.characterId, 5_000_000, 'F10'));
  const created = await corpOf(game).create(chief.characterId, { name: '星航活动军团', ticker: 'XHH' });
  if ('code' in created) throw new Error(JSON.stringify(created));
  const corpId = created.corp!.id;
  const leader = await connect(chief);
  await corpOf(game).settings(chief.characterId, { recruiting: true, autoAccept: true });
  const volunteer = await makePlayer(game, '活动志愿者', 'xuanqiong', { skills: 'starter' });
  expect(await corpOf(game).apply(volunteer.characterId, { corpId })).toBeNull();

  expect((await leader.request(MsgType.CorpBoardAction, { action: 'saveAnnouncement', title: '今晚联合巡航', text: '请到首都集合' })).type).toBe(MsgType.Ok);
  const systemId = Object.values(map.systems).find((s) => s.faction === 'xuanqiong' && s.isCapital)!.id;
  const startsAt = now + 31 * 60_000;
  expect((await leader.request(MsgType.CorpBoardAction, { action: 'saveEvent', title: '巡航集合', text: '带上补给', systemId, startsAt })).type).toBe(MsgType.Ok);

  const member = await connect(volunteer);
  await member.waitFor((f) => f.type === MsgType.Notify && (f.payload as NotifyPayload).text.includes('今晚联合巡航'));
  const board = (await member.request(MsgType.CorpBoardQuery)).payload as CorpBoardView;
  expect(board).toMatchObject({ canAnnounce: false, canSchedule: false, announcements: [{ title: '今晚联合巡航', text: '请到首都集合' }] });
  expect(board.events).toMatchObject([{ title: '巡航集合', systemId, startsAt, responses: [] }]);
  expect((await leader.request(MsgType.ContactEdit, { owner: 'self', targetType: 'character', targetId: volunteer.characterId, tag: 'friendly' })).type).toBe(MsgType.Ok);
  expect((await member.request(MsgType.ContactEdit, { owner: 'self', targetType: 'character', targetId: chief.characterId, group: '活动联络' })).type).toBe(MsgType.Ok);
  expect(((await member.request(MsgType.ContactsQuery)).payload as ContactsView).contacts).toMatchObject([{ targetId: chief.characterId, group: '活动联络', online: true }]);
  expect(((await leader.request(MsgType.ContactsQuery)).payload as ContactsView).contacts).toMatchObject([{ targetId: volunteer.characterId, online: null }]);
  const eventId = board.events[0].id;
  expect((await member.request(MsgType.CorpBoardAction, { action: 'respond', id: eventId, response: 'going' })).type).toBe(MsgType.Ok);
  const leaderBoard = (await leader.request(MsgType.CorpBoardQuery)).payload as CorpBoardView;
  expect(leaderBoard.events[0].responses).toEqual([{ charId: volunteer.characterId, name: '活动志愿者', response: 'going' }]);

  now += 60_000;
  expect(await game.scheduler.runDue(now)).toContain('corpCalendar');
  now += 60_000;
  await game.scheduler.runDue(now);
  const reminder = await db.query<{ title: string; goto: string; count: number }>(
    `select title, goto, count from notification where type = 'calendarReminder' and character_id = $1`, [volunteer.characterId],
  );
  expect(reminder).toEqual([{ title: '军团活动 · 巡航集合', goto: `system:${systemId}`, count: 1 }]);
});
