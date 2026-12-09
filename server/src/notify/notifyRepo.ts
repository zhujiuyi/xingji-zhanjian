import type { Queryable } from '../db/db';

/**
 * 站内通知的仓储层（M6 任务 10；表在迁移 0025：notification、notification_setting；0046 去掉了邮件和浏览器推送用的
 * push_subscription、notify_outbox 和相关列，notification_setting 只剩“上次下线时刻”）。只有这里写 SQL；调用方负责事务。
 */

const json = <T>(v: unknown): T => (typeof v === 'string' ? (JSON.parse(v) as T) : (v as T));

export interface NotificationRow {
  id: number;
  character_id: number;
  type: string;
  level: string;
  title: string;
  text: string;
  goto: string | null;
  data: Record<string, unknown>;
  merge_key: string | null;
  count: number;
  read_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface SettingRow {
  character_id: number;
  last_offline_at: number | null;
  updated_at: number;
}

const normNote = (r: NotificationRow): NotificationRow => ({ ...r, data: json(r.data) ?? {} });

// —— 接收人解析 ——

/** 势力成员：效忠该势力键的角色；NPC 势力另含“还没初始化效忠”的出身势力新角色（0013 约定） */
export async function polityMembers(q: Queryable, key: string): Promise<number[]> {
  const rows = await q.query<{ id: number }>(
    `select id from character where loyalty = $1 or (loyalty is null and loyalty_changed_at is null and origin_faction = $1) order by id`,
    [key],
  );
  return rows.map((r) => Number(r.id));
}

/** 某人当前有效的被授权人（M3 授权表 delegation，未过期） */
export async function delegatesOf(q: Queryable, ownerId: number, at: number): Promise<number[]> {
  const rows = await q.query<{ grantee_id: number }>(
    `select distinct grantee_id from delegation where grantor_id = $1 and (expires_at is null or expires_at > $2) order by grantee_id`,
    [ownerId, at],
  );
  return rows.map((r) => Number(r.grantee_id));
}

/** 只保留存在的角色编号 */
export async function existingCharacters(q: Queryable, ids: number[]): Promise<number[]> {
  if (!ids.length) return [];
  const rows = await q.query<{ id: number }>(`select id from character where id = any($1::bigint[]) order by id`, [ids]);
  return rows.map((r) => Number(r.id));
}

// —— 上次下线时刻 ——

export async function settingOf(q: Queryable, charId: number): Promise<SettingRow | null> {
  const [r] = await q.query<SettingRow>(`select * from notification_setting where character_id = $1`, [charId]);
  return r ?? null;
}

/** 确保每人一行 notification_setting 并按编号升序加锁（同一人的并发 emit 排队，合并键不会重复新建） */
export async function lockRecipients(q: Queryable, charIds: number[], at: number): Promise<void> {
  if (!charIds.length) return;
  await q.query(
    `insert into notification_setting (character_id, updated_at) select x, $2 from unnest($1::bigint[]) as x on conflict (character_id) do nothing`,
    [charIds, at],
  );
  await q.query(`select character_id from notification_setting where character_id = any($1::bigint[]) order by character_id for update`, [charIds]);
}

/** 记下线时刻（离线摘要的缺省起点） */
export async function setLastOffline(q: Queryable, charId: number, at: number): Promise<void> {
  await q.query(
    `insert into notification_setting (character_id, last_offline_at, updated_at) values ($1, $2, $2)
     on conflict (character_id) do update set last_offline_at = excluded.last_offline_at, updated_at = excluded.updated_at`,
    [charId, at],
  );
}

// —— 站内通知 ——

/** 同一合并键在窗口内（按首发时刻）的那条，加锁 */
export async function mergeTarget(q: Queryable, charId: number, mergeKey: string, since: number): Promise<NotificationRow | null> {
  const [r] = await q.query<NotificationRow>(
    `select * from notification where character_id = $1 and merge_key = $2 and created_at > $3 order by id desc limit 1 for update`,
    [charId, mergeKey, since],
  );
  return r ? normNote(r) : null;
}

export async function insertNotification(
  q: Queryable,
  n: { charId: number; type: string; level: string; title: string; text: string; goto: string | null; data: Record<string, unknown>; mergeKey: string | null; at: number },
): Promise<NotificationRow> {
  const [r] = await q.query<NotificationRow>(
    `insert into notification (character_id, type, level, title, text, goto, data, merge_key, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $9) returning *`,
    [n.charId, n.type, n.level, n.title, n.text, n.goto, JSON.stringify(n.data), n.mergeKey, n.at],
  );
  return normNote(r);
}

/** GM 全服公告与操作记录同一事务写入。 */
export async function insertAnnouncement(q: Queryable, n: { title: string; text: string; level: string; auditId: number; at: number }): Promise<NotificationRow[]> {
  const rows = await q.query<NotificationRow>(
    `insert into notification (character_id, type, level, title, text, data, created_at, updated_at)
     select c.id, 'system', $1, $2, $3, jsonb_build_object('gmAuditId', $4::bigint), $5, $5
     from character c join account a on a.id = c.account_id where a.status = 'active' and c.delete_requested_at is null returning *`,
    [n.level, n.title, n.text, n.auditId, n.at],
  );
  return rows.map(normNote);
}

/** 合并：计数 +1，内容换成最新的，重新标为未读 */
export async function bumpNotification(
  q: Queryable,
  id: number,
  n: { title: string; text: string; goto: string | null; data: Record<string, unknown>; at: number },
): Promise<NotificationRow> {
  const [r] = await q.query<NotificationRow>(
    `update notification set count = count + 1, title = $2, text = $3, goto = coalesce($4, goto), data = $5::jsonb,
       read_at = null, updated_at = $6 where id = $1 returning *`,
    [id, n.title, n.text, n.goto, JSON.stringify(n.data), n.at],
  );
  return normNote(r);
}

export async function notificationById(q: Queryable, id: number): Promise<NotificationRow | null> {
  const [r] = await q.query<NotificationRow>(`select * from notification where id = $1`, [id]);
  return r ? normNote(r) : null;
}

export async function listNotifications(
  q: Queryable,
  charId: number,
  f: { before?: number; limit: number; level?: string; type?: string; unreadOnly?: boolean },
): Promise<NotificationRow[]> {
  const where = ['character_id = $1'];
  const args: unknown[] = [charId];
  if (f.before != null) where.push(`id < $${args.push(f.before)}`);
  if (f.level) where.push(`level = $${args.push(f.level)}`);
  if (f.type) where.push(`type = $${args.push(f.type)}`);
  if (f.unreadOnly) where.push('read_at is null');
  const rows = await q.query<NotificationRow>(`select * from notification where ${where.join(' and ')} order by id desc limit $${args.push(f.limit)}`, args);
  return rows.map(normNote);
}

export async function unreadCount(q: Queryable, charId: number): Promise<number> {
  const [r] = await q.query<{ n: number }>(`select count(*)::int as n from notification where character_id = $1 and read_at is null`, [charId]);
  return Number(r?.n ?? 0);
}

/** 标为已读，返回实际变化的编号 */
export async function markRead(q: Queryable, charId: number, ids: number[] | 'all', at: number): Promise<number[]> {
  const rows =
    ids === 'all'
      ? await q.query<{ id: number }>(`update notification set read_at = $2 where character_id = $1 and read_at is null returning id`, [charId, at])
      : await q.query<{ id: number }>(
          `update notification set read_at = $2 where character_id = $1 and read_at is null and id = any($3::bigint[]) returning id`,
          [charId, at, ids],
        );
  return rows.map((r) => Number(r.id)).sort((a, b) => a - b);
}

/** 某段时间内某几类的通知（离线摘要用） */
export async function notificationsBetween(q: Queryable, charId: number, since: number, until: number, types: string[] | null, limit: number): Promise<NotificationRow[]> {
  const rows = await q.query<NotificationRow>(
    `select * from notification where character_id = $1 and updated_at > $2 and updated_at <= $3 ${types ? 'and type = any($5::text[])' : ''}
     order by id desc limit $4`,
    types ? [charId, since, until, limit, types] : [charId, since, until, limit],
  );
  return rows.map(normNote);
}

/** 带“资产损失”标记（data.loss）的通知 */
export async function lossNotificationsBetween(q: Queryable, charId: number, since: number, until: number, limit: number): Promise<NotificationRow[]> {
  const rows = await q.query<NotificationRow>(
    `select * from notification where character_id = $1 and created_at > $2 and created_at <= $3 and data ? 'loss' order by id desc limit $4`,
    [charId, since, until, limit],
  );
  return rows.map(normNote);
}

/** 战报（battle_report.owner_ids 含该角色）：只取编号、星系、时刻，不读大负载 */
export async function reportsBetween(q: Queryable, charId: number, since: number, until: number, limit: number): Promise<{ id: number; system_id: number; created_at: number }[]> {
  const rows = await q.query<{ id: number; system_id: number; created_at: number }>(
    `select id, system_id, created_at from battle_report where owner_ids @> $1::jsonb and created_at > $2 and created_at <= $3 order by id desc limit $4`,
    [JSON.stringify([charId]), since, until, limit],
  );
  return rows.map((r) => ({ id: Number(r.id), system_id: Number(r.system_id), created_at: Number(r.created_at) }));
}

/** 过期清理 */
export async function purgeBefore(q: Queryable, before: number): Promise<number> {
  const rows = await q.query<{ id: number }>(`delete from notification where updated_at < $1 returning id`, [before]);
  return rows.length;
}

/** 站内通知统计（GM 用） */
export async function notificationStats(q: Queryable): Promise<{ total: number; unread: number; characters: number }> {
  const [r] = await q.query<{ total: number; unread: number; characters: number }>(
    `select count(*)::int as total, count(*) filter (where read_at is null)::int as unread, count(distinct character_id)::int as characters from notification`,
  );
  return { total: Number(r?.total ?? 0), unread: Number(r?.unread ?? 0), characters: Number(r?.characters ?? 0) };
}
