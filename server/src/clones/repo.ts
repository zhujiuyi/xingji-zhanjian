import type { FactionKey } from '@xj/shared/config/types';
import type { Queryable } from '../db/db';
import type { ShipRow } from '../db/rows';
import type { ImplantRow } from '../skills/skillsRepo';

export interface CloneCharacterRow {
  id: number;
  origin_faction: FactionKey;
  loyalty: string | null;
  loyalty_changed_at: number | null;
  clone_base_station_id: number;
}

export interface JumpCloneRow {
  id: number;
  character_id: number;
  station_id: number;
  created_at: number;
}

export async function cloneCharacter(q: Queryable, charId: number, lock = false): Promise<CloneCharacterRow | null> {
  const [row] = await q.query<CloneCharacterRow>(
    `select id,origin_faction,loyalty,loyalty_changed_at,clone_base_station_id from character where id=$1${lock ? ' for update' : ''}`,
    [charId],
  );
  return row ?? null;
}

export async function cloneCooldown(q: Queryable, charId: number): Promise<{ base_changed_at: number | null; jumped_at: number | null }> {
  const [row] = await q.query<{ base_changed_at: number | null; jumped_at: number | null }>(
    'select base_changed_at, jumped_at from clone_cooldown where character_id=$1', [charId],
  );
  return row ?? { base_changed_at: null, jumped_at: null };
}

export async function recordBaseChange(q: Queryable, charId: number, now: number): Promise<void> {
  await q.query(
    `insert into clone_cooldown (character_id,base_changed_at) values ($1,$2)
     on conflict (character_id) do update set base_changed_at=excluded.base_changed_at`,
    [charId, now],
  );
}

export async function recordJump(q: Queryable, charId: number, now: number): Promise<void> {
  await q.query(
    `insert into clone_cooldown (character_id,jumped_at) values ($1,$2)
     on conflict (character_id) do update set jumped_at=excluded.jumped_at`,
    [charId, now],
  );
}

export function jumpClonesOf(q: Queryable, charId: number, lock = false): Promise<JumpCloneRow[]> {
  return q.query<JumpCloneRow>(`select * from jump_clone where character_id=$1 order by id${lock ? ' for update' : ''}`, [charId]);
}

export async function createJumpClone(q: Queryable, charId: number, stationId: number, now: number): Promise<JumpCloneRow> {
  const [row] = await q.query<JumpCloneRow>(
    'insert into jump_clone (character_id,station_id,created_at) values ($1,$2,$3) returning *',
    [charId, stationId, now],
  );
  return row;
}

export async function deleteJumpClone(q: Queryable, cloneId: number): Promise<void> {
  await q.query('delete from jump_clone where id=$1', [cloneId]);
}

export async function deleteJumpClonesAt(q: Queryable, stationId: number): Promise<number[]> {
  const rows = await q.query<{ character_id: number }>(
    'delete from jump_clone where station_id=$1 returning character_id', [stationId],
  );
  return rows.map((row) => row.character_id);
}

export function implantsOf(q: Queryable, charId: number, lock = false): Promise<ImplantRow[]> {
  return q.query<ImplantRow>(
    `select * from implant where character_id=$1 order by slot,id${lock ? ' for update' : ''}`, [charId],
  );
}

export async function moveImplants(q: Queryable, ids: number[], cloneId: number | null): Promise<void> {
  if (ids.length) await q.query('update implant set clone_id=$2 where id=any($1::bigint[])', [ids, cloneId]);
}

export async function lockOccupiedShip(q: Queryable, charId: number): Promise<ShipRow | null> {
  const [row] = await q.query<ShipRow>('select * from ship where pilot_character_id=$1 for update', [charId]);
  return row ?? null;
}

export async function lockStoredCapsule(q: Queryable, charId: number, stationId: number, typeKey: string): Promise<ShipRow | null> {
  const [row] = await q.query<ShipRow>(
    `select * from ship where owner_character_id=$1 and station_id=$2 and type_key=$3 and pilot_character_id is null
     order by id limit 1 for update`, [charId, stationId, typeKey],
  );
  return row ?? null;
}
