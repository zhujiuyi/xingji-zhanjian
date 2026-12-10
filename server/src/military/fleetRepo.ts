import type { FleetStatus, FleetTactics, StrategicOrder } from '@xj/shared/military/types';
import type { DroneStock } from '@xj/shared/combatSystems/types';
import type { Queryable } from '../db/db';

export interface FleetRow {
  id: number;
  owner_id: number;
  name: string;
  commander_id: number | null;
  system_id: number;
  station_id: number | null;
  status: FleetStatus;
  orders: StrategicOrder[];
  tactics: Partial<FleetTactics>;
  next_system_id: number | null;
  next_arrive_at: number | null;
  supply: number;
  morale: 'normal' | 'low' | 'broken';
  auto_replenish: boolean;
  owner_only: boolean;
  template_id: number | null;
  rent_paid_until: number;
  created_at: number;
  updated_at: number;
  // —— M6 ——
  owner_type: 'character' | 'playerFaction' | 'npcFaction';
  /** 日租用游戏币还是可用贡献（贡献雇佣，M6 任务 6） */
  rent_currency: 'coins' | 'contribution';
  /** 配额舰队：在兵力配额内由该附庸军团出钱招募和养的势力舰队（M6 任务 6） */
  quota_corp_id: number | null;
  /** 已划给贵族的 NPC 勢力舰队，继续计入原所属势力。 */
  noble_private_id?: number | null;
  noble_depot_region_id?: number | null;
  punitive_wave?: number | null;
}

/** 中队剩余血量（数值结算、交接用；空对象 = 满血）。值为整个中队的合计。 */
export interface HpPool {
  shield?: number;
  armor?: number;
  hull?: number;
}

export interface SquadronRow {
  id: number;
  fleet_id: number;
  type_key: string;
  count: number;
  crew_grade: 'recruit' | 'regular' | 'veteran' | 'elite';
  crew_service?: number[] | null;
  drone_stock?: (DroneStock | null)[] | null;
  hp_pool: HpPool;
  created_at: number;
  updated_at: number;
}

export interface TemplateRow {
  id: number;
  owner_id: number;
  name: string;
  squadrons: { typeKey: string; count: number }[];
  created_at: number;
}

const json = <T>(v: unknown): T => (typeof v === 'string' ? (JSON.parse(v) as T) : (v as T));

function normFleet(r: FleetRow): FleetRow {
  r.quota_corp_id = r.quota_corp_id == null ? null : Number(r.quota_corp_id);
  r.noble_private_id = r.noble_private_id == null ? null : Number(r.noble_private_id);
  r.noble_depot_region_id = r.noble_depot_region_id == null ? null : Number(r.noble_depot_region_id);
  r.orders = json<StrategicOrder[]>(r.orders) ?? [];
  r.tactics = json<Partial<FleetTactics>>(r.tactics) ?? {};
  return r;
}
function normSquadron(r: SquadronRow): SquadronRow {
  r.hp_pool = json<HpPool>(r.hp_pool) ?? {};
  r.crew_service = json<number[] | null>(r.crew_service) ?? null;
  r.drone_stock = json<(DroneStock | null)[] | null>(r.drone_stock) ?? null;
  return r;
}

export function squadronDroneRoster(squadron: SquadronRow): (DroneStock | null)[] {
  return Array.from({ length: squadron.count }, (_, i) => squadron.drone_stock?.[i] ?? null);
}

export async function insertFleet(
  q: Queryable,
  f: { ownerId: number; name: string; systemId: number; stationId: number | null; at: number; rentPaidUntil: number },
): Promise<FleetRow> {
  const [r] = await q.query<FleetRow>(
    `insert into fleet (owner_id, name, system_id, station_id, status, rent_paid_until, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7, $7) returning *`,
    [f.ownerId, f.name, f.systemId, f.stationId, f.stationId != null ? 'docked' : 'garrison', f.rentPaidUntil, f.at],
  );
  return normFleet(r);
}

export async function fleetById(q: Queryable, id: number, lock = false): Promise<FleetRow | null> {
  const [r] = await q.query<FleetRow>(`select * from fleet where id = $1${lock ? ' for update' : ''}`, [id]);
  return r ? normFleet(r) : null;
}

export async function fleetsOf(q: Queryable, ownerId: number): Promise<FleetRow[]> {
  return (await q.query<FleetRow>(`select * from fleet where owner_id = $1 order by id`, [ownerId])).map(normFleet);
}

/** 租金到期的舰队（rent_paid_until ≤ at）。 */
/** 日租只对角色雇佣的舰队（M6：势力舰队 owner_type = playerFaction / npcFaction 不按角色日租扣费）。 */
export async function fleetsRentDue(q: Queryable, at: number): Promise<FleetRow[]> {
  return (await q.query<FleetRow>(`select * from fleet where owner_type = 'character' and rent_paid_until <= $1 order by owner_id, id`, [at])).map(normFleet);
}

/** 开着自动补员、记住了模板、停在空间站的舰队。 */
export async function fleetsToReplenish(q: Queryable): Promise<FleetRow[]> {
  return (
    await q.query<FleetRow>(`select * from fleet where auto_replenish and template_id is not null and station_id is not null and status = 'docked' order by id`)
  ).map(normFleet);
}

export async function allFleets(q: Queryable): Promise<FleetRow[]> {
  return (await q.query<FleetRow>(`select * from fleet order by id`)).map(normFleet);
}

const FLEET_COLS = [
  'name',
  'commander_id',
  'system_id',
  'station_id',
  'status',
  'orders',
  'tactics',
  'next_system_id',
  'next_arrive_at',
  'supply',
  'morale',
  'auto_replenish',
  'owner_only',
  'template_id',
  'rent_paid_until',
  'rent_currency',
] as const;
export type FleetPatch = Partial<Pick<FleetRow, (typeof FLEET_COLS)[number]>>;

export async function updateFleet(q: Queryable, id: number, patch: FleetPatch, at: number): Promise<void> {
  const sets: string[] = [];
  const vals: unknown[] = [id];
  for (const col of FLEET_COLS) {
    if (!(col in patch)) continue;
    const v = patch[col];
    const isJson = col === 'orders' || col === 'tactics';
    vals.push(isJson ? JSON.stringify(v) : v);
    sets.push(`${col} = $${vals.length}${isJson ? '::jsonb' : ''}`);
  }
  if (!sets.length) return;
  vals.push(at);
  await q.query(`update fleet set ${sets.join(', ')}, updated_at = $${vals.length} where id = $1`, vals);
}

export async function deleteFleet(q: Queryable, id: number): Promise<void> {
  await q.query(`update npc_commander set status = 'idle' where id = (select commander_id from fleet where id = $1)`, [id]);
  await q.query(`delete from fleet where id = $1`, [id]);
}

export async function squadronsOf(q: Queryable, fleetIds: number[]): Promise<SquadronRow[]> {
  if (!fleetIds.length) return [];
  return (await q.query<SquadronRow>(`select * from squadron where fleet_id = any($1) order by fleet_id, id`, [fleetIds])).map(normSquadron);
}

export async function squadronById(q: Queryable, id: number): Promise<SquadronRow | null> {
  const [r] = await q.query<SquadronRow>(`select * from squadron where id = $1 for update`, [id]);
  return r ? normSquadron(r) : null;
}

export async function insertSquadron(
  q: Queryable,
  s: { fleetId: number; typeKey: string; count: number; crewGrade?: SquadronRow['crew_grade']; crewService?: number[]; droneStock?: (DroneStock | null)[]; hpPool?: HpPool; at: number },
): Promise<SquadronRow> {
  const [r] = await q.query<SquadronRow>(
    `insert into squadron (fleet_id, type_key, count, crew_grade, hp_pool, created_at, updated_at, crew_service, drone_stock)
     values ($1, $2, $3, $4, $5::jsonb, $6, $6, $7::jsonb, $8::jsonb) returning *`,
    [s.fleetId, s.typeKey, s.count, s.crewGrade ?? 'regular', JSON.stringify(s.hpPool ?? {}), s.at,
      s.crewService ? JSON.stringify(s.crewService) : null, s.droneStock ? JSON.stringify(s.droneStock) : null],
  );
  return normSquadron(r);
}

export async function updateSquadron(q: Queryable, id: number, patch: { count?: number; hpPool?: HpPool; fleetId?: number; crewService?: number[]; droneStock?: (DroneStock | null)[] }, at: number): Promise<void> {
  const sets: string[] = [];
  const vals: unknown[] = [id];
  if (patch.count != null) {
    vals.push(patch.count);
    sets.push(`count = $${vals.length}`);
  }
  if (patch.hpPool) {
    vals.push(JSON.stringify(patch.hpPool));
    sets.push(`hp_pool = $${vals.length}::jsonb`);
  }
  if (patch.crewService) {
    vals.push(JSON.stringify(patch.crewService));
    sets.push(`crew_service = $${vals.length}::jsonb`);
  } else if (patch.count != null) {
    // 减员默认从队尾移除，且确认补员时不会复用已退役舰船的记录。
    sets.push(`crew_service = case when crew_service is null then null else
      (select coalesce(jsonb_agg(value order by ordinality),'[]'::jsonb) from jsonb_array_elements(crew_service) with ordinality where ordinality <= $2::int) end`);
  }
  if (patch.droneStock) {
    vals.push(JSON.stringify(patch.droneStock));
    sets.push(`drone_stock = $${vals.length}::jsonb`);
  } else if (patch.count != null) {
    sets.push(`drone_stock = case when drone_stock is null then null else
      (select coalesce(jsonb_agg(value order by ordinality),'[]'::jsonb) from jsonb_array_elements(drone_stock) with ordinality where ordinality <= $2::int) end`);
  }
  if (patch.fleetId != null) {
    vals.push(patch.fleetId);
    sets.push(`fleet_id = $${vals.length}`);
  }
  if (!sets.length) return;
  vals.push(at);
  await q.query(`update squadron set ${sets.join(', ')}, updated_at = $${vals.length} where id = $1`, vals);
}

export async function deleteSquadron(q: Queryable, id: number): Promise<void> {
  await q.query(`delete from squadron where id = $1`, [id]);
}

export interface SquadronBattleUpdate {
  id: number;
  count: number;
  hp_pool: HpPool;
  crew_service?: number[];
  drone_stock?: (DroneStock | null)[];
}

/** 同一场战斗的中队伤势和逐舰消耗，在结算事务中一次写回。 */
export async function saveSquadronBattleResults(q: Queryable, updates: SquadronBattleUpdate[], at: number): Promise<void> {
  if (!updates.length) return;
  await q.query(
    `update squadron s set count = u.count, hp_pool = u.hp_pool, updated_at = $2,
       crew_service = coalesce(u.crew_service, case when s.crew_service is not null then
         (select coalesce(jsonb_agg(value order by ordinality), '[]'::jsonb)
          from jsonb_array_elements(s.crew_service) with ordinality where ordinality <= u.count) end),
       drone_stock = coalesce(u.drone_stock, case when s.drone_stock is not null then
         (select coalesce(jsonb_agg(value order by ordinality), '[]'::jsonb)
          from jsonb_array_elements(s.drone_stock) with ordinality where ordinality <= u.count) end)
     from jsonb_to_recordset($1::jsonb) as u(id bigint, count int, hp_pool jsonb, crew_service jsonb, drone_stock jsonb)
     where s.id = u.id`,
    [JSON.stringify(updates), at],
  );
}

export async function templatesOf(q: Queryable, ownerId: number): Promise<TemplateRow[]> {
  return (await q.query<TemplateRow>(`select * from fleet_template where owner_id = $1 order by id`, [ownerId])).map((r) => ({
    ...r,
    squadrons: json<TemplateRow['squadrons']>(r.squadrons),
  }));
}

export async function saveTemplate(
  q: Queryable,
  t: { id?: number; ownerId: number; name: string; squadrons: TemplateRow['squadrons']; at: number },
): Promise<number | null> {
  if (t.id != null) {
    const rows = await q.query<{ id: number }>(`update fleet_template set name = $3, squadrons = $4::jsonb where id = $1 and owner_id = $2 returning id`, [
      t.id,
      t.ownerId,
      t.name,
      JSON.stringify(t.squadrons),
    ]);
    return rows[0]?.id ?? null;
  }
  const [r] = await q.query<{ id: number }>(`insert into fleet_template (owner_id, name, squadrons, created_at) values ($1, $2, $3::jsonb, $4) returning id`, [
    t.ownerId,
    t.name,
    JSON.stringify(t.squadrons),
    t.at,
  ]);
  return r.id;
}

/** 行军中、下一跳已到达时间的舰队（战略层推进用）。 */
export async function fleetsArriving(q: Queryable, at: number): Promise<FleetRow[]> {
  return (await q.query<FleetRow>(`select * from fleet where status = 'marching' and next_arrive_at <= $1 order by next_arrive_at, id`, [at])).map(normFleet);
}

/** 有常驻指令（跟随、护航、巡逻）的舰队：每次推进时检查要不要动身。 */
export async function fleetsWithStandingOrders(q: Queryable): Promise<FleetRow[]> {
  return (
    await q.query<FleetRow>(
      `select * from fleet where status in ('garrison', 'docked') and jsonb_array_length(orders) > 0 and orders->0->>'kind' in ('follow', 'escort', 'patrol') order by id`,
    )
  ).map(normFleet);
}

export async function fleetsInSystem(q: Queryable, systemId: number): Promise<FleetRow[]> {
  return (await q.query<FleetRow>(`select * from fleet where system_id = $1 order by id`, [systemId])).map(normFleet);
}

export async function fleetsByIds(q: Queryable, ids: number[]): Promise<FleetRow[]> {
  if (!ids.length) return [];
  return (await q.query<FleetRow>(`select * from fleet where id = any($1) order by id`, [ids])).map(normFleet);
}
