import type { Queryable } from '../db/db';

/** 指挥官命运、俘虏与休整的仓储层（M6 任务 8；迁移 0025 的俘虏列 + 0032 的原所有者列）。SQL 只在这里出现。 */

export interface FateCommanderRow {
  id: number;
  owner_type: string;
  owner_id: number | null;
  name: string;
  level: number;
  status: string;
  captor_type: string | null;
  captor_id: number | null;
  captured_at: number | null;
  release_at: number | null;
  persuade_at: number | null;
  rest_until: number | null;
  killed_at: number | null;
  former_owner_type: string | null;
  former_owner_id: number | null;
  persuade_tries: number;
  wage_paid_until: number;
}

const n = (v: unknown): number | null => (v == null ? null : Number(v));
const norm = (r: FateCommanderRow): FateCommanderRow => ({
  ...r,
  id: Number(r.id),
  owner_id: n(r.owner_id),
  level: Number(r.level),
  captor_id: n(r.captor_id),
  captured_at: n(r.captured_at),
  release_at: n(r.release_at),
  persuade_at: n(r.persuade_at),
  rest_until: n(r.rest_until),
  killed_at: n(r.killed_at),
  former_owner_id: n(r.former_owner_id),
  persuade_tries: Number(r.persuade_tries ?? 0),
  wage_paid_until: Number(r.wage_paid_until ?? 0),
});

export async function fateCommanderById(q: Queryable, id: number, lock = false): Promise<FateCommanderRow | null> {
  const [r] = await q.query<FateCommanderRow>(`select * from npc_commander where id = $1${lock ? ' for update' : ''}`, [id]);
  return r ? norm(r) : null;
}

/** 从舰队上摘下（不改指挥官状态） */
export async function detachFromFleets(q: Queryable, commanderId: number, at: number): Promise<void> {
  await q.query(`update fleet set commander_id = null, updated_at = $2 where commander_id = $1`, [commanderId, at]);
}

/** 阵亡：行保留（status = dead），所有者挪到 former_owner_*，不再付日薪 */
export async function markKilled(q: Queryable, c: FateCommanderRow, at: number): Promise<void> {
  await q.query(
    `update npc_commander set status = 'dead', killed_at = $2, former_owner_type = owner_type, former_owner_id = owner_id, owner_id = null, updated_at = $2 where id = $1`,
    [c.id, at],
  );
}

/** 被俘：俘获方、自动释放时刻、下次可劝降时刻；原所有者挪到 former_owner_* */
export async function markCaptured(q: Queryable, c: FateCommanderRow, captor: { type: string; id: number }, at: number, releaseAt: number): Promise<void> {
  await q.query(
    `update npc_commander set status = 'captive', captor_type = $2, captor_id = $3, captured_at = $4, release_at = $5, persuade_at = $4, persuade_tries = 0,
       former_owner_type = owner_type, former_owner_id = owner_id, owner_id = null, updated_at = $4 where id = $1`,
    [c.id, captor.type, captor.id, at, releaseAt],
  );
}

/** 逃脱：休整到 restUntil；休整期间 owner_id 置空（不能再任命、不付日薪） */
export async function markResting(q: Queryable, c: FateCommanderRow, at: number, restUntil: number): Promise<void> {
  await q.query(
    `update npc_commander set status = 'resting', rest_until = $3, former_owner_type = owner_type, former_owner_id = owner_id, owner_id = null, updated_at = $2 where id = $1`,
    [c.id, at, restUntil],
  );
}

/** 回到原所有者（释放、休整结束）：状态改为待命，清俘虏列；日薪从现在起算 */
export async function restoreOwner(q: Queryable, id: number, at: number, wagePaidUntil: number): Promise<void> {
  await q.query(
    `update npc_commander set owner_type = coalesce(former_owner_type, owner_type), owner_id = former_owner_id, status = 'idle',
       captor_type = null, captor_id = null, captured_at = null, release_at = null, persuade_at = null, rest_until = null,
       former_owner_type = null, former_owner_id = null, wage_paid_until = $3, updated_at = $2 where id = $1`,
    [id, at, wagePaidUntil],
  );
}

/** 劝降成功：归俘获方（等级保留） */
export async function transferToCaptor(q: Queryable, c: FateCommanderRow, at: number, wagePaidUntil: number): Promise<void> {
  await q.query(
    `update npc_commander set owner_type = captor_type, owner_id = captor_id, status = 'idle', pool_station_id = null, pool_day = null,
       captor_type = null, captor_id = null, captured_at = null, release_at = null, persuade_at = null, rest_until = null,
       former_owner_type = null, former_owner_id = null, persuade_tries = persuade_tries + 1, hired_at = $2, wage_paid_until = $3, updated_at = $2 where id = $1`,
    [c.id, at, wagePaidUntil],
  );
}

/** 劝降失败：记次数和下次可劝降时刻 */
export async function persuadeFailed(q: Queryable, id: number, at: number, nextAt: number): Promise<void> {
  await q.query(`update npc_commander set persuade_tries = persuade_tries + 1, persuade_at = $3, updated_at = $2 where id = $1`, [id, at, nextAt]);
}

export async function captivesOf(q: Queryable, captorType: string, captorId: number): Promise<FateCommanderRow[]> {
  return (await q.query<FateCommanderRow>(`select * from npc_commander where status = 'captive' and captor_type = $1 and captor_id = $2 order by id`, [captorType, captorId])).map(norm);
}

export async function restDue(q: Queryable, at: number): Promise<FateCommanderRow[]> {
  return (await q.query<FateCommanderRow>(`select * from npc_commander where status = 'resting' and rest_until <= $1 order by id`, [at])).map(norm);
}

export async function releaseDue(q: Queryable, at: number): Promise<FateCommanderRow[]> {
  return (await q.query<FateCommanderRow>(`select * from npc_commander where status = 'captive' and release_at <= $1 order by id`, [at])).map(norm);
}

/** 舰队的所有者类型与编号 */
export async function fleetOwners(q: Queryable, ids: number[]): Promise<Map<number, { ownerType: string; ownerId: number; systemId: number; name: string }>> {
  const out = new Map<number, { ownerType: string; ownerId: number; systemId: number; name: string }>();
  if (!ids.length) return out;
  for (const r of await q.query<{ id: number; owner_type: string; owner_id: number; system_id: number; name: string }>(
    `select id, owner_type, owner_id, system_id, name from fleet where id = any($1::bigint[])`,
    [ids],
  )) {
    out.set(Number(r.id), { ownerType: r.owner_type ?? 'character', ownerId: Number(r.owner_id), systemId: Number(r.system_id), name: r.name });
  }
  return out;
}

export async function playerFactionName(q: Queryable, id: number): Promise<string | null> {
  const [r] = await q.query<{ name: string }>(`select name from player_faction where id = $1`, [id]);
  return r?.name ?? null;
}
