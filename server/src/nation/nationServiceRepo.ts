import type { FoundingKind, NationCorpRole, NationPost, NationStatus, NationSuperShipyardState } from '@xj/shared/nation/types';
import type { Queryable } from '../db/db';

/**
 * 玩家势力的仓储层（M6 任务 5；表 player_faction、player_faction_post 见迁移 0025，nation_corp、nation_application、nation_founding、
 * nation_treasury_log、nation_price 见 0029）。SQL 只出现在仓储文件里（本文件、foundingRepo、treasuryRepo）。
 */

const json = <T>(v: unknown): T => (typeof v === 'string' ? (JSON.parse(v) as T) : (v as T));
const numOrNull = (v: unknown): number | null => (v == null ? null : Number(v));

/** 领袖设定（settings 列）：配额周价、借用日价、系统任务奖励比例（任务 6、20 读） */
export interface NationSettings {
  accent?:string;
  quotaPerWeek?: number;
  loanPerDay?: number;
  taskRewardRatio?: number;
  materialDeliveryPayRatio?: number;
}

export interface PlayerFactionRow {
  id: number;
  name: string;
  leader_id: number;
  main_corp_id: number;
  rank_names: string[];
  status: NationStatus;
  founding_kind: FoundingKind;
  origin_faction: string | null;
  core_structure_id: number | null;
  core_planet_id: number | null;
  core_destroyed_at: number | null;
  settings: NationSettings;
  upkeep_day: number | null;
  wage_day: number | null;
  arrears: number;
  founded_at: number;
  ended_at: number | null;
  super_shipyard_state: NationSuperShipyardState | null;
  super_shipyard_ends_at: number | null;
  abdicate_to: number | null;
  abdicate_expires_at: number | null;
  created_at: number;
  updated_at: number;
}

function normFaction(r: PlayerFactionRow): PlayerFactionRow {
  return {
    ...r,
    id: Number(r.id),
    leader_id: Number(r.leader_id),
    main_corp_id: Number(r.main_corp_id),
    rank_names: json<string[]>(r.rank_names) ?? [],
    core_structure_id: numOrNull(r.core_structure_id),
    core_planet_id: numOrNull(r.core_planet_id),
    core_destroyed_at: numOrNull(r.core_destroyed_at),
    settings: json<NationSettings>(r.settings) ?? {},
    upkeep_day: numOrNull(r.upkeep_day),
    wage_day: numOrNull(r.wage_day),
    arrears: Number(r.arrears),
    founded_at: Number(r.founded_at),
    ended_at: numOrNull(r.ended_at),
    super_shipyard_ends_at: numOrNull(r.super_shipyard_ends_at),
    abdicate_to: numOrNull(r.abdicate_to),
    abdicate_expires_at: numOrNull(r.abdicate_expires_at),
    created_at: Number(r.created_at),
    updated_at: Number(r.updated_at),
  };
}

export async function allFactions(q: Queryable): Promise<PlayerFactionRow[]> {
  return (await q.query<PlayerFactionRow>(`select * from player_faction order by id`)).map(normFaction);
}

export async function factionById(q: Queryable, id: number, lock = false): Promise<PlayerFactionRow | null> {
  const [r] = await q.query<PlayerFactionRow>(`select * from player_faction where id = $1${lock ? ' for update' : ''}`, [id]);
  return r ? normFaction(r) : null;
}

export async function activeFactionByName(q: Queryable, name: string): Promise<PlayerFactionRow | null> {
  const [r] = await q.query<PlayerFactionRow>(`select * from player_faction where name = $1 and status = 'active'`, [name]);
  return r ? normFaction(r) : null;
}

export async function insertFaction(
  q: Queryable,
  f: { name: string; leaderId: number; mainCorpId: number; rankNames: string[]; kind: FoundingKind; origin: string | null; coreStructureId: number; corePlanetId: number; at: number },
): Promise<PlayerFactionRow> {
  const [r] = await q.query<PlayerFactionRow>(
    `insert into player_faction (name, leader_id, main_corp_id, rank_names, founding_kind, origin_faction, core_structure_id, core_planet_id, founded_at, created_at, updated_at)
     values ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $9, $9) returning *`,
    [f.name, f.leaderId, f.mainCorpId, JSON.stringify(f.rankNames), f.kind, f.origin, f.coreStructureId, f.corePlanetId, f.at],
  );
  return normFaction(r);
}

const FACTION_COLS = [
  'name',
  'leader_id',
  'rank_names',
  'status',
  'core_structure_id',
  'core_planet_id',
  'core_destroyed_at',
  'settings',
  'ended_at',
  'super_shipyard_state',
  'super_shipyard_ends_at',
  'abdicate_to',
  'abdicate_expires_at',
] as const;
export type FactionPatch = Partial<Pick<PlayerFactionRow, (typeof FACTION_COLS)[number]>>;

export async function updateFaction(q: Queryable, id: number, patch: FactionPatch, at: number): Promise<void> {
  const sets: string[] = [];
  const vals: unknown[] = [id];
  for (const c of FACTION_COLS) {
    if (!(c in patch)) continue;
    const isJson = c === 'rank_names' || c === 'settings';
    vals.push(isJson ? JSON.stringify(patch[c]) : patch[c]);
    sets.push(`${c} = $${vals.length}${isJson ? '::jsonb' : ''}`);
  }
  if (!sets.length) return;
  vals.push(at);
  await q.query(`update player_faction set ${sets.join(', ')}, updated_at = $${vals.length} where id = $1`, vals);
}

/** 加装中且到期的超级船坞 */
export async function shipyardsDue(q: Queryable, at: number): Promise<number[]> {
  const rows = await q.query<{ id: number }>(
    `select id from player_faction where status = 'active' and super_shipyard_state = 'deploying' and super_shipyard_ends_at <= $1 order by id`,
    [at],
  );
  return rows.map((r) => Number(r.id));
}

// —— 军团 ——

export interface NationCorpRow {
  corp_id: number;
  name: string;
  ticker: string;
  leader_id: number;
  leader_name: string;
  role: NationCorpRole;
  joined_at: number;
  member_count: number;
}

/** 势力里的全部军团（军团 faction_key = 势力键；没有 nation_corp 行的按附庸、加入时刻取建团时刻） */
export async function corpsOfFaction(q: Queryable, factionId: number, key: string): Promise<NationCorpRow[]> {
  const rows = await q.query<NationCorpRow>(
    `select c.id as corp_id, c.name, c.ticker, c.leader_id, ch.name as leader_name,
            coalesce(n.role, 'vassal') as role, coalesce(n.joined_at, c.created_at) as joined_at,
            (select count(*)::int from corp_member m where m.corp_id = c.id) as member_count
       from corp c join character ch on ch.id = c.leader_id
       left join nation_corp n on n.corp_id = c.id and n.faction_id = $1
      where c.faction_key = $2 and c.disbanded_at is null
      order by coalesce(n.role, 'vassal') = 'vassal', c.id`,
    [factionId, key],
  );
  return rows.map((r) => ({ ...r, corp_id: Number(r.corp_id), leader_id: Number(r.leader_id), joined_at: Number(r.joined_at), member_count: Number(r.member_count) }));
}

export async function upsertNationCorp(q: Queryable, corpId: number, factionId: number, role: NationCorpRole, at: number): Promise<void> {
  await q.query(
    `insert into nation_corp (corp_id, faction_id, role, joined_at) values ($1, $2, $3, $4)
     on conflict (corp_id) do update set faction_id = excluded.faction_id, role = excluded.role, joined_at = excluded.joined_at`,
    [corpId, factionId, role, at],
  );
}

export async function deleteNationCorp(q: Queryable, corpId: number): Promise<void> {
  await q.query(`delete from nation_corp where corp_id = $1`, [corpId]);
}

export async function deleteNationCorpsOf(q: Queryable, factionId: number): Promise<void> {
  await q.query(`delete from nation_corp where faction_id = $1`, [factionId]);
}

/** 改军团的势力键（军团模块的 updateCorp 不含这一列；建国、加入、退出、瓦解用） */
export async function setCorpFaction(q: Queryable, corpId: number, key: string, at: number): Promise<void> {
  await q.query(`update corp set faction_key = $2, updated_at = $3 where id = $1`, [corpId, key, at]);
}

/** 全部效忠某势力键的角色 */
export async function loyalCharIds(q: Queryable, key: string): Promise<number[]> {
  const rows = await q.query<{ id: number }>(`select id from character where loyalty = $1 order by id`, [key]);
  return rows.map((r) => Number(r.id));
}

/** 角色名 */
export async function charNames(q: Queryable, ids: number[]): Promise<Map<number, string>> {
  if (!ids.length) return new Map();
  const rows = await q.query<{ id: number; name: string }>(`select id, name from character where id = any($1::bigint[])`, [ids]);
  return new Map(rows.map((r) => [Number(r.id), r.name]));
}

/** 角色当前效忠（直接读列；未初始化的新角色为 null） */
export async function loyaltyColumn(q: Queryable, charId: number): Promise<string | null> {
  const [r] = await q.query<{ loyalty: string | null }>(`select loyalty from character where id = $1`, [charId]);
  return r?.loyalty ?? null;
}

/** 角色和军团的对应（NationUpdate 推送用） */
export async function corpOfChar(q: Queryable, charId: number): Promise<number | null> {
  const [r] = await q.query<{ corp_id: number }>(`select corp_id from corp_member where character_id = $1`, [charId]);
  return r ? Number(r.corp_id) : null;
}

/** 成员各自持有的职位预设 key（建国换算的职位档用） */
export async function memberPresets(q: Queryable, corpId: number): Promise<{ charId: number; name: string; presets: (string | null)[] }[]> {
  const members = await q.query<{ character_id: number; name: string; role_ids: unknown }>(
    `select m.character_id, c.name, m.role_ids from corp_member m join character c on c.id = m.character_id where m.corp_id = $1 order by m.joined_at, m.character_id`,
    [corpId],
  );
  const roles = await q.query<{ id: number; preset: string | null }>(`select id, preset from corp_role where corp_id = $1`, [corpId]);
  const presetOf = new Map(roles.map((r) => [Number(r.id), r.preset]));
  return members.map((m) => ({
    charId: Number(m.character_id),
    name: m.name,
    presets: (json<number[]>(m.role_ids) ?? []).map((id) => presetOf.get(Number(id)) ?? null),
  }));
}

// —— 职务 ——

export interface PostRow {
  faction_id: number;
  character_id: number;
  post: NationPost;
  daily_limit: number | null;
  withdrawn_day: number | null;
  withdrawn: number;
  appointed_at: number;
}

const normPost = (r: PostRow): PostRow => ({
  ...r,
  faction_id: Number(r.faction_id),
  character_id: Number(r.character_id),
  daily_limit: numOrNull(r.daily_limit),
  withdrawn_day: numOrNull(r.withdrawn_day),
  withdrawn: Number(r.withdrawn),
  appointed_at: Number(r.appointed_at),
});

export async function postsOf(q: Queryable, factionId: number): Promise<PostRow[]> {
  return (await q.query<PostRow>(`select * from player_faction_post where faction_id = $1 order by post, character_id`, [factionId])).map(normPost);
}

export async function postOf(q: Queryable, factionId: number, charId: number, post: NationPost, lock = false): Promise<PostRow | null> {
  const [r] = await q.query<PostRow>(`select * from player_faction_post where faction_id = $1 and character_id = $2 and post = $3${lock ? ' for update' : ''}`, [
    factionId,
    charId,
    post,
  ]);
  return r ? normPost(r) : null;
}

export async function upsertPost(q: Queryable, factionId: number, charId: number, post: NationPost, dailyLimit: number | null, at: number): Promise<void> {
  await q.query(
    `insert into player_faction_post (faction_id, character_id, post, daily_limit, appointed_at) values ($1, $2, $3, $4, $5)
     on conflict (faction_id, character_id, post) do update set daily_limit = excluded.daily_limit`,
    [factionId, charId, post, dailyLimit, at],
  );
}

export async function deletePost(q: Queryable, factionId: number, charId: number, post: NationPost): Promise<number> {
  const rows = await q.query(`delete from player_faction_post where faction_id = $1 and character_id = $2 and post = $3 returning post`, [factionId, charId, post]);
  return rows.length;
}

export async function deletePostsOfChar(q: Queryable, factionId: number, charId: number): Promise<void> {
  await q.query(`delete from player_faction_post where faction_id = $1 and character_id = $2`, [factionId, charId]);
}

export async function deletePostsOf(q: Queryable, factionId: number): Promise<void> {
  await q.query(`delete from player_faction_post where faction_id = $1`, [factionId]);
}

export async function addWithdrawn(q: Queryable, factionId: number, charId: number, day: number, amount: number): Promise<void> {
  await q.query(
    `update player_faction_post set withdrawn = case when withdrawn_day = $3 then withdrawn + $4 else $4 end, withdrawn_day = $3
      where faction_id = $1 and character_id = $2 and post = 'treasury'`,
    [factionId, charId, day, amount],
  );
}

// —— 申请 ——

export interface ApplicationRow {
  id: number;
  faction_id: number;
  corp_id: number;
  status: 'open' | 'approved' | 'rejected' | 'cancelled';
  created_at: number;
  decided_at: number | null;
}

const normApp = (r: ApplicationRow): ApplicationRow => ({ ...r, id: Number(r.id), faction_id: Number(r.faction_id), corp_id: Number(r.corp_id), created_at: Number(r.created_at), decided_at: numOrNull(r.decided_at) });

export async function openApplicationOfCorp(q: Queryable, corpId: number, lock = false): Promise<ApplicationRow | null> {
  const [r] = await q.query<ApplicationRow>(`select * from nation_application where corp_id = $1 and status = 'open'${lock ? ' for update' : ''}`, [corpId]);
  return r ? normApp(r) : null;
}

export async function openApplicationsOf(q: Queryable, factionId: number): Promise<ApplicationRow[]> {
  return (await q.query<ApplicationRow>(`select * from nation_application where faction_id = $1 and status = 'open' order by id`, [factionId])).map(normApp);
}

export async function insertApplication(q: Queryable, factionId: number, corpId: number, at: number): Promise<ApplicationRow> {
  const [r] = await q.query<ApplicationRow>(`insert into nation_application (faction_id, corp_id, created_at) values ($1, $2, $3) returning *`, [factionId, corpId, at]);
  return normApp(r);
}

export async function closeApplication(q: Queryable, id: number, status: ApplicationRow['status'], at: number): Promise<void> {
  await q.query(`update nation_application set status = $2, decided_at = $3 where id = $1 and status = 'open'`, [id, status, at]);
}

export async function closeApplicationsOf(q: Queryable, factionId: number, at: number): Promise<void> {
  await q.query(`update nation_application set status = 'cancelled', decided_at = $2 where faction_id = $1 and status = 'open'`, [factionId, at]);
}

/** 申请列表用的军团信息 */
export async function corpBriefs(q: Queryable, corpIds: number[]): Promise<Map<number, { name: string; ticker: string; leaderId: number; leaderName: string; faction: string; members: number }>> {
  if (!corpIds.length) return new Map();
  const rows = await q.query<{ id: number; name: string; ticker: string; leader_id: number; leader_name: string; faction_key: string; members: number }>(
    `select c.id, c.name, c.ticker, c.leader_id, ch.name as leader_name, c.faction_key,
            (select count(*)::int from corp_member m where m.corp_id = c.id) as members
       from corp c join character ch on ch.id = c.leader_id where c.id = any($1::bigint[])`,
    [corpIds],
  );
  return new Map(
    rows.map((r) => [Number(r.id), { name: r.name, ticker: r.ticker, leaderId: Number(r.leader_id), leaderName: r.leader_name, faction: r.faction_key, members: Number(r.members) }]),
  );
}
