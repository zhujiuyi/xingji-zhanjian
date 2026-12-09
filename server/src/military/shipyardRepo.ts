import type { Queryable } from '../db/db';

/** 船坞招募作业的仓储层（M6 任务 8；表 shipyard_recruit，迁移 0032）。SQL 只在这里出现。 */

export interface RecruitJobRow {
  id: number;
  faction_id: number;
  station_id: number;
  system_id: number;
  type_key: string;
  count: number;
  fee: number;
  pack_cost: number;
  fleet_id: number | null;
  ordered_by: number;
  started_at: number;
  ends_at: number;
  status: 'pending' | 'done' | 'cancelled';
  done_fleet_id: number | null;
  done_at: number | null;
  /** 配额招募的附庸军团（M6 任务 6；势力直属招募为 null） */
  quota_corp_id: number | null;
}

const n = (v: unknown): number | null => (v == null ? null : Number(v));
const norm = (r: RecruitJobRow): RecruitJobRow => ({
  ...r,
  id: Number(r.id),
  quota_corp_id: n(r.quota_corp_id),
  faction_id: Number(r.faction_id),
  station_id: Number(r.station_id),
  system_id: Number(r.system_id),
  count: Number(r.count),
  fee: Number(r.fee),
  pack_cost: Number(r.pack_cost),
  fleet_id: n(r.fleet_id),
  ordered_by: Number(r.ordered_by),
  started_at: Number(r.started_at),
  ends_at: Number(r.ends_at),
  done_fleet_id: n(r.done_fleet_id),
  done_at: n(r.done_at),
});

export async function insertJob(
  q: Queryable,
  j: {
    factionId: number;
    stationId: number;
    systemId: number;
    typeKey: string;
    count: number;
    fee: number;
    packCost: number;
    fleetId: number | null;
    orderedBy: number;
    at: number;
    endsAt: number;
    quotaCorpId?: number | null;
  },
): Promise<RecruitJobRow> {
  const [r] = await q.query<RecruitJobRow>(
    `insert into shipyard_recruit (faction_id, station_id, system_id, type_key, count, fee, pack_cost, fleet_id, ordered_by, started_at, ends_at, quota_corp_id)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) returning *`,
    [j.factionId, j.stationId, j.systemId, j.typeKey, j.count, j.fee, j.packCost, j.fleetId, j.orderedBy, j.at, j.endsAt, j.quotaCorpId ?? null],
  );
  return norm(r);
}

/** 新建的势力舰队记为某附庸军团的配额舰队（M6 任务 6） */
export async function setQuotaCorp(q: Queryable, fleetId: number, corpId: number, at: number): Promise<void> {
  await q.query(`update fleet set quota_corp_id = $2, updated_at = $3 where id = $1`, [fleetId, corpId, at]);
}

export async function jobById(q: Queryable, id: number, lock = false): Promise<RecruitJobRow | null> {
  const [r] = await q.query<RecruitJobRow>(`select * from shipyard_recruit where id = $1${lock ? ' for update' : ''}`, [id]);
  return r ? norm(r) : null;
}

export async function jobsDue(q: Queryable, at: number): Promise<RecruitJobRow[]> {
  return (await q.query<RecruitJobRow>(`select * from shipyard_recruit where status = 'pending' and ends_at <= $1 order by ends_at, id`, [at])).map(norm);
}

export async function pendingJobsOf(q: Queryable, factionId: number): Promise<RecruitJobRow[]> {
  return (await q.query<RecruitJobRow>(`select * from shipyard_recruit where faction_id = $1 and status = 'pending' order by ends_at, id`, [factionId])).map(norm);
}

export async function finishJob(q: Queryable, id: number, fleetId: number, at: number): Promise<void> {
  await q.query(`update shipyard_recruit set status = 'done', done_fleet_id = $2, done_at = $3 where id = $1`, [id, fleetId, at]);
}

/** 新建一支玩家势力舰队（owner_type = playerFaction，owner_id = −势力编号；停在招募的空间站） */
export async function insertFactionFleet(q: Queryable, f: { factionId: number; name: string; systemId: number; stationId: number; at: number }): Promise<number> {
  const [r] = await q.query<{ id: number }>(
    `insert into fleet (owner_id, owner_type, name, system_id, station_id, status, rent_paid_until, supply_at, created_at, updated_at)
     values ($1, 'playerFaction', $2, $3, $4, 'docked', 0, $5, $5, $5) returning id`,
    [-f.factionId, f.name, f.systemId, f.stationId, f.at],
  );
  return Number(r.id);
}

export async function countFleetsOfOwner(q: Queryable, ownerType: string, ownerId: number): Promise<number> {
  const [r] = await q.query<{ n: number }>(`select count(*)::int as n from fleet where owner_type = $1 and owner_id = $2`, [ownerType, ownerId]);
  return Number(r?.n ?? 0);
}
