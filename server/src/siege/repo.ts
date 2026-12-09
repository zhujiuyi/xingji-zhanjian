import type { FactionKey } from '@xj/shared/config/types';
import type { PlanetDefenseState } from '@xj/shared/formulas/siege';
import type { PolityKey } from '@xj/shared/nation/types';
import type { CaptureState } from '@xj/shared/siege/types';
import type { Queryable } from '../db/db';
import type { FleetRow } from '../military/fleetRepo';

/**
 * 星球攻占的仓储层（M6 任务 7）：planet_defense（护盾、发生器、炮台、原住守卫窗口）、capture_progress（攻占进度）、
 * 以及易主事务里要动的几处（封地的势力键、星球驻军、星球开发等级的读取）。只有这里写 SQL；调用方负责事务。
 */

const num = (v: unknown): number => Number(v);
const numOrNull = (v: unknown): number | null => (v == null ? null : Number(v));
const json = <T>(v: unknown): T | null => (v == null ? null : typeof v === 'string' ? (JSON.parse(v) as T) : (v as T));

// ———————————————— 星球防御 ————————————————

export interface DefenseRow {
  planet_id: number;
  state: PlanetDefenseState | null;
  guards_cleared_at: number | null;
  guards_respawn_at: number | null;
}

const normDef = (r: Record<string, unknown>): DefenseRow => ({
  planet_id: num(r.planet_id),
  state: json<PlanetDefenseState>(r.state),
  guards_cleared_at: numOrNull(r.guards_cleared_at),
  guards_respawn_at: numOrNull(r.guards_respawn_at),
});

export async function allDefenseRows(q: Queryable): Promise<DefenseRow[]> {
  return (await q.query(`select planet_id, state, guards_cleared_at, guards_respawn_at from planet_defense order by planet_id`)).map(normDef);
}

export async function defenseRow(q: Queryable, planetId: number, lock = false): Promise<DefenseRow | null> {
  const [r] = await q.query(`select planet_id, state, guards_cleared_at, guards_respawn_at from planet_defense where planet_id = $1${lock ? ' for update' : ''}`, [planetId]);
  return r ? normDef(r) : null;
}

/** 写防御状态（同时写 0025 的分列便于查询） */
export async function saveDefense(q: Queryable, planetId: number, s: PlanetDefenseState, at: number): Promise<void> {
  await q.query(
    `insert into planet_defense (planet_id, shield_hp, gen_armor, gen_structure, gen_destroyed_at, gen_rebuild_at, turrets, last_damaged_at, state, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9::jsonb, $10)
     on conflict (planet_id) do update set shield_hp = excluded.shield_hp, gen_armor = excluded.gen_armor, gen_structure = excluded.gen_structure,
       gen_destroyed_at = excluded.gen_destroyed_at, gen_rebuild_at = excluded.gen_rebuild_at, turrets = excluded.turrets,
       last_damaged_at = excluded.last_damaged_at, state = excluded.state, updated_at = excluded.updated_at`,
    [
      planetId,
      Math.round(s.shield),
      Math.round(s.genArmor),
      Math.round(s.genStructure),
      s.genDestroyedAt,
      s.rebuildAt,
      JSON.stringify(s.turrets.map((t) => ({ kind: t.kind, hp: { shield: Math.round(t.hp.shield), armor: Math.round(t.hp.armor), structure: Math.round(t.hp.structure) }, destroyed: t.destroyed }))),
      s.lastDamagedAt,
      JSON.stringify(s),
      at,
    ],
  );
}

/** 原住守卫清除（工程决定 9）：clearedAt 为空 = 守卫刷回 */
export async function setGuards(q: Queryable, planetId: number, clearedAt: number | null, respawnAt: number | null, at: number): Promise<void> {
  await q.query(
    `insert into planet_defense (planet_id, guards_cleared_at, guards_respawn_at, updated_at) values ($1, $2, $3, $4)
     on conflict (planet_id) do update set guards_cleared_at = excluded.guards_cleared_at, guards_respawn_at = excluded.guards_respawn_at, updated_at = excluded.updated_at`,
    [planetId, clearedAt, respawnAt, at],
  );
}

// ———————————————— 攻占进度 ————————————————

export interface CaptureRow {
  planet_id: number;
  attacker: PolityKey;
  corp_id: number | null;
  war_id: number | null;
  progress: number;
  duration_s: number;
  state: CaptureState;
  device_entity_id: number | null;
  device_hp: { shield: number; armor: number; structure: number } | null;
  deployed_at: number | null;
  last_tick_at: number;
  completed_at: number | null;
  participants: Record<string, number>;
  created_at: number;
  updated_at: number;
}

const CP_COLS =
  'planet_id, attacker, corp_id, war_id, progress, duration_s, state, device_entity_id, device_hp, deployed_at, last_tick_at, completed_at, participants, created_at, updated_at';
const normCp = (r: Record<string, unknown>): CaptureRow => ({
  planet_id: num(r.planet_id),
  attacker: r.attacker as PolityKey,
  corp_id: numOrNull(r.corp_id),
  war_id: numOrNull(r.war_id),
  progress: num(r.progress),
  duration_s: num(r.duration_s),
  state: r.state as CaptureState,
  device_entity_id: numOrNull(r.device_entity_id),
  device_hp: json(r.device_hp),
  deployed_at: numOrNull(r.deployed_at),
  last_tick_at: num(r.last_tick_at),
  completed_at: numOrNull(r.completed_at),
  participants: json<Record<string, number>>(r.participants) ?? {},
  created_at: num(r.created_at),
  updated_at: num(r.updated_at),
});

export async function captureRow(q: Queryable, planetId: number, lock = false): Promise<CaptureRow | null> {
  const [r] = await q.query(`select ${CP_COLS} from capture_progress where planet_id = $1${lock ? ' for update' : ''}`, [planetId]);
  return r ? normCp(r) : null;
}

/** 进行中的攻占（未完成） */
export async function activeCaptures(q: Queryable): Promise<CaptureRow[]> {
  return (await q.query(`select ${CP_COLS} from capture_progress where state <> 'completed' order by planet_id`)).map(normCp);
}

/** 写整行（新建或覆盖；completed 行被新的攻方覆盖时也用它） */
export async function upsertCapture(q: Queryable, c: CaptureRow): Promise<void> {
  await q.query(
    `insert into capture_progress (${CP_COLS})
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13::jsonb, $14, $15)
     on conflict (planet_id) do update set attacker = excluded.attacker, corp_id = excluded.corp_id, war_id = excluded.war_id, progress = excluded.progress,
       duration_s = excluded.duration_s, state = excluded.state, device_entity_id = excluded.device_entity_id, device_hp = excluded.device_hp,
       deployed_at = excluded.deployed_at, last_tick_at = excluded.last_tick_at, completed_at = excluded.completed_at, participants = excluded.participants,
       created_at = excluded.created_at, updated_at = excluded.updated_at`,
    [
      c.planet_id,
      c.attacker,
      c.corp_id,
      c.war_id,
      Math.max(0, Math.min(1, c.progress)),
      c.duration_s,
      c.state,
      c.device_entity_id,
      c.device_hp ? JSON.stringify(c.device_hp) : null,
      c.deployed_at,
      c.last_tick_at,
      c.completed_at,
      JSON.stringify(c.participants),
      c.created_at,
      c.updated_at,
    ],
  );
}

export async function deleteCapture(q: Queryable, planetId: number): Promise<void> {
  await q.query(`delete from capture_progress where planet_id = $1 and state <> 'completed'`, [planetId]);
}

/** 停机顺延：进行中的攻占结算时刻挪到开服时刻，部署读条按停机时长顺延 */
export async function shiftCapturesForDowntime(q: Queryable, now: number, downMs: number): Promise<void> {
  await q.query(
    `update capture_progress set last_tick_at = greatest(last_tick_at, $1),
       deployed_at = case when deployed_at is null then null else deployed_at + $2 end, updated_at = $1
     where state <> 'completed'`,
    [now, Math.max(0, Math.round(downMs))],
  );
}

// ———————————————— 星球开发等级、驻军 ————————————————

/** 全部星球的防御开发等级与缺货天数（开服加载缓存） */
export async function defenseLevels(q: Queryable, planetIds?: number[]): Promise<{ planet_id: number; dev_def: number; short_def: number }[]> {
  const rows = planetIds
    ? await q.query(`select planet_id, dev_def, short_def from planet_state where planet_id = any($1::bigint[])`, [planetIds])
    : await q.query(`select planet_id, dev_def, short_def from planet_state`);
  return rows.map((r) => ({ planet_id: num(r.planet_id), dev_def: num(r.dev_def), short_def: num(r.short_def) }));
}

/** 星球驻军（NPC 势力，拍板 2） */
export async function garrisonOf(q: Queryable, planetId: number): Promise<{ faction_key: string; strength: number; power: number } | null> {
  const [r] = await q.query(`select faction_key, strength, power from planet_garrison where planet_id = $1`, [planetId]);
  return r ? { faction_key: String(r.faction_key), strength: num(r.strength), power: num(r.power) } : null;
}

/** 易主：原控制方的驻军撤出（删行），返回被撤的驻军 */
export async function removeGarrison(q: Queryable, planetId: number): Promise<{ faction_key: FactionKey; strength: number } | null> {
  const [r] = await q.query(`delete from planet_garrison where planet_id = $1 returning faction_key, strength`, [planetId]);
  return r ? { faction_key: r.faction_key as FactionKey, strength: num(r.strength) } : null;
}

// ———————————————— 封地 ————————————————

/** 易主：封地行改归新控制者（未封出、不进待开拍） */
export async function setFiefFaction(q: Queryable, fiefId: number, faction: PolityKey, at: number): Promise<void> {
  await q.query(`update fief set faction_key = $2, pending_source = null, updated_at = $3 where id = $1`, [fiefId, faction, at]);
}

/** 开疆拓土：无主星球新建一块星球封地（未封出），返回编号；已有则返回原编号 */
export async function ensurePlanetFief(q: Queryable, planetId: number, faction: PolityKey, at: number): Promise<number> {
  await q.query(
    `insert into fief (kind, target_id, faction_key, created_at, updated_at) values ('planet', $1, $2, $3, $3) on conflict (kind, target_id) do nothing`,
    [planetId, faction, at],
  );
  const [r] = await q.query(`select id from fief where kind = 'planet' and target_id = $1`, [planetId]);
  return num(r.id);
}

// ———————————————— 角色、军团、舰队 ————————————————

export async function loyaltiesOf(q: Queryable, charIds: number[]): Promise<Map<number, PolityKey | null>> {
  if (!charIds.length) return new Map();
  const rows = await q.query(
    `select id, coalesce(loyalty, case when loyalty_changed_at is null then origin_faction end) as loyalty from character where id = any($1::bigint[])`,
    [charIds],
  );
  return new Map(rows.map((r) => [num(r.id), (r.loyalty as PolityKey | null) ?? null]));
}

export async function corpOfChar(q: Queryable, charId: number): Promise<{ corp_id: number; faction_key: string | null } | null> {
  const [r] = await q.query(`select m.corp_id, c.faction_key from corp_member m join corp c on c.id = m.corp_id where m.character_id = $1`, [charId]);
  return r ? { corp_id: num(r.corp_id), faction_key: (r.faction_key as string | null) ?? null } : null;
}

export async function corpMemberIds(q: Queryable, corpId: number): Promise<number[]> {
  return (await q.query(`select character_id from corp_member where corp_id = $1`, [corpId])).map((r) => num(r.character_id));
}

export async function corpPolities(q: Queryable): Promise<Map<number, string | null>> {
  return new Map((await q.query(`select id, faction_key from corp`)).map((r) => [num(r.id), (r.faction_key as string | null) ?? null]));
}

/** 队首是围攻指令的舰队 */
export async function siegeFleets(q: Queryable): Promise<FleetRow[]> {
  const rows = await q.query<FleetRow>(`select * from fleet where jsonb_array_length(orders) > 0 and orders->0->>'kind' = 'siege' order by id`);
  return rows.map((r) => ({ ...r, orders: json(r.orders) ?? [], tactics: json(r.tactics) ?? {} }));
}

/** 改舰队的指令队列 */
export async function setFleetOrders(q: Queryable, fleetId: number, orders: unknown[], at: number): Promise<void> {
  await q.query(`update fleet set orders = $2::jsonb, updated_at = $3 where id = $1`, [fleetId, JSON.stringify(orders), at]);
}

/** 某所有者在某位置的一堆占领装置（随军装置从出发地机库扣） */
export async function deviceStack(q: Queryable, owner: { type: string; id: number }, loc: { type: string; id: number }, typeKey: string) {
  const [r] = await q.query<{ id: number; quantity: number }>(
    `select id, quantity from item where owner_type = $1 and owner_id = $2 and location_type = $3 and location_id = $4 and type_key = $5 order by id limit 1 for update`,
    [owner.type, owner.id, loc.type, loc.id, typeKey],
  );
  return r ? { id: num(r.id) } : null;
}
