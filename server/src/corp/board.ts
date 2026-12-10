import {
  CORP_ANNOUNCEMENT_LIMIT, CORP_BOARD_BODY_LIMIT, CORP_BOARD_TITLE_LIMIT, CORP_EVENT_RESPONSES,
  type CorpAnnouncement, type CorpBoardAction, type CorpCalendarEvent, type CorpEventResponse,
} from '@xj/shared/corp/board';
import type { CorpPermission } from '@xj/shared/corp/types';
import type { StarMap } from '@xj/shared/world/starMap';
import { bail } from '../asset/assetService';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';
import { notifyOf } from '../notify/index';
import { communicationText, positiveId } from '../social/communicationText';

const REMINDER_MS = 30 * 60_000;

export function announcementsOf(q: Queryable, corpId: number): Promise<CorpAnnouncement[]> {
  return q.query<CorpAnnouncement>(
    `select a.id, a.title, a.text, coalesce(c.name, '军团') as author, a.updated_at as "updatedAt"
       from corp_announcement a left join character c on c.id = a.author_id
      where a.corp_id = $1 order by a.updated_at desc, a.id desc`, [corpId],
  );
}

export async function calendarOf(q: Queryable, corpId: number, now: number): Promise<CorpCalendarEvent[]> {
  const events = await q.query<Omit<CorpCalendarEvent, 'responses'>>(
    `select id, title, text, system_id as "systemId", starts_at as "startsAt"
       from corp_calendar_event where corp_id = $1 and starts_at >= $2 order by starts_at, id`, [corpId, now],
  );
  if (!events.length) return [];
  const responses = await q.query<{ eventId: number; charId: number; name: string; response: CorpEventResponse }>(
    `select r.event_id as "eventId", r.character_id as "charId", c.name, r.response
       from corp_calendar_response r join corp_member m on r.character_id = m.character_id
       join character c on c.id = r.character_id
      where m.corp_id = $1 and r.event_id = any($2::bigint[]) order by c.name, c.id`, [corpId, events.map((e) => e.id)],
  );
  const byEvent = new Map<number, CorpCalendarEvent['responses']>();
  for (const { eventId, ...response } of responses) {
    const list = byEvent.get(eventId);
    if (list) list.push(response);
    else byEvent.set(eventId, [response]);
  }
  return events.map((event) => ({ ...event, responses: byEvent.get(event.id) ?? [] }));
}

type Actor = { charId: number; corpId: number; permissions: ReadonlySet<CorpPermission> };

export async function applyBoardAction(q: Queryable, actor: Actor, p: CorpBoardAction, map: StarMap, now: number): Promise<void> {
  const { corpId, charId, permissions } = actor;
  if (!p || !['saveAnnouncement', 'removeAnnouncement', 'saveEvent', 'removeEvent', 'respond'].includes(p.action)) bail('INVALID_INPUT', { field: 'action' });
  if ('id' in p && p.id !== undefined && !positiveId(p.id)) bail('INVALID_INPUT', { field: 'id' });
  const needs = p.action === 'saveAnnouncement' || p.action === 'removeAnnouncement' ? 'comm.announce' : 'comm.calendar';
  if (p.action !== 'respond' && !permissions.has(needs)) bail('NO_PERMISSION', { permission: needs });

  if (p.action === 'respond') {
    if (!positiveId(p.id) || !CORP_EVENT_RESPONSES.includes(p.response)) bail('INVALID_INPUT', { field: 'response' });
    const rows = await q.query(
      `insert into corp_calendar_response (event_id, character_id, response)
       select id, $2, $3 from corp_calendar_event where id = $1 and corp_id = $4 and starts_at > $5
       on conflict (event_id, character_id) do update set response = excluded.response returning event_id`,
      [p.id, charId, p.response, corpId, now],
    );
    if (!rows.length) bail('ILLEGAL_TARGET');
    return;
  }
  if (p.action === 'removeAnnouncement' || p.action === 'removeEvent') {
    if (!positiveId(p.id)) bail('INVALID_INPUT', { field: 'id' });
    const rows = p.action === 'removeAnnouncement'
      ? await q.query('delete from corp_announcement where id = $1 and corp_id = $2 returning id', [p.id, corpId])
      : await q.query('delete from corp_calendar_event where id = $1 and corp_id = $2 returning id', [p.id, corpId]);
    if (!rows.length) bail('ILLEGAL_TARGET');
    return;
  }

  const title = communicationText(p.title, CORP_BOARD_TITLE_LIMIT);
  const text = communicationText(p.text, CORP_BOARD_BODY_LIMIT, true);
  if (!title || !text) bail('INVALID_INPUT', { field: title ? 'text' : 'title' });
  if (p.action === 'saveAnnouncement') {
    if (p.id == null) {
      const [count] = await q.query<{ n: number }>('select count(*)::int as n from corp_announcement where corp_id = $1', [corpId]);
      if (count.n >= CORP_ANNOUNCEMENT_LIMIT) bail('INVALID_INPUT', { reason: 'corpAnnouncementLimit' });
      await q.query('insert into corp_announcement (corp_id, author_id, title, text, created_at, updated_at) values ($1, $2, $3, $4, $5, $5)', [corpId, charId, title, text, now]);
      return;
    }
    const rows = await q.query('update corp_announcement set title = $3, text = $4, updated_at = $5 where id = $1 and corp_id = $2 returning id', [p.id, corpId, title, text, now]);
    if (!rows.length) bail('ILLEGAL_TARGET');
    return;
  }

  if (!positiveId(p.systemId) || !map.systems[p.systemId]) bail('INVALID_INPUT', { field: 'systemId' });
  if (!positiveId(p.startsAt) || p.startsAt <= now || p.startsAt > 8_640_000_000_000_000) bail('INVALID_INPUT', { reason: 'corpEventTime' });
  if (p.id == null) {
    await q.query('insert into corp_calendar_event (corp_id, title, text, system_id, starts_at, created_at, updated_at) values ($1, $2, $3, $4, $5, $6, $6)', [corpId, title, text, p.systemId, p.startsAt, now]);
    return;
  }
  const rows = await q.query(
    'update corp_calendar_event set title = $3, text = $4, system_id = $5, starts_at = $6, updated_at = $7 where id = $1 and corp_id = $2 returning id',
    [p.id, corpId, title, text, p.systemId, p.startsAt, now],
  );
  if (!rows.length) bail('ILLEGAL_TARGET');
}

export async function remindCorpCalendar(game: GameServer): Promise<void> {
  const now = game.now();
  const reminders = await game.db.query<{ id: number; title: string; system_id: number; starts_at: number; char_ids: Array<number | string> }>(
    `select e.id, e.title, e.system_id, e.starts_at, array_agg(r.character_id) as char_ids
       from corp_calendar_event e join corp_calendar_response r on r.event_id = e.id
       join corp_member m on m.character_id = r.character_id and m.corp_id = e.corp_id
      where e.starts_at > $1 and e.starts_at <= $2 and r.response in ('going', 'maybe')
        and not exists (select 1 from notification n where n.character_id = r.character_id and n.merge_key = concat('calendarReminder:', e.id, ':', e.starts_at))
      group by e.id order by e.starts_at, e.id`, [now, now + REMINDER_MS],
  );
  for (const event of reminders) {
    await notifyOf(game).emit('calendarReminder', event.char_ids.map((id) => ({ kind: 'character', id: Number(id) })), {
      title: `军团活动 · ${event.title}`,
      text: `${game.map.systems[event.system_id]?.name ?? '活动星系'} · ${new Date(event.starts_at).toISOString().slice(0, 16).replace('T', ' ')} UTC`,
      goto: `system:${event.system_id}`,
      data: { eventId: event.id, systemId: event.system_id, startsAt: event.starts_at },
      mergeKey: `calendarReminder:${event.id}:${event.starts_at}`,
    });
  }
}
