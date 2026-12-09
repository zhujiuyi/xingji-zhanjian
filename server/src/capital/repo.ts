import type { JumpAccess, JumpStructureSettingsRequest } from '@xj/shared/capital/types';
import type { Vec3 } from '@xj/shared/math/vec3';
import type { Queryable } from '../db/db';
import type { ItemRow } from '../db/rows';

export interface JumpSettings {
  structure_id: number;
  access: JumpAccess;
  authorized_corps: number[];
  authorized_characters: number[];
  toll: number;
  deuterium: number;
}

export interface BeaconRow {
  ship_id: number;
  character_id: number;
  character_name: string;
  system_id: number;
  position: Vec3;
  expires_at: number;
}

interface BridgePair {
  first_id: number;
  second_id: number;
}

export async function liveBeacons(q: Queryable, at: number, shipId: number | null = null): Promise<BeaconRow[]> {
  return q.query<BeaconRow>(
    `select b.*, c.name as character_name from ship_jump_beacon b join ship s on s.id = b.ship_id
     join character c on c.id = b.character_id
     where b.expires_at > $1 and ($2::bigint is null or b.ship_id = $2)
       and s.system_id = b.system_id and s.station_id is null and s.structure_hp > 0
     order by b.ship_id`,
    [at, shipId],
  );
}

export async function putBeacon(q: Queryable, shipId: number, characterId: number, systemId: number, pos: Vec3, expiry: number): Promise<void> {
  await q.query(
    `insert into ship_jump_beacon (ship_id, character_id, system_id, position, expires_at) values ($1,$2,$3,$4::jsonb,$5)
     on conflict (ship_id) do update set character_id = excluded.character_id, system_id = excluded.system_id,
       position = excluded.position, expires_at = excluded.expires_at`,
    [shipId, characterId, systemId, JSON.stringify(pos), expiry],
  );
}

export async function expireBeacons(q: Queryable, at: number): Promise<void> {
  await q.query('delete from ship_jump_beacon where expires_at <= $1', [at]);
}

export async function shipReadyAt(q: Queryable, shipId: number): Promise<number> {
  const [r] = await q.query<{ ready_at: number }>('select ready_at from ship_jump_cooldown where ship_id = $1', [shipId]);
  return r?.ready_at ?? 0;
}

export async function setShipReadyAt(q: Queryable, shipId: number, at: number): Promise<void> {
  await q.query(
    'insert into ship_jump_cooldown (ship_id, ready_at) values ($1,$2) on conflict (ship_id) do update set ready_at = excluded.ready_at',
    [shipId, at],
  );
}

export async function jumpSettings(q: Queryable): Promise<Map<number, JumpSettings>> {
  const rows = await q.query<JumpSettings>('select * from jump_structure order by structure_id');
  for (const r of rows) {
    r.authorized_corps = r.authorized_corps.map(Number);
    r.authorized_characters = r.authorized_characters.map(Number);
  }
  return new Map(rows.map((r) => [r.structure_id, r]));
}

export async function saveSettings(q: Queryable, p: JumpStructureSettingsRequest): Promise<void> {
  await q.query(
    `insert into jump_structure (structure_id, access, authorized_corps, authorized_characters, toll) values ($1,$2,$3::bigint[],$4::bigint[],$5)
     on conflict (structure_id) do update set access = excluded.access, authorized_corps = excluded.authorized_corps,
       authorized_characters = excluded.authorized_characters, toll = excluded.toll`,
    [p.structureId, p.access, p.authorizedCorps ?? [], p.authorizedCharacters ?? [], p.toll ?? 0],
  );
}

export async function bridgePairs(q: Queryable): Promise<BridgePair[]> {
  return q.query<BridgePair>('select * from jump_bridge_pair order by first_id');
}

export async function replacePair(q: Queryable, from: number, to: number | null): Promise<boolean> {
  const [current] = await q.query<BridgePair>(
    `select * from jump_bridge_pair where first_id = any($1::bigint[]) or second_id = any($1::bigint[])`,
    [to == null ? [from] : [from, to]],
  );
  if (to == null) {
    if (current) await q.query('delete from jump_bridge_pair where first_id = $1', [current.first_id]);
    return true;
  }
  const [first, second] = [from, to].sort((a, b) => a - b);
  if (current) return current.first_id === first && current.second_id === second;
  await q.query('insert into jump_bridge_pair (first_id, second_id) values ($1,$2)', [first, second]);
  return true;
}

export async function addBridgeFuel(q: Queryable, id: number, quantity: number): Promise<number> {
  const [r] = await q.query<{ deuterium: number }>(
    `insert into jump_structure (structure_id, deuterium) values ($1,$2)
     on conflict (structure_id) do update set deuterium = jump_structure.deuterium + excluded.deuterium returning deuterium`,
    [id, quantity],
  );
  return r.deuterium;
}

export async function burnBridgeFuel(q: Queryable, id: number, quantity: number): Promise<boolean> {
  const rows = await q.query(
    'update jump_structure set deuterium = deuterium - $2 where structure_id = $1 and deuterium >= $2 returning structure_id',
    [id, quantity],
  );
  return rows.length > 0;
}

export async function cargoFuel(q: Queryable, charId: number, shipId: number, typeKey: string, lock: boolean): Promise<ItemRow[]> {
  return q.query<ItemRow>(
    `select * from item where owner_type = 'character' and owner_id = $1 and location_type in ('fuelHold','cargo')
     and location_id = $2 and type_key = $3 order by location_type desc, id${lock ? ' for update' : ''}`,
    [charId, shipId, typeKey],
  );
}

export async function fullWarFactions(q: Queryable): Promise<Set<string>> {
  const rows = await q.query<{ side_a: string; side_b: string }>(
    "select side_a, side_b from war where kind = 'npc' and status = 'active' and full_war",
  );
  return new Set(rows.flatMap((r) => [r.side_a, r.side_b]));
}

export async function originSystem(q: Queryable, systemId: number): Promise<number | null> {
  const [r] = await q.query<{ origin_system_id: number }>(
    `with recursive origin as (
       select origin_system_id, 1 as hop from rift_space where system_id = $1 and closed_at is null
       union all
       select r.origin_system_id, o.hop + 1 from origin o join rift_space r on r.system_id = o.origin_system_id where o.hop < 4
     )
     select origin_system_id from (
       select * from origin
       union all
       select system_id as origin_system_id, 0 as hop from raid_instance where private_system_id = $1 and closed_at is null
     ) o order by hop desc limit 1`,
    [systemId],
  );
  return r?.origin_system_id ?? null;
}
