import type { Queryable } from '../db/db';

export interface CommanderRow {
  id: number;
  owner_id: number | null;
  pool_station_id: number | null;
  pool_day: number | null;
  name: string;
  level: number;
  xp: number;
  attack: number;
  defense: number;
  mobility: number;
  logistics: number;
  traits: string[];
  status: 'pool' | 'idle' | 'active';
  hired_at: number | null;
  wage_paid_until: number;
  created_at: number;
  updated_at: number;
}

const norm = (r: CommanderRow): CommanderRow => {
  if (typeof r.traits === 'string') r.traits = JSON.parse(r.traits) as string[];
  return r;
};

export async function poolRows(q: Queryable, stationId: number): Promise<CommanderRow[]> {
  return (await q.query<CommanderRow>(`select * from npc_commander where pool_station_id = $1 and owner_id is null order by id`, [stationId])).map(norm);
}

export async function deletePool(q: Queryable, stationId: number): Promise<void> {
  await q.query(`delete from npc_commander where pool_station_id = $1 and owner_id is null`, [stationId]);
}

export async function insertCommander(
  q: Queryable,
  c: { poolStationId: number; poolDay: number; name: string; level: number; stats: Record<'attack' | 'defense' | 'mobility' | 'logistics', number>; traits: string[]; at: number },
): Promise<CommanderRow> {
  const [r] = await q.query<CommanderRow>(
    `insert into npc_commander (pool_station_id, pool_day, name, level, attack, defense, mobility, logistics, traits, status, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, 'pool', $10, $10) returning *`,
    [c.poolStationId, c.poolDay, c.name, c.level, c.stats.attack, c.stats.defense, c.stats.mobility, c.stats.logistics, JSON.stringify(c.traits), c.at],
  );
  return norm(r);
}

export async function commanderById(q: Queryable, id: number, lock = false): Promise<CommanderRow | null> {
  const [r] = await q.query<CommanderRow>(`select * from npc_commander where id = $1${lock ? ' for update' : ''}`, [id]);
  return r ? norm(r) : null;
}

export async function commandersOf(q: Queryable, ownerId: number): Promise<CommanderRow[]> {
  return (await q.query<CommanderRow>(`select * from npc_commander where owner_id = $1 order by id`, [ownerId])).map(norm);
}

export async function commandersWageDue(q: Queryable, at: number): Promise<CommanderRow[]> {
  return (await q.query<CommanderRow>(`select * from npc_commander where owner_id is not null and wage_paid_until <= $1 order by owner_id, id`, [at])).map(norm);
}

export async function hireCommander(q: Queryable, id: number, ownerId: number, at: number, paidUntil: number): Promise<void> {
  await q.query(
    `update npc_commander set owner_id = $2, pool_station_id = null, pool_day = null, status = 'idle', hired_at = $3, wage_paid_until = $4, updated_at = $3 where id = $1`,
    [id, ownerId, at, paidUntil],
  );
}

export async function updateCommander(
  q: Queryable,
  id: number,
  patch: Partial<Pick<CommanderRow, 'status' | 'xp' | 'level' | 'attack' | 'defense' | 'mobility' | 'logistics' | 'wage_paid_until'>>,
  at: number,
): Promise<void> {
  const cols = Object.keys(patch) as (keyof typeof patch)[];
  if (!cols.length) return;
  const vals: unknown[] = [id, ...cols.map((c) => patch[c])];
  await q.query(`update npc_commander set ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')}, updated_at = $${vals.length + 1} where id = $1`, [...vals, at]);
}

/** 解雇：从舰队上摘下并删除。 */
export async function deleteCommander(q: Queryable, id: number): Promise<void> {
  await q.query(`update fleet set commander_id = null where commander_id = $1`, [id]);
  await q.query(`delete from npc_commander where id = $1`, [id]);
}

/** 把指挥官派到舰队（commanderId 为 null 时摘下）；原指挥官改为休整。 */
export async function setFleetCommander(q: Queryable, fleetId: number, commanderId: number | null, at: number): Promise<void> {
  await q.query(`update npc_commander set status = 'idle', updated_at = $2 where id = (select commander_id from fleet where id = $1)`, [fleetId, at]);
  if (commanderId != null) {
    await q.query(`update fleet set commander_id = null where commander_id = $1`, [commanderId]);
    await q.query(`update npc_commander set status = 'active', updated_at = $2 where id = $1`, [commanderId, at]);
  }
  await q.query(`update fleet set commander_id = $2, updated_at = $3 where id = $1`, [fleetId, commanderId, at]);
}
