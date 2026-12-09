import type { DevDirection, DevLevels, FiefHolderType } from '@xj/shared/territory/types';
import type { Queryable } from '../db/db';
import type { ItemRow } from '../db/rows';

/**
 * 星球开发的仓储层（M5 任务 10）：planet_state 的开发等级、连续缺货天数、维持 / 科研 / 税收结算到的位置，
 * planet_dev_project（开发工程），以及领地仓库里的物品行（扣开发物资、维持物资，放研究数据）。
 * 只有这里写 SQL；调用方负责事务和加锁顺序（钱包 → 星球状态 → 工程 → 物品）。
 */

const num = (v: unknown): number => Number(v);
const numOrNull = (v: unknown): number | null => (v == null ? null : Number(v));

/** 方向 → 列名后缀（direction 已校验为 DEV_DIRECTIONS 之一） */
const devCol = (d: DevDirection) => `dev_${d}`;
const shortCol = (d: DevDirection) => `short_${d}`;

// ———————————————— 星球状态 ————————————————

export interface DevStateRow {
  planet_id: number;
  levels: DevLevels;
  short: DevLevels;
  upkeep_day: number | null;
  tax_settled_at: number;
  research_day: number | null;
}

const DS_COLS =
  'planet_id, dev_pop, dev_ind, dev_res, dev_def, short_pop, short_ind, short_res, short_def, upkeep_day, tax_settled_at, research_day';
type RawDs = Record<string, unknown>;
const normDs = (r: RawDs): DevStateRow => ({
  planet_id: num(r.planet_id),
  levels: { pop: num(r.dev_pop), ind: num(r.dev_ind), res: num(r.dev_res), def: num(r.dev_def) },
  short: { pop: num(r.short_pop), ind: num(r.short_ind), res: num(r.short_res), def: num(r.short_def) },
  upkeep_day: numOrNull(r.upkeep_day),
  tax_settled_at: num(r.tax_settled_at),
  research_day: numOrNull(r.research_day),
});

export async function devState(q: Queryable, planetId: number, lock = false): Promise<DevStateRow | null> {
  const [r] = await q.query<RawDs>(`select ${DS_COLS} from planet_state where planet_id = $1${lock ? ' for update' : ''}`, [planetId]);
  return r ? normDs(r) : null;
}

/** 批量取（加锁时按星球编号升序，避免死锁） */
export async function devStates(q: Queryable, planetIds: number[], lock = false): Promise<DevStateRow[]> {
  if (!planetIds.length) return [];
  return (
    await q.query<RawDs>(`select ${DS_COLS} from planet_state where planet_id = any($1::bigint[]) order by planet_id${lock ? ' for update' : ''}`, [planetIds])
  ).map(normDs);
}

/** 写回等级、缺货天数、维持与科研结算日 */
export async function saveDevState(q: Queryable, s: DevStateRow, at: number): Promise<void> {
  await q.query(
    `update planet_state set dev_pop = $2, dev_ind = $3, dev_res = $4, dev_def = $5, short_pop = $6, short_ind = $7, short_res = $8, short_def = $9,
       upkeep_day = $10, research_day = $11, updated_at = $12 where planet_id = $1`,
    [s.planet_id, s.levels.pop, s.levels.ind, s.levels.res, s.levels.def, s.short.pop, s.short.ind, s.short.res, s.short.def, s.upkeep_day, s.research_day, at],
  );
}

/** 改一个方向的等级（完工、GM）；降到 0 或改等级时该方向缺货天数清零 */
export async function setDevLevel(q: Queryable, planetId: number, dir: DevDirection, level: number, at: number): Promise<void> {
  await q.query(`update planet_state set ${devCol(dir)} = $2, ${shortCol(dir)} = 0, updated_at = $3 where planet_id = $1`, [planetId, level, at]);
}

export async function setTaxSettledAt(q: Queryable, planetIds: number[], at: number): Promise<void> {
  if (!planetIds.length) return;
  await q.query(`update planet_state set tax_settled_at = $2 where planet_id = any($1::bigint[])`, [planetIds, at]);
}

/** 不再由玩家军团直接持有的星球：缺货天数清零（NPC 直辖和贵族的维持是虚拟的，总是按时） */
export async function clearShortsExcept(q: Queryable, keepPlanetIds: number[], at: number): Promise<void> {
  await q.query(
    `update planet_state set short_pop = 0, short_ind = 0, short_res = 0, short_def = 0, updated_at = $2
      where (short_pop > 0 or short_ind > 0 or short_res > 0 or short_def > 0) and not (planet_id = any($1::bigint[]))`,
    [keepPlanetIds, at],
  );
}

// ———————————————— 开发工程 ————————————————

export interface ProjectRow {
  id: number;
  planet_id: number;
  direction: DevDirection;
  target_level: number;
  holder_type: FiefHolderType;
  holder_id: number;
  started_by: number | null;
  coins: number;
  items: Record<string, number>;
  started_at: number;
  ends_at: number;
  completed_at: number | null;
}

const PJ_COLS = 'id, planet_id, direction, target_level, holder_type, holder_id, started_by, coins, items, started_at, ends_at, completed_at';
const normPj = (r: ProjectRow): ProjectRow => ({
  ...r,
  id: num(r.id),
  planet_id: num(r.planet_id),
  target_level: num(r.target_level),
  holder_id: num(r.holder_id),
  started_by: numOrNull(r.started_by),
  coins: num(r.coins),
  items: (typeof r.items === 'string' ? JSON.parse(r.items) : r.items) ?? {},
  started_at: num(r.started_at),
  ends_at: num(r.ends_at),
  completed_at: numOrNull(r.completed_at),
});

export async function activeProject(q: Queryable, planetId: number, lock = false): Promise<ProjectRow | null> {
  const [r] = await q.query<ProjectRow>(`select ${PJ_COLS} from planet_dev_project where planet_id = $1 and completed_at is null${lock ? ' for update' : ''}`, [planetId]);
  return r ? normPj(r) : null;
}

/** 这些星球进行中的工程：星球编号 → 工程 */
export async function activeProjects(q: Queryable, planetIds: number[]): Promise<Map<number, ProjectRow>> {
  if (!planetIds.length) return new Map();
  const rows = await q.query<ProjectRow>(`select ${PJ_COLS} from planet_dev_project where planet_id = any($1::bigint[]) and completed_at is null`, [planetIds]);
  return new Map(rows.map((r) => [num(r.planet_id), normPj(r)]));
}

export async function projectById(q: Queryable, id: number, lock = false): Promise<ProjectRow | null> {
  const [r] = await q.query<ProjectRow>(`select ${PJ_COLS} from planet_dev_project where id = $1${lock ? ' for update' : ''}`, [id]);
  return r ? normPj(r) : null;
}

export async function insertProject(
  q: Queryable,
  p: { planetId: number; direction: DevDirection; targetLevel: number; holder: { type: FiefHolderType; id: number }; startedBy: number | null; startedAt: number; endsAt: number },
): Promise<number> {
  const [r] = await q.query<{ id: number }>(
    `insert into planet_dev_project (planet_id, direction, target_level, holder_type, holder_id, started_by, started_at, ends_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
    [p.planetId, p.direction, p.targetLevel, p.holder.type, p.holder.id, p.startedBy, p.startedAt, p.endsAt],
  );
  return num(r.id);
}

/** 记下开工时一次扣清的游戏币和物资（账目查询用） */
export async function setProjectCost(q: Queryable, id: number, coins: number, items: Record<string, number>): Promise<void> {
  await q.query(`update planet_dev_project set coins = $2, items = $3::jsonb where id = $1`, [id, coins, JSON.stringify(items)]);
}

/** 到期未完工的工程编号（按到期时间） */
export async function dueProjectIds(q: Queryable, now: number, limit: number): Promise<number[]> {
  const rows = await q.query<{ id: number }>(`select id from planet_dev_project where completed_at is null and ends_at <= $1 order by ends_at, id limit $2`, [now, limit]);
  return rows.map((r) => num(r.id));
}

export async function completeProject(q: Queryable, id: number, at: number): Promise<void> {
  await q.query(`update planet_dev_project set completed_at = $2 where id = $1`, [id, at]);
}

/** GM：把进行中的工程改为现在到期 */
export async function setProjectEndsAt(q: Queryable, id: number, endsAt: number): Promise<void> {
  await q.query(`update planet_dev_project set ends_at = $2 where id = $1 and completed_at is null`, [id, endsAt]);
}

// ———————————————— 封地（只读） ————————————————

/** 有玩家军团持有封地的势力 */
export async function factionsWithCorpFiefs(q: Queryable): Promise<string[]> {
  return (await q.query<{ faction_key: string }>(`select distinct faction_key from fief where holder_type = 'corp' order by faction_key`)).map((r) => r.faction_key);
}

// ———————————————— 领地仓库里的物品 ————————————————

/** 领地仓库（军团机库分区）里这些种类的物品行，加锁，按编号 */
export async function warehouseItems(q: Queryable, hangarDivisionId: number, keys: string[]): Promise<ItemRow[]> {
  if (!keys.length) return [];
  const rows = await q.query<ItemRow>(
    `select * from item where location_type = 'corpHangar' and location_id = $1 and type_key = any($2::text[]) order by id for update`,
    [hangarDivisionId, keys],
  );
  return rows.map((r) => ({ ...r, id: num(r.id), quantity: num(r.quantity), owner_id: num(r.owner_id), location_id: num(r.location_id) }));
}

/** 领地仓库里同类、未打包为否的可合并堆叠（放研究数据用） */
export async function warehouseStack(q: Queryable, corpId: number, hangarDivisionId: number, typeKey: string): Promise<ItemRow | null> {
  const [r] = await q.query<ItemRow>(
    `select * from item where owner_type = 'corp' and owner_id = $1 and location_type = 'corpHangar' and location_id = $2 and type_key = $3
       and packaged = false and bound = false order by id limit 1 for update`,
    [corpId, hangarDivisionId, typeKey],
  );
  return r ? { ...r, id: num(r.id), quantity: num(r.quantity), owner_id: num(r.owner_id), location_id: num(r.location_id) } : null;
}

/** 势力仓库（玩家势力核心空间站的 factionHangar）里这些种类的物品行，加锁，按编号（M6 任务 6：直辖星球的维持与开发） */
export async function factionHangarItems(q: Queryable, factionId: number, stationId: number, keys: string[]): Promise<ItemRow[]> {
  if (!keys.length) return [];
  const rows = await q.query<ItemRow>(
    `select * from item where owner_type = 'playerFaction' and owner_id = $1 and location_type = 'factionHangar' and location_id = $2 and type_key = any($3::text[]) order by id for update`,
    [factionId, stationId, keys],
  );
  return rows.map((r) => ({ ...r, id: num(r.id), quantity: num(r.quantity), owner_id: num(r.owner_id), location_id: num(r.location_id) }));
}

/** 势力仓库里同类、可合并的堆叠（放研究数据用） */
export async function factionHangarStack(q: Queryable, factionId: number, stationId: number, typeKey: string): Promise<ItemRow | null> {
  const [r] = await q.query<ItemRow>(
    `select * from item where owner_type = 'playerFaction' and owner_id = $1 and location_type = 'factionHangar' and location_id = $2 and type_key = $3
       and packaged = false and bound = false order by id limit 1 for update`,
    [factionId, stationId, typeKey],
  );
  return r ? { ...r, id: num(r.id), quantity: num(r.quantity), owner_id: num(r.owner_id), location_id: num(r.location_id) } : null;
}

export async function addToStack(q: Queryable, itemId: number, qty: number, at: number): Promise<void> {
  await q.query(`update item set quantity = quantity + $2, updated_at = $3 where id = $1`, [itemId, qty, at]);
}
