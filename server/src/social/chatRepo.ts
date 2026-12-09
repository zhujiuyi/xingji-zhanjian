import type { Queryable } from '../db/db';

export interface ChatRow {
  id: number;
  channel_key: string;
  author_id: number;
  author_name: string;
  body: string;
  sent_at: number;
  expires_at: number;
  local_audience: number[] | null;
}

export async function insertChat(q: Queryable, input: Omit<ChatRow, 'id'>): Promise<ChatRow> {
  const [row] = await q.query<ChatRow>(
    `insert into chat_message (channel_key, author_id, author_name, body, sent_at, expires_at, local_audience)
     values ($1, $2, $3, $4, $5, $6, $7) returning *`,
    [input.channel_key, input.author_id, input.author_name, input.body, input.sent_at, input.expires_at, input.local_audience],
  );
  return row;
}

export function chats(q: Queryable, room: string, viewer: number, now: number, before: number | undefined, limit: number): Promise<ChatRow[]> {
  return q.query<ChatRow>(
    `select m.* from chat_message m where m.channel_key = $1 and m.expires_at > $2 and ($3::bigint is null or m.id < $3)
      and not exists (select 1 from contact_block b where b.character_id = $4 and b.target_id = m.author_id)
     order by m.id desc limit $5`, [room, now, before ?? null, viewer, limit],
  );
}

export async function chatById(q: Queryable, id: number, now: number): Promise<ChatRow | null> {
  const [row] = await q.query<ChatRow>('select * from chat_message where id = $1 and expires_at > $2', [id, now]);
  return row ?? null;
}

export function recentPrivatePeers(q: Queryable, charId: number, now: number): Promise<{ peer_id: number }[]> {
  return q.query<{ peer_id: number }>(
    `select case when split_part(channel_key, ':', 2)::bigint = $1
       then split_part(channel_key, ':', 3)::bigint else split_part(channel_key, ':', 2)::bigint end as peer_id
      from chat_message where (channel_key like 'private:' || $1::bigint || ':%' or channel_key like 'private:%:' || $1::bigint)
      and expires_at > $2
      group by peer_id order by max(id) desc limit 30`, [charId, now],
  );
}

export async function pruneChats(q: Queryable, now: number): Promise<void> {
  await q.query('delete from chat_message where expires_at <= $1', [now]);
}
