import type { Queryable } from '../db/db';

/**
 * 外交关系与“读玩家势力表”的仓储层（M6 任务 9）。玩家势力的组织由任务 5 实现，这里按骨架约定（迁移 0025）只读
 * player_faction、player_faction_post、character.loyalty、corp_member、corp。
 */

const json = <T>(v: unknown): T => (typeof v === 'string' ? (JSON.parse(v) as T) : (v as T));

export interface DiplomacyRow {
  side_a: string;
  side_b: string;
  state: string;
  since: number;
  until: number | null;
  war_id: number | null;
  vassal_side: string | null;
  terms: Record<string, unknown>;
  updated_at: number;
}

const norm = (r: DiplomacyRow): DiplomacyRow => ({ ...r, terms: json<Record<string, unknown>>(r.terms) ?? {} });

export async function allRelations(q: Queryable): Promise<DiplomacyRow[]> {
  return (await q.query<DiplomacyRow>(`select * from diplomacy order by side_a, side_b`)).map(norm);
}

export async function relationRow(q: Queryable, a: string, b: string, lock = false): Promise<DiplomacyRow | null> {
  const [r] = await q.query<DiplomacyRow>(`select * from diplomacy where side_a = $1 and side_b = $2${lock ? ' for update' : ''}`, [a, b]);
  return r ? norm(r) : null;
}

export async function relationsOf(q: Queryable, party: string): Promise<DiplomacyRow[]> {
  return (await q.query<DiplomacyRow>(`select * from diplomacy where side_a = $1 or side_b = $1 order by updated_at desc`, [party])).map(norm);
}

export async function upsertRelation(
  q: Queryable,
  r: { a: string; b: string; state: string; since: number; until: number | null; warId: number | null; vassalSide: string | null; terms: Record<string, unknown> },
  at: number,
): Promise<void> {
  await q.query(
    `insert into diplomacy (side_a, side_b, state, since, until, war_id, vassal_side, terms, updated_at) values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
     on conflict (side_a, side_b) do update set state = excluded.state, since = excluded.since, until = excluded.until, war_id = excluded.war_id,
       vassal_side = excluded.vassal_side, terms = excluded.terms, updated_at = excluded.updated_at`,
    [r.a, r.b, r.state, r.since, r.until, r.warId, r.vassalSide, JSON.stringify(r.terms ?? {}), at],
  );
}

export async function deleteRelation(q: Queryable, a: string, b: string): Promise<void> {
  await q.query(`delete from diplomacy where side_a = $1 and side_b = $2`, [a, b]);
}

/** 到期的停战期 */
export async function trucesDue(q: Queryable, now: number): Promise<DiplomacyRow[]> {
  return (await q.query<DiplomacyRow>(`select * from diplomacy where state = 'truce' and until is not null and until <= $1`, [now])).map(norm);
}

/** 全部附庸关系（每周缴纳） */
export async function vassalRelations(q: Queryable): Promise<DiplomacyRow[]> {
  return (await q.query<DiplomacyRow>(`select * from diplomacy where state = 'vassal' order by side_a, side_b`)).map(norm);
}

// ———————————————— 玩家势力（任务 5 的表，只读） ————————————————

export interface NationRow {
  id: number;
  name: string;
  leader_id: number;
  main_corp_id: number;
  status: 'active' | 'collapsed' | 'dissolved';
  founding_kind: string;
  origin_faction: string | null;
  core_destroyed_at: number | null;
  founded_at: number;
}

export async function nationById(q: Queryable, id: number, lock = false): Promise<NationRow | null> {
  const [r] = await q.query<NationRow>(
    `select id, name, leader_id, main_corp_id, status, founding_kind, origin_faction, core_destroyed_at, founded_at from player_faction where id = $1${lock ? ' for update' : ''}`,
    [id],
  );
  return r ?? null;
}

export async function setNationEnded(q: Queryable, id: number, status: 'collapsed' | 'dissolved', at: number): Promise<void> {
  await q.query(`update player_faction set status = $2, ended_at = $3, updated_at = $3 where id = $1 and status = 'active'`, [id, status, at]);
}

export async function hasPost(q: Queryable, factionId: number, charId: number, post: string): Promise<boolean> {
  const rows = await q.query<{ n: number }>(`select 1 as n from player_faction_post where faction_id = $1 and character_id = $2 and post = $3`, [factionId, charId, post]);
  return rows.length > 0;
}

/** 角色的效忠（势力键）和所在军团 */
export async function charParties(q: Queryable, charIds: number[]): Promise<{ id: number; loyalty: string | null; corp_id: number | null }[]> {
  if (!charIds.length) return [];
  return q.query<{ id: number; loyalty: string | null; corp_id: number | null }>(
    `select c.id, c.loyalty, m.corp_id from character c left join corp_member m on m.character_id = c.id where c.id = any($1::bigint[])`,
    [charIds],
  );
}

/** 效忠某势力的角色 */
export async function loyalists(q: Queryable, polity: string): Promise<number[]> {
  return (await q.query<{ id: number }>(`select id from character where loyalty = $1 order by id`, [polity])).map((r) => Number(r.id));
}

export async function corpBrief(q: Queryable, corpId: number, lock = false): Promise<{ id: number; name: string; leader_id: number; faction_key: string; disbanded_at: number | null; disband_at: number | null } | null> {
  const [r] = await q.query<{ id: number; name: string; leader_id: number; faction_key: string; disbanded_at: number | null; disband_at: number | null }>(
    `select id, name, leader_id, faction_key, disbanded_at, disband_at from corp where id = $1${lock ? ' for update' : ''}`,
    [corpId],
  );
  return r ?? null;
}

/** 势力编号 → 名称；军团编号 → 名称（外交页签显示） */
export async function namesOf(q: Queryable, nationIds: number[], corpIds: number[]): Promise<{ nations: Map<number, string>; corps: Map<number, string> }> {
  const nations = new Map<number, string>();
  const corps = new Map<number, string>();
  if (nationIds.length)
    for (const r of await q.query<{ id: number; name: string }>(`select id, name from player_faction where id = any($1::bigint[])`, [nationIds])) nations.set(Number(r.id), r.name);
  if (corpIds.length) for (const r of await q.query<{ id: number; name: string }>(`select id, name from corp where id = any($1::bigint[])`, [corpIds])) corps.set(Number(r.id), r.name);
  return { nations, corps };
}
