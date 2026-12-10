import type { Vec3 } from '@xj/shared/math/vec3';
import type { WreckOwner } from '@xj/shared/wreck/types';
import type { Queryable } from '../db/db';
import { ledger, locKey } from '../db/repos/itemRepo';
import type { ItemRow } from '../db/rows';
import type { WreckHull } from './loot';

export interface NewWreck {
  /** 生产者的持久唯一键，战斗结算重试时不重复生成。 */
  origin: string;
  systemId: number;
  position: Vec3;
  shipTypeKey: string;
  hull: WreckHull;
  owner: WreckOwner | null;
  at: number;
  reservedUntil: number;
  expiresAt: number;
  threatKillId?: number;
}

export interface WreckRow {
  id: number;
  origin: string;
  system_id: number;
  ship_type_key: string;
  hull: WreckHull;
  owner: WreckOwner | null;
  pos_x: number;
  pos_y: number;
  pos_z: number;
  created_at: number;
  reserved_until: number;
  expires_at: number;
  salvaged_at: number | null;
  threat_kill_id: number | null;
}

export type WreckItemRow = ItemRow & { runs_left: number | null };

export interface ThreatWreckDrop {
  id: number;
  owner_id: number;
  type_key: string;
  quantity: number;
  runs: number | null;
}

export interface LegacyThreatKill {
  id: number;
  npc_key: string;
  system_id: number;
  participants: { charId: number; damage: number }[];
  pos_x: number;
  pos_y: number;
  pos_z: number;
  at: number;
  expires_at: number;
}

export function wreckPosition(row: Pick<WreckRow, 'pos_x' | 'pos_y' | 'pos_z'>): Vec3 {
  return { x: row.pos_x, y: row.pos_y, z: row.pos_z };
}

export async function insertWrecks(q: Queryable, rows: readonly NewWreck[]): Promise<WreckRow[]> {
  if (!rows.length) return [];
  return q.query<WreckRow>(
    `insert into wreck (origin, system_id, ship_type_key, hull, owner, pos_x, pos_y, pos_z, created_at, reserved_until, expires_at, threat_kill_id)
     select origin, "systemId", "shipTypeKey", hull, owner, (position->>'x')::float8, (position->>'y')::float8, (position->>'z')::float8,
       at, "reservedUntil", "expiresAt", "threatKillId"
     from jsonb_to_recordset($1::jsonb) as w(origin text, "systemId" bigint, "shipTypeKey" text, hull jsonb, owner jsonb, position jsonb,
       at bigint, "reservedUntil" bigint, "expiresAt" bigint, "threatKillId" bigint, ordinal int)
     order by ordinal
     on conflict do nothing returning *`,
    [JSON.stringify(rows.map((row, ordinal) => ({ ...row, ordinal })))],
  );
}

export async function wreckById(q: Queryable, id: number, now: number, lock = false): Promise<WreckRow | null> {
  const [row] = await q.query<WreckRow>(`select * from wreck where id = $1 and expires_at > $2${lock ? ' for update' : ''}`, [id, now]);
  return row ?? null;
}

/** 打捞后未领取的货物留在货柜中，寿命仍从舰船击毁算起。 */
export async function activeWrecks(q: Queryable, systemIds: number[], now: number): Promise<WreckRow[]> {
  if (!systemIds.length) return [];
  return q.query<WreckRow>(
    `select w.* from wreck w where w.system_id = any($1::bigint[]) and w.expires_at > $2
       and (w.salvaged_at is null
         or exists (select 1 from item i where i.location_type = 'wreck' and i.location_id = w.id)
         or exists (select 1 from threat_drop d where d.kill_id = w.threat_kill_id and d.taken_at is null))
     order by w.id`,
    [systemIds, now],
  );
}

export function dueWrecks(q: Queryable, now: number, limit: number): Promise<WreckRow[]> {
  return q.query<WreckRow>(`select * from wreck where expires_at <= $1 order by expires_at, id limit $2 for update skip locked`, [now, limit]);
}

export async function deleteWreck(q: Queryable, id: number): Promise<void> {
  await q.query('delete from wreck where id = $1', [id]);
}

export function wreckItems(q: Queryable, id: number, lock = false): Promise<WreckItemRow[]> {
  return q.query<WreckItemRow>(
    `select i.*, b.runs_left from item i left join blueprint b on b.item_id = i.id
     where i.location_type = 'wreck' and i.location_id = $1 order by i.id${lock ? ' for update of i' : ''}`,
    [id],
  );
}

export async function lockWreckItem(q: Queryable, wreckId: number, itemId: number): Promise<ItemRow | null> {
  const [item] = await q.query<ItemRow>(
    `select * from item where location_type = 'wreck' and location_id = $1 and id = $2 for update`, [wreckId, itemId],
  );
  return item ?? null;
}

/** 放入残骸托管，物品编号、绑定、包装和蓝图数据保持不变。 */
export async function moveWreckItem(q: Queryable, item: ItemRow, wreckId: number, at: number): Promise<void> {
  const from = locKey(item.location_type, item.location_id);
  const to = locKey('wreck', wreckId);
  await q.query(`update item set owner_type = 'npc', owner_id = 0, location_type = 'wreck', location_id = $2, updated_at = $3 where id = $1`,
    [item.id, wreckId, at]);
  const entry = { itemId: item.id, typeKey: item.type_key, from, to, code: 'ESCROW_IN', refType: 'wreck', refId: wreckId, at };
  await ledger(q, { ...entry, ownerId: item.owner_id, delta: -item.quantity });
  await ledger(q, { ...entry, ownerId: 0, delta: item.quantity });
}

export interface NewWreckStack {
  wreckId: number;
  typeKey: string;
  quantity: number;
  packaged: boolean;
  runs?: number;
  at: number;
}

/** 预分配物品编号，让同批新增物品、蓝图拷贝和流水按编号对应。 */
export async function spawnWreckItems(q: Queryable, stacks: readonly NewWreckStack[]): Promise<void> {
  if (!stacks.length) return;
  await q.query(
    `with pieces as materialized (
       select nextval(pg_get_serial_sequence('item', 'id')) as id, "wreckId" as wreck_id, "typeKey" as type_key,
         case when runs is null then quantity else 1 end as quantity, packaged, runs, at
       from jsonb_to_recordset($1::jsonb) as s("wreckId" bigint, "typeKey" text, quantity bigint, packaged boolean, runs int, at bigint, ordinal int)
       cross join lateral generate_series(1, case when runs is null then 1 else quantity end) as copy(n)
       order by ordinal, copy.n
     ), created as (
       insert into item (id, type_key, quantity, owner_type, owner_id, location_type, location_id, packaged, bound, created_at, updated_at)
       select id, type_key, quantity, 'npc', 0, 'wreck', wreck_id, packaged, false, at, at from pieces returning id
     ), copies as (
       insert into blueprint (item_id, is_original, runs_left)
       select id, false, runs from pieces join created using (id) where runs is not null
     )
     insert into item_ledger (item_id, type_key, delta, owner_id, to_loc, code, ref_type, ref_id, at)
     select id, type_key, quantity, 0, 'wreck:' || wreck_id, 'NPC_LOOT', 'wreck', wreck_id, at
     from pieces join created using (id) order by id`,
    [JSON.stringify(stacks.map((stack, ordinal) => ({ ...stack, ordinal })))],
  );
}

export function wreckThreatDrops(q: Queryable, killId: number | null): Promise<ThreatWreckDrop[]> {
  if (killId == null) return Promise.resolve([]);
  return q.query<ThreatWreckDrop>(`select id, owner_id, type_key, quantity, runs from threat_drop where kill_id = $1 and taken_at is null order by id`, [killId]);
}

export async function initialBattleLoot(q: Queryable, wreckIds: number[]): Promise<Map<number, { typeKey: string; quantity: number }[]>> {
  const loot = new Map(wreckIds.map((id) => [id, [] as { typeKey: string; quantity: number }[]]));
  if (!wreckIds.length) return loot;
  const rows = await q.query<{ wreck_id: number; type_key: string; quantity: number }>(
    `select split_part(to_loc, ':', 2)::bigint as wreck_id, type_key, sum(delta)::bigint as quantity
     from item_ledger where delta>0 and to_loc like 'wreck:%' and to_loc=any($1::text[]) group by to_loc, type_key order by to_loc, type_key`,
    [wreckIds.map((id) => `wreck:${id}`)],
  );
  for (const row of rows) loot.get(Number(row.wreck_id))?.push({ typeKey: row.type_key, quantity: Number(row.quantity) });
  return loot;
}

export async function lockThreatDrop(q: Queryable, killId: number, id: number): Promise<ThreatWreckDrop | null> {
  const [r] = await q.query<ThreatWreckDrop>(
    `select id, owner_id, type_key, quantity, runs from threat_drop where kill_id = $1 and id = $2 and taken_at is null for update`,
    [killId, id],
  );
  return r ?? null;
}

export async function wreckForThreatDrop(q: Queryable, dropId: number, now: number): Promise<number | null> {
  const [row] = await q.query<{ id: number }>(
    'select w.id from wreck w join threat_drop d on d.kill_id = w.threat_kill_id where d.id = $1 and w.expires_at > $2',
    [dropId, now],
  );
  return row?.id ?? null;
}

export async function takeThreatDrop(q: Queryable, id: number, at: number): Promise<void> {
  await q.query('update threat_drop set taken_at = $2 where id = $1', [id, at]);
}

export async function salvageWreck(q: Queryable, id: number, at: number): Promise<void> {
  await q.query('update wreck set salvaged_at = $2 where id = $1', [id, at]);
}

export async function setWreckPosition(q: Queryable, id: number, p: Vec3): Promise<void> {
  await q.query('update wreck set pos_x = $2, pos_y = $3, pos_z = $4 where id = $1', [id, p.x, p.y, p.z]);
}

/** 部署任务 8 前尚未过期的战利品保留原领取记录和寿命。 */
export function legacyThreatKills(q: Queryable, now: number): Promise<LegacyThreatKill[]> {
  return q.query<LegacyThreatKill>(
    `select k.id, k.npc_key, k.system_id, k.participants, k.pos_x, k.pos_y, k.pos_z, k.at, k.expires_at
       from threat_kill k where k.expires_at > $1 and not exists (select 1 from wreck w where w.threat_kill_id = k.id)
     order by k.id`,
    [now],
  );
}

export async function suspectUntil(q: Queryable, charId: number, now: number): Promise<number | null> {
  const [row] = await q.query<{ until_at: number }>('select until_at from wreck_suspect where character_id = $1 and until_at > $2', [charId, now]);
  return row?.until_at ?? null;
}

export async function flagSuspect(q: Queryable, charId: number, until: number): Promise<number> {
  const [row] = await q.query<{ until_at: number }>(
    `insert into wreck_suspect (character_id, until_at) values ($1, $2)
     on conflict (character_id) do update set until_at = greatest(wreck_suspect.until_at, excluded.until_at) returning until_at`,
    [charId, until],
  );
  return row.until_at;
}

export async function tagPunitiveFleet(q: Queryable, fleetId: number, wave: number): Promise<void> {
  await q.query('update fleet set punitive_wave = $2 where id = $1', [fleetId, wave]);
}

export async function punitiveWaves(q: Queryable, fleetIds: readonly number[]): Promise<Map<number, number>> {
  if (!fleetIds.length) return new Map();
  const rows = await q.query<{ id: number; punitive_wave: number }>(
    'select id, punitive_wave from fleet where id = any($1::bigint[]) and punitive_wave is not null', [fleetIds],
  );
  return new Map(rows.map((row) => [row.id, row.punitive_wave]));
}
