import type { StructureSettings, StructureState } from '@xj/shared/structure/types';
import type { Queryable } from '../db/db';

/**
 * 玩家建筑仓储层（M5 任务 8；表 structure 见迁移 0017、0020）。SQL 只出现在这里。
 */

export interface StructureRow {
  id: number;
  type_key: string;
  owner_corp_id: number;
  system_id: number;
  planet_id: number;
  moon_index: number | null;
  slot: number;
  state: StructureState;
  deploy_ends_at: number | null;
  unanchor_ends_at: number | null;
  fuel: number;
  fuel_frac: number;
  fuel_settled_at: number;
  empty_since: number | null;
  shield_hp: number;
  armor_hp: number;
  structure_hp: number;
  settings: StructureSettings;
  mining_ore: string | null;
  deployed_by: number | null;
  unanchor_by: number | null;
  mining_settled_at: number | null;
  created_at: number;
  updated_at: number;
}

/** 带业主军团信息的行（缓存用） */
export interface StructureRowEx extends StructureRow {
  corp_name: string;
  corp_ticker: string;
  corp_faction: string;
}

const json = <T>(v: unknown): T => (typeof v === 'string' ? (JSON.parse(v) as T) : (v as T));
const numOrNull = (v: unknown): number | null => (v == null ? null : Number(v));

function norm<T extends StructureRow>(r: T): T {
  return {
    ...r,
    id: Number(r.id),
    owner_corp_id: Number(r.owner_corp_id),
    system_id: Number(r.system_id),
    planet_id: Number(r.planet_id),
    moon_index: numOrNull(r.moon_index),
    slot: Number(r.slot),
    deploy_ends_at: numOrNull(r.deploy_ends_at),
    unanchor_ends_at: numOrNull(r.unanchor_ends_at),
    fuel: Number(r.fuel),
    fuel_frac: Number(r.fuel_frac),
    fuel_settled_at: Number(r.fuel_settled_at),
    empty_since: numOrNull(r.empty_since),
    shield_hp: Number(r.shield_hp),
    armor_hp: Number(r.armor_hp),
    structure_hp: Number(r.structure_hp),
    settings: json<StructureSettings>(r.settings) ?? ({} as StructureSettings),
    deployed_by: numOrNull(r.deployed_by),
    unanchor_by: numOrNull(r.unanchor_by),
    mining_settled_at: numOrNull(r.mining_settled_at),
  };
}

const EX = `select s.*, c.name as corp_name, c.ticker as corp_ticker, c.faction_key as corp_faction from structure s join corp c on c.id = s.owner_corp_id`;

export async function allRows(q: Queryable): Promise<StructureRowEx[]> {
  return (await q.query<StructureRowEx>(`${EX} order by s.id`)).map(norm);
}

export async function rowEx(q: Queryable, id: number): Promise<StructureRowEx | null> {
  const [r] = await q.query<StructureRowEx>(`${EX} where s.id = $1`, [id]);
  return r ? norm(r) : null;
}

export async function lockRow(q: Queryable, id: number): Promise<StructureRow | null> {
  const [r] = await q.query<StructureRow>(`select * from structure where id = $1 for update`, [id]);
  return r ? norm(r) : null;
}

export async function rowsOfCorp(q: Queryable, corpId: number): Promise<StructureRowEx[]> {
  return (await q.query<StructureRowEx>(`${EX} where s.owner_corp_id = $1 order by s.id`, [corpId])).map(norm);
}

export async function countOfCorp(q: Queryable, corpId: number): Promise<number> {
  const [r] = await q.query<{ n: number }>(`select count(*)::int as n from structure where owner_corp_id = $1`, [corpId]);
  return Number(r?.n ?? 0);
}

export async function rowsOnPlanet(q: Queryable, planetId: number): Promise<StructureRow[]> {
  return (await q.query<StructureRow>(`select * from structure where planet_id = $1 order by id`, [planetId])).map(norm);
}

export async function slotTaken(q: Queryable, planetId: number, moonIndex: number | null, slot: number): Promise<boolean> {
  const [r] = await q.query(`select 1 from structure where planet_id = $1 and coalesce(moon_index, -1) = $2 and slot = $3`, [planetId, moonIndex ?? -1, slot]);
  return !!r;
}

export interface NewStructure {
  typeKey: string;
  corpId: number;
  systemId: number;
  planetId: number;
  moonIndex: number | null;
  slot: number;
  deployEndsAt: number;
  hp: { shield: number; armor: number; structure: number };
  settings: StructureSettings;
  miningOre: string | null;
  deployedBy: number;
  at: number;
}

export async function insertRow(q: Queryable, s: NewStructure): Promise<StructureRow> {
  const [r] = await q.query<StructureRow>(
    `insert into structure (type_key, owner_corp_id, system_id, planet_id, moon_index, slot, state, deploy_ends_at, fuel, fuel_frac, fuel_settled_at,
       shield_hp, armor_hp, structure_hp, settings, mining_ore, deployed_by, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, 'deploying', $7, 0, 0, $8, $9, $10, $11, $12::jsonb, $13, $14, $8, $8) returning *`,
    [s.typeKey, s.corpId, s.systemId, s.planetId, s.moonIndex, s.slot, s.deployEndsAt, s.at, s.hp.shield, s.hp.armor, s.hp.structure, JSON.stringify(s.settings), s.miningOre, s.deployedBy],
  );
  return norm(r);
}

const COLS = [
  'owner_corp_id',
  'state',
  'deploy_ends_at',
  'unanchor_ends_at',
  'fuel',
  'fuel_frac',
  'fuel_settled_at',
  'empty_since',
  'shield_hp',
  'armor_hp',
  'structure_hp',
  'settings',
  'unanchor_by',
  'mining_settled_at',
] as const;
export type StructurePatch = Partial<Pick<StructureRow, (typeof COLS)[number]>>;

export async function updateRow(q: Queryable, id: number, patch: StructurePatch, at: number): Promise<void> {
  const sets: string[] = [];
  const vals: unknown[] = [id];
  for (const c of COLS) {
    if (!(c in patch)) continue;
    const v = patch[c];
    vals.push(c === 'settings' ? JSON.stringify(v) : v);
    sets.push(`${c} = $${vals.length}${c === 'settings' ? '::jsonb' : ''}`);
  }
  if (!sets.length) return;
  vals.push(at);
  await q.query(`update structure set ${sets.join(', ')}, updated_at = $${vals.length} where id = $1`, vals);
}

export async function deleteRow(q: Queryable, id: number): Promise<void> {
  await q.query(`delete from structure where id = $1`, [id]);
}

/** 需要结算的建筑：部署 / 拆除到期、运行中满一个燃料 tick、断油满自毁天数 */
export async function dueIds(q: Queryable, now: number, tickMs: number, selfDestructMs: number): Promise<number[]> {
  const rows = await q.query<{ id: number }>(
    `select id from structure
      where (state = 'deploying' and deploy_ends_at <= $1)
         or (state = 'unanchoring' and unanchor_ends_at <= $1)
         or (state = 'online' and fuel_settled_at + $2 <= $1)
         or (state = 'lowPower' and empty_since is not null and empty_since + $3 <= $1)
      order by id`,
    [now, tickMs, selfDestructMs],
  );
  return rows.map((r) => Number(r.id));
}

/**
 * 星球的直接持有者（M5 计划工程决定 2、拍板 2）：包含它的最低一级已封出封地（星球 → 星系 → 星域）的持有者。
 * 与任务 5 FiefService.directHolderOfPlanet 同一口径；这里直接读 fief 表，避免与并行任务互相依赖。
 */
export async function planetHolder(q: Queryable, planetId: number, systemId: number, regionId: number): Promise<{ type: 'corp' | 'noble'; id: number } | null> {
  const [r] = await q.query<{ holder_type: 'corp' | 'noble'; holder_id: number }>(
    `select holder_type, holder_id from fief
      where holder_type is not null
        and ((kind = 'planet' and target_id = $1) or (kind = 'system' and target_id = $2) or (kind = 'region' and target_id = $3))
      order by case kind when 'planet' then 0 when 'system' then 1 else 2 end
      limit 1`,
    [planetId, systemId, regionId],
  );
  return r ? { type: r.holder_type, id: Number(r.holder_id) } : null;
}

// —— 建筑内部的物品（采矿设施仓库、空间站机库） ——

export interface InnerItem {
  id: number;
  type_key: string;
  quantity: number;
  owner_type: string;
  owner_id: number;
  location_type: string;
  location_id: number;
}

/** 建筑里的全部物品：采矿设施仓库 + 空间站机库（stationId 为空 = 不是空间站） */
export async function innerItems(q: Queryable, structureId: number, stationId: number | null, lock = false): Promise<InnerItem[]> {
  return q.query<InnerItem>(
    `select id, type_key, quantity, owner_type, owner_id, location_type, location_id from item
      where (location_type = 'structureMining' and location_id = $1) or (location_type = 'hangar' and location_id = $2)
      order by id${lock ? ' for update' : ''}`,
    [structureId, stationId ?? -1],
  );
}

export async function miningItems(q: Queryable, structureId: number, lock = false): Promise<InnerItem[]> {
  return q.query<InnerItem>(`select id, type_key, quantity, owner_type, owner_id, location_type, location_id from item where location_type = 'structureMining' and location_id = $1 order by id${lock ? ' for update' : ''}`, [structureId]);
}

/** 停在玩家空间站里的舰船数（拆除前提：没有他人物品和舰船） */
export async function dockedShips(q: Queryable, stationId: number): Promise<number> {
  const [r] = await q.query<{ n: number }>(`select count(*)::int as n from ship where station_id = $1`, [stationId]);
  return Number(r?.n ?? 0);
}

// —— 关系缓存（炮台交战规则） ——

export async function allMembers(q: Queryable): Promise<{ character_id: number; corp_id: number }[]> {
  return (await q.query<{ character_id: number; corp_id: number }>(`select character_id, corp_id from corp_member`)).map((r) => ({ character_id: Number(r.character_id), corp_id: Number(r.corp_id) }));
}

export async function corpTags(q: Queryable): Promise<{ owner_id: number; target_type: string; target_id: number; tag: string }[]> {
  return (
    await q.query<{ owner_id: number; target_type: string; target_id: number; tag: string }>(
      `select owner_id, target_type, target_id, tag from contact where owner_type = 'corp' and tag in ('hostile', 'friendly')`,
    )
  ).map((r) => ({ ...r, owner_id: Number(r.owner_id), target_id: Number(r.target_id) }));
}
