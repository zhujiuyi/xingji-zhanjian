import type { MailFolder, MailMarkRequest, MailPerson } from '@xj/shared/social/mail';
import type { Queryable } from '../db/db';

export type StoredMailFolder = Exclude<MailFolder, 'reports'>;
export const MAIL_KEEP_MS = 180 * 24 * 60 * 60 * 1000;
export const MAIL_INBOX_LIMIT = 1000;

interface MailRecord {
  id: number;
  sender_id: number;
  sender_name: string;
  recipients: MailPerson[];
  subject: string;
  body: string;
  kind: 'player' | 'offlineChat' | 'system';
  sent_at: number;
}

export interface MailRow extends MailRecord {
  folder: StoredMailFolder;
  read_at: number | null;
  labels: string[];
}

const fields = `m.id, m.sender_id, m.sender_name, m.recipients, m.subject, m.kind, m.sent_at, b.folder, b.read_at, b.labels`;
const box = `game_mail_box b join game_mail m on m.id = b.mail_id`;

/** 与发信时的角色行锁一致；修改已读状态不能和容量淘汰交错。 */
export async function lockMailbox(q: Queryable, owner: number): Promise<void> {
  await q.query('select id from character where id = $1 for update', [owner]);
}

export async function insertMail(q: Queryable, input: Omit<MailRecord, 'id'>): Promise<number> {
  const [row] = await q.query<{ id: number }>(
    `insert into game_mail (sender_id, sender_name, recipients, subject, body, kind, sent_at)
     values ($1, $2, $3::jsonb, $4, $5, $6, $7) returning id`,
    [input.sender_id, input.sender_name, JSON.stringify(input.recipients), input.subject, input.body, input.kind, input.sent_at],
  );
  await q.query(
    `insert into game_mail_box (owner_id, mail_id, folder, read_at)
      select id, $1::bigint, 'inbox', null::bigint from unnest($2::bigint[]) as id
      union all select $3::bigint, $1::bigint, 'sent', $4::bigint`, [row.id, input.recipients.map((p) => p.charId), input.sender_id, input.sent_at],
  );
  return row.id;
}

/** 调用方已按角色编号顺序加锁。只淘汰最旧的已读邮件，未读满时由发信方收到错误。 */
export async function makeInboxRoom(q: Queryable, ids: readonly number[], now: number): Promise<boolean> {
  const from = now - MAIL_KEEP_MS;
  const fullUnread = await q.query(
    `select b.owner_id from ${box} where b.owner_id = any($1::bigint[]) and b.folder = 'inbox' and m.sent_at > $2
     group by b.owner_id having count(*) filter (where b.read_at is null) >= $3`, [ids, from, MAIL_INBOX_LIMIT],
  );
  if (fullUnread.length) return false;
  const wouldOverflow = `select b.owner_id, count(*) - $3 + 1 as excess from ${box}
    where b.owner_id = any($1::bigint[]) and b.folder = 'inbox' and m.sent_at > $2 group by b.owner_id having count(*) >= $3`;
  await q.query(
    `with overflow as (${wouldOverflow}), oldest as (
       select b.owner_id, b.mail_id, o.excess, row_number() over (partition by b.owner_id order by m.sent_at, b.mail_id) as position
       from ${box} join overflow o on o.owner_id = b.owner_id
       where b.folder = 'inbox' and b.read_at is not null and m.sent_at > $2
     ) delete from game_mail_box b using oldest o where b.owner_id = o.owner_id and b.mail_id = o.mail_id
       and b.folder = 'inbox' and o.position <= o.excess`, [ids, from, MAIL_INBOX_LIMIT],
  );
  return true;
}

export function listMail(
  q: Queryable, owner: number, folder: StoredMailFolder, now: number,
  options: { before?: number; label?: string; search?: string; limit: number },
): Promise<Omit<MailRow, 'body'>[]> {
  return q.query<Omit<MailRow, 'body'>>(
    `select ${fields} from ${box} where b.owner_id = $1 and b.folder = $2 and m.sent_at > $3
      and ($4::bigint is null or m.id < $4) and ($5::text is null or $5 = any(b.labels))
      and ($6::text is null or strpos(lower(m.subject || ' ' || m.sender_name || ' ' || m.body), lower($6)) > 0
        or exists (select 1 from jsonb_array_elements(m.recipients) p where strpos(lower(p->>'name'), lower($6)) > 0))
     order by m.id desc limit $7`, [owner, folder, now - MAIL_KEEP_MS, options.before ?? null, options.label ?? null, options.search ?? null, options.limit],
  );
}

export async function mailById(q: Queryable, owner: number, id: number, folder: StoredMailFolder, now: number, lock = false): Promise<MailRow | null> {
  const [row] = await q.query<MailRow>(
    `select ${fields}, m.body from ${box} where b.owner_id = $1 and m.id = $2 and b.folder = $3 and m.sent_at > $4${lock ? ' for update of b' : ''}`,
    [owner, id, folder, now - MAIL_KEEP_MS],
  );
  return row ?? null;
}

export async function unreadMail(q: Queryable, owner: number, now: number): Promise<number> {
  const [row] = await q.query<{ n: number }>(
    `select count(*)::int as n from ${box} where b.owner_id = $1 and b.folder = 'inbox' and b.read_at is null and m.sent_at > $2`,
    [owner, now - MAIL_KEEP_MS],
  );
  return row.n;
}

export async function mailLabels(q: Queryable, owner: number, folder: StoredMailFolder, now: number): Promise<string[]> {
  const rows = await q.query<{ label: string }>(
    `select distinct unnest(b.labels) as label from ${box} where b.owner_id = $1 and b.folder = $2 and m.sent_at > $3 order by label`,
    [owner, folder, now - MAIL_KEEP_MS],
  );
  return rows.map((r) => r.label);
}

export async function markMail(q: Queryable, owner: number, req: MailMarkRequest, now: number): Promise<void> {
  const where = 'where owner_id = $1 and mail_id = $2 and folder = $3';
  const args = [owner, req.id, req.folder];
  switch (req.action) {
    case 'delete': await q.query(`delete from game_mail_box ${where}`, args); break;
    case 'read': await q.query(`update game_mail_box set read_at = coalesce(read_at, $4) ${where}`, [...args, now]); break;
    case 'unread': await q.query(`update game_mail_box set read_at = null ${where}`, args); break;
    case 'addLabel': await q.query(`update game_mail_box set labels = array_append(labels, $4) ${where} and not ($4 = any(labels))`, [...args, req.label]); break;
    case 'removeLabel': await q.query(`update game_mail_box set labels = array_remove(labels, $4) ${where}`, [...args, req.label]); break;
  }
}

export async function pruneMail(q: Queryable, now: number): Promise<void> {
  await q.query(`delete from game_mail m where m.sent_at <= $1 or not exists (select 1 from game_mail_box b where b.mail_id = m.id)`, [now - MAIL_KEEP_MS]);
}
