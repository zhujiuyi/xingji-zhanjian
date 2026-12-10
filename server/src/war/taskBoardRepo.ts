import type { Queryable } from '../db/db';
import type { TaskBoardDeliverResult } from '@xj/shared/war/types';

/**
 * 势力任务板的仓储（M6 任务 20；迁移 0044 task_board_entry / task_board_participant）。
 */

const num = (v: unknown): number => Number(v);
const numOrNull = (v: unknown): number | null => (v == null ? null : Number(v));

export interface EntryRow {
  id: number;
  polity: string;
  kind: string;
  title: string;
  system_id: number | null;
  planet_id: number | null;
  goal: number;
  progress: number;
  reward_contribution: number;
  reward_coins: number;
  procurement_id: number | null;
  need_key: string | null;
  params: Record<string, unknown>;
  status: 'open' | 'done' | 'expired';
  created_at: number;
  expires_at: number | null;
}
const norm = (r: EntryRow): EntryRow => ({
  ...r,
  id: num(r.id),
  system_id: numOrNull(r.system_id),
  planet_id: numOrNull(r.planet_id),
  goal: Number(r.goal),
  progress: Number(r.progress),
  reward_contribution: num(r.reward_contribution),
  reward_coins: num(r.reward_coins),
  procurement_id: numOrNull(r.procurement_id),
  params: typeof r.params === 'string' ? JSON.parse(r.params) : (r.params ?? {}),
  created_at: num(r.created_at),
  expires_at: numOrNull(r.expires_at),
});

export interface NewEntry {
  polity: string;
  kind: string;
  title: string;
  systemId?: number | null;
  planetId?: number | null;
  goal?: number;
  rewardContribution: number;
  rewardCoins: number;
  procurementId?: number;
  needKey?: string | null;
  params?: Record<string, unknown>;
  at: number;
  expiresAt?: number | null;
}

/** 新建条目；同一需要已有进行中的条目时不建，返回 null */
export async function insertEntry(q: Queryable, e: NewEntry): Promise<number | null> {
  const [r] = await q.query<{ id: number }>(
    `insert into task_board_entry (polity, kind, title, system_id, planet_id, goal, reward_contribution, reward_coins, need_key, params, created_at, expires_at, procurement_id)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $13) on conflict do nothing returning id`,
    [e.polity, e.kind, e.title, e.systemId ?? null, e.planetId ?? null, e.goal ?? 1, e.rewardContribution, e.rewardCoins, e.needKey ?? null, JSON.stringify(e.params ?? {}), e.at, e.expiresAt ?? null, e.procurementId ?? null],
  );
  return r ? num(r.id) : null;
}

export async function entryById(q: Queryable, id: number, lock = false): Promise<EntryRow | null> {
  const [r] = await q.query<EntryRow>(`select * from task_board_entry where id = $1${lock ? ' for update' : ''}`, [id]);
  return r ? norm(r) : null;
}

export async function procurementEntry(q: Queryable, contractId: number): Promise<EntryRow | null> {
  const [r] = await q.query<EntryRow>(`select * from task_board_entry where procurement_id = $1`, [contractId]);
  return r ? norm(r) : null;
}

export async function openEntries(q: Queryable, polity: string, now: number, kind?: string): Promise<EntryRow[]> {
  return (await q.query<EntryRow>(`
    select * from task_board_entry
    where polity = $1 and status = 'open' and (expires_at is null or expires_at > $2) and ($3::text is null or kind = $3)
    order by id`, [polity, now, kind ?? null])).map(norm);
}

export async function activeBorderCampaign(q: Queryable, polity: string, rival: string, systemId: number, now: number): Promise<EntryRow | null> {
  const [row] = await q.query<EntryRow>(`select * from task_board_entry
    where polity=$1 and need_key=$2 and kind='borderCampaign' and system_id=$3
      and status='open' and coalesce((params->>'startsAt')::bigint,created_at) <= $4 and expires_at > $4 for update`, [polity, `campaign:${rival}`, systemId, now]);
  return row ? norm(row) : null;
}

export async function liveNeeds(q: Queryable, kind: string, now: number, filter: { polity?: string; system?: number; planet?: number } = {}): Promise<EntryRow[]> {
  return (await q.query<EntryRow>(`select * from task_board_entry where status='open' and params->>'need'=$1
    and (expires_at is null or expires_at>$2) and ($3::text is null or polity=$3)
    and ($4::bigint is null or system_id=$4) and ($5::bigint is null or planet_id=$5) order by id for update`,
    [kind, now, filter.polity ?? null, filter.system ?? null, filter.planet ?? null])).map(norm);
}

/** 已经交齐的开发物资目标继续占据该目标等级的名额。 */
export async function constructionExists(q: Queryable, polity: string, key: string): Promise<boolean> {
  return (await q.query(`select id from task_board_entry where polity=$1 and need_key=$2 and status in ('open','done') limit 1`, [polity, key])).length > 0;
}

/** 某势力今天（UTC 日）建的系统任务数 */
export async function createdSince(q: Queryable, polity: string, since: number): Promise<number> {
  const [r] = await q.query<{ n: number }>(`select count(*)::int as n from task_board_entry where polity = $1 and created_at >= $2`, [polity, since]);
  return num(r?.n ?? 0);
}

export async function setProgress(q: Queryable, id: number, progress: number): Promise<void> {
  await q.query(`update task_board_entry set progress = $2 where id = $1`, [id, progress]);
}

export async function closeEntry(q: Queryable, id: number, status: 'done' | 'expired', at: number): Promise<void> {
  await q.query(`update task_board_entry set status = $2, done_at = $3 where id = $1`, [id, status, at]);
}

export async function expireEntries(q: Queryable, now: number): Promise<number> {
  return (await q.query(`update task_board_entry set status = 'expired', done_at = $1 where status = 'open' and expires_at is not null and expires_at <= $1 returning id`, [now])).length;
}

/** 从贡献流水读取当天已经入账的物资交付贡献，跨效忠势力累加。 */
export async function deliveryContributionSince(q: Queryable, charId: number, since: number): Promise<number> {
  const [r] = await q.query<{ n: number }>(`
    select coalesce(sum(l.delta_cumulative), 0)::bigint as n
    from contribution_account a
    join contribution_ledger l on l.account_key = concat(a.owner_type, ':', a.owner_id, ':', a.faction_key)
    join task_board_entry e on e.id = l.ref_id
    where a.owner_type = 'character' and a.owner_id = $1 and l.at >= $2 and l.ref_type = 'taskBoard'
      and l.delta_cumulative > 0 and e.kind = 'nationTask' and e.params->>'need' = 'deliver'`, [charId, since]);
  return num(r?.n ?? 0);
}

/** 插入成功返回 null，已有回执时返回原请求和结果。 */
export async function claimDelivery(q: Queryable, charId: number, requestId: string, requestKey: string): Promise<{ request_key: string; result: TaskBoardDeliverResult } | null> {
  const [inserted] = await q.query(`
    insert into task_board_delivery_receipt (character_id, request_id, request_key)
    values ($1, $2, $3) on conflict do nothing returning request_id`, [charId, requestId, requestKey]);
  if (inserted) return null;
  const [receipt] = await q.query<{ request_key: string; result: TaskBoardDeliverResult }>(`
    select request_key, result from task_board_delivery_receipt where character_id = $1 and request_id = $2`, [charId, requestId]);
  return receipt;
}

export async function finishDelivery(q: Queryable, charId: number, requestId: string, result: TaskBoardDeliverResult): Promise<void> {
  await q.query(`update task_board_delivery_receipt set result = $3::jsonb where character_id = $1 and request_id = $2`, [charId, requestId, JSON.stringify(result)]);
}

export async function join(q: Queryable, entryId: number, charId: number, at: number): Promise<void> {
  await q.query(`insert into task_board_participant (entry_id, character_id, joined_at) values ($1, $2, $3) on conflict do nothing`, [entryId, charId, at]);
}

export async function leave(q: Queryable, entryId: number, charId: number): Promise<void> {
  await q.query(`delete from task_board_participant where entry_id = $1 and character_id = $2`, [entryId, charId]);
}

export async function addShare(q: Queryable, entryId: number, charId: number, share: number, at: number): Promise<void> {
  await q.query(
    `insert into task_board_participant (entry_id, character_id, share, joined_at) values ($1, $2, $3, $4) on conflict (entry_id, character_id) do update set share = task_board_participant.share + excluded.share`,
    [entryId, charId, share, at],
  );
}

export async function participants(q: Queryable, entryId: number): Promise<{ character_id: number; share: number }[]> {
  return (await q.query<{ character_id: number; share: number }>(`select character_id, share from task_board_participant where entry_id = $1 order by character_id`, [entryId])).map((r) => ({
    character_id: num(r.character_id),
    share: Number(r.share),
  }));
}

export async function participantCounts(q: Queryable, entryIds: number[], charId: number): Promise<Map<number, { n: number; mine: boolean }>> {
  if (!entryIds.length) return new Map();
  const rows = await q.query<{ entry_id: number; n: number; mine: boolean }>(
    `select entry_id, count(*)::int as n, bool_or(character_id = $2) as mine from task_board_participant where entry_id = any($1::bigint[]) group by entry_id`,
    [entryIds, charId],
  );
  return new Map(rows.map((r) => [num(r.entry_id), { n: num(r.n), mine: !!r.mine }]));
}

/** 角色实际效忠的势力键（没改过效忠的按出身势力；自由人为 null；同 faction/effectiveLoyalty） */
export async function loyaltyOf(q: Queryable, charId: number): Promise<string | null> {
  const [r] = await q.query<{ loyalty: string | null; origin_faction: string | null; loyalty_changed_at: number | null }>(
    `select loyalty, origin_faction, loyalty_changed_at from character where id = $1`,
    [charId],
  );
  if (!r) return null;
  if (r.loyalty) return r.loyalty;
  return r.loyalty_changed_at == null ? r.origin_faction : null;
}

/** 玩家势力设置里的系统任务游戏币比例（缺省 1） */
export async function pfTaskRewardRatio(q: Queryable, factionId: number): Promise<number> {
  const [r] = await q.query<{ settings: Record<string, unknown> | string | null }>(`select settings from player_faction where id = $1`, [factionId]);
  const s = typeof r?.settings === 'string' ? JSON.parse(r.settings) : (r?.settings ?? {});
  return typeof s.taskRewardRatio === 'number' ? s.taskRewardRatio : 1;
}

/** 玩家势力成员数 */
export async function pfMemberCount(q: Queryable, key: string): Promise<number> {
  const [r] = await q.query<{ n: number }>(`select count(*)::int as n from character where loyalty = $1`, [key]);
  return num(r?.n ?? 0);
}

/** 玩家势力舰队（远征补给判断） */
export async function pfFleetsSupply(q: Queryable, ownerId: number): Promise<{ id: number; system_id: number; supply: number }[]> {
  return (await q.query<{ id: number; system_id: number; supply: number }>(`select id, system_id, supply from fleet where owner_id = $1 order by id`, [ownerId])).map((r) => ({
    id: num(r.id),
    system_id: num(r.system_id),
    supply: Number(r.supply),
  }));
}

/** 玩家势力仓库里某物品的数量 */
export async function pfHangarQty(q: Queryable, factionId: number, typeKey: string): Promise<number> {
  const [r] = await q.query<{ n: number }>(
    `select coalesce(sum(quantity), 0)::bigint as n from item where location_type = 'factionHangar' and owner_type = 'playerFaction' and owner_id = $1 and type_key = $2`,
    [factionId, typeKey],
  );
  return num(r?.n ?? 0);
}
