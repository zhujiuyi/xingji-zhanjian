import type { FactionKey } from '@xj/shared/config/types';
import type { Queryable } from '../db/db';

/**
 * NPC 势力军队的仓储（M6 任务 16；迁移 0025 planet_garrison、0040 npc_outpost / npc_replenish；NPC 舰队是 fleet 行）。
 */

const num = (v: unknown): number => Number(v);
const numOrNull = (v: unknown): number | null => (v == null ? null : Number(v));

export interface GarrisonRow {
  planet_id: number;
  faction_key: string;
  strength: number;
  power: number;
  crew_grade: string;
  target: number;
}
const normG = (r: GarrisonRow): GarrisonRow => ({ ...r, planet_id: num(r.planet_id), strength: num(r.strength), power: Number(r.power), target: num(r.target) });

export async function garrisonCount(q: Queryable): Promise<number> {
  const [r] = await q.query<{ n: number }>(`select count(*)::int as n from planet_garrison`);
  return num(r?.n ?? 0);
}

export async function garrisonOf(q: Queryable, planetId: number, lock = false): Promise<GarrisonRow | null> {
  const [r] = await q.query<GarrisonRow>(`select * from planet_garrison where planet_id = $1${lock ? ' for update' : ''}`, [planetId]);
  return r ? normG(r) : null;
}

export async function garrisonsOf(q: Queryable, faction: string): Promise<GarrisonRow[]> {
  return (await q.query<GarrisonRow>(`select * from planet_garrison where faction_key = $1 order by planet_id`, [faction])).map(normG);
}

export async function upsertGarrison(q: Queryable, g: GarrisonRow, at: number): Promise<void> {
  await q.query(
    `insert into planet_garrison (planet_id, faction_key, strength, power, crew_grade, target, updated_at) values ($1, $2, $3, $4, $5, $6, $7)
     on conflict (planet_id) do update set faction_key = excluded.faction_key, strength = excluded.strength, power = excluded.power,
       crew_grade = excluded.crew_grade, target = excluded.target, updated_at = excluded.updated_at`,
    [g.planet_id, g.faction_key, g.strength, g.power, g.crew_grade, g.target, at],
  );
}

export async function npcFleetCount(q: Queryable): Promise<number> {
  const [r] = await q.query<{ n: number }>(`select count(*)::int as n from fleet where owner_type = 'npcFaction'`);
  return num(r?.n ?? 0);
}

/** 新建一支 NPC 势力舰队（停在空间站或星系里驻守），返回编号 */
export async function insertNpcFleet(q: Queryable, f: { ownerId: number; name: string; systemId: number; stationId: number | null; at: number }): Promise<number> {
  const [r] = await q.query<{ id: number }>(
    `insert into fleet (owner_id, owner_type, name, system_id, station_id, status, rent_paid_until, supply_at, created_at, updated_at)
     values ($1, 'npcFaction', $2, $3, $4, $5, 0, $6, $6, $6) returning id`,
    [f.ownerId, f.name, f.systemId, f.stationId, f.stationId != null ? 'docked' : 'garrison', f.at],
  );
  return num(r.id);
}

/** NPC 指挥官（owner_type npcFaction、编码负数所有者；不发日薪） */
export async function insertNpcCommander(
  q: Queryable,
  c: { ownerId: number; name: string; level: number; stats: Record<'attack' | 'defense' | 'mobility' | 'logistics', number>; traits: string[]; wagePaidUntil: number; fleetId: number | null; at: number },
): Promise<number> {
  const [r] = await q.query<{ id: number }>(
    `insert into npc_commander (owner_id, owner_type, name, level, attack, defense, mobility, logistics, traits, status, wage_paid_until, hired_at, created_at, updated_at)
     values ($1, 'npcFaction', $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $11, $11) returning id`,
    [c.ownerId, c.name, c.level, c.stats.attack, c.stats.defense, c.stats.mobility, c.stats.logistics, JSON.stringify(c.traits), c.fleetId != null ? 'active' : 'idle', c.wagePaidUntil, c.at],
  );
  const id = num(r.id);
  if (c.fleetId != null) await q.query(`update fleet set commander_id = $2 where id = $1`, [c.fleetId, id]);
  return id;
}

export interface OutpostRow {
  id: number;
  faction_key: string;
  rival_key: string;
  system_id: number;
  hp: { shield: number; armor: number; structure: number } | null;
  destroyed_at: number | null;
  rebuild_at: number | null;
  rebuild_faction_key: string | null;
  campaign_capture_at: number | null;
  garrison_fleet_id: number | null;
  updated_at: number;
}
const normO = (r: OutpostRow): OutpostRow => ({
  ...r,
  id: num(r.id),
  system_id: num(r.system_id),
  hp: typeof r.hp === 'string' ? JSON.parse(r.hp) : r.hp,
  destroyed_at: numOrNull(r.destroyed_at),
  rebuild_at: numOrNull(r.rebuild_at),
  rebuild_faction_key: r.rebuild_faction_key ?? null,
  campaign_capture_at: numOrNull(r.campaign_capture_at),
  garrison_fleet_id: numOrNull(r.garrison_fleet_id),
  updated_at: num(r.updated_at),
});

export async function insertOutpost(q: Queryable, o: { faction: string; rival: string; systemId: number; garrisonFleetId: number | null; at: number }): Promise<void> {
  await q.query(
    `insert into npc_outpost (faction_key, rival_key, system_id, garrison_fleet_id, created_at, updated_at) values ($1, $2, $3, $4, $5, $5) on conflict (faction_key, system_id) do nothing`,
    [o.faction, o.rival, o.systemId, o.garrisonFleetId, o.at],
  );
}

export async function outposts(q: Queryable, faction?: string): Promise<OutpostRow[]> {
  return (await q.query<OutpostRow>(`select * from npc_outpost${faction ? ' where faction_key = $1' : ''} order by id`, faction ? [faction] : [])).map(normO);
}

export async function outpostById(q: Queryable, id: number, lock = false): Promise<OutpostRow | null> {
  const [row] = await q.query<OutpostRow>(`select * from npc_outpost where id=$1${lock ? ' for update' : ''}`, [id]);
  return row ? normO(row) : null;
}

export async function saveOutpostHp(q: Queryable, id: number, hp: NonNullable<OutpostRow['hp']>, at: number): Promise<void> {
  await q.query('update npc_outpost set hp=$2::jsonb,updated_at=$3 where id=$1', [id, JSON.stringify(hp), at]);
}

export async function setOutpostCampaign(q: Queryable, id: number, faction: string, rival: string, dueAt: number | null): Promise<OutpostRow | null> {
  const [row] = await q.query<OutpostRow>(`update npc_outpost set campaign_capture_at=case when $4::bigint is null then null
    else least(campaign_capture_at,$4) end where id=$1 and faction_key=$2 and rival_key=$3 and destroyed_at is null returning *`, [id, faction, rival, dueAt]);
  return row ? normO(row) : null;
}

export async function startOutpostRebuild(q: Queryable, id: number, faction: string, at: number, dueAt: number): Promise<OutpostRow> {
  const [row] = await q.query<OutpostRow>(`update npc_outpost set hp=null,destroyed_at=$2,updated_at=$2,
    rebuild_at=$3,rebuild_faction_key=$4,garrison_fleet_id=null,campaign_capture_at=null where id=$1 returning *`, [id, at, dueAt, faction]);
  return normO(row);
}

export async function finishOutpostRebuild(q: Queryable, row: OutpostRow, faction: string, fleetId: number, at: number): Promise<OutpostRow> {
  const rival = faction === row.faction_key ? row.rival_key : row.faction_key;
  const [saved] = await q.query<OutpostRow>(`update npc_outpost set faction_key=$2,rival_key=$3,hp=null,destroyed_at=null,
    rebuild_at=null,rebuild_faction_key=null,garrison_fleet_id=$4,updated_at=$5 where id=$1 returning *`, [row.id, faction, rival, fleetId, at]);
  return normO(saved);
}

/** 记补员需求（同一去处同一舰型累加） */
export async function addReplenish(q: Queryable, r: { faction: string; regionId: number; target: string; typeKey: string; count: number; at: number }): Promise<void> {
  if (r.count <= 0) return;
  await q.query(
    `insert into npc_replenish (faction_key, region_id, target, type_key, count, created_at) values ($1, $2, $3, $4, $5, $6)
     on conflict (faction_key, target, type_key) do update set count = npc_replenish.count + excluded.count`,
    [r.faction, r.regionId, r.target, r.typeKey, r.count, r.at],
  );
}

export interface ReplenishRow {
  id: number;
  faction_key: string;
  region_id: number;
  target: string;
  type_key: string;
  count: number;
}
export async function replenishOf(q: Queryable, faction?: string): Promise<ReplenishRow[]> {
  return (
    await q.query<ReplenishRow>(`select id, faction_key, region_id, target, type_key, count from npc_replenish${faction ? ' where faction_key = $1' : ''} order by id for update`, faction ? [faction] : [])
  ).map((r) => ({ ...r, id: num(r.id), region_id: num(r.region_id), count: num(r.count) }));
}

/** 私兵待补舰型进入本地物资库的产能和采购需求。 */
export async function nobleReplenishmentIn(q: Queryable, faction: FactionKey, regionId: number): Promise<{ type_key: string; count: number }[]> {
  return q.query(`select r.type_key,sum(r.count)::int as count from npc_replenish r
    join fleet f on r.target=concat('fleet:',f.id) and f.noble_private_id is not null
    where r.faction_key=$1 and r.region_id=$2 group by r.type_key`, [faction, regionId]);
}

export async function setReplenishCount(q: Queryable, id: number, count: number): Promise<void> {
  if (count <= 0) await q.query(`delete from npc_replenish where id = $1`, [id]);
  else await q.query(`update npc_replenish set count = $2 where id = $1`, [id, count]);
}
