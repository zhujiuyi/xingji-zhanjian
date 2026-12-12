import type { JobStatus } from '@xj/shared/econ/types';
import type { Queryable } from '../db/db';
import type { ItemRow } from '../db/rows';

/**
 * 工业模块的仓储层（M2 任务 5）：blueprint、industry_job 两张表，以及工业用到的物品查询。
 * 只在事务内（或只读查询）调用；加锁的查询都带 for update。
 */

export interface BlueprintRow {
  item_id: number;
  is_original: boolean;
  /** 拷贝剩余次数；原件为 null */
  runs_left: number | null;
  material_level: number;
  time_level: number;
}

export interface JobRow {
  quality: import('@xj/shared/tech/spec').Quality;
  roll_seed:string|null;
  tech_version:string|null;
  unit_count:number|null;
  id: number;
  character_id: number;
  station_id: number;
  owner_corp_id: number | null;
  owner_division_id: number | null;
  activity: string;
  blueprint_item_id: number;
  product: string;
  runs: number;
  materials: Record<string, number>;
  fee: number;
  started_at: number;
  ends_at: number;
  status: JobStatus;
  finished_at: number | null;
}

/** 没有 blueprint 行的蓝图 = 原件、ME = TE = 0（新角色、GM 发放、NPC 出售）。 */
export const defaultBlueprint = (itemId: number): BlueprintRow => ({
  item_id: itemId,
  is_original: true,
  runs_left: null,
  material_level: 0,
  time_level: 0,
});

/** 取蓝图属性并加锁；没有行时补建默认行（原件 0 / 0）。 */
export async function lockBlueprint(q: Queryable, itemId: number): Promise<BlueprintRow> {
  await q.query(`insert into blueprint (item_id) values ($1) on conflict do nothing`, [itemId]);
  const [r] = await q.query<BlueprintRow>(`select * from blueprint where item_id = $1 for update`, [itemId]);
  return r;
}

export async function setRunsLeft(q: Queryable, itemId: number, runsLeft: number | null): Promise<void> {
  await q.query(`update blueprint set runs_left = $2 where item_id = $1`, [itemId, runsLeft]);
}

/** 某站个人机库里指定种类的物品堆（按编号升序加锁）。 */
export async function lockHangarStacks(q: Queryable, charId: number, stationId: number, typeKeys: string[]): Promise<ItemRow[]> {
  if (!typeKeys.length) return [];
  return q.query<ItemRow>(
    `select * from item where owner_type = 'character' and owner_id = $1 and location_type = 'hangar' and location_id = $2
       and split_part(type_key,'~',1) = any($3::text[]) order by id for update`,
    [charId, stationId, typeKeys],
  );
}

/** 作业托管中的物品（材料和蓝图，location = industry:作业号），按编号升序加锁。 */
export async function lockJobItems(q: Queryable, jobId: number): Promise<ItemRow[]> {
  return q.query<ItemRow>(`select * from item where location_type = 'industry' and location_id = $1 order by id for update`, [jobId]);
}

export async function insertJob(
  q: Queryable,
  j: Pick<JobRow, 'character_id' | 'station_id' | 'blueprint_item_id' | 'product' | 'runs' | 'materials' | 'fee' | 'started_at' | 'ends_at'>
    & Partial<Pick<JobRow, 'quality'|'roll_seed'|'unit_count'|'tech_version'|'activity' | 'owner_corp_id' | 'owner_division_id'>>,
): Promise<JobRow> {
  const [r] = await q.query<JobRow>(
    `insert into industry_job (character_id, station_id, blueprint_item_id, product, runs, materials, fee, started_at, ends_at, activity, owner_corp_id, owner_division_id, quality,roll_seed,tech_version,unit_count)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) returning *`,
    [j.character_id, j.station_id, j.blueprint_item_id, j.product, j.runs, JSON.stringify(j.materials), j.fee, j.started_at, j.ends_at,
      j.activity ?? 'manufacture', j.owner_corp_id ?? null, j.owner_division_id ?? null,j.quality??0,j.roll_seed??null,j.tech_version??null,j.unit_count??null],
  );
  return r;
}

export async function lockJob(q: Queryable, jobId: number): Promise<JobRow | undefined> {
  const [r] = await q.query<JobRow>(`select * from industry_job where id = $1 for update`, [jobId]);
  return r;
}

export async function finishJob(q: Queryable, jobId: number, status: Exclude<JobStatus, 'active'>, at: number, product?: string): Promise<void> {
  await q.query(`update industry_job set status = $2, finished_at = $3, product = coalesce($4, product) where id = $1`, [jobId, status, at, product ?? null]);
}

/** 制造和科研各占独立产线。研究、复制与发明共用科研线。 */
export async function activeJobCount(q: Queryable, charId: number, manufacture: boolean): Promise<number> {
  const [r] = await q.query<{ n: number }>(
    `select count(*)::int as n from industry_job where character_id = $1 and status = 'active' and (activity = 'manufacture') = $2`,
    [charId, manufacture],
  );
  return r?.n ?? 0;
}

/** 到期的作业（status = active 且 ends_at ≤ now），按到期时间。 */
export async function dueJobs(q: Queryable, now: number, limit = 500): Promise<Pick<JobRow, 'id' | 'character_id'>[]> {
  return q.query(`select id, character_id from industry_job where status = 'active' and ends_at <= $1 order by ends_at, id limit $2`, [now, limit]);
}

/** 角色的作业：进行中的全部，加上 since 之后结束的。新开的在前。 */
export async function jobsOf(q: Queryable, charId: number, since: number): Promise<JobRow[]> {
  return q.query<JobRow>(
    `select * from industry_job where character_id = $1 and (status = 'active' or finished_at >= $2) order by id desc limit 200`,
    [charId, since],
  );
}

/** 角色名下的蓝图物品（机库里的和作业中锁定的），带蓝图属性和锁定它的作业所在站。 */
export async function blueprintsOf(
  q: Queryable,
  charId: number,
  blueprintKeys: string[],
  corporateDivisions: number[] = [],
): Promise<(ItemRow & Partial<BlueprintRow> & { job_station_id: number | null })[]> {
  if (!blueprintKeys.length) return [];
  return q.query(
    `select i.*, b.is_original, b.runs_left, b.material_level, b.time_level, j.station_id as job_station_id
       from item i
       left join blueprint b on b.item_id = i.id
       left join industry_job j on i.location_type = 'industry' and j.id = i.location_id
      where ((i.owner_type = 'character' and i.owner_id = $1 and i.location_type in ('hangar', 'industry'))
       or (i.owner_type='corp' and i.location_type='corpHangar' and i.location_id=any($3::bigint[])))
        and i.type_key = any($2::text[])
      order by i.id`,
    [charId, blueprintKeys, corporateDivisions],
  );
}
