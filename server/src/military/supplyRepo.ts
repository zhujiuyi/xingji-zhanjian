import type { FleetOwnerType, Morale } from '@xj/shared/military/types';
import type { Queryable } from '../db/db';
import type { ItemRow } from '../db/rows';
import type { FleetRow } from './fleetRepo';

/**
 * 补给、士气、欠饷与玩家势力读取的仓储层（M6 任务 8）。SQL 只在这里出现。
 * 玩家势力的表（player_faction、player_faction_post）按骨架约定直接读（任务 5 的服务接口出来后可换成调用）。
 */

/** 舰队行 + 迁移 0025 的所有者类型 + 迁移 0032 的补给结算列 */
export interface SupplyFleetRow extends FleetRow {
  owner_type: FleetOwnerType;
  supply_at: number | null;
  supply_depot: number | null;
  supply_debt: { fuel?: number; ammo?: number };
  starved: boolean;
  attrition_frac: number;
  unpaid_days: number;
}

const json = <T>(v: unknown): T => (typeof v === 'string' ? (JSON.parse(v) as T) : (v as T));
const numOrNull = (v: unknown): number | null => (v == null ? null : Number(v));

function norm(r: SupplyFleetRow): SupplyFleetRow {
  r.id = Number(r.id);
  r.owner_id = Number(r.owner_id);
  r.system_id = Number(r.system_id);
  r.station_id = numOrNull(r.station_id);
  r.commander_id = numOrNull(r.commander_id);
  r.quota_corp_id = numOrNull(r.quota_corp_id);
  r.orders = json(r.orders) ?? [];
  r.tactics = json(r.tactics) ?? {};
  r.supply = Number(r.supply);
  r.owner_type = (r.owner_type ?? 'character') as FleetOwnerType;
  r.supply_at = numOrNull(r.supply_at);
  r.supply_depot = numOrNull(r.supply_depot);
  r.supply_debt = json(r.supply_debt) ?? {};
  r.attrition_frac = Number(r.attrition_frac ?? 0);
  r.unpaid_days = Number(r.unpaid_days ?? 0);
  return r;
}

export async function allSupplyFleets(q: Queryable): Promise<SupplyFleetRow[]> {
  return (await q.query<SupplyFleetRow>(`select * from fleet order by id`)).map(norm);
}

export async function supplyFleetById(q: Queryable, id: number, lock = false): Promise<SupplyFleetRow | null> {
  const [r] = await q.query<SupplyFleetRow>(`select * from fleet where id = $1${lock ? ' for update' : ''}`, [id]);
  return r ? norm(r) : null;
}

export async function fleetsOfOwner(q: Queryable, ownerType: FleetOwnerType, ownerId: number): Promise<SupplyFleetRow[]> {
  return (await q.query<SupplyFleetRow>(`select * from fleet where owner_type = $1 and owner_id = $2 order by id`, [ownerType, ownerId])).map(norm);
}

export interface SupplyPatch {
  supply?: number;
  morale?: Morale;
  supply_at?: number;
  supply_depot?: number | null;
  supply_debt?: { fuel?: number; ammo?: number };
  starved?: boolean;
  attrition_frac?: number;
  unpaid_days?: number;
}

export async function updateSupplyState(q: Queryable, id: number, patch: SupplyPatch, at: number): Promise<void> {
  const sets: string[] = [];
  const vals: unknown[] = [id];
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    vals.push(k === 'supply_debt' ? JSON.stringify(v) : v);
    sets.push(`${k} = $${vals.length}${k === 'supply_debt' ? '::jsonb' : ''}`);
  }
  if (!sets.length) return;
  vals.push(at);
  await q.query(`update fleet set ${sets.join(', ')}, updated_at = $${vals.length} where id = $1`, vals);
}

/** 角色的势力键（效忠；没初始化的新角色视为出身势力）与所在军团 */
export async function polityOfChars(q: Queryable, charIds: number[]): Promise<Map<number, { polity: string | null; corpId: number | null }>> {
  const out = new Map<number, { polity: string | null; corpId: number | null }>();
  if (!charIds.length) return out;
  const rows = await q.query<{ id: number; loyalty: string | null; loyalty_changed_at: number | null; origin_faction: string; corp_id: number | null }>(
    `select c.id, c.loyalty, c.loyalty_changed_at, c.origin_faction, m.corp_id
       from character c left join corp_member m on m.character_id = c.id where c.id = any($1::bigint[])`,
    [charIds],
  );
  for (const r of rows) {
    const polity = r.loyalty ?? (r.loyalty_changed_at == null ? r.origin_faction : null);
    out.set(Number(r.id), { polity, corpId: numOrNull(r.corp_id) });
  }
  return out;
}

// —— 玩家势力（骨架约定：player_faction、player_faction_post；金库 wallet owner_type playerFaction）——

export interface PlayerFactionLite {
  id: number;
  name: string;
  leader_id: number;
  status: string;
  core_structure_id: number | null;
  wage_day: number | null;
  arrears: number;
}

const normPf = (r: PlayerFactionLite): PlayerFactionLite => ({
  ...r,
  id: Number(r.id),
  leader_id: Number(r.leader_id),
  core_structure_id: numOrNull(r.core_structure_id),
  wage_day: numOrNull(r.wage_day),
  arrears: Number(r.arrears ?? 0),
});

export async function playerFactionById(q: Queryable, id: number, lock = false): Promise<PlayerFactionLite | null> {
  const [r] = await q.query<PlayerFactionLite>(
    `select id, name, leader_id, status, core_structure_id, wage_day, arrears from player_faction where id = $1${lock ? ' for update' : ''}`,
    [id],
  );
  return r ? normPf(r) : null;
}

export async function activePlayerFactions(q: Queryable): Promise<PlayerFactionLite[]> {
  return (await q.query<PlayerFactionLite>(`select id, name, leader_id, status, core_structure_id, wage_day, arrears from player_faction where status = 'active' order by id`)).map(normPf);
}

export async function setWageDay(q: Queryable, id: number, day: number, addArrears: number, at: number): Promise<void> {
  await q.query(`update player_faction set wage_day = $2, arrears = arrears + $3, updated_at = $4 where id = $1`, [id, day, addArrears, at]);
}

/** 某人在玩家势力里担任的职务 */
export async function postsOf(q: Queryable, factionId: number, charId: number): Promise<string[]> {
  return (await q.query<{ post: string }>(`select post from player_faction_post where faction_id = $1 and character_id = $2`, [factionId, charId])).map((r) => r.post);
}

/** 担任某些职务的人 */
export async function holdersOf(q: Queryable, factionId: number, posts: string[]): Promise<number[]> {
  return (await q.query<{ character_id: number }>(`select distinct character_id from player_faction_post where faction_id = $1 and post = any($2::text[])`, [factionId, posts])).map((r) =>
    Number(r.character_id),
  );
}

export async function structureById(q: Queryable, id: number): Promise<{ id: number; type_key: string; owner_corp_id: number; system_id: number; planet_id: number; state: string; corp_faction: string | null } | null> {
  const [r] = await q.query<{ id: number; type_key: string; owner_corp_id: number; system_id: number; planet_id: number; state: string; corp_faction: string | null }>(
    `select s.id, s.type_key, s.owner_corp_id, s.system_id, s.planet_id, s.state, c.faction_key as corp_faction
       from structure s left join corp c on c.id = s.owner_corp_id where s.id = $1`,
    [id],
  );
  return r ? { ...r, id: Number(r.id), owner_corp_id: Number(r.owner_corp_id), system_id: Number(r.system_id), planet_id: Number(r.planet_id) } : null;
}

// —— 势力仓库（item.location_type = 'factionHangar'，owner_type = 'playerFaction'）——

/** 补给仓库里某种物品的堆叠（加锁，按编号升序） */
export async function depotStacks(q: Queryable, factionId: number, stationId: number, typeKey: string): Promise<ItemRow[]> {
  return q.query<ItemRow>(
    `select * from item where owner_type = 'playerFaction' and owner_id = $1 and location_type = 'factionHangar' and location_id = $2 and type_key = $3
       order by id for update`,
    [factionId, stationId, typeKey],
  );
}

/** 个人机库里某种物品的堆叠（加锁） */
export async function hangarStacks(q: Queryable, charId: number, stationId: number, typeKey: string, packaged?: boolean): Promise<ItemRow[]> {
  return q.query<ItemRow>(
    `select * from item where owner_type = 'character' and owner_id = $1 and location_type = 'hangar' and location_id = $2 and type_key = $3
       ${packaged == null ? '' : `and packaged = ${packaged ? 'true' : 'false'}`} order by id for update`,
    [charId, stationId, typeKey],
  );
}

/** 角色名 */
export async function nameOfChar(q: Queryable, charId: number): Promise<string> {
  const [r] = await q.query<{ name: string }>(`select name from character where id = $1`, [charId]);
  return r?.name ?? `#${charId}`;
}
