import type { Queryable } from '../db/db';

/**
 * 仿制研发的仓储（M6 任务 21；迁移 0045 replica_project、item.replica_of、ship.replica_of）。
 */

const num = (v: unknown): number => Number(v);

export interface ReplicaProjectRow {
  id: number;
  faction_id: number;
  ship_type: string;
  source_faction: string;
  data_need: number;
  instr_need: number;
  data_in: number;
  instr_in: number;
  status: 'open' | 'done' | 'cancelled';
}
const norm = (r: ReplicaProjectRow): ReplicaProjectRow => ({
  ...r,
  id: num(r.id),
  faction_id: num(r.faction_id),
  data_need: num(r.data_need),
  instr_need: num(r.instr_need),
  data_in: num(r.data_in),
  instr_in: num(r.instr_in),
});

export async function insertProject(q: Queryable, p: { factionId: number; shipType: string; source: string; dataNeed: number; instrNeed: number; by: number; at: number }): Promise<number> {
  const [r] = await q.query<{ id: number }>(
    `insert into replica_project (faction_id, ship_type, source_faction, data_need, instr_need, created_by, created_at) values ($1, $2, $3, $4, $5, $6, $7) returning id`,
    [p.factionId, p.shipType, p.source, p.dataNeed, p.instrNeed, p.by, p.at],
  );
  return num(r.id);
}

export async function projectById(q: Queryable, id: number, lock = false): Promise<ReplicaProjectRow | null> {
  const [r] = await q.query<ReplicaProjectRow>(`select * from replica_project where id = $1${lock ? ' for update' : ''}`, [id]);
  return r ? norm(r) : null;
}

export async function projectsOf(q: Queryable, factionId: number): Promise<ReplicaProjectRow[]> {
  return (await q.query<ReplicaProjectRow>(`select * from replica_project where faction_id = $1 order by id desc limit 50`, [factionId])).map(norm);
}

export async function openProjectFor(q: Queryable, factionId: number, shipType: string): Promise<ReplicaProjectRow | null> {
  const [r] = await q.query<ReplicaProjectRow>(`select * from replica_project where faction_id = $1 and ship_type = $2 and status = 'open' order by id limit 1`, [factionId, shipType]);
  return r ? norm(r) : null;
}

export async function ownsReplicaOriginal(q: Queryable, polity: string, blueprintType: string): Promise<boolean> {
  const [row] = await q.query(`select 1 from item i left join blueprint b on b.item_id=i.id
    where i.type_key=$1 and i.replica_of=$2 and coalesce(b.is_original,true) limit 1`, [blueprintType, polity]);
  return row != null;
}

export async function setProject(q: Queryable, id: number, patch: { data_in?: number; instr_in?: number; status?: string; done_at?: number }): Promise<void> {
  const keys = Object.keys(patch) as (keyof typeof patch)[];
  await q.query(`update replica_project set ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} where id = $1`, [id, ...keys.map((k) => patch[k])]);
}

export async function setItemReplica(q: Queryable, itemId: number, polity: string): Promise<void> {
  await q.query(`update item set replica_of = $2, bound = true where id = $1`, [itemId, polity]);
}

export async function itemReplicaOf(q: Queryable, itemId: number): Promise<string | null> {
  const [r] = await q.query<{ replica_of: string | null }>(`select replica_of from item where id = $1`, [itemId]);
  return r?.replica_of ?? null;
}

export async function shipReplicaOf(q: Queryable, shipId: number): Promise<string | null> {
  const [r] = await q.query<{ replica_of: string | null }>(`select replica_of from ship where id = $1`, [shipId]);
  return r?.replica_of ?? null;
}

export async function setShipReplica(q: Queryable, shipId: number, polity: string): Promise<void> {
  await q.query(`update ship set replica_of = $2 where id = $1`, [shipId, polity]);
}
