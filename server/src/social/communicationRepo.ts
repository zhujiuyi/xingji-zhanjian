import type { MailPerson } from '@xj/shared/social/mail';
import type { Queryable } from '../db/db';

export interface CommunicatingCharacter extends MailPerson {
  corpId: number | null;
  faction: string | null;
}

/** 当前归属用于每次发言与历史查询，频道订阅本身不赋予成员资格。 */
export async function communicationMembers(q: Queryable, ids: readonly number[], lock = false): Promise<CommunicatingCharacter[]> {
  if (!ids.length) return [];
  const rows = await q.query<{ id: number; name: string; corp_id: number | null; faction: string | null }>(
    `select c.id, c.name, m.corp_id,
      coalesce(c.loyalty, case when c.loyalty_changed_at is null then c.origin_faction end) as faction
     from character c left join corp_member m on m.character_id = c.id
     where c.id = any($1::bigint[]) and c.delete_requested_at is null order by c.id${lock ? ' for update of c' : ''}`, [ids],
  );
  return rows.map((r) => ({ charId: r.id, name: r.name, corpId: r.corp_id, faction: r.faction }));
}

export async function blockedRecipients(q: Queryable, sender: number, ids: readonly number[], mutual: boolean): Promise<Set<number>> {
  if (!ids.length) return new Set();
  const rows = await q.query<{ id: number }>(
    `select character_id as id from contact_block where target_id = $1 and character_id = any($2::bigint[])
     union select target_id as id from contact_block where $3 and character_id = $1 and target_id = any($2::bigint[])`, [sender, ids, mutual],
  );
  return new Set(rows.map((r) => r.id));
}

export async function recordCommunicationReport(
  q: Queryable, who: number, source: 'chat' | 'mail', sourceId: number, author: number, reason: string, evidence: object, now: number,
): Promise<boolean> {
  const rows = await q.query(
    `insert into communication_report (reporter_id, source, source_id, author_id, reason, evidence, reported_at)
     values ($1, $2, $3, $4, $5, $6::jsonb, $7) on conflict (reporter_id, source, source_id) do nothing returning id`,
    [who, source, sourceId, author, reason, JSON.stringify(evidence), now],
  );
  return rows.length > 0;
}
