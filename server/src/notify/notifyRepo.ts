import type { Queryable } from '../db/db';

/**
 * 离线通知的仓储层（M6 任务 10；表在迁移 0025：notification、notification_setting、push_subscription、notify_outbox）。
 * 只有这里写 SQL；调用方负责事务。
 */

const json = <T>(v: unknown): T => (typeof v === 'string' ? (JSON.parse(v) as T) : (v as T));

export interface NotificationRow {
  id: number;
  character_id: number;
  type: string;
  level: string;
  title: string;
  text: string;
  external_text: string | null;
  goto: string | null;
  data: Record<string, unknown>;
  merge_key: string | null;
  count: number;
  pushed: string[];
  push_failed: string[];
  read_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface SettingRow {
  character_id: number;
  matrix: Record<string, string[]>;
  preset: string;
  dnd_start: number;
  dnd_end: number;
  dnd_tz_offset: number;
  dnd_urgent: boolean;
  min_level: string;
  always_external: boolean;
  last_offline_at: number | null;
  updated_at: number;
}

export interface PushSubRow {
  id: number;
  character_id: number;
  endpoint: string;
  p256dh: string;
  auth: string;
  label: string;
  created_at: number;
  last_ok_at: number | null;
  fail_count: number;
}

export interface OutboxRow {
  id: number;
  notification_id: number | null;
  character_id: number;
  channel: 'email' | 'push';
  subscription_id: number | null;
  payload: Record<string, unknown>;
  attempts: number;
  next_at: number;
  status: 'pending' | 'sent' | 'failed' | 'dropped';
  last_error: string | null;
  created_at: number;
  sent_at: number | null;
}

const normNote = (r: NotificationRow): NotificationRow => ({
  ...r,
  data: json(r.data) ?? {},
  pushed: json(r.pushed) ?? [],
  push_failed: json(r.push_failed) ?? [],
});
const normSetting = (r: SettingRow): SettingRow => ({ ...r, matrix: json(r.matrix) ?? {} });
const normOutbox = (r: OutboxRow): OutboxRow => ({ ...r, payload: json(r.payload) ?? {} });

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

/** 账号邮箱（账号已激活 = 视为已验证，M6 规格缺口 13） */
export async function emailOf(q: Queryable, charId: number): Promise<{ email: string; active: boolean } | null> {
  const [r] = await q.query<{ email: string; status: string }>(
    `select a.email, a.status from character c join account a on a.id = c.account_id where c.id = $1`,
    [charId],
  );
  return r ? { email: r.email, active: r.status === 'active' } : null;
}

// —— 设置 ——

export async function settingOf(q: Queryable, charId: number): Promise<SettingRow | null> {
  const [r] = await q.query<SettingRow>(`select * from notification_setting where character_id = $1`, [charId]);
  return r ? normSetting(r) : null;
}

/** 确保设置行存在（默认值由调用方给），并按编号升序加锁返回 */
export async function lockSettings(
  q: Queryable,
  charIds: number[],
  defaults: { preset: string; dndStart: number; dndEnd: number; dndUrgent: boolean; minLevel: string },
  at: number,
): Promise<Map<number, SettingRow>> {
  const out = new Map<number, SettingRow>();
  if (!charIds.length) return out;
  await q.query(
    `insert into notification_setting (character_id, preset, dnd_start, dnd_end, dnd_urgent, min_level, updated_at)
     select x, $2, $3, $4, $5, $6, $7 from unnest($1::bigint[]) as x
     on conflict (character_id) do nothing`,
    [charIds, defaults.preset, defaults.dndStart, defaults.dndEnd, defaults.dndUrgent, defaults.minLevel, at],
  );
  const rows = await q.query<SettingRow>(
    `select * from notification_setting where character_id = any($1::bigint[]) order by character_id for update`,
    [charIds],
  );
  for (const r of rows) out.set(Number(r.character_id), normSetting(r));
  return out;
}

export async function upsertSetting(
  q: Queryable,
  charId: number,
  s: { matrix: Record<string, string[]>; preset: string; dndStart: number; dndEnd: number; dndTz: number; dndUrgent: boolean; minLevel: string; alwaysExternal: boolean },
  at: number,
): Promise<void> {
  await q.query(
    `insert into notification_setting (character_id, matrix, preset, dnd_start, dnd_end, dnd_tz_offset, dnd_urgent, min_level, always_external, updated_at)
     values ($1, $2::jsonb, $3, $4, $5, $6, $7, $8, $9, $10)
     on conflict (character_id) do update set matrix = excluded.matrix, preset = excluded.preset, dnd_start = excluded.dnd_start,
       dnd_end = excluded.dnd_end, dnd_tz_offset = excluded.dnd_tz_offset, dnd_urgent = excluded.dnd_urgent, min_level = excluded.min_level,
       always_external = excluded.always_external, updated_at = excluded.updated_at`,
    [charId, JSON.stringify(s.matrix), s.preset, s.dndStart, s.dndEnd, s.dndTz, s.dndUrgent, s.minLevel, s.alwaysExternal, at],
  );
}

/** 记下线时刻（离线摘要的缺省起点） */
export async function setLastOffline(
  q: Queryable,
  charId: number,
  at: number,
  defaults: { preset: string; dndStart: number; dndEnd: number; dndUrgent: boolean; minLevel: string },
): Promise<void> {
  await q.query(
    `insert into notification_setting (character_id, preset, dnd_start, dnd_end, dnd_urgent, min_level, last_offline_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7, $7)
     on conflict (character_id) do update set last_offline_at = excluded.last_offline_at`,
    [charId, defaults.preset, defaults.dndStart, defaults.dndEnd, defaults.dndUrgent, defaults.minLevel, at],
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
  n: { charId: number; type: string; level: string; title: string; text: string; externalText: string | null; goto: string | null; data: Record<string, unknown>; mergeKey: string | null; at: number },
): Promise<NotificationRow> {
  const [r] = await q.query<NotificationRow>(
    `insert into notification (character_id, type, level, title, text, external_text, goto, data, merge_key, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $10) returning *`,
    [n.charId, n.type, n.level, n.title, n.text, n.externalText, n.goto, JSON.stringify(n.data), n.mergeKey, n.at],
  );
  return normNote(r);
}

/** 合并：计数 +1，内容换成最新的，重新标为未读 */
export async function bumpNotification(
  q: Queryable,
  id: number,
  n: { title: string; text: string; externalText: string | null; goto: string | null; data: Record<string, unknown>; at: number },
): Promise<NotificationRow> {
  const [r] = await q.query<NotificationRow>(
    `update notification set count = count + 1, title = $2, text = $3, external_text = $4, goto = coalesce($5, goto), data = $6::jsonb,
       read_at = null, updated_at = $7 where id = $1 returning *`,
    [id, n.title, n.text, n.externalText, n.goto, JSON.stringify(n.data), n.at],
  );
  return normNote(r);
}

/** 给通知的 pushed / push_failed 追加一个渠道（去重） */
export async function addNotificationChannel(q: Queryable, id: number, column: 'pushed' | 'push_failed', channel: string, at: number): Promise<NotificationRow | null> {
  const [r] = await q.query<NotificationRow>(
    `update notification set ${column} = case when ${column} @> $2::jsonb then ${column} else ${column} || $2::jsonb end, updated_at = $3
     where id = $1 returning *`,
    [id, JSON.stringify([channel]), at],
  );
  return r ? normNote(r) : null;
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

/** 过期清理（先删发件箱再删通知，外键） */
export async function purgeBefore(q: Queryable, before: number): Promise<number> {
  await q.query(`delete from notify_outbox where status <> 'pending' and created_at < $1`, [before]);
  await q.query(`update notify_outbox set notification_id = null where notification_id in (select id from notification where updated_at < $1)`, [before]);
  const rows = await q.query<{ id: number }>(`delete from notification where updated_at < $1 returning id`, [before]);
  return rows.length;
}

// —— 推送设备 ——

export async function pushSubsOf(q: Queryable, charId: number): Promise<PushSubRow[]> {
  return q.query<PushSubRow>(`select * from push_subscription where character_id = $1 order by id`, [charId]);
}

export async function pushSubById(q: Queryable, id: number): Promise<PushSubRow | null> {
  const [r] = await q.query<PushSubRow>(`select * from push_subscription where id = $1`, [id]);
  return r ?? null;
}

/** 登记（同一 endpoint 只有一行；换了账号登录的同一浏览器改归新角色） */
export async function upsertPushSub(q: Queryable, s: { charId: number; endpoint: string; p256dh: string; auth: string; label: string; at: number }): Promise<PushSubRow> {
  const [r] = await q.query<PushSubRow>(
    `insert into push_subscription (character_id, endpoint, p256dh, auth, label, created_at) values ($1, $2, $3, $4, $5, $6)
     on conflict (endpoint) do update set character_id = excluded.character_id, p256dh = excluded.p256dh, auth = excluded.auth,
       label = excluded.label, fail_count = 0
     returning *`,
    [s.charId, s.endpoint, s.p256dh, s.auth, s.label, s.at],
  );
  return r;
}

export async function deletePushSub(q: Queryable, charId: number, by: { id?: number; endpoint?: string }): Promise<number[]> {
  const rows =
    by.id != null
      ? await q.query<{ id: number }>(`delete from push_subscription where character_id = $1 and id = $2 returning id`, [charId, by.id])
      : await q.query<{ id: number }>(`delete from push_subscription where character_id = $1 and endpoint = $2 returning id`, [charId, by.endpoint]);
  const ids = rows.map((r) => Number(r.id));
  if (ids.length) await q.query(`update notify_outbox set status = 'dropped', last_error = 'unsubscribed' where status = 'pending' and subscription_id = any($1::bigint[])`, [ids]);
  return ids;
}

export async function pushSubResult(q: Queryable, id: number, ok: boolean, at: number): Promise<void> {
  if (ok) await q.query(`update push_subscription set last_ok_at = $2, fail_count = 0 where id = $1`, [id, at]);
  else await q.query(`update push_subscription set fail_count = fail_count + 1 where id = $1`, [id]);
}

export async function deletePushSubById(q: Queryable, id: number): Promise<void> {
  await q.query(`update notify_outbox set status = 'dropped', last_error = 'subscriptionGone' where status = 'pending' and subscription_id = $1`, [id]);
  await q.query(`delete from push_subscription where id = $1`, [id]);
}

// —— 发件箱 ——

export async function insertOutbox(
  q: Queryable,
  o: { notificationId: number | null; charId: number; channel: 'email' | 'push'; subscriptionId: number | null; payload: Record<string, unknown>; nextAt: number; at: number },
): Promise<number> {
  const [r] = await q.query<{ id: number }>(
    `insert into notify_outbox (notification_id, character_id, channel, subscription_id, payload, next_at, created_at)
     values ($1, $2, $3, $4, $5::jsonb, $6, $7) returning id`,
    [o.notificationId, o.charId, o.channel, o.subscriptionId, JSON.stringify(o.payload), o.nextAt, o.at],
  );
  return Number(r.id);
}

/** 限速计数：过去一小时里该渠道已发出（或排队）的不同通知数（摘要和被丢弃的不算）；以及其中最早的时刻 */
export async function externalSentInWindow(q: Queryable, charId: number, channel: string, since: number): Promise<{ n: number; oldest: number | null }> {
  const [r] = await q.query<{ n: number; oldest: number | null }>(
    `select count(distinct notification_id)::int as n, min(created_at) as oldest from notify_outbox
     where character_id = $1 and channel = $2 and created_at > $3 and status <> 'dropped' and notification_id is not null`,
    [charId, channel, since],
  );
  return { n: Number(r?.n ?? 0), oldest: r?.oldest == null ? null : Number(r.oldest) };
}

/** 排队中的摘要（每人每渠道每台设备最多一条） */
export async function pendingDigest(q: Queryable, charId: number, channel: string, subscriptionId: number | null): Promise<OutboxRow | null> {
  const [r] = await q.query<OutboxRow>(
    `select * from notify_outbox where character_id = $1 and channel = $2 and status = 'pending' and notification_id is null
       and payload ->> 'digest' = 'true' and subscription_id ${subscriptionId == null ? 'is null' : '= $3'} order by id limit 1 for update`,
    subscriptionId == null ? [charId, channel] : [charId, channel, subscriptionId],
  );
  return r ? normOutbox(r) : null;
}

export async function setOutboxPayload(q: Queryable, id: number, payload: Record<string, unknown>): Promise<void> {
  await q.query(`update notify_outbox set payload = $2::jsonb where id = $1`, [id, JSON.stringify(payload)]);
}

/** 到期的待发消息 */
export async function dueOutbox(q: Queryable, at: number, limit: number): Promise<OutboxRow[]> {
  const rows = await q.query<OutboxRow>(`select * from notify_outbox where status = 'pending' and next_at <= $1 order by next_at, id limit $2`, [at, limit]);
  return rows.map(normOutbox);
}

/** 加锁重读一条（只在仍是 pending 时返回） */
export async function lockOutbox(q: Queryable, id: number): Promise<OutboxRow | null> {
  const [r] = await q.query<OutboxRow>(`select * from notify_outbox where id = $1 and status = 'pending' for update`, [id]);
  return r ? normOutbox(r) : null;
}

export async function finishOutbox(
  q: Queryable,
  id: number,
  r: { status: 'pending' | 'sent' | 'failed' | 'dropped'; attempts: number; nextAt?: number; error?: string | null; sentAt?: number | null },
): Promise<void> {
  await q.query(
    `update notify_outbox set status = $2, attempts = $3, next_at = coalesce($4, next_at), last_error = $5, sent_at = coalesce($6, sent_at) where id = $1`,
    [id, r.status, r.attempts, r.nextAt ?? null, r.error ?? null, r.sentAt ?? null],
  );
}

export async function outboxOf(q: Queryable, charId: number): Promise<OutboxRow[]> {
  const rows = await q.query<OutboxRow>(`select * from notify_outbox where character_id = $1 order by id`, [charId]);
  return rows.map(normOutbox);
}

/** 发件箱统计（GM、状态页用） */
export async function outboxStats(q: Queryable): Promise<Record<string, number>> {
  const rows = await q.query<{ status: string; n: number }>(`select status, count(*)::int as n from notify_outbox group by status`);
  return Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
}
