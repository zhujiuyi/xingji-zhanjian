import type { AllianceStatus, CollectiveDecision } from '@xj/shared/alliance/types';
import type { FactionKey } from '@xj/shared/config/types';
import type { Queryable } from '../db/db';

export interface AllianceRow {
  id: number;
  name: string;
  ticker: string;
  faction_key: FactionKey;
  governing_corp_id: number;
  status: AllianceStatus;
  tax_basis_points: number;
  collective_requested_at: number | null;
  collective_faction_id: number | null;
  collective_until: number | null;
}

export interface AllianceMembership extends AllianceRow {
  joined_at: number;
  exit_at: number | null;
}

export interface AllianceRosterRow {
  corp_id: number;
  corp_name: string;
  leader_id: number;
  leader_name: string;
  joined_at: number;
  exit_at: number | null;
}

export interface AllianceApplicationRow {
  alliance_id: number;
  corp_id: number;
  corp_name: string;
  requested_at: number;
}

export async function lockLabels(q: Queryable): Promise<void> {
  await q.query("select value from server_state where key = 'corp_alliance_labels' for update");
}

export async function labelTaken(q: Queryable, table: 'corp' | 'corp_alliance', name: string, ticker: string): Promise<boolean> {
  const [r] = await q.query<{ taken: boolean }>(`select exists (
    select 1 from ${table} where lower(name) in (lower($1), lower($2)) or lower(ticker) in (lower($1), lower($2))
  ) as taken`, [name, ticker]);
  return r.taken;
}

export async function createAlliance(q: Queryable, p: { name: string; ticker: string; faction: FactionKey; corpId: number; now: number }): Promise<AllianceRow> {
  const [r] = await q.query<AllianceRow>(
    `insert into corp_alliance (name, ticker, faction_key, governing_corp_id, created_at) values ($1, $2, $3, $4, $5) returning *`,
    [p.name, p.ticker, p.faction, p.corpId, p.now],
  );
  return r;
}

export async function byId(q: Queryable, allianceId: number, lock = false): Promise<AllianceRow | null> {
  const [r] = await q.query<AllianceRow>(`select * from corp_alliance where id = $1${lock ? ' for update' : ''}`, [allianceId]);
  return r ?? null;
}

export async function membership(q: Queryable, corpId: number, lock = false): Promise<AllianceMembership | null> {
  const [r] = await q.query<AllianceMembership>(`select a.*, m.joined_at, m.exit_at from corp_alliance_member m
    join corp_alliance a on a.id = m.alliance_id where m.corp_id = $1${lock ? ' for update of a' : ''}`, [corpId]);
  return r ?? null;
}

export async function insertMember(q: Queryable, allianceId: number, corpId: number, now: number): Promise<void> {
  await q.query('insert into corp_alliance_member (alliance_id, corp_id, joined_at) values ($1, $2, $3)', [allianceId, corpId, now]);
  await q.query('delete from corp_alliance_application where corp_id = $1', [corpId]);
}

export async function setExit(q: Queryable, allianceId: number, corpId: number, exitAt: number | null): Promise<void> {
  await q.query('update corp_alliance_member set exit_at = $3 where alliance_id = $1 and corp_id = $2', [allianceId, corpId, exitAt]);
}

export async function removeMember(q: Queryable, allianceId: number, corpId: number): Promise<void> {
  await q.query('delete from corp_alliance_member where alliance_id = $1 and corp_id = $2', [allianceId, corpId]);
}

/** 到期退出即失去权限；异动的军团不继续分享成员资格。建国后的执政军团可在选择期留在联盟。 */
const eligibleMember = (now = '$2') => `(m.exit_at is null or m.exit_at > ${now}) and c.disbanded_at is null and
  (c.faction_key = a.faction_key or (a.status = 'founding' and c.id = a.governing_corp_id
    and c.faction_key = 'pf:' || a.collective_faction_id::text))`;

export async function directory(q: Queryable, faction: FactionKey, now: number): Promise<(AllianceRow & { governing_corp_name: string; member_count: number })[]> {
  return q.query(`select a.*, g.name as governing_corp_name, count(c.id)::int as member_count from corp_alliance a
    join corp g on g.id = a.governing_corp_id and g.disbanded_at is null and g.faction_key = a.faction_key
    left join corp_alliance_member m on m.alliance_id = a.id
    left join corp c on c.id = m.corp_id and ${eligibleMember()}
    where a.faction_key = $1 and a.status = 'active' group by a.id, g.name order by a.id`, [faction, now]);
}

export async function roster(q: Queryable, allianceId: number, now: number): Promise<AllianceRosterRow[]> {
  return q.query(`select c.id as corp_id, c.name as corp_name, c.leader_id, ch.name as leader_name, m.joined_at, m.exit_at
    from corp_alliance a join corp_alliance_member m on m.alliance_id = a.id
    join corp c on c.id = m.corp_id join character ch on ch.id = c.leader_id
    where a.id = $1 and ${eligibleMember()} order by m.joined_at, c.id`, [allianceId, now]);
}

export async function eligibleAllianceId(q: Queryable, charId: number, now: number): Promise<number | null> {
  const [r] = await q.query<{ id: number }>(`select a.id from corp_member cm join corp c on c.id = cm.corp_id
    join character ch on ch.id = cm.character_id and ch.loyalty = c.faction_key
    join corp_alliance_member m on m.corp_id = c.id join corp_alliance a on a.id = m.alliance_id
    where cm.character_id = $1 and (a.status = 'active' or a.status = 'founding' and a.collective_until > $2) and ${eligibleMember()}`, [charId, now]);
  return r?.id ?? null;
}

export async function activeScope(q: Queryable, charId: number, now: number, lock: boolean): Promise<{ id: number; name: string; leaderId: number | null } | null> {
  const [scope] = await q.query<{ id: number; name: string; leaderId: number | null }>(`select a.id, a.name,
    case when g.disband_at is null then g.leader_id end as "leaderId"
    from corp_member cm join corp c on c.id = cm.corp_id join character ch on ch.id = cm.character_id and ch.loyalty = c.faction_key
    join corp_alliance_member m on m.corp_id = c.id join corp_alliance a on a.id = m.alliance_id and a.status = 'active'
    join corp g on g.id = a.governing_corp_id and g.disbanded_at is null and g.faction_key = a.faction_key
    where cm.character_id = $1 and ${eligibleMember()}${lock ? ' for update of g, a' : ''}`, [charId, now]);
  return scope ?? null;
}

export async function characterParties(q: Queryable, charIds: number[], now: number): Promise<{ id: number; loyalty: string | null; corp_id: number | null; alliance_id: number | null }[]> {
  if (!charIds.length) return [];
  return q.query(`select ch.id, ch.loyalty, cm.corp_id, active.id as alliance_id from character ch
    left join corp_member cm on cm.character_id = ch.id
    left join lateral (
      select a.id from corp_alliance_member m join corp c on c.id = m.corp_id and c.faction_key = ch.loyalty
      join corp_alliance a on a.id = m.alliance_id and a.status = 'active'
      join corp g on g.id = a.governing_corp_id and g.disbanded_at is null and g.faction_key = a.faction_key
      where m.corp_id = cm.corp_id and ${eligibleMember()}
    ) active on true where ch.id = any($1::bigint[])`, [charIds, now]);
}

export async function namesOf(q: Queryable, ids: number[]): Promise<Map<number, string>> {
  if (!ids.length) return new Map();
  const rows = await q.query<{ id: number; name: string }>('select id, name from corp_alliance where id = any($1::bigint[])', [ids]);
  return new Map(rows.map((r) => [r.id, r.name]));
}

export async function search(q: Queryable, term: string): Promise<{ id: number; name: string }[]> {
  return q.query(`select id, name from corp_alliance where status = 'active' and (name ilike $1 or ticker = $2)
    order by id limit 10`, [`%${term}%`, term.toUpperCase()]);
}

export async function alliedCorpIds(q: Queryable, corpId: number, now: number): Promise<number[]> {
  return (await q.query<{ corp_id: number }>(`select m.corp_id from corp_alliance_member caller
    join corp_alliance a on a.id = caller.alliance_id and a.status = 'active'
    join corp origin on origin.id = caller.corp_id and origin.disbanded_at is null and origin.faction_key = a.faction_key
    join corp_alliance_member m on m.alliance_id = a.id join corp c on c.id = m.corp_id
    where caller.corp_id = $1 and (caller.exit_at is null or caller.exit_at > $2) and ${eligibleMember()} order by m.corp_id`, [corpId, now])).map((r) => r.corp_id);
}

export async function characterIds(q: Queryable, allianceId: number, now: number): Promise<number[]> {
  return (await q.query<{ character_id: number }>(`select cm.character_id from corp_alliance a
    join corp_alliance_member m on m.alliance_id = a.id join corp c on c.id = m.corp_id
    join corp_member cm on cm.corp_id = m.corp_id join character ch on ch.id = cm.character_id and ch.loyalty = c.faction_key
    where a.id = $1
    and (a.status = 'active' or a.status = 'founding' and a.collective_until > $2) and ${eligibleMember()}
    order by cm.character_id`, [allianceId, now])).map((r) => r.character_id);
}

export async function corpCharacterIds(q: Queryable, corpIds: number[]): Promise<number[]> {
  if (!corpIds.length) return [];
  const rows = await q.query<{ character_id: number }>(
    `select m.character_id from corp_member m join corp c on c.id = m.corp_id
     join character ch on ch.id = m.character_id and ch.loyalty = c.faction_key
     where m.corp_id = any($1::bigint[]) order by m.character_id`, [corpIds],
  );
  return rows.map((r) => r.character_id);
}

export async function apply(q: Queryable, allianceId: number, corpId: number, now: number): Promise<boolean> {
  return (await q.query(`insert into corp_alliance_application (alliance_id, corp_id, requested_at) values ($1, $2, $3)
    on conflict do nothing returning corp_id`, [allianceId, corpId, now])).length > 0;
}

export async function forgetApplication(q: Queryable, allianceId: number, corpId: number): Promise<boolean> {
  return (await q.query(`delete from corp_alliance_application where alliance_id = $1 and corp_id = $2 returning corp_id`, [allianceId, corpId])).length > 0;
}

export async function applications(q: Queryable, filter: { allianceId: number } | { corpId: number }): Promise<AllianceApplicationRow[]> {
  const key = 'allianceId' in filter ? 'alliance_id' : 'corp_id';
  const value = 'allianceId' in filter ? filter.allianceId : filter.corpId;
  return q.query(`select p.*, c.name as corp_name from corp_alliance_application p
    join corp_alliance a on a.id = p.alliance_id join corp c on c.id = p.corp_id
    where p.${key} = $1 and a.status = 'active' and c.disbanded_at is null and c.faction_key = a.faction_key
    order by p.requested_at, p.corp_id`, [value]);
}

export async function requestCollective(q: Queryable, allianceId: number, at: number | null): Promise<void> {
  await q.query('update corp_alliance set collective_requested_at = $2 where id = $1', [allianceId, at]);
}

export async function openCollective(q: Queryable, allianceId: number, factionId: number, now: number, endsAt: number): Promise<void> {
  await q.query(`update corp_alliance set status = 'founding', collective_faction_id = $2, collective_until = $3 where id = $1`, [allianceId, factionId, endsAt]);
  await q.query(`insert into corp_alliance_choice (alliance_id, corp_id)
    select a.id, m.corp_id from corp_alliance a join corp_alliance_member m on m.alliance_id = a.id
    join corp c on c.id = m.corp_id where a.id = $1 and m.corp_id <> a.governing_corp_id
      and c.faction_key = a.faction_key and c.disband_at is null and ${eligibleMember()}`, [allianceId, now]);
  // 选择期开始时已有离开安排的军团仍可退出，但不会继续参与日常成员操作。
  await q.query('delete from corp_alliance_application where alliance_id = $1', [allianceId]);
}

export async function collectiveChoices(q: Queryable, allianceId: number): Promise<{ corp_id: number; corp_name: string; decision: CollectiveDecision | null }[]> {
  return q.query(`select ch.corp_id, c.name as corp_name, ch.decision from corp_alliance_choice ch
    join corp c on c.id = ch.corp_id where ch.alliance_id = $1 order by ch.corp_id`, [allianceId]);
}

export async function decideCollective(q: Queryable, allianceId: number, corpId: number, decision: CollectiveDecision, now: number): Promise<boolean> {
  return (await q.query(`update corp_alliance_choice set decision = $3, decided_at = $4
    where alliance_id = $1 and corp_id = $2 and decision is null returning corp_id`, [allianceId, corpId, decision, now])).length > 0;
}

export async function closePendingChoices(q: Queryable, allianceId: number, now: number): Promise<void> {
  await q.query("update corp_alliance_choice set decision = 'stay', decided_at = $2 where alliance_id = $1 and decision is null", [allianceId, now]);
}

export async function setTax(q: Queryable, allianceId: number, basisPoints: number): Promise<void> {
  await q.query('update corp_alliance set tax_basis_points = $2 where id = $1', [allianceId, basisPoints]);
}

export async function clearObsoleteMembers(q: Queryable, allianceId: number, now: number): Promise<number[]> {
  const removed = await q.query<{ corp_id: number }>(`delete from corp_alliance_member m using corp c, corp_alliance a
    where a.id = $1 and m.alliance_id = a.id and c.id = m.corp_id and not (${eligibleMember()}) returning m.corp_id`, [allianceId, now]);
  return removed.map((r) => r.corp_id);
}

export async function due(q: Queryable, now: number): Promise<number[]> {
  const rows = await q.query<{ id: number }>(`select a.id from corp_alliance a where a.status <> 'dissolved' and (
    (a.status = 'founding' and (a.collective_until <= $1 or not exists (select 1 from player_faction p
      where p.id = a.collective_faction_id and p.status = 'active')))
    or exists (select 1 from corp_alliance_member m join corp c on c.id = m.corp_id
      where m.alliance_id = a.id and not (${eligibleMember('$1')}))) order by a.id`, [now]);
  return rows.map((r) => r.id);
}

export async function dissolve(q: Queryable, allianceId: number, now: number): Promise<void> {
  await closePendingChoices(q, allianceId, now);
  await q.query("update corp_alliance set status = 'dissolved', dissolved_at = $2 where id = $1", [allianceId, now]);
  await q.query('delete from corp_alliance_application where alliance_id = $1', [allianceId]);
  await q.query('delete from corp_alliance_member where alliance_id = $1', [allianceId]);
}
