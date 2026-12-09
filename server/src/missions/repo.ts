import type { Queryable } from '../db/db';

const json = <T>(v: unknown): T => (typeof v === 'string' ? (JSON.parse(v) as T) : (v as T));

export interface AgentRow {
  id: number;
  station_id: number;
  faction_key: string;
  dept: string;
  tier: number;
  name: string;
  intro: string;
  story_key: string | null;
  created_at: number;
}

export interface AgentPlayerRow {
  agent_id: number;
  character_id: number;
  cooldown_until: number | null;
  free_decline_at: number | null;
}

export interface TaskRow {
  id: number;
  character_id: number;
  template: string;
  tier: number;
  source: string;
  agent_id: number | null;
  faction_key: string;
  dept: string | null;
  status: string;
  params: Record<string, unknown>;
  step: number;
  progress: Record<string, unknown>;
  location: Record<string, unknown> | null;
  deposit: number;
  rewards: Record<string, unknown>;
  first_time: boolean;
  tracked: boolean;
  story_key: string | null;
  story_index: number | null;
  accepted_at: number | null;
  expires_at: number | null;
  ended_at: number | null;
  reward_paid_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface FirstFlagRow {
  character_id: number;
  template: string;
  guide_state: string;
  guide_step: number;
  first_completed_at: number | null;
}

export interface PeriodicRow {
  character_id: number;
  /** tutorial：教程链进度（data.step 当前步，1 起；data.done 毕业） */
  kind: 'daily' | 'weekly' | 'tutorial';
  period_start: number;
  data: Record<string, unknown>;
  count: number;
  claimed_at: number | null;
}

const normTask = (r: TaskRow): TaskRow => ({
  ...r,
  params: json(r.params) ?? {},
  progress: json(r.progress) ?? {},
  location: json(r.location),
  rewards: json(r.rewards) ?? {},
});

/** 克隆空间站（在调用方事务里查，避免 PGlite 单连接卡死） */
export async function cloneStationOf(q: Queryable, charId: number): Promise<number> {
  const [r] = await q.query<{ s: number }>(`select clone_base_station_id as s from character where id = $1`, [charId]);
  return Number(r.s);
}

// —— 代理人 ——

export async function agentsAt(q: Queryable, stationId: number): Promise<AgentRow[]> {
  return q.query<AgentRow>(`select * from agent where station_id = $1 order by id`, [stationId]);
}

export async function agentById(q: Queryable, id: number): Promise<AgentRow | null> {
  const [r] = await q.query<AgentRow>(`select * from agent where id = $1`, [id]);
  return r ?? null;
}

export async function insertAgent(q: Queryable, a: Omit<AgentRow, 'id'>): Promise<AgentRow> {
  const [r] = await q.query<AgentRow>(
    `insert into agent (station_id, faction_key, dept, tier, name, intro, story_key, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8) returning *`,
    [a.station_id, a.faction_key, a.dept, a.tier, a.name, a.intro, a.story_key, a.created_at],
  );
  return r;
}

export async function agentPlayer(q: Queryable, agentId: number, charId: number): Promise<AgentPlayerRow | null> {
  const [r] = await q.query<AgentPlayerRow>(`select * from agent_player where agent_id = $1 and character_id = $2`, [agentId, charId]);
  return r ?? null;
}

export async function upsertAgentPlayer(q: Queryable, r: AgentPlayerRow): Promise<void> {
  await q.query(
    `insert into agent_player (agent_id, character_id, cooldown_until, free_decline_at) values ($1, $2, $3, $4)
     on conflict (agent_id, character_id) do update set cooldown_until = excluded.cooldown_until, free_decline_at = excluded.free_decline_at`,
    [r.agent_id, r.character_id, r.cooldown_until, r.free_decline_at],
  );
}

// —— 任务实例 ——

export async function insertTask(q: Queryable, t: Omit<TaskRow, 'id' | 'updated_at'>): Promise<TaskRow> {
  const [r] = await q.query<TaskRow>(
    `insert into task_instance (character_id, template, tier, source, agent_id, faction_key, dept, status, params, step, progress, location,
       deposit, rewards, first_time, tracked, story_key, story_index, accepted_at, expires_at, ended_at, reward_paid_at, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11::jsonb, $12::jsonb, $13, $14::jsonb, $15, $16, $17, $18, $19, $20, $21, $22, $23, $23)
     returning *`,
    [
      t.character_id,
      t.template,
      t.tier,
      t.source,
      t.agent_id,
      t.faction_key,
      t.dept,
      t.status,
      JSON.stringify(t.params),
      t.step,
      JSON.stringify(t.progress),
      t.location == null ? null : JSON.stringify(t.location),
      t.deposit,
      JSON.stringify(t.rewards),
      t.first_time,
      t.tracked,
      t.story_key,
      t.story_index,
      t.accepted_at,
      t.expires_at,
      t.ended_at,
      t.reward_paid_at,
      t.created_at,
    ],
  );
  return normTask(r);
}

export async function taskById(q: Queryable, id: number, lock = false): Promise<TaskRow | null> {
  const [r] = await q.query<TaskRow>(`select * from task_instance where id = $1${lock ? ' for update' : ''}`, [id]);
  return r ? normTask(r) : null;
}

export async function tasksOf(q: Queryable, charId: number, statuses: string[]): Promise<TaskRow[]> {
  return (await q.query<TaskRow>(`select * from task_instance where character_id = $1 and status = any($2) order by id`, [charId, statuses])).map(normTask);
}

/** 某代理人给某角色的、还在 offered 或 active 的任务 */
export async function openTaskOfAgent(q: Queryable, charId: number, agentId: number): Promise<TaskRow | null> {
  const [r] = await q.query<TaskRow>(`select * from task_instance where character_id = $1 and agent_id = $2 and status in ('offered', 'active') order by id desc limit 1`, [
    charId,
    agentId,
  ]);
  return r ? normTask(r) : null;
}

/** 代理人与采购合同共用角色的任务名额，新增名额前先锁角色。 */
export async function lockAgentTaskSlots(q: Queryable, charId: number): Promise<void> {
  await q.query(`select id from character where id = $1 for no key update`, [charId]);
}

export async function countActiveAgentTasks(q: Queryable, charId: number, now: number, exceptProcurementEntryId?: number): Promise<number> {
  const [r] = await q.query<{ n: number }>(`
    select (
      (select count(*) from task_instance where character_id = $1 and status = 'active' and source = 'agent') +
      (select count(*) from task_board_participant p
       join task_board_entry e on e.id = p.entry_id join procurement_contract c on c.id = e.procurement_id
       where p.character_id = $1 and c.status = 'open' and c.expires_at > $2
         and ($3::bigint is null or e.id <> $3))
    )::int as n`, [charId, now, exceptProcurementEntryId ?? null]);
  return Number(r.n);
}

/** 全部进行中的任务（任务巡视用） */
export async function allActiveTasks(q: Queryable): Promise<TaskRow[]> {
  return (await q.query<TaskRow>(`select * from task_instance where status = 'active' order by id`)).map(normTask);
}

/** 已到时限的进行中任务 */
export async function tasksExpired(q: Queryable, at: number, limit = 500): Promise<TaskRow[]> {
  return (await q.query<TaskRow>(`select * from task_instance where status = 'active' and expires_at is not null and expires_at <= $1 order by expires_at limit $2`, [at, limit])).map(
    normTask,
  );
}

const TASK_COLS = ['status', 'step', 'progress', 'location', 'tracked', 'accepted_at', 'expires_at', 'ended_at', 'reward_paid_at', 'params', 'rewards', 'deposit', 'first_time'] as const;
export type TaskPatch = Partial<Pick<TaskRow, (typeof TASK_COLS)[number]>>;

export async function updateTask(q: Queryable, id: number, patch: TaskPatch, at: number): Promise<void> {
  const sets: string[] = [];
  const vals: unknown[] = [id];
  for (const col of TASK_COLS) {
    if (!(col in patch)) continue;
    const v = patch[col];
    const isJson = col === 'progress' || col === 'location' || col === 'params' || col === 'rewards';
    vals.push(isJson ? (v == null ? null : JSON.stringify(v)) : v);
    sets.push(`${col} = $${vals.length}${isJson ? '::jsonb' : ''}`);
  }
  if (!sets.length) return;
  vals.push(at);
  await q.query(`update task_instance set ${sets.join(', ')}, updated_at = $${vals.length} where id = $1`, vals);
}

// —— 第一次做某种模板 ——

export async function firstFlag(q: Queryable, charId: number, template: string): Promise<FirstFlagRow | null> {
  const [r] = await q.query<FirstFlagRow>(`select * from first_task_flag where character_id = $1 and template = $2`, [charId, template]);
  return r ?? null;
}

export async function firstFlagsOf(q: Queryable, charId: number): Promise<FirstFlagRow[]> {
  return q.query<FirstFlagRow>(`select * from first_task_flag where character_id = $1`, [charId]);
}

export async function upsertFirstFlag(q: Queryable, r: FirstFlagRow, at: number): Promise<void> {
  await q.query(
    `insert into first_task_flag (character_id, template, guide_state, guide_step, first_completed_at, created_at, updated_at) values ($1, $2, $3, $4, $5, $6, $6)
     on conflict (character_id, template) do update set guide_state = excluded.guide_state, guide_step = excluded.guide_step,
       first_completed_at = coalesce(first_task_flag.first_completed_at, excluded.first_completed_at), updated_at = excluded.updated_at`,
    [r.character_id, r.template, r.guide_state, r.guide_step, r.first_completed_at, at],
  );
}

// —— 每日委托 / 每周军令 ——

export async function periodic(q: Queryable, charId: number, kind: PeriodicRow['kind'], lock = false): Promise<PeriodicRow | null> {
  const [r] = await q.query<PeriodicRow>(`select * from task_periodic where character_id = $1 and kind = $2${lock ? ' for update' : ''}`, [charId, kind]);
  return r ? { ...r, data: json(r.data) ?? {} } : null;
}

export async function savePeriodic(q: Queryable, r: PeriodicRow, at: number): Promise<void> {
  await q.query(
    `insert into task_periodic (character_id, kind, period_start, data, count, claimed_at, updated_at) values ($1, $2, $3, $4::jsonb, $5, $6, $7)
     on conflict (character_id, kind) do update set period_start = excluded.period_start, data = excluded.data, count = excluded.count,
       claimed_at = excluded.claimed_at, updated_at = excluded.updated_at`,
    [r.character_id, r.kind, r.period_start, JSON.stringify(r.data), r.count, r.claimed_at, at],
  );
}
