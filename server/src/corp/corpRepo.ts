import type { Queryable } from '../db/db';

const json = <T>(v: unknown): T => (typeof v === 'string' ? (JSON.parse(v) as T) : (v as T));

export interface CorpRow {
  id: number;
  name: string;
  ticker: string;
  faction_key: string;
  leader_id: number;
  leader_since: number;
  description: string;
  tags: string[];
  active_hours: string;
  tax_rate: number;
  contribution_tax_rate: number;
  recruiting: boolean;
  auto_accept: boolean;
  hangar_names: string[];
  disband_at: number | null;
  disbanded_at: number | null;
  created_at: number;
}

export interface MemberRow {
  character_id: number;
  corp_id: number;
  role_ids: number[];
  pool_contributed: number;
  joined_at: number;
}

export interface RoleRow {
  id: number;
  corp_id: number;
  name: string;
  permissions: string[];
  preset: string | null;
}

export interface ApplicationRow {
  id: number;
  corp_id: number;
  character_id: number;
  kind: 'apply' | 'invite';
  message: string;
  by_character_id: number | null;
  status: string;
  created_at: number;
  expires_at: number;
}

export interface OfficeRow {
  id: number;
  corp_id: number;
  station_id: number;
  rent_paid_until: number;
}

const normCorp = (r: CorpRow): CorpRow => ({ ...r, tags: json(r.tags) ?? [], hangar_names: json(r.hangar_names) ?? [] });

export async function corpById(q: Queryable, id: number, lock = false): Promise<CorpRow | null> {
  const [r] = await q.query<CorpRow>(`select * from corp where id = $1 and disbanded_at is null${lock ? ' for update' : ''}`, [id]);
  return r ? normCorp(r) : null;
}

export async function corpByName(q: Queryable, name: string, ticker: string): Promise<CorpRow | null> {
  const [r] = await q.query<CorpRow>(`select * from corp where name = $1 or ticker = $2`, [name, ticker]);
  return r ? normCorp(r) : null;
}

export async function insertCorp(q: Queryable, c: { name: string; ticker: string; faction: string; leaderId: number; description: string; at: number }): Promise<CorpRow> {
  const [r] = await q.query<CorpRow>(
    `insert into corp (name, ticker, faction_key, leader_id, description, created_at, updated_at, leader_since) values ($1, $2, $3, $4, $5, $6, $6, $6) returning *`,
    [c.name, c.ticker, c.faction, c.leaderId, c.description, c.at],
  );
  return normCorp(r);
}

const CORP_COLS = ['leader_id', 'leader_since', 'description', 'tags', 'active_hours', 'tax_rate', 'contribution_tax_rate', 'recruiting', 'auto_accept', 'hangar_names', 'disband_at', 'disbanded_at'] as const;
export async function updateCorp(q: Queryable, id: number, patch: Partial<Pick<CorpRow, (typeof CORP_COLS)[number]>>, at: number): Promise<void> {
  const sets: string[] = [];
  const vals: unknown[] = [id];
  for (const c of CORP_COLS) {
    if (!(c in patch)) continue;
    const isJson = c === 'tags' || c === 'hangar_names';
    vals.push(isJson ? JSON.stringify(patch[c]) : patch[c]);
    sets.push(`${c} = $${vals.length}${isJson ? '::jsonb' : ''}`);
  }
  if (!sets.length) return;
  vals.push(at);
  await q.query(`update corp set ${sets.join(', ')}, updated_at = $${vals.length} where id = $1`, vals);
}

export async function directory(q: Queryable, faction?: string): Promise<(CorpRow & { members: number })[]> {
  return (
    await q.query<CorpRow & { members: number }>(
      `select c.*, (select count(*)::int from corp_member m where m.corp_id = c.id) as members from corp c
       where c.disbanded_at is null and c.recruiting ${faction ? 'and c.faction_key = $1' : ''} order by c.id`,
      faction ? [faction] : [],
    )
  ).map((r) => ({ ...normCorp(r), members: Number(r.members) }));
}

export async function corpsDueDisband(q: Queryable, at: number): Promise<CorpRow[]> {
  return (await q.query<CorpRow>(`select * from corp where disbanded_at is null and disband_at is not null and disband_at <= $1`, [at])).map(normCorp);
}

// —— 成员 ——

const normMember = (r: MemberRow): MemberRow => ({ ...r, role_ids: (json<number[]>(r.role_ids) ?? []).map(Number) });

export async function memberOf(q: Queryable, charId: number, lock = false): Promise<MemberRow | null> {
  const [r] = await q.query<MemberRow>(`select * from corp_member where character_id = $1${lock ? ' for update' : ''}`, [charId]);
  return r ? normMember(r) : null;
}

export async function membersOf(q: Queryable, corpId: number): Promise<(MemberRow & { name: string })[]> {
  return (
    await q.query<MemberRow & { name: string }>(
      `select m.*, c.name from corp_member m join character c on c.id = m.character_id where m.corp_id = $1 order by m.joined_at, m.character_id`,
      [corpId],
    )
  ).map((r) => ({ ...normMember(r), name: r.name }));
}

export async function countMembers(q: Queryable, corpId: number): Promise<number> {
  const [r] = await q.query<{ n: number }>(`select count(*)::int as n from corp_member where corp_id = $1`, [corpId]);
  return Number(r.n);
}

export async function insertMember(q: Queryable, charId: number, corpId: number, roleIds: number[], at: number): Promise<void> {
  await q.query(`insert into corp_member (character_id, corp_id, role_ids, joined_at) values ($1, $2, $3::jsonb, $4)`, [charId, corpId, JSON.stringify(roleIds), at]);
}

export async function setMemberRoles(q: Queryable, charId: number, roleIds: number[]): Promise<void> {
  await q.query(`update corp_member set role_ids = $2::jsonb where character_id = $1`, [charId, JSON.stringify(roleIds)]);
}

export async function addPoolContributed(q: Queryable, charId: number, amount: number): Promise<void> {
  await q.query(`update corp_member set pool_contributed = pool_contributed + $2 where character_id = $1`, [charId, amount]);
}

export async function deleteMember(q: Queryable, charId: number, corpId: number, at: number): Promise<void> {
  await q.query(`delete from corp_member where character_id = $1`, [charId]);
  await q.query(
    `insert into corp_leave (character_id, corp_id, left_at) values ($1, $2, $3) on conflict (character_id, corp_id) do update set left_at = excluded.left_at`,
    [charId, corpId, at],
  );
}

export async function leftAt(q: Queryable, charId: number, corpId: number): Promise<number | null> {
  const [r] = await q.query<{ left_at: number }>(`select left_at from corp_leave where character_id = $1 and corp_id = $2`, [charId, corpId]);
  return r ? Number(r.left_at) : null;
}

// —— 职位 ——

const normRole = (r: RoleRow): RoleRow => ({ ...r, permissions: json(r.permissions) ?? [] });

export async function rolesOf(q: Queryable, corpId: number): Promise<RoleRow[]> {
  return (await q.query<RoleRow>(`select * from corp_role where corp_id = $1 order by id`, [corpId])).map(normRole);
}

export async function insertRole(q: Queryable, corpId: number, name: string, permissions: string[], preset: string | null, at: number): Promise<RoleRow> {
  const [r] = await q.query<RoleRow>(`insert into corp_role (corp_id, name, permissions, preset, created_at, updated_at) values ($1, $2, $3::jsonb, $4, $5, $5) returning *`, [
    corpId,
    name,
    JSON.stringify(permissions),
    preset,
    at,
  ]);
  return normRole(r);
}

export async function updateRole(q: Queryable, roleId: number, name: string, permissions: string[], at: number): Promise<void> {
  await q.query(`update corp_role set name = $2, permissions = $3::jsonb, updated_at = $4 where id = $1`, [roleId, name, JSON.stringify(permissions), at]);
}

export async function deleteRole(q: Queryable, roleId: number): Promise<void> {
  await q.query(`delete from corp_role where id = $1`, [roleId]);
}

// —— 申请与邀请 ——

export async function insertApplication(q: Queryable, a: Omit<ApplicationRow, 'id' | 'status'>): Promise<ApplicationRow> {
  const [r] = await q.query<ApplicationRow>(
    `insert into corp_application (corp_id, character_id, kind, message, by_character_id, created_at, expires_at) values ($1, $2, $3, $4, $5, $6, $7) returning *`,
    [a.corp_id, a.character_id, a.kind, a.message, a.by_character_id, a.created_at, a.expires_at],
  );
  return r;
}

export async function applicationById(q: Queryable, id: number): Promise<ApplicationRow | null> {
  const [r] = await q.query<ApplicationRow>(`select * from corp_application where id = $1 for update`, [id]);
  return r ?? null;
}

export async function openApplications(q: Queryable, where: { corpId?: number; charId?: number }, at: number): Promise<(ApplicationRow & { corp_name: string; char_name: string })[]> {
  const cond = where.corpId != null ? 'a.corp_id = $1' : 'a.character_id = $1';
  return q.query(
    `select a.*, c.name as corp_name, ch.name as char_name from corp_application a join corp c on c.id = a.corp_id join character ch on ch.id = a.character_id
     where ${cond} and a.status = 'open' and a.expires_at > $2 order by a.id`,
    [where.corpId ?? where.charId, at],
  );
}

export async function setApplicationStatus(q: Queryable, id: number, status: string): Promise<void> {
  await q.query(`update corp_application set status = $2 where id = $1`, [id, status]);
}

export async function closeApplicationsOf(q: Queryable, charId: number): Promise<void> {
  await q.query(`update corp_application set status = 'closed' where character_id = $1 and status = 'open'`, [charId]);
}

// —— 钱包分部、办公室、仓库分区 ——

export async function walletNames(q: Queryable, corpId: number): Promise<Record<number, string>> {
  const rows = await q.query<{ division: number; name: string }>(`select division, name from corp_wallet_division where corp_id = $1`, [corpId]);
  return Object.fromEntries(rows.map((r) => [Number(r.division), r.name]));
}

export async function setWalletName(q: Queryable, corpId: number, division: number, name: string): Promise<void> {
  await q.query(
    `insert into corp_wallet_division (corp_id, division, name) values ($1, $2, $3) on conflict (corp_id, division) do update set name = excluded.name`,
    [corpId, division, name],
  );
}

export async function officesOf(q: Queryable, corpId: number): Promise<OfficeRow[]> {
  return q.query<OfficeRow>(`select id, corp_id, station_id, rent_paid_until from corp_office where corp_id = $1 order by id`, [corpId]);
}

export async function officeAt(q: Queryable, corpId: number, stationId: number): Promise<OfficeRow | null> {
  const [r] = await q.query<OfficeRow>(`select id, corp_id, station_id, rent_paid_until from corp_office where corp_id = $1 and station_id = $2`, [corpId, stationId]);
  return r ?? null;
}

export async function insertOffice(q: Queryable, corpId: number, stationId: number, rentPaidUntil: number, at: number): Promise<OfficeRow> {
  const [r] = await q.query<OfficeRow>(
    `insert into corp_office (corp_id, station_id, rent_paid_until, created_at, updated_at) values ($1, $2, $3, $4, $4) returning id, corp_id, station_id, rent_paid_until`,
    [corpId, stationId, rentPaidUntil, at],
  );
  for (let d = 1; d <= 6; d++) await q.query(`insert into corp_hangar_division (office_id, corp_id, station_id, division) values ($1, $2, $3, $4)`, [r.id, corpId, stationId, d]);
  return r;
}

export async function setOfficeRent(q: Queryable, officeId: number, until: number, at: number): Promise<void> {
  await q.query(`update corp_office set rent_paid_until = $2, updated_at = $3 where id = $1`, [officeId, until, at]);
}

export async function officesDue(q: Queryable, at: number): Promise<OfficeRow[]> {
  return q.query<OfficeRow>(
    `select o.id, o.corp_id, o.station_id, o.rent_paid_until from corp_office o join corp c on c.id = o.corp_id where c.disbanded_at is null and o.rent_paid_until <= $1`,
    [at],
  );
}

export async function hangarDivisionId(q: Queryable, corpId: number, stationId: number, division: number): Promise<number | null> {
  const [r] = await q.query<{ id: number }>(`select id from corp_hangar_division where corp_id = $1 and station_id = $2 and division = $3`, [corpId, stationId, division]);
  return r ? Number(r.id) : null;
}

export async function hangarDivisionsAt(q: Queryable, corpId: number, stationId: number): Promise<{ id: number; division: number }[]> {
  return (await q.query<{ id: number; division: number }>(`select id, division from corp_hangar_division where corp_id = $1 and station_id = $2 order by division`, [corpId, stationId])).map((r) => ({
    id: Number(r.id),
    division: Number(r.division),
  }));
}

export async function allHangarDivisions(q: Queryable, corpId: number): Promise<{ id: number; station_id: number; division: number }[]> {
  return q.query(`select id, station_id, division from corp_hangar_division where corp_id = $1`, [corpId]);
}

// —— 转账记录、仓库日志 ——

export async function insertTransfer(q: Queryable, t: { corpId: number; charId: number | null; kind: string; from: number | null; to: number | null; amount: number; at: number }): Promise<number> {
  const [r] = await q.query<{ id: number }>(
    `insert into corp_transfer (corp_id, character_id, kind, from_division, to_division, amount, at) values ($1, $2, $3, $4, $5, $6, $7) returning id`,
    [t.corpId, t.charId, t.kind, t.from, t.to, t.amount, t.at],
  );
  return Number(r.id);
}

export async function insertHangarLog(q: Queryable, l: { corpId: number; stationId: number; division: number; charId: number | null; typeKey: string; quantity: number; direction: 'in' | 'out'; at: number }): Promise<void> {
  await q.query(
    `insert into corp_hangar_log (corp_id, station_id, division, character_id, type_key, quantity, direction, at) values ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [l.corpId, l.stationId, l.division, l.charId, l.typeKey, l.quantity, l.direction, l.at],
  );
}

export async function hangarLog(q: Queryable, corpId: number, stationId: number, beforeId: number | null, divisions: readonly number[], since: number, limit = 50) {
  return q.query<{ id: number; division: number; character_id: number | null; type_key: string; quantity: number; direction: string; at: number }>(
    `select l.id, l.division, l.character_id, c.name as character_name, l.type_key, l.quantity, l.direction, l.at
      from corp_hangar_log l left join character c on c.id = l.character_id
      where l.corp_id = $1 and l.station_id = $2 and l.division = any($3::int[]) and l.at >= $4
        and ($5::bigint is null or l.id < $5) order by l.id desc limit $6`, [corpId, stationId, divisions, since, beforeId, limit],
  );
}
