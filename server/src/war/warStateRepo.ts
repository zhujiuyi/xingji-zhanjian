import type { Queryable } from '../db/db';

/** 战争与战争事件的仓储层（M6 任务 9）。SQL 只在这里和同目录其他 *Repo 里出现。 */

const json = <T>(v: unknown): T => (typeof v === 'string' ? (JSON.parse(v) as T) : (v as T));

/** 军团不占主权；用双方近期有击毁战报的星系显示实际交战地。 */
export async function recentCombatSystems(q: Queryable, warId: number, from: number, now: number): Promise<number[]> {
  const rows = await q.query<{ system_id: number }>(
    `select distinct coalesce(s.system_id, b.system_id) as system_id from war_event e
     left join player_ship_loss s on e.ref_type = 'ship' and s.ship_id = e.ref_id
     left join battle b on e.ref_type = 'battle' and b.id = e.ref_id
     where e.war_id = $1 and e.kind = 'kill' and e.at between $2 and $3
       and (s.system_id is not null or b.system_id is not null) order by system_id`,
    [warId, from, now],
  );
  return rows.map((r) => Number(r.system_id));
}

export interface WarRow {
  id: number;
  kind: 'npc' | 'nation' | 'corp';
  side_a: string;
  side_b: string;
  attacker: string;
  status: 'preparing' | 'active' | 'ended';
  declared_at: number;
  starts_at: number;
  ended_at: number | null;
  end_kind: string | null;
  score_a: number;
  score_b: number;
  weariness: number | null;
  weariness_settled_at: number | null;
  difficulty_min: number | null;
  difficulty_max: number | null;
  punitive_sent: number;
  punitive_repelled: number;
  /** M6 任务 18：下一支讨伐舰队的出发时刻（还没排为 null） */
  next_punitive_at: number | null;
  planets_taken_a: number;
  planets_taken_b: number;
  last_combat_at: number | null;
  full_war: boolean;
  expires_at: number | null;
  fee: number;
  treaty_id: number | null;
  created_at: number;
  updated_at: number;
}

export interface WarEventRow {
  id: number;
  war_id: number;
  kind: string;
  side: 'a' | 'b' | null;
  points: number;
  ref_type: string | null;
  ref_id: number | null;
  data: Record<string, unknown>;
  at: number;
}

export async function insertWar(
  q: Queryable,
  w: Pick<WarRow, 'kind' | 'side_a' | 'side_b' | 'attacker' | 'status' | 'declared_at' | 'starts_at' | 'fee'> &
    Partial<Pick<WarRow, 'weariness' | 'weariness_settled_at' | 'difficulty_min' | 'difficulty_max' | 'expires_at'>>,
  at: number,
): Promise<WarRow> {
  const [r] = await q.query<WarRow>(
    `insert into war (kind, side_a, side_b, attacker, status, declared_at, starts_at, fee, weariness, weariness_settled_at, difficulty_min, difficulty_max,
                      expires_at, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $14) returning *`,
    [
      w.kind,
      w.side_a,
      w.side_b,
      w.attacker,
      w.status,
      w.declared_at,
      w.starts_at,
      w.fee,
      w.weariness ?? null,
      w.weariness_settled_at ?? null,
      w.difficulty_min ?? null,
      w.difficulty_max ?? null,
      w.expires_at ?? null,
      at,
    ],
  );
  return r;
}

export async function warById(q: Queryable, id: number, lock = false): Promise<WarRow | null> {
  const [r] = await q.query<WarRow>(`select * from war where id = $1${lock ? ' for update' : ''}`, [id]);
  return r ?? null;
}

/** 两方之间没结束的战争（side_a < side_b） */
export async function openWarBetween(q: Queryable, a: string, b: string, lock = false): Promise<WarRow | null> {
  const [r] = await q.query<WarRow>(
    `select * from war where side_a = $1 and side_b = $2 and status <> 'ended' order by id desc limit 1${lock ? ' for update' : ''}`,
    [a, b],
  );
  return r ?? null;
}

/** 没结束的全部战争（开服载入缓存、定时扫描） */
export async function openWars(q: Queryable): Promise<WarRow[]> {
  return q.query<WarRow>(`select * from war where status <> 'ended' order by id`);
}

/** 某方参与的战争（includeEnded 时含最近结束的 limit 场） */
export async function warsOfParties(q: Queryable, parties: string[], includeEnded: boolean, limit = 50): Promise<WarRow[]> {
  if (!parties.length) return [];
  return q.query<WarRow>(
    `select * from war where (side_a = any($1::text[]) or side_b = any($1::text[])) ${includeEnded ? '' : `and status <> 'ended'`}
      order by (status = 'ended'), id desc limit $2`,
    [parties, limit],
  );
}

/** 到了开战时刻还在准备期的战争 */
export async function preparingDue(q: Queryable, now: number): Promise<WarRow[]> {
  return q.query<WarRow>(`select * from war where status = 'preparing' and starts_at <= $1 order by id`, [now]);
}

/** 到期的军团宣战 */
export async function corpWarsExpired(q: Queryable, now: number): Promise<WarRow[]> {
  return q.query<WarRow>(`select * from war where kind = 'corp' and status = 'active' and expires_at is not null and expires_at <= $1 order by id`, [now]);
}

const WAR_COLS = [
  'status',
  'starts_at',
  'ended_at',
  'end_kind',
  'score_a',
  'score_b',
  'weariness',
  'weariness_settled_at',
  'difficulty_min',
  'difficulty_max',
  'punitive_sent',
  'punitive_repelled',
  'next_punitive_at',
  'planets_taken_a',
  'planets_taken_b',
  'last_combat_at',
  'full_war',
  'expires_at',
  'fee',
  'treaty_id',
] as const;
export type WarPatch = Partial<Pick<WarRow, (typeof WAR_COLS)[number]>>;

export async function updateWar(q: Queryable, id: number, patch: WarPatch, at: number): Promise<void> {
  const keys = (Object.keys(patch) as (keyof WarPatch)[]).filter((k) => (WAR_COLS as readonly string[]).includes(k));
  if (!keys.length) return;
  const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(', ');
  await q.query(`update war set ${sets}, updated_at = $${keys.length + 2} where id = $1`, [id, ...keys.map((k) => patch[k]), at]);
}

export async function insertWarEvent(
  q: Queryable,
  e: { warId: number; kind: string; side: 'a' | 'b' | null; points: number; refType?: string | null; refId?: number | null; data?: Record<string, unknown>; at: number },
): Promise<number> {
  const [r] = await q.query<{ id: number }>(
    `insert into war_event (war_id, kind, side, points, ref_type, ref_id, data, at) values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8) returning id`,
    [e.warId, e.kind, e.side, e.points, e.refType ?? null, e.refId ?? null, JSON.stringify(e.data ?? {}), e.at],
  );
  return r.id;
}

/** 同一场战争里这个来源（星球易主时刻、战斗、舰船）是否已经计过分（监听幂等） */
export async function warEventExists(q: Queryable, warId: number, kind: string, refType: string, refId: number, at?: number): Promise<boolean> {
  const rows = await q.query<{ id: number }>(
    `select id from war_event where war_id = $1 and kind = $2 and ref_type = $3 and ref_id = $4${at != null ? ' and at = $5' : ''} limit 1`,
    at != null ? [warId, kind, refType, refId, at] : [warId, kind, refType, refId],
  );
  return rows.length > 0;
}

export async function warEvents(q: Queryable, warId: number, page: number, size: number): Promise<WarEventRow[]> {
  const rows = await q.query<WarEventRow>(`select * from war_event where war_id = $1 order by id desc limit $2 offset $3`, [warId, size, page * size]);
  return rows.map((r) => ({ ...r, data: json<Record<string, unknown>>(r.data) ?? {} }));
}

export async function battleWarScores(q: Queryable, battleId: number): Promise<{ warId: number; side: 'a' | 'b'; points: number }[]> {
  const scores = await q.query<{ war_id: number; side: 'a' | 'b'; points: number }>(
    "select war_id, side, points from war_event where kind='kill' and ref_type='battle' and ref_id=$1 and side is not null order by id",
    [battleId],
  );
  return scores.map((row) => ({ warId: Number(row.war_id), side: row.side, points: Number(row.points) }));
}

/** NPC 势力的国力（npc_faction_state.power；战略 AI 维护，没有行为 0） */
export async function npcPower(q: Queryable, faction: string): Promise<number> {
  const [r] = await q.query<{ power: number }>(`select power from npc_faction_state where faction_key = $1`, [faction]);
  return Number(r?.power ?? 0);
}

/** 实力评分近 windowDays 天的平均（strength_snapshot.total；没有快照为 0） */
export async function strengthAverage(q: Queryable, polity: string, fromDay: number): Promise<number> {
  const [r] = await q.query<{ avg: number | null }>(`select avg(total) as avg from strength_snapshot where polity_key = $1 and day >= $2`, [polity, fromDay]);
  return Number(r?.avg ?? 0);
}
