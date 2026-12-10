import type { BattleMode, BattleReport } from '@xj/shared/military/types';
import type { BState } from '@xj/shared/formulas/battle';
import type { Queryable } from '../db/db';

/** 进行中战斗的持久状态（每轮写一次，崩溃后从这里恢复）。 */
export interface BattleSaved {
  state: BState;
  nextRoundAt: number;
  switches: { at: number; mode: BattleMode }[];
  /** PvE：NPC 一方来自星系的异常空间 */
  siteSystemId: number | null;
}

export interface BattleRow {
  id: number;
  system_id: number;
  mode: BattleMode;
  state: BattleSaved;
  started_at: number;
  ended_at: number | null;
}

const json = <T>(v: unknown): T => (typeof v === 'string' ? (JSON.parse(v) as T) : (v as T));

export async function insertBattle(q: Queryable, b: { systemId: number; mode: BattleMode; state: BattleSaved; at: number }): Promise<number> {
  const [r] = await q.query<{ id: number }>(`insert into battle (system_id, mode, state, started_at) values ($1, $2, $3::jsonb, $4) returning id`, [
    b.systemId,
    b.mode,
    JSON.stringify(b.state),
    b.at,
  ]);
  return r.id;
}

export async function saveBattle(q: Queryable, id: number, mode: BattleMode, state: BattleSaved): Promise<void> {
  await q.query(`update battle set mode = $2, state = $3::jsonb where id = $1`, [id, mode, JSON.stringify(state)]);
}

export async function endBattle(q: Queryable, id: number, at: number): Promise<void> {
  await q.query(`update battle set ended_at = $2 where id = $1`, [id, at]);
}

export async function unfinishedBattles(q: Queryable): Promise<BattleRow[]> {
  return (await q.query<BattleRow>(`select * from battle where ended_at is null order by id`)).map((r) => ({ ...r, state: json<BattleSaved>(r.state) }));
}

export async function insertReport(q: Queryable, r: { battleId: number; systemId: number; ownerIds: number[]; payload: Omit<BattleReport, 'id'>; at: number }): Promise<number> {
  const [row] = await q.query<{ id: number }>(
    `insert into battle_report (battle_id, system_id, owner_ids, payload, created_at) values ($1, $2, $3::jsonb, $4::jsonb, $5) returning id`,
    [r.battleId, r.systemId, JSON.stringify(r.ownerIds), JSON.stringify(r.payload), r.at],
  );
  return row.id;
}

export async function reportsFor(q: Queryable, charId: number, limit = 50, nationOwnerId: number | null = null): Promise<{ id: number; payload: Omit<BattleReport, 'id'> }[]> {
  const rows = await q.query<{ id: number; payload: unknown }>(`select id, payload from battle_report
    where owner_ids @> $1::jsonb or owner_ids @> $3::jsonb order by id desc limit $2`, [
    JSON.stringify([charId]),
    limit,
    nationOwnerId == null ? null : JSON.stringify([nationOwnerId]),
  ]);
  return rows.map((r) => ({ id: r.id, payload: json<Omit<BattleReport, 'id'>>(r.payload) }));
}

export async function reportById(q: Queryable, id: number): Promise<{ id: number; ownerIds: number[]; payload: Omit<BattleReport, 'id'> } | null> {
  const [r] = await q.query<{ id: number; owner_ids: unknown; payload: unknown }>(`select id, owner_ids, payload from battle_report where id = $1`, [id]);
  return r ? { id: r.id, ownerIds: json<number[]>(r.owner_ids), payload: json<Omit<BattleReport, 'id'>>(r.payload) } : null;
}

/** 战报保存 30 天（M3 工程决定 6）。 */
export async function pruneReports(q: Queryable, before: number): Promise<void> {
  await q.query(`delete from battle_report where created_at < $1`, [before]);
}
