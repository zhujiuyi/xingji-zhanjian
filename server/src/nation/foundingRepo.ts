import type { Queryable } from '../db/db';

/**
 * 建国的仓储层（M6 任务 5；表 nation_founding 见迁移 0029）。也放建国换算要读的贡献流水汇总、无主星球守卫窗口、
 * 带地叛乱时改封地所属势力键（fief.faction_key，工程决定 6：玩家势力的封地复用 fief 表）。
 */

export type FoundingRowKind = 'unowned' | 'rebellion' | 'rebuild';
export interface FoundingRow {
  id: number;
  corp_id: number;
  leader_id: number;
  structure_id: number;
  planet_id: number;
  kind: FoundingRowKind;
  origin_faction: string | null;
  faction_id: number | null;
  status: 'deploying' | 'done' | 'failed';
  fail_reason: string | null;
  started_at: number;
  ended_at: number | null;
}

const numOrNull = (v: unknown): number | null => (v == null ? null : Number(v));
const norm = (r: FoundingRow): FoundingRow => ({
  ...r,
  id: Number(r.id),
  corp_id: Number(r.corp_id),
  leader_id: Number(r.leader_id),
  structure_id: Number(r.structure_id),
  planet_id: Number(r.planet_id),
  faction_id: numOrNull(r.faction_id),
  started_at: Number(r.started_at),
  ended_at: numOrNull(r.ended_at),
});

export async function insertFounding(
  q: Queryable,
  f: { corpId: number; leaderId: number; structureId: number; planetId: number; kind: FoundingRowKind; origin: string | null; factionId: number | null; at: number },
): Promise<FoundingRow> {
  const [r] = await q.query<FoundingRow>(
    `insert into nation_founding (corp_id, leader_id, structure_id, planet_id, kind, origin_faction, faction_id, started_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8) returning *`,
    [f.corpId, f.leaderId, f.structureId, f.planetId, f.kind, f.origin, f.factionId, f.at],
  );
  return norm(r);
}

export async function foundingById(q: Queryable, id: number, lock = false): Promise<FoundingRow | null> {
  const [r] = await q.query<FoundingRow>(`select * from nation_founding where id = $1${lock ? ' for update' : ''}`, [id]);
  return r ? norm(r) : null;
}

export async function foundingOfStructure(q: Queryable, structureId: number): Promise<FoundingRow | null> {
  const [r] = await q.query<FoundingRow>(`select * from nation_founding where structure_id = $1`, [structureId]);
  return r ? norm(r) : null;
}

export async function openFoundings(q: Queryable): Promise<FoundingRow[]> {
  return (await q.query<FoundingRow>(`select * from nation_founding where status = 'deploying' order by id`)).map(norm);
}

export async function openFoundingOfCorp(q: Queryable, corpId: number): Promise<FoundingRow | null> {
  const [r] = await q.query<FoundingRow>(`select * from nation_founding where corp_id = $1 and status = 'deploying'`, [corpId]);
  return r ? norm(r) : null;
}

export async function closeFounding(q: Queryable, id: number, status: 'done' | 'failed', o: { factionId?: number | null; reason?: string | null; at: number }): Promise<void> {
  await q.query(`update nation_founding set status = $2, faction_id = coalesce($3, faction_id), fail_reason = $4, ended_at = $5 where id = $1`, [
    id,
    status,
    o.factionId ?? null,
    o.reason ?? null,
    o.at,
  ]);
}

/** 建筑行的状态（不经建筑服务缓存，事务内读库；没有行为 null） */
export async function structureState(q: Queryable, structureId: number, lock = false): Promise<{ state: string; type_key: string; owner_corp_id: number; planet_id: number } | null> {
  const [r] = await q.query<{ state: string; type_key: string; owner_corp_id: number; planet_id: number }>(
    `select state, type_key, owner_corp_id, planet_id from structure where id = $1${lock ? ' for update' : ''}`,
    [structureId],
  );
  return r ? { ...r, owner_corp_id: Number(r.owner_corp_id), planet_id: Number(r.planet_id) } : null;
}

/** 军团名下某类型的建筑数（每个势力 / 军团 1 座势力核心） */
export async function corpStructuresOfType(q: Queryable, corpId: number, typeKey: string): Promise<number[]> {
  const rows = await q.query<{ id: number }>(`select id from structure where owner_corp_id = $1 and type_key = $2 order by id`, [corpId, typeKey]);
  return rows.map((r) => Number(r.id));
}

/**
 * 每个成员历史上转入军团贡献池的总量（工程决定 4：取自贡献流水 pool）：军团贡献池账户 `corpPool:<军团>:*` 上
 * 来源 pool、ref 为角色的入账（成员转入与贡献税自动转入）之和。不分势力键（军团改过势力也都算）。
 */
export async function poolInflowByChar(q: Queryable, corpId: number): Promise<Map<number, number>> {
  const rows = await q.query<{ ref_id: number; total: number }>(
    `select ref_id, sum(delta_available)::bigint as total from contribution_ledger
      where account_key like $1 and source = 'pool' and ref_type = 'character' and delta_available > 0
      group by ref_id`,
    [`corpPool:${corpId}:%`],
  );
  return new Map(rows.map((r) => [Number(r.ref_id), Number(r.total)]));
}

/** 无主星球原住守卫的清除时刻与刷回时刻（planet_defense；没有行 = 守卫在） */
export async function guardTimes(q: Queryable, planetId: number): Promise<{ clearedAt: number | null; respawnAt: number | null }> {
  const [r] = await q.query<{ guards_cleared_at: number | null; guards_respawn_at: number | null }>(
    `select guards_cleared_at, guards_respawn_at from planet_defense where planet_id = $1`,
    [planetId],
  );
  return { clearedAt: numOrNull(r?.guards_cleared_at), respawnAt: numOrNull(r?.guards_respawn_at) };
}

/** 带地叛乱：把军团持有的封地改成玩家势力的封地（持有者不变；工程决定 4、6） */
export async function setFiefFaction(q: Queryable, fiefIds: number[], key: string, at: number): Promise<void> {
  if (!fiefIds.length) return;
  await q.query(`update fief set faction_key = $2, updated_at = $3 where id = any($1::bigint[])`, [fiefIds, key, at]);
}

/** 某势力键名下全部已封出的封地编号（瓦解、解散时收回） */
export async function heldFiefIdsOfFaction(q: Queryable, key: string): Promise<number[]> {
  const rows = await q.query<{ id: number }>(`select id from fief where faction_key = $1 and holder_type is not null order by id`, [key]);
  return rows.map((r) => Number(r.id));
}

/** 军团贡献池某势力键账户的可用余额 */
export async function corpPoolBalances(q: Queryable, corpId: number): Promise<{ faction: string; available: number }[]> {
  const rows = await q.query<{ faction_key: string; available: number }>(
    `select faction_key, available from contribution_account where owner_type = 'corpPool' and owner_id = $1 and available > 0 order by faction_key`,
    [corpId],
  );
  return rows.map((r) => ({ faction: r.faction_key, available: Number(r.available) }));
}

/** 军团成员名下停在空间站（没人驾驶）的某些类型舰船数（建国预览的专属舰收回估算） */
export async function dockedShipsOfCorpMembers(q: Queryable, corpId: number, typeKeys: string[]): Promise<{ typeKey: string; n: number }[]> {
  if (!typeKeys.length) return [];
  const rows = await q.query<{ type_key: string; n: number }>(
    `select s.type_key, count(*)::int as n from ship s join corp_member m on m.character_id = s.owner_character_id
      where m.corp_id = $1 and s.type_key = any($2::text[]) and s.station_id is not null and s.pilot_character_id is null group by s.type_key`,
    [corpId, typeKeys],
  );
  return rows.map((r) => ({ typeKey: r.type_key, n: Number(r.n) }));
}
