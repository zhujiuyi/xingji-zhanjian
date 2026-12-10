import type { FactionKey } from '@xj/shared/config/types';
import type { ConvoyCargo, ConvoyStatus } from '@xj/shared/npcEconomy/convoy';
import type { Queryable } from '../db/db';

export interface ConvoyRow {
  fleet_id: number;
  hauler_squadron_id: number;
  hauler_type: string;
  faction_key: FactionKey;
  source_region_id: number;
  destination_region_id: number;
  destination_system_id: number;
  category: string;
  route: number[];
  departed_at: number;
  status: ConvoyStatus;
  completed_at: number | null;
}

export async function convoyOf(q: Queryable, fleetId: number, lock = false): Promise<ConvoyRow | null> {
  const [row] = await q.query<ConvoyRow>('select * from npc_trade_convoy where fleet_id = $1' + (lock ? ' for update' : ''), [fleetId]);
  return row ? { ...row, route: row.route.map(Number) } : null;
}

export async function convoyFactions(q: Queryable, fleetIds: number[]): Promise<Map<number, FactionKey>> {
  if (!fleetIds.length) return new Map();
  const rows = await q.query<{ fleet_id: number; faction_key: FactionKey }>(
    "select fleet_id, faction_key from npc_trade_convoy where fleet_id = any($1::bigint[]) and status = 'inTransit'", [fleetIds],
  );
  return new Map(rows.map((row) => [row.fleet_id, row.faction_key]));
}

export async function insertConvoy(q: Queryable, row: Omit<ConvoyRow, 'status' | 'completed_at'>, cargo: ConvoyCargo[]): Promise<void> {
  await q.query(
    `insert into npc_trade_convoy (fleet_id, hauler_squadron_id, hauler_type, faction_key, source_region_id, destination_region_id, destination_system_id, category, route, departed_at)
      values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [row.fleet_id, row.hauler_squadron_id, row.hauler_type, row.faction_key, row.source_region_id, row.destination_region_id,
      row.destination_system_id, row.category, row.route, row.departed_at],
  );
  for (const [i, hold] of cargo.entries()) {
    await q.query(
      `insert into npc_trade_convoy_hold (fleet_id, hauler_no, type_key, quantity, depot_units, packaged) values ($1, $2, $3, $4, $5, $6)`,
      [row.fleet_id, i + 1, hold.typeKey, hold.quantity, hold.depotUnits, hold.packaged],
    );
  }
}

type HoldRow = { hauler_no: number; type_key: string; quantity: number; depot_units: number; packaged: boolean };

export async function activeHolds(q: Queryable, fleetId: number): Promise<HoldRow[]> {
  return q.query<HoldRow>(
    "select hauler_no, type_key, quantity, depot_units, packaged from npc_trade_convoy_hold where fleet_id = $1 and fate = 'loaded' order by hauler_no",
    [fleetId],
  );
}

export async function loseHoldForWreck(q: Queryable, fleetId: number, origin: string, at: number): Promise<HoldRow | null> {
  const [row] = await q.query<HoldRow>(
    `update npc_trade_convoy_hold set fate = 'lost', wreck_origin = $2, settled_at = $3
      where fleet_id = $1 and hauler_no = (
        select max(hauler_no) from npc_trade_convoy_hold where fleet_id = $1 and fate = 'loaded'
      ) and not exists (select 1 from npc_trade_convoy_hold where wreck_origin = $2)
      returning hauler_no, type_key, quantity, depot_units, packaged`, [fleetId, origin, at],
  );
  return row ?? null;
}

/** 运输舰没留下残骸就损失了（实时战斗未结算残骸、重启等）：按实际存活数把编号靠后的货单记为损失。 */
export async function loseHoldsBeyond(q: Queryable, fleetId: number, surviving: number, at: number): Promise<number> {
  const rows = await q.query(
    `update npc_trade_convoy_hold set fate = 'lost', settled_at = $3
      where fleet_id = $1 and fate = 'loaded' and hauler_no in (
        select hauler_no from npc_trade_convoy_hold where fleet_id = $1 and fate = 'loaded' order by hauler_no offset $2
      ) returning hauler_no`, [fleetId, surviving, at],
  );
  return rows.length;
}

export async function finishConvoy(q: Queryable, fleetId: number, status: Exclude<ConvoyStatus, 'inTransit'>, at: number): Promise<void> {
  await q.query("update npc_trade_convoy_hold set fate = $2, settled_at = $3 where fleet_id = $1 and fate = 'loaded'", [fleetId, status, at]);
  await q.query("update npc_trade_convoy set status = $2, completed_at = $3 where fleet_id = $1 and status = 'inTransit'", [fleetId, status, at]);
}

export async function pendingDeliveries(q: Queryable, faction: FactionKey, hour: number) {
  return q.query<{ destination_region_id: number; category: string; units: number; dispatched: boolean }>(
    `select destination_region_id, category, coalesce(sum(h.depot_units), 0) as units, bool_or(c.departed_at = $2) as dispatched
      from npc_trade_convoy c left join npc_trade_convoy_hold h on h.fleet_id = c.fleet_id and h.fate = 'loaded'
      where faction_key = $1 and (c.status = 'inTransit' or c.departed_at = $2)
      group by destination_region_id, category`, [faction, hour],
  );
}

export async function fleetIdsAtDestination(q: Queryable): Promise<number[]> {
  const rows = await q.query<{ fleet_id: number }>(
    `select c.fleet_id from npc_trade_convoy c join fleet f on f.id = c.fleet_id
      where (c.status = 'lost' or (c.status = 'inTransit' and f.system_id = c.destination_system_id))
        and f.status in ('garrison', 'docked') and f.orders = '[]'::jsonb order by c.fleet_id`,
  );
  return rows.map((r) => r.fleet_id);
}

export async function fleetIdsAtStopover(q: Queryable, readyBefore: number): Promise<number[]> {
  const rows = await q.query<{ fleet_id: number }>(
    `select c.fleet_id from npc_trade_convoy c join fleet f on f.id = c.fleet_id
      where c.status = 'inTransit' and f.system_id <> c.destination_system_id and f.updated_at <= $1
        and f.status in ('garrison', 'docked') and f.orders = '[]'::jsonb order by c.fleet_id`, [readyBefore],
  );
  return rows.map((r) => r.fleet_id);
}

export async function saveRoute(q: Queryable, fleetId: number, route: number[]): Promise<void> {
  await q.query('update npc_trade_convoy set route = $2 where fleet_id = $1', [fleetId, route]);
}

export async function blockadeSystems(q: Queryable, systemIdsOfRegion: (regionId: number) => number[], now: number): Promise<Set<number>> {
  const rows = await q.query<{ region_id: number | null; route: number[] | string | null }>(
    `select region_id, route from npc_economy_event where kind = 'pirateBlockade' and starts_at <= $1 and ends_at > $1`, [now],
  );
  const avoid = new Set<number>();
  for (const row of rows) {
    const route = typeof row.route === 'string' ? JSON.parse(row.route) as number[] : row.route;
    for (const id of route ?? (row.region_id == null ? [] : systemIdsOfRegion(row.region_id))) avoid.add(id);
  }
  return avoid;
}
