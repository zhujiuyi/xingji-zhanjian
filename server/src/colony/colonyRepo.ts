import type { ColonyAccess, ColonyFacilityKind } from '@xj/shared/colony/types';
import type { Queryable } from '../db/db';
import { ledger, locKey } from '../db/repos/itemRepo';
import type { ItemRow, LocationType } from '../db/rows';

/**
 * 殖民地仓储层（M5 任务 7）：殖民地、设施、浓度图、转运、NPC 空间站行星加工作业、殖民地里的物品。
 * 只有这里写 SQL；调用方负责事务和加锁顺序（钱包 → 殖民地行 → 浓度图 → 物品）。
 */

/** 殖民地相关的物品位置（item.location_type；0017 / 0019 约定） */
export type ColonyLoc = 'colonyStorage' | 'colonyLaunchpad' | 'orbital' | 'colonyTransfer';
const LT = (l: ColonyLoc) => l as unknown as LocationType;

export interface ColonyRow {
  id: number;
  character_id: number;
  planet_id: number;
  command_level: number;
  settled_at: number;
  created_at: number;
  updated_at: number;
}

export interface FacilityRow {
  id: number;
  colony_id: number;
  kind: ColonyFacilityKind;
  resource: string | null;
  cell: number | null;
  program_days: number | null;
  started_at: number | null;
  ends_at: number | null;
  recipe_key: string | null;
  cycle_started_at: number | null;
  yield_frac: number;
  created_at: number;
  updated_at: number;
}

export interface CellRow {
  planet_id: number;
  resource: string;
  cell: number;
  concentration: number;
  initial_concentration: number | null;
  settled_at: number;
  extracted_until: number;
}

export interface TransferRow {
  id: number;
  colony_id: number;
  character_id: number;
  planet_id: number;
  direction: 'up' | 'down';
  items: Record<string, number>;
  export_tax: number;
  tax_rate: number;
  tax_to: string | null;
  lord_corp_id: number | null;
  started_at: number;
  arrives_at: number;
  completed_at: number | null;
}

export interface StationJobRow {
  id: number;
  character_id: number;
  station_id: number;
  recipe_key: string;
  runs: number;
  fee: number;
  started_at: number;
  ends_at: number;
  delivered_at: number | null;
}

// —— 殖民地 ——

export async function coloniesOf(q: Queryable, charId: number): Promise<ColonyRow[]> {
  return q.query<ColonyRow>(`select * from colony where character_id = $1 order by id`, [charId]);
}

export async function colonyById(q: Queryable, id: number, lock = false): Promise<ColonyRow | null> {
  const [r] = await q.query<ColonyRow>(`select * from colony where id = $1${lock ? ' for update' : ''}`, [id]);
  return r ?? null;
}

/** 一颗星球上的全部殖民地（加锁按编号顺序，避免死锁） */
export async function coloniesOnPlanet(q: Queryable, planetId: number, lock = false): Promise<ColonyRow[]> {
  return q.query<ColonyRow>(`select * from colony where planet_id = $1 order by id${lock ? ' for update' : ''}`, [planetId]);
}

export async function planetsWithColonies(q: Queryable): Promise<number[]> {
  const rows = await q.query<{ planet_id: number }>(`select distinct planet_id from colony order by planet_id`);
  return rows.map((r) => Number(r.planet_id));
}

export async function insertColony(q: Queryable, charId: number, planetId: number, settledAt: number, at: number): Promise<ColonyRow> {
  const [r] = await q.query<ColonyRow>(
    `insert into colony (character_id, planet_id, command_level, settled_at, created_at, updated_at) values ($1, $2, 1, $3, $4, $4) returning *`,
    [charId, planetId, settledAt, at],
  );
  return r;
}

export async function setCommandLevel(q: Queryable, id: number, level: number, at: number): Promise<void> {
  await q.query(`update colony set command_level = $2, updated_at = $3 where id = $1`, [id, level, at]);
}

export async function setColonySettled(q: Queryable, id: number, settledAt: number, at: number): Promise<void> {
  await q.query(`update colony set settled_at = $2, updated_at = $3 where id = $1`, [id, settledAt, at]);
}

export async function deleteColony(q: Queryable, id: number): Promise<void> {
  await q.query(`delete from colony where id = $1`, [id]);
}

// —— 设施 ——

export async function facilitiesOf(q: Queryable, colonyIds: number[]): Promise<FacilityRow[]> {
  if (!colonyIds.length) return [];
  return q.query<FacilityRow>(`select * from colony_facility where colony_id = any($1::bigint[]) order by id`, [colonyIds]);
}

export async function insertFacility(q: Queryable, colonyId: number, kind: ColonyFacilityKind, at: number): Promise<FacilityRow> {
  const [r] = await q.query<FacilityRow>(`insert into colony_facility (colony_id, kind, created_at, updated_at) values ($1, $2, $3, $3) returning *`, [
    colonyId,
    kind,
    at,
  ]);
  return r;
}

export async function deleteFacility(q: Queryable, id: number): Promise<void> {
  await q.query(`delete from colony_facility where id = $1`, [id]);
}

export async function setExtractor(
  q: Queryable,
  id: number,
  x: { resource: string; cell: number; programDays: number; startedAt: number; endsAt: number },
  at: number,
): Promise<void> {
  await q.query(
    `update colony_facility set resource = $2, cell = $3, program_days = $4, started_at = $5, ends_at = $6, yield_frac = 0, updated_at = $7 where id = $1`,
    [id, x.resource, x.cell, x.programDays, x.startedAt, x.endsAt, at],
  );
}

export async function setPlant(q: Queryable, id: number, recipeKey: string | null, cycleStartedAt: number | null, at: number): Promise<void> {
  await q.query(`update colony_facility set recipe_key = $2, cycle_started_at = $3, updated_at = $4 where id = $1`, [id, recipeKey, cycleStartedAt, at]);
}

export async function setFacilitySim(q: Queryable, id: number, frac: number, cycleStartedAt: number | null, at: number): Promise<void> {
  await q.query(`update colony_facility set yield_frac = $2, cycle_started_at = $3, updated_at = $4 where id = $1`, [id, frac, cycleStartedAt, at]);
}

// —— 浓度图 ——

export async function cellsOf(q: Queryable, planetId: number, lock = false): Promise<CellRow[]> {
  return q.query<CellRow>(`select * from planet_resource_cell where planet_id = $1 order by resource, cell${lock ? ' for update' : ''}`, [planetId]);
}

export async function insertCells(q: Queryable, planetId: number, resource: string, values: number[], settledAt: number): Promise<void> {
  for (let i = 0; i < values.length; i++) {
    await q.query(
      `insert into planet_resource_cell (planet_id, resource, cell, concentration, initial_concentration, settled_at) values ($1, $2, $3, $4, $4, $5) on conflict do nothing`,
      [planetId, resource, i, values[i], settledAt],
    );
  }
}

/** 初始值为空的行（任务 5 补生成时没写）取当时的浓度 */
export async function fillMissingInitial(q: Queryable, planetId: number): Promise<void> {
  await q.query(`update planet_resource_cell set initial_concentration = concentration where planet_id = $1 and initial_concentration is null`, [planetId]);
}

export async function updateCell(q: Queryable, c: { planet_id: number; resource: string; cell: number; concentration: number; settled_at: number }): Promise<void> {
  await q.query(`update planet_resource_cell set concentration = $4, settled_at = $5 where planet_id = $1 and resource = $2 and cell = $3`, [
    c.planet_id,
    c.resource,
    c.cell,
    c.concentration,
    c.settled_at,
  ]);
}

export async function markExtractedUntil(q: Queryable, planetId: number, resource: string, cell: number, until: number): Promise<void> {
  await q.query(
    `update planet_resource_cell set extracted_until = greatest(extracted_until, $4) where planet_id = $1 and resource = $2 and cell = $3`,
    [planetId, resource, cell, until],
  );
}

/** 浓度低于初始值、需要每天恢复的星球（没有殖民地也要结算） */
export async function planetsRecovering(q: Queryable): Promise<number[]> {
  const rows = await q.query<{ planet_id: number }>(
    `select distinct planet_id from planet_resource_cell where initial_concentration is not null and concentration < initial_concentration - 1e-9 order by planet_id`,
  );
  return rows.map((r) => Number(r.planet_id));
}

// —— 物品（仓储、发射台、轨道货站、转运途中）——

export async function itemsIn(q: Queryable, loc: ColonyLoc, id: number, ownerId?: number, lock = false): Promise<ItemRow[]> {
  const own = ownerId != null ? ` and owner_type = 'character' and owner_id = $3` : '';
  return q.query<ItemRow>(
    `select * from item where location_type = $1 and location_id = $2${own} order by id${lock ? ' for update' : ''}`,
    ownerId != null ? [loc, id, ownerId] : [loc, id],
  );
}

/** 按物品 key 汇总 */
export function sumByKey(rows: ItemRow[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of rows) out[r.type_key] = (out[r.type_key] ?? 0) + r.quantity;
  return out;
}

/**
 * 把某位置里 key 的数量改 delta（正数加到第一堆或新建一堆，负数从编号小的堆依次扣，取完删行），每次变化写物品流水。
 * rows 为该位置当前（已加锁）的物品行，函数会就地更新它。
 */
export async function adjustAt(
  q: Queryable,
  rows: ItemRow[],
  ownerId: number,
  loc: ColonyLoc,
  locId: number,
  key: string,
  delta: number,
  code: string,
  at: number,
  other: string | null,
  ref?: { type: string; id: number },
): Promise<void> {
  if (!delta) return;
  const here = locKey(loc, locId);
  const r = { refType: ref?.type, refId: ref?.id };
  if (delta > 0) {
    const same = rows.find((x) => x.type_key === key && !x.packaged && !x.bound);
    if (same) {
      await q.query(`update item set quantity = quantity + $2, updated_at = $3 where id = $1`, [same.id, delta, Date.now()]);
      same.quantity += delta;
      await ledger(q, { itemId: same.id, typeKey: key, delta, ownerId, from: other, to: here, code, ...r, at });
      return;
    }
    const now = Date.now();
    const [it] = await q.query<ItemRow>(
      `insert into item (type_key, quantity, owner_type, owner_id, location_type, location_id, packaged, bound, created_at, updated_at)
       values ($1, $2, 'character', $3, $4, $5, false, false, $6, $6) returning *`,
      [key, delta, ownerId, LT(loc), locId, now],
    );
    await ledger(q, { itemId: it.id, typeKey: key, delta, ownerId, from: other, to: here, code, ...r, at });
    rows.push(it);
    return;
  }
  let need = -delta;
  for (const x of rows.filter((y) => y.type_key === key).sort((a, b) => a.id - b.id)) {
    if (need <= 0) break;
    const n = Math.min(need, x.quantity);
    if (n === x.quantity) await q.query(`delete from item where id = $1`, [x.id]);
    else await q.query(`update item set quantity = quantity - $2, updated_at = $3 where id = $1`, [x.id, n, Date.now()]);
    x.quantity -= n;
    need -= n;
    await ledger(q, { itemId: x.id, typeKey: key, delta: -n, ownerId, from: here, to: other, code, ...r, at });
  }
  if (need > 0) throw new Error(`${here} 的 ${key} 不足（还差 ${need}）`);
  for (let i = rows.length - 1; i >= 0; i--) if (rows[i].quantity <= 0) rows.splice(i, 1);
}

// —— 准入、归属（默认的归属查询直接读 0017 的封地表和领地设置；任务 5 的接口就绪后可替换）——

export interface FiefHolderRow {
  kind: 'planet' | 'system' | 'region';
  holder_type: 'corp' | 'noble' | null;
  holder_id: number | null;
  faction_key: string;
}

export async function fiefsCovering(q: Queryable, planetId: number, systemId: number, regionId: number): Promise<FiefHolderRow[]> {
  return q.query<FiefHolderRow>(
    `select kind, holder_type, holder_id, faction_key from fief
      where (kind = 'planet' and target_id = $1) or (kind = 'system' and target_id = $2) or (kind = 'region' and target_id = $3)`,
    [planetId, systemId, regionId],
  );
}

export async function territorySettingsOf(q: Queryable, corpId: number): Promise<{ colony_export_tax: number; colony_access: ColonyAccess } | null> {
  const [r] = await q.query<{ colony_export_tax: number; colony_access: ColonyAccess }>(
    `select colony_export_tax, colony_access from territory_settings where corp_id = $1`,
    [corpId],
  );
  return r ?? null;
}

export async function industryLevelOf(q: Queryable, planetId: number): Promise<{ level: number; short: number } | null> {
  const [r] = await q.query<{ dev_ind: number; short_ind: number }>(`select dev_ind, short_ind from planet_state where planet_id = $1`, [planetId]);
  return r ? { level: Number(r.dev_ind), short: Number(r.short_ind) } : null;
}

export async function corpIdOf(q: Queryable, charId: number): Promise<number | null> {
  const [r] = await q.query<{ corp_id: number }>(`select corp_id from corp_member where character_id = $1`, [charId]);
  return r ? Number(r.corp_id) : null;
}

/** 军团对角色或角色所在军团的标记（“本军团和友好”准入看军团标的友好） */
export async function corpTagFor(q: Queryable, corpId: number, charId: number, charCorpId: number | null): Promise<string | null> {
  const rows = await q.query<{ target_type: string; tag: string }>(
    `select target_type, tag from contact where owner_type = 'corp' and owner_id = $1
       and ((target_type = 'character' and target_id = $2) or (target_type = 'corp' and target_id = $3))`,
    [corpId, charId, charCorpId ?? -1],
  );
  return rows.find((r) => r.target_type === 'character')?.tag ?? rows[0]?.tag ?? null;
}

// —— 转运 ——

export async function insertTransfer(
  q: Queryable,
  t: Omit<TransferRow, 'id' | 'completed_at'>,
): Promise<TransferRow> {
  const [r] = await q.query<TransferRow>(
    `insert into colony_transfer (colony_id, character_id, planet_id, direction, items, export_tax, tax_rate, tax_to, lord_corp_id, started_at, arrives_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) returning *`,
    [t.colony_id, t.character_id, t.planet_id, t.direction, JSON.stringify(t.items), t.export_tax, t.tax_rate, t.tax_to, t.lord_corp_id, t.started_at, t.arrives_at],
  );
  return r;
}

export async function pendingTransfersOf(q: Queryable, colonyIds: number[]): Promise<TransferRow[]> {
  if (!colonyIds.length) return [];
  return q.query<TransferRow>(`select * from colony_transfer where colony_id = any($1::bigint[]) and completed_at is null order by id`, [colonyIds]);
}

export async function dueTransfers(q: Queryable, at: number, limit = 500): Promise<TransferRow[]> {
  return q.query<TransferRow>(`select * from colony_transfer where completed_at is null and arrives_at <= $1 order by arrives_at, id limit $2`, [at, limit]);
}

export async function lockTransfer(q: Queryable, id: number): Promise<TransferRow | null> {
  const [r] = await q.query<TransferRow>(`select * from colony_transfer where id = $1 for update`, [id]);
  return r ?? null;
}

export async function completeTransfer(q: Queryable, id: number, at: number): Promise<void> {
  await q.query(`update colony_transfer set completed_at = $2 where id = $1`, [id, at]);
}

// —— NPC 空间站行星加工 ——

export async function insertStationJob(q: Queryable, j: Omit<StationJobRow, 'id' | 'delivered_at'>): Promise<StationJobRow> {
  const [r] = await q.query<StationJobRow>(
    `insert into colony_station_job (character_id, station_id, recipe_key, runs, fee, started_at, ends_at) values ($1, $2, $3, $4, $5, $6, $7) returning *`,
    [j.character_id, j.station_id, j.recipe_key, j.runs, j.fee, j.started_at, j.ends_at],
  );
  return r;
}

/** 进行中的和最近交付的（最多 limit 条） */
export async function stationJobsOf(q: Queryable, charId: number, limit = 50): Promise<StationJobRow[]> {
  return q.query<StationJobRow>(
    `select * from colony_station_job where character_id = $1 order by (delivered_at is null) desc, id desc limit $2`,
    [charId, limit],
  );
}

export async function dueStationJobs(q: Queryable, at: number, limit = 500): Promise<StationJobRow[]> {
  return q.query<StationJobRow>(`select * from colony_station_job where delivered_at is null and ends_at <= $1 order by ends_at, id limit $2`, [at, limit]);
}

export async function lockStationJob(q: Queryable, id: number): Promise<StationJobRow | null> {
  const [r] = await q.query<StationJobRow>(`select * from colony_station_job where id = $1 for update`, [id]);
  return r ?? null;
}

export async function deliverStationJob(q: Queryable, id: number, at: number): Promise<void> {
  await q.query(`update colony_station_job set delivered_at = $2 where id = $1`, [id, at]);
}

/** 本站机库里自己的物品（加锁） */
export async function hangarItems(q: Queryable, charId: number, stationId: number, keys: string[]): Promise<ItemRow[]> {
  return q.query<ItemRow>(
    `select * from item where owner_type = 'character' and owner_id = $1 and location_type = 'hangar' and location_id = $2
       and type_key = any($3::text[]) and not bound order by id for update`,
    [charId, stationId, keys],
  );
}
