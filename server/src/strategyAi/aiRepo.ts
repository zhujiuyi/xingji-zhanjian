import type { Queryable } from '../db/db';
import type { StrategicOrder } from '@xj/shared/military/types';

/**
 * 战略 AI 的仓储（M6 任务 18；迁移 0025 npc_faction_state、strength_snapshot，0042 ai_log、war.next_punitive_at）。
 */

const num = (v: unknown): number => Number(v);
const numOrNull = (v: unknown): number | null => (v == null ? null : Number(v));

export interface FactionStateRow {
  faction_key: string;
  capital_system_id: number | null;
  power: number;
  war_reserve: number;
  depot_value: number;
  full_war_since: number | null;
  fallen_at: number | null;
  ai_paused: boolean;
  last_round: number;
  last_round_at: number | null;
  last_major_at: number | null;
  reserve_day: number | null;
}
const normS = (r: FactionStateRow): FactionStateRow => ({
  ...r,
  capital_system_id: numOrNull(r.capital_system_id),
  power: Number(r.power),
  war_reserve: num(r.war_reserve),
  depot_value: num(r.depot_value),
  full_war_since: numOrNull(r.full_war_since),
  fallen_at: numOrNull(r.fallen_at),
  last_round: num(r.last_round),
  last_round_at: numOrNull(r.last_round_at),
  last_major_at: numOrNull(r.last_major_at),
  reserve_day: numOrNull(r.reserve_day),
});

export async function ensureState(q: Queryable, faction: string, capitalSystemId: number, at: number): Promise<void> {
  await q.query(`insert into npc_faction_state (faction_key, capital_system_id, updated_at) values ($1, $2, $3) on conflict (faction_key) do nothing`, [faction, capitalSystemId, at]);
}

export async function stateOf(q: Queryable, faction: string, lock = false): Promise<FactionStateRow | null> {
  const [r] = await q.query<FactionStateRow>(`select * from npc_faction_state where faction_key = $1${lock ? ' for update' : ''}`, [faction]);
  return r ? normS(r) : null;
}

export type StatePatch = Partial<Omit<FactionStateRow, 'faction_key'>>;
export async function updateState(q: Queryable, faction: string, patch: StatePatch, at: number): Promise<void> {
  const keys = Object.keys(patch) as (keyof StatePatch)[];
  if (!keys.length) return;
  await q.query(`update npc_faction_state set ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_at = $${keys.length + 2} where faction_key = $1`, [
    faction,
    ...keys.map((k) => patch[k]),
    at,
  ]);
}

export async function insertLog(q: Queryable, l: { faction: string; round: number; kind: string; text: string; data?: unknown; at: number }): Promise<void> {
  await q.query(`insert into ai_log (faction_key, round, kind, text, data, at) values ($1, $2, $3, $4, $5::jsonb, $6)`, [l.faction, l.round, l.kind, l.text, JSON.stringify(l.data ?? {}), l.at]);
}

export interface LogRow {
  id: number;
  faction_key: string;
  round: number;
  kind: string;
  text: string;
  data: Record<string, unknown>;
  at: number;
}
const normL = (r: LogRow): LogRow => ({ ...r, id: num(r.id), round: num(r.round), at: num(r.at), data: typeof r.data === 'string' ? JSON.parse(r.data) : r.data });

export async function logsOf(q: Queryable, faction: string, opts: { kind?: string; since?: number; limit?: number } = {}): Promise<LogRow[]> {
  const rows = await q.query<LogRow>(
    `select * from ai_log where faction_key = $1 and ($2::text is null or kind = $2) and at >= $3 order by at desc, id desc limit $4`,
    [faction, opts.kind ?? null, opts.since ?? 0, opts.limit ?? 50],
  );
  return rows.map(normL);
}

export async function upsertSnapshot(q: Queryable, s: { polity: string; day: number; army: number; defense: number; members: number; territory: number; total: number; at: number }): Promise<void> {
  await q.query(
    `insert into strength_snapshot (polity_key, day, army, defense, members, territory, total, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8)
     on conflict (polity_key, day) do update set army = excluded.army, defense = excluded.defense, members = excluded.members, territory = excluded.territory, total = excluded.total`,
    [s.polity, s.day, s.army, s.defense, s.members, s.territory, s.total, s.at],
  );
}

/** 国境的战役冷却由双方共享，以最近一次真实发起为准。 */
export async function lastBorderCampaign(q: Queryable, a: string, b: string): Promise<LogRow | null> {
  const [row] = await q.query<LogRow>(
    `select * from ai_log where kind='campaign' and (
      (faction_key=$1 and data->>'rival'=$2) or (faction_key=$2 and data->>'rival'=$1)
    ) order by at desc, id desc limit 1`, [a,b],
  );
  return row ? normL(row) : null;
}

/** 某时刻以后结束的战斗的参战情况（战报：各方所有者、开战时第一帧的中队构成；8.4 成员参战座舰战力用） */
export async function battleParticipationSince(q: Queryable, since: number): Promise<{ ownerIds: number[]; squads: { typeKey: string; count: number }[] }[][]> {
  const rows = await q.query<{ sides: unknown; first: unknown }>(
    `select payload->'sides' as sides, payload->'replay'->0 as first from battle_report where created_at >= $1 order by id`,
    [since],
  );
  const json = <T>(v: unknown): T => (typeof v === 'string' ? JSON.parse(v) : v) as T;
  return rows.map((r) => {
    const sides = json<{ ownerIds?: number[] }[] | null>(r.sides) ?? [];
    const first = json<{ squads?: { side: 'a' | 'b'; typeKey: string; count: number }[] } | null>(r.first);
    return sides.map((s, i) => ({
      ownerIds: (s.ownerIds ?? []).map(Number),
      squads: (first?.squads ?? []).filter((x) => x.side === (i === 0 ? 'a' : 'b')).map((x) => ({ typeKey: x.typeKey, count: Number(x.count) })),
    }));
  });
}

/** 近 days 天（含 today）的实力评分平均；没有快照为 null */
export async function avgStrength(q: Queryable, polity: string, today: number, days: number): Promise<number | null> {
  const [r] = await q.query<{ v: number | null }>(`select avg(total) as v from strength_snapshot where polity_key = $1 and day > $2 and day <= $3`, [polity, today - days, today]);
  return r?.v == null ? null : Number(r.v);
}

/** 进行中的 NPC 战争（kind = npc、active） */
export async function activeNpcWars(q: Queryable): Promise<{ id: number; side_a: string; side_b: string; starts_at: number; full_war: boolean; next_punitive_at: number | null; difficulty_min: number | null; difficulty_max: number | null; punitive_sent: number }[]> {
  return (
    await q.query<{ id: number; side_a: string; side_b: string; starts_at: number; full_war: boolean; next_punitive_at: number | null; difficulty_min: number | null; difficulty_max: number | null; punitive_sent: number }>(
      `select id, side_a, side_b, starts_at, full_war, next_punitive_at, difficulty_min, difficulty_max, punitive_sent from war where kind = 'npc' and status = 'active' order by id`,
    )
  ).map((w) => ({
    ...w,
    id: num(w.id),
    starts_at: num(w.starts_at),
    next_punitive_at: numOrNull(w.next_punitive_at),
    difficulty_min: w.difficulty_min == null ? null : Number(w.difficulty_min),
    difficulty_max: w.difficulty_max == null ? null : Number(w.difficulty_max),
    punitive_sent: num(w.punitive_sent),
  }));
}

export async function setNextPunitive(q: Queryable, warId: number, at: number): Promise<void> {
  await q.query(`update war set next_punitive_at = $2 where id = $1`, [warId, at]);
}

/** NPC 势力的舰队（含状态与所在星系） */
export async function npcFleets(q: Queryable, ownerId: number): Promise<{ id: number; name: string; system_id: number; status: string; ships: number; orders: StrategicOrder[] }[]> {
  return (
    await q.query<{ id: number; name: string; system_id: number; status: string; ships: number; orders: StrategicOrder[] }>(
      `select f.id, f.name, f.system_id, f.status, f.orders, coalesce(sum(s.count), 0)::int as ships from fleet f left join squadron s on s.fleet_id = f.id where f.owner_id = $1 group by f.id order by f.id`,
      [ownerId],
    )
  ).map((r) => ({ ...r, id: num(r.id), system_id: num(r.system_id), ships: num(r.ships) }));
}

export async function invasionFronts(q: Queryable, faction: string, now: number): Promise<{ system_id: number; occupation_planet_id: number | null }[]> {
  return q.query(`select distinct f.system_id,f.occupation_planet_id from world_event_front f join world_event e on e.id=f.event_id
    where f.defender_key=$1 and e.starts_at<=$2 and e.completed_at is null
      and f.stage in ('outbreak','invaded','siege','lost','spreading') order by f.system_id,f.occupation_planet_id`, [faction, now]);
}
