import type { FactionKey } from '@xj/shared/config/types';
import type { SecurityRecovery } from '@xj/shared/formulas/control';
import type { PolityKey } from '@xj/shared/nation/types';
import type { Queryable } from '../db/db';

/**
 * 领土控制层的仓储层（M6 任务 4）：planet_state 的控制者两列（controller_key、controlled_at）与 system_security_recovery。
 * 还没补写控制者的行（controlled_at 为空）按开服归属读（faction_key），与补写后的结果一致。
 */

export interface PlanetControlRow {
  planet_id: number;
  system_id: number;
  region_id: number;
  /** 开服归属（原势力） */
  faction_key: FactionKey | null;
  controller_key: PolityKey | null;
  controlled_at: number | null;
}

const COLS = `planet_id, system_id, region_id, faction_key,
  case when controlled_at is null then faction_key else controller_key end as controller_key, controlled_at`;
const norm = (r: PlanetControlRow): PlanetControlRow => ({
  planet_id: Number(r.planet_id),
  system_id: Number(r.system_id),
  region_id: Number(r.region_id),
  faction_key: r.faction_key ?? null,
  controller_key: (r.controller_key ?? null) as PolityKey | null,
  controlled_at: r.controlled_at == null ? null : Number(r.controlled_at),
});

/** 开服补写：controlled_at 为空的行 controller_key = 开服归属、controlled_at = at。返回补写的行数（幂等，再调为 0） */
export async function backfillControllers(q: Queryable, at: number): Promise<number> {
  const r = await q.query(`update planet_state set controller_key = faction_key, controlled_at = $1 where controlled_at is null returning planet_id`, [at]);
  return r.length;
}

export async function allPlanetControls(q: Queryable): Promise<PlanetControlRow[]> {
  return (await q.query<PlanetControlRow>(`select ${COLS} from planet_state`)).map(norm);
}

export async function planetControl(q: Queryable, planetId: number, lock = false): Promise<PlanetControlRow | null> {
  const [r] = await q.query<PlanetControlRow>(`select ${COLS} from planet_state where planet_id = $1${lock ? ' for update' : ''}`, [planetId]);
  return r ? norm(r) : null;
}

export async function planetControls(q: Queryable, planetIds: number[]): Promise<PlanetControlRow[]> {
  if (!planetIds.length) return [];
  return (await q.query<PlanetControlRow>(`select ${COLS} from planet_state where planet_id = any($1::bigint[])`, [planetIds])).map(norm);
}

/** 某势力控制的全部星球（按编号） */
export async function planetsControlledBy(q: Queryable, controller: PolityKey): Promise<PlanetControlRow[]> {
  return (
    await q.query<PlanetControlRow>(
      `select ${COLS} from planet_state
        where (controlled_at is not null and controller_key = $1) or (controlled_at is null and faction_key = $1)
        order by planet_id`,
      [controller],
    )
  ).map(norm);
}

export async function setPlanetController(q: Queryable, planetId: number, controller: PolityKey | null, at: number): Promise<void> {
  await q.query(`update planet_state set controller_key = $2, controlled_at = $3, updated_at = $3 where planet_id = $1`, [planetId, controller, at]);
}

// ———————————————— 收复后的安全值保持 ————————————————

interface RecoveryRow {
  system_id: number;
  held_security: number;
  recaptured_at: number;
  restore_at: number;
}
const normRec = (r: RecoveryRow): [number, SecurityRecovery] => [Number(r.system_id), { held: Number(r.held_security), recapturedAt: Number(r.recaptured_at), restoreAt: Number(r.restore_at) }];

export async function allRecoveries(q: Queryable): Promise<Map<number, SecurityRecovery>> {
  return new Map((await q.query<RecoveryRow>(`select system_id, held_security, recaptured_at, restore_at from system_security_recovery`)).map(normRec));
}

export async function recoveryOf(q: Queryable, systemId: number): Promise<SecurityRecovery | null> {
  const [r] = await q.query<RecoveryRow>(`select system_id, held_security, recaptured_at, restore_at from system_security_recovery where system_id = $1`, [systemId]);
  return r ? normRec(r)[1] : null;
}

export async function upsertRecovery(q: Queryable, systemId: number, rec: SecurityRecovery): Promise<void> {
  await q.query(
    `insert into system_security_recovery (system_id, held_security, recaptured_at, restore_at) values ($1, $2, $3, $4)
     on conflict (system_id) do update set held_security = excluded.held_security, recaptured_at = excluded.recaptured_at, restore_at = excluded.restore_at`,
    [systemId, rec.held, rec.recapturedAt, rec.restoreAt],
  );
}

export async function deleteRecovery(q: Queryable, systemId: number): Promise<void> {
  await q.query(`delete from system_security_recovery where system_id = $1`, [systemId]);
}

/** 删掉已到期的保持，返回这些星系编号 */
export async function deleteDueRecoveries(q: Queryable, now: number): Promise<number[]> {
  return (await q.query<{ system_id: number }>(`delete from system_security_recovery where restore_at <= $1 returning system_id`, [now])).map((r) => Number(r.system_id));
}
