import type { FactionKey } from '@xj/shared/config/types';
import type { ColonyAccess } from '@xj/shared/colony/types';
import type { AuctionSource, DevLevels, FiefHolderType, FiefKind } from '@xj/shared/territory/types';
import type { Queryable } from '../db/db';

/**
 * 领地底座的仓储层（M5 任务 5）：planet_state、planet_resource_cell、npc_noble、fief、territory_settings 的读写，
 * 以及持有上限要读的拍品领先、贡献池转入。任务 6、9、10、11 各自的表（拍卖、出价、账单、开发工程）由各自的 repo 写；
 * 这里只读它们的几列（领先拍品、进行中的开发工程）。
 */

const num = (v: unknown): number => Number(v);
const numOrNull = (v: unknown): number | null => (v == null ? null : Number(v));

// ———————————————— 星球状态 ————————————————

export interface PlanetStateRow {
  planet_id: number;
  system_id: number;
  region_id: number;
  faction_key: FactionKey | null;
  dev_pop: number;
  dev_ind: number;
  dev_res: number;
  dev_def: number;
}

const PS_COLS = 'planet_id, system_id, region_id, faction_key, dev_pop, dev_ind, dev_res, dev_def';
const normPs = (r: PlanetStateRow): PlanetStateRow => ({
  ...r,
  planet_id: num(r.planet_id),
  system_id: num(r.system_id),
  region_id: num(r.region_id),
  dev_pop: num(r.dev_pop),
  dev_ind: num(r.dev_ind),
  dev_res: num(r.dev_res),
  dev_def: num(r.dev_def),
});

export const levelsOf = (r: Pick<PlanetStateRow, 'dev_pop' | 'dev_ind' | 'dev_res' | 'dev_def'>): DevLevels => ({ pop: r.dev_pop, ind: r.dev_ind, res: r.dev_res, def: r.dev_def });

export async function hasPlanetStates(q: Queryable): Promise<boolean> {
  const [r] = await q.query(`select 1 as x from planet_state limit 1`);
  return !!r;
}

export async function planetState(q: Queryable, planetId: number): Promise<PlanetStateRow | null> {
  const [r] = await q.query<PlanetStateRow>(`select ${PS_COLS} from planet_state where planet_id = $1`, [planetId]);
  return r ? normPs(r) : null;
}

export async function planetStatesIn(q: Queryable, where: { regionIds?: number[]; planetIds?: number[] }): Promise<PlanetStateRow[]> {
  if (where.planetIds) return (await q.query<PlanetStateRow>(`select ${PS_COLS} from planet_state where planet_id = any($1::bigint[])`, [where.planetIds])).map(normPs);
  if (where.regionIds) return (await q.query<PlanetStateRow>(`select ${PS_COLS} from planet_state where region_id = any($1::bigint[])`, [where.regionIds])).map(normPs);
  return (await q.query<PlanetStateRow>(`select ${PS_COLS} from planet_state`)).map(normPs);
}

export interface NewPlanetState {
  planetId: number;
  systemId: number;
  regionId: number;
  faction: FactionKey | null;
  levels: DevLevels;
}

/** 批量插入星球状态（开服补生成，一条语句） */
export async function insertPlanetStates(q: Queryable, rows: NewPlanetState[], at: number): Promise<void> {
  if (!rows.length) return;
  await q.query(
    `insert into planet_state (planet_id, system_id, region_id, faction_key, dev_pop, dev_ind, dev_res, dev_def, created_at, updated_at)
     select t.pid, t.sid, t.rid, t.fk, t.p, t.i, t.r, t.d, $9, $9
       from unnest($1::bigint[], $2::bigint[], $3::bigint[], $4::text[], $5::int[], $6::int[], $7::int[], $8::int[]) as t(pid, sid, rid, fk, p, i, r, d)`,
    [
      rows.map((r) => r.planetId),
      rows.map((r) => r.systemId),
      rows.map((r) => r.regionId),
      rows.map((r) => r.faction),
      rows.map((r) => r.levels.pop),
      rows.map((r) => r.levels.ind),
      rows.map((r) => r.levels.res),
      rows.map((r) => r.levels.def),
      at,
    ],
  );
}

/** 批量插入浓度图格子（concentration = initial_concentration = 开服初始浓度） */
export async function insertResourceCells(q: Queryable, rows: { planetId: number; resource: string; cell: number; c: number }[], at: number): Promise<void> {
  const CHUNK = 20_000;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const part = rows.slice(i, i + CHUNK);
    await q.query(
      `insert into planet_resource_cell (planet_id, resource, cell, concentration, initial_concentration, settled_at)
       select t.pid, t.res, t.cell, t.c, t.c, $5
         from unnest($1::bigint[], $2::text[], $3::int[], $4::float8[]) as t(pid, res, cell, c)
       on conflict do nothing`,
      [part.map((r) => r.planetId), part.map((r) => r.resource), part.map((r) => r.cell), part.map((r) => r.c), at],
    );
  }
}

// ———————————————— NPC 贵族 ————————————————

export interface NobleRow {
  id: number;
  faction_key: FactionKey;
  name: string;
  rank: number;
  personality: number;
  virtual_contribution: number;
  removed_at: number | null;
}

const normNoble = (r: NobleRow): NobleRow => ({
  ...r,
  id: num(r.id),
  rank: num(r.rank),
  personality: num(r.personality),
  virtual_contribution: num(r.virtual_contribution),
  removed_at: numOrNull(r.removed_at),
});
const NOBLE_COLS = 'id, faction_key, name, rank, personality, virtual_contribution, removed_at';

/** 批量插入贵族，按输入顺序返回编号 */
export async function insertNobles(q: Queryable, rows: { faction: FactionKey; name: string; rank: number; personality: number }[], at: number): Promise<number[]> {
  if (!rows.length) return [];
  const r = await q.query<{ id: number; ord: number }>(
    `insert into npc_noble (faction_key, name, rank, personality, created_at, updated_at)
     select t.fk, t.nm, t.rk, t.ps, $5, $5 from unnest($1::text[], $2::text[], $3::int[], $4::float8[]) with ordinality as t(fk, nm, rk, ps, ord)
     order by t.ord
     returning id`,
    [rows.map((x) => x.faction), rows.map((x) => x.name), rows.map((x) => x.rank), rows.map((x) => x.personality), at],
  );
  return r.map((x) => num(x.id)).sort((a, b) => a - b);
}

export async function noblesByIds(q: Queryable, ids: number[]): Promise<NobleRow[]> {
  if (!ids.length) return [];
  return (await q.query<NobleRow>(`select ${NOBLE_COLS} from npc_noble where id = any($1::bigint[])`, [ids])).map(normNoble);
}

export async function noblesOfFaction(q: Queryable, faction: FactionKey): Promise<NobleRow[]> {
  return (await q.query<NobleRow>(`select ${NOBLE_COLS} from npc_noble where faction_key = $1 and removed_at is null order by rank desc, id`, [faction])).map(normNoble);
}

// ———————————————— 封地 ————————————————

export interface FiefRow {
  id: number;
  kind: FiefKind;
  target_id: number;
  faction_key: FactionKey;
  holder_type: FiefHolderType | null;
  holder_id: number | null;
  acquired_at: number | null;
  overdue_weeks: number;
  tribute_from: number | null;
  pending_source: AuctionSource | null;
  released_at: number | null;
  // —— M6 任务 6（玩家势力封地；NPC 势力的封地为 null / 0）——
  /** 每周贡献部分（领袖设定；null = 标准值） */
  tribute_contribution: number | null;
  /** 游戏币部分 = 该封地星球税收的比例（0～0.5） */
  coin_share: number;
  /** 领袖收回的生效时刻（24 小时后） */
  revoke_at: number | null;
}

const FIEF_COLS = 'id, kind, target_id, faction_key, holder_type, holder_id, acquired_at, overdue_weeks, tribute_from, pending_source, released_at, tribute_contribution, coin_share, revoke_at';
const normFief = (r: FiefRow): FiefRow => ({
  ...r,
  id: num(r.id),
  target_id: num(r.target_id),
  holder_id: numOrNull(r.holder_id),
  acquired_at: numOrNull(r.acquired_at),
  overdue_weeks: num(r.overdue_weeks),
  tribute_from: numOrNull(r.tribute_from),
  released_at: numOrNull(r.released_at),
  tribute_contribution: numOrNull(r.tribute_contribution),
  coin_share: Number(r.coin_share ?? 0),
  revoke_at: numOrNull(r.revoke_at),
});

export interface NewFief {
  kind: FiefKind;
  targetId: number;
  faction: FactionKey;
  holder: { type: FiefHolderType; id: number } | null;
  tributeFrom: number | null;
  pendingSource: AuctionSource | null;
}

/** 批量插入封地（开服补生成） */
export async function insertFiefs(q: Queryable, rows: NewFief[], at: number): Promise<void> {
  if (!rows.length) return;
  await q.query(
    `insert into fief (kind, target_id, faction_key, holder_type, holder_id, acquired_at, tribute_from, pending_source, created_at, updated_at)
     select t.k, t.tid, t.fk, t.ht, t.hid, case when t.ht is null then null else $8::bigint end, t.tf, t.ps, $8::bigint, $8::bigint
       from unnest($1::text[], $2::bigint[], $3::text[], $4::text[], $5::bigint[], $6::bigint[], $7::text[]) as t(k, tid, fk, ht, hid, tf, ps)`,
    [
      rows.map((r) => r.kind),
      rows.map((r) => r.targetId),
      rows.map((r) => r.faction),
      rows.map((r) => r.holder?.type ?? null),
      rows.map((r) => r.holder?.id ?? null),
      rows.map((r) => r.tributeFrom),
      rows.map((r) => r.pendingSource),
      at,
    ],
  );
}

export async function fiefById(q: Queryable, id: number, lock = false): Promise<FiefRow | null> {
  const [r] = await q.query<FiefRow>(`select ${FIEF_COLS} from fief where id = $1${lock ? ' for update' : ''}`, [id]);
  return r ? normFief(r) : null;
}

export async function fiefByTarget(q: Queryable, kind: FiefKind, targetId: number): Promise<FiefRow | null> {
  const [r] = await q.query<FiefRow>(`select ${FIEF_COLS} from fief where kind = $1 and target_id = $2`, [kind, targetId]);
  return r ? normFief(r) : null;
}

/** 按（类型, 目标）批量取 */
export async function fiefsByTargets(q: Queryable, keys: { kind: FiefKind; targetId: number }[]): Promise<FiefRow[]> {
  if (!keys.length) return [];
  return (
    await q.query<FiefRow>(
      `select ${FIEF_COLS} from fief f where (f.kind, f.target_id) in (select k, t from unnest($1::text[], $2::bigint[]) as u(k, t))`,
      [keys.map((k) => k.kind), keys.map((k) => k.targetId)],
    )
  ).map(normFief);
}

export async function fiefsOfFaction(q: Queryable, faction: FactionKey): Promise<FiefRow[]> {
  return (await q.query<FiefRow>(`select ${FIEF_COLS} from fief where faction_key = $1 order by id`, [faction])).map(normFief);
}

export async function allFiefs(q: Queryable): Promise<FiefRow[]> {
  return (await q.query<FiefRow>(`select ${FIEF_COLS} from fief order by id`)).map(normFief);
}

/** 某持有方的全部封地，按取得先后（第 n 块的编号顺序：acquired_at，再按编号） */
export async function fiefsOfHolder(q: Queryable, type: FiefHolderType, id: number, lock = false): Promise<FiefRow[]> {
  return (
    await q.query<FiefRow>(`select ${FIEF_COLS} from fief where holder_type = $1 and holder_id = $2 order by acquired_at, id${lock ? ' for update' : ''}`, [type, id])
  ).map(normFief);
}

/** 设置持有者：取得（holder 非空：记取得时刻、贡赋起始周、清零欠缴、清空待开拍来源）或失去（holder 为空：记待开拍来源和时刻） */
export async function setFiefHolder(
  q: Queryable,
  id: number,
  holder: { type: FiefHolderType; id: number } | null,
  o: { at: number; tributeFrom?: number | null; pendingSource?: AuctionSource | null },
): Promise<void> {
  if (holder) {
    await q.query(
      `update fief set holder_type = $2, holder_id = $3, acquired_at = $4, tribute_from = $5, overdue_weeks = 0, pending_source = null, revoke_at = null, updated_at = $4 where id = $1`,
      [id, holder.type, holder.id, o.at, o.tributeFrom ?? null],
    );
  } else {
    await q.query(
      `update fief set holder_type = null, holder_id = null, acquired_at = null, tribute_from = null, overdue_weeks = 0, pending_source = $2, released_at = $3, revoke_at = null, updated_at = $3 where id = $1`,
      [id, o.pendingSource ?? null, o.at],
    );
  }
}

/** 改待开拍来源（任务 6 开拍时清空） */
export async function setPendingSource(q: Queryable, id: number, source: AuctionSource | null, at: number): Promise<void> {
  await q.query(`update fief set pending_source = $2, updated_at = $3 where id = $1`, [id, source, at]);
}

// ———————————————— 拍品、开发工程（只读；表由任务 6、10 写） ————————————————

/** 某军团领先中的拍品（进行中、当前领先者是该军团） */
export async function leadingLots(q: Queryable, corpId: number): Promise<{ id: number; fief_id: number; kind: FiefKind }[]> {
  return (
    await q.query<{ id: number; fief_id: number; kind: FiefKind }>(
      `select a.id, a.fief_id, f.kind from fief_auction a join fief f on f.id = a.fief_id
        where a.status = 'open' and a.top_bidder_type = 'corp' and a.top_bidder_id = $1 order by a.id`,
      [corpId],
    )
  ).map((r) => ({ id: num(r.id), fief_id: num(r.fief_id), kind: r.kind }));
}

/** 这些封地中正在拍卖的拍品：封地编号 → 拍品编号 */
export async function openLotsOf(q: Queryable, fiefIds: number[]): Promise<Map<number, number>> {
  if (!fiefIds.length) return new Map();
  const r = await q.query<{ id: number; fief_id: number }>(`select id, fief_id from fief_auction where status = 'open' and fief_id = any($1::bigint[])`, [fiefIds]);
  return new Map(r.map((x) => [num(x.fief_id), num(x.id)]));
}

/** 进行中的开发工程（每颗星球最多一项） */
export async function activeDevProject(q: Queryable, planetId: number): Promise<{ direction: 'pop' | 'ind' | 'res' | 'def'; target_level: number; ends_at: number } | null> {
  const [r] = await q.query<{ direction: 'pop' | 'ind' | 'res' | 'def'; target_level: number; ends_at: number }>(
    `select direction, target_level, ends_at from planet_dev_project where planet_id = $1 and completed_at is null`,
    [planetId],
  );
  return r ? { direction: r.direction, target_level: num(r.target_level), ends_at: num(r.ends_at) } : null;
}

// ———————————————— 贡献池转入 ————————————————

/** 近一段时间转入军团贡献池的量（成员转入、贡献税：贡献流水 source = pool 的正数部分） */
export async function poolInflowSince(q: Queryable, accountKey: string, since: number): Promise<number> {
  const [r] = await q.query<{ s: number | null }>(
    `select coalesce(sum(delta_available), 0) as s from contribution_ledger where account_key = $1 and source = 'pool' and delta_available > 0 and at >= $2`,
    [accountKey, since],
  );
  return num(r?.s ?? 0);
}

export async function poolAvailable(q: Queryable, corpId: number, faction: string): Promise<number> {
  const [r] = await q.query<{ available: number }>(`select available from contribution_account where owner_type = 'corpPool' and owner_id = $1 and faction_key = $2`, [corpId, faction]);
  return num(r?.available ?? 0);
}

// ———————————————— 领地设置 ————————————————

export interface TerritorySettingsRow {
  corp_id: number;
  warehouse_station_id: number | null;
  warehouse_division: number | null;
  market_surcharge: number;
  production_surcharge: number;
  colony_export_tax: number;
  colony_access: ColonyAccess;
}

export async function settingsOf(q: Queryable, corpId: number, lock = false): Promise<TerritorySettingsRow | null> {
  const [r] = await q.query<TerritorySettingsRow>(
    `select corp_id, warehouse_station_id, warehouse_division, market_surcharge, production_surcharge, colony_export_tax, colony_access
       from territory_settings where corp_id = $1${lock ? ' for update' : ''}`,
    [corpId],
  );
  if (!r) return null;
  return {
    ...r,
    corp_id: num(r.corp_id),
    warehouse_station_id: numOrNull(r.warehouse_station_id),
    warehouse_division: numOrNull(r.warehouse_division),
    market_surcharge: num(r.market_surcharge),
    production_surcharge: num(r.production_surcharge),
    colony_export_tax: num(r.colony_export_tax),
  };
}

export async function upsertSettings(q: Queryable, s: TerritorySettingsRow, at: number): Promise<void> {
  await q.query(
    `insert into territory_settings (corp_id, warehouse_station_id, warehouse_division, market_surcharge, production_surcharge, colony_export_tax, colony_access, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8)
     on conflict (corp_id) do update set warehouse_station_id = excluded.warehouse_station_id, warehouse_division = excluded.warehouse_division,
       market_surcharge = excluded.market_surcharge, production_surcharge = excluded.production_surcharge,
       colony_export_tax = excluded.colony_export_tax, colony_access = excluded.colony_access, updated_at = excluded.updated_at`,
    [s.corp_id, s.warehouse_station_id, s.warehouse_division, s.market_surcharge, s.production_surcharge, s.colony_export_tax, s.colony_access, at],
  );
}

// ———————————————— 军团（只读） ————————————————

export interface CorpBrief {
  id: number;
  name: string;
  ticker: string;
  faction_key: FactionKey;
  leader_id: number;
  /** 解散冷却开始时间（冷却中不能出价、不能改领地设置） */
  disband_at: number | null;
  disbanded_at: number | null;
}

export async function corpsByIds(q: Queryable, ids: number[]): Promise<CorpBrief[]> {
  if (!ids.length) return [];
  return (
    await q.query<CorpBrief>(`select id, name, ticker, faction_key, leader_id, disband_at, disbanded_at from corp where id = any($1::bigint[])`, [ids])
  ).map((r) => ({ ...r, id: num(r.id), leader_id: num(r.leader_id), disband_at: numOrNull(r.disband_at), disbanded_at: numOrNull(r.disbanded_at) }));
}

/** 军团在线推送用：成员角色编号 */
export async function memberIdsOf(q: Queryable, corpId: number): Promise<number[]> {
  return (await q.query<{ character_id: number }>(`select character_id from corp_member where corp_id = $1`, [corpId])).map((r) => num(r.character_id));
}

/** 玩家势力名（M6；星图、贡赋上级显示用） */
export async function playerFactionNames(q: Queryable, ids: number[]): Promise<Map<number, string>> {
  if (!ids.length) return new Map();
  const rows = await q.query<{ id: number; name: string }>(`select id, name from player_faction where id = any($1::bigint[])`, [[...new Set(ids)]]);
  return new Map(rows.map((r) => [num(r.id), r.name]));
}
