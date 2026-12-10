import type { Queryable } from '../db/db';

/**
 * 征召的仓储（M6 任务 19；迁移 0043 conscription_order）。
 */

const num = (v: unknown): number => Number(v);
const numOrNull = (v: unknown): number | null => (v == null ? null : Number(v));

export interface ConscriptionRow {
  id: number;
  issuer: string;
  reason: string;
  corp_id: number;
  muster_system_id: number;
  muster_at: number;
  min_strength: number;
  exemption_fee: number | null;
  status: string;
  attended_strength: number;
  attend_since: number | null;
  issued_at: number;
  resolved_at: number | null;
}
const norm = (r: ConscriptionRow): ConscriptionRow => ({
  ...r,
  id: num(r.id),
  corp_id: num(r.corp_id),
  muster_system_id: num(r.muster_system_id),
  muster_at: num(r.muster_at),
  min_strength: num(r.min_strength),
  exemption_fee: numOrNull(r.exemption_fee),
  attended_strength: num(r.attended_strength),
  attend_since: numOrNull(r.attend_since),
  issued_at: num(r.issued_at),
  resolved_at: numOrNull(r.resolved_at),
});

export async function insertOrder(
  q: Queryable,
  o: { issuer: string; reason: string; corpId: number; musterSystemId: number; musterAt: number; minStrength: number; exemptionFee: number | null; at: number; operationId?: number },
): Promise<number> {
  const [r] = await q.query<{ id: number }>(
    `insert into conscription_order (issuer, reason, corp_id, muster_system_id, muster_at, min_strength, exemption_fee, issued_at, operation_id)
      values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
    [o.issuer, o.reason, o.corpId, o.musterSystemId, o.musterAt, o.minStrength, o.exemptionFee, o.at, o.operationId ?? null],
  );
  return num(r.id);
}

export async function orderById(q: Queryable, id: number, lock = false): Promise<ConscriptionRow | null> {
  const [r] = await q.query<ConscriptionRow>(`select * from conscription_order where id = $1${lock ? ' for update' : ''}`, [id]);
  return r ? norm(r) : null;
}

/** 某军团最近一次被某发出方征召的时刻（冷却判断；取消的不算） */
export async function lastIssuedAt(q: Queryable, corpId: number, issuer: string): Promise<number | null> {
  const [r] = await q.query<{ t: number | null }>(`select max(issued_at) as t from conscription_order where corp_id = $1 and issuer = $2 and status <> 'cancelled'`, [corpId, issuer]);
  return r?.t == null ? null : num(r.t);
}

export async function ordersOfCorp(q: Queryable, corpId: number, history: boolean): Promise<ConscriptionRow[]> {
  return (
    await q.query<ConscriptionRow>(
      `select * from conscription_order where corp_id = $1 and ${history ? 'true' : "status in ('issued', 'mustering')"} order by issued_at desc, id desc limit 50`,
      [corpId],
    )
  ).map(norm);
}

/** 集结时刻已到、还没结案的征召令（加锁） */
export async function dueOrders(q: Queryable, now: number): Promise<ConscriptionRow[]> {
  return (await q.query<ConscriptionRow>(`select * from conscription_order where status in ('issued', 'mustering', 'refused') and muster_at <= $1 order by id for update`, [now])).map(norm);
}

export async function updateOrder(q: Queryable, id: number, patch: Partial<Pick<ConscriptionRow, 'status' | 'attended_strength' | 'attend_since' | 'resolved_at'>>): Promise<void> {
  const keys = Object.keys(patch) as (keyof typeof patch)[];
  if (!keys.length) return;
  await q.query(`update conscription_order set ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} where id = $1`, [id, ...keys.map((k) => patch[k])]);
}

/** 军团成员在某星系太空里的座舰舰级（到场判定） */
export async function memberShipClassesIn(q: Queryable, corpId: number, systemId: number): Promise<string[]> {
  return (
    await q.query<{ type_key: string }>(
      `select s.type_key from ship s join corp_member m on m.character_id = s.pilot_character_id where m.corp_id = $1 and s.system_id = $2 and s.station_id is null`,
      [corpId, systemId],
    )
  ).map((r) => r.type_key);
}

/** 军团成员在某星系的 NPC 舰队的中队（舰型 + 数量） */
export async function memberFleetSquadronsIn(q: Queryable, corpId: number, systemId: number): Promise<{ type_key: string; count: number }[]> {
  return (
    await q.query<{ type_key: string; count: number }>(
      `select sq.type_key, sq.count from squadron sq join fleet f on f.id = sq.fleet_id join corp_member m on m.character_id = f.owner_id where m.corp_id = $1 and f.system_id = $2`,
      [corpId, systemId],
    )
  ).map((r) => ({ type_key: r.type_key, count: num(r.count) }));
}

/** 某势力被玩家军团持有的封地 */
export async function corpFiefsOfFaction(q: Queryable, faction: string): Promise<{ holder_id: number; kind: string; target_id: number }[]> {
  return (await q.query<{ holder_id: number; kind: string; target_id: number }>(`select holder_id, kind, target_id from fief where faction_key = $1 and holder_type = 'corp'`, [faction])).map((r) => ({
    holder_id: num(r.holder_id),
    kind: r.kind,
    target_id: num(r.target_id),
  }));
}

/** 座舰在某星系太空里（或在那里有 NPC 舰队）的军团成员 */
export async function memberIdsPresent(q: Queryable, corpId: number, systemId: number): Promise<number[]> {
  return (
    await q.query<{ id: number }>(
      `select distinct m.character_id as id from corp_member m where m.corp_id = $1 and (
         exists (select 1 from ship s where s.pilot_character_id = m.character_id and s.system_id = $2 and s.station_id is null)
         or exists (select 1 from fleet f where f.owner_id = m.character_id and f.system_id = $2)) order by 1`,
      [corpId, systemId],
    )
  ).map((r) => num(r.id));
}
