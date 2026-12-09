import type { Queryable } from '../db/db';

/** 协议（和约、招安、结盟、附庸）与招安并入的仓储层（M6 任务 9）。 */

const json = <T>(v: unknown): T => (typeof v === 'string' ? (JSON.parse(v) as T) : (v as T));

export interface TreatyRow {
  id: number;
  war_id: number | null;
  kind: 'peace' | 'amnesty' | 'alliance' | 'vassal';
  proposer: string;
  receiver: string;
  terms: unknown[];
  status: 'proposed' | 'accepted' | 'rejected' | 'expired' | 'executed' | 'cancelled';
  proposed_at: number;
  expires_at: number | null;
  decided_at: number | null;
  executed_at: number | null;
}

const norm = (r: TreatyRow): TreatyRow => ({ ...r, terms: json<unknown[]>(r.terms) ?? [] });

export async function insertTreaty(
  q: Queryable,
  t: { warId: number | null; kind: TreatyRow['kind']; proposer: string; receiver: string; terms: unknown[]; status: TreatyRow['status']; at: number; expiresAt: number | null },
): Promise<TreatyRow> {
  const [r] = await q.query<TreatyRow>(
    `insert into treaty (war_id, kind, proposer, receiver, terms, status, proposed_at, expires_at, decided_at)
     values ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9) returning *`,
    [t.warId, t.kind, t.proposer, t.receiver, JSON.stringify(t.terms), t.status, t.at, t.expiresAt, t.status === 'proposed' ? null : t.at],
  );
  return norm(r);
}

export async function treatyById(q: Queryable, id: number, lock = false): Promise<TreatyRow | null> {
  const [r] = await q.query<TreatyRow>(`select * from treaty where id = $1${lock ? ' for update' : ''}`, [id]);
  return r ? norm(r) : null;
}

export async function setTreatyStatus(q: Queryable, id: number, status: TreatyRow['status'], at: number): Promise<void> {
  await q.query(
    `update treaty set status = $2, decided_at = coalesce(decided_at, $3), executed_at = case when $2 = 'executed' then $3 else executed_at end where id = $1`,
    [id, status, at],
  );
}

/** 某场战争 / 某对之间还在等回应的协议 */
export async function pendingTreaty(q: Queryable, o: { warId?: number; kind: TreatyRow['kind']; parties?: [string, string] }): Promise<TreatyRow | null> {
  if (o.warId != null) {
    const [r] = await q.query<TreatyRow>(`select * from treaty where war_id = $1 and kind = $2 and status = 'proposed' order by id desc limit 1`, [o.warId, o.kind]);
    return r ? norm(r) : null;
  }
  const [x, y] = o.parties!;
  const [r] = await q.query<TreatyRow>(
    `select * from treaty where kind = $1 and status = 'proposed' and ((proposer = $2 and receiver = $3) or (proposer = $3 and receiver = $2)) order by id desc limit 1`,
    [o.kind, x, y],
  );
  return r ? norm(r) : null;
}

/** 涉及某方的协议（进行中 + 最近的） */
export async function treatiesOf(q: Queryable, parties: string[], limit = 50): Promise<TreatyRow[]> {
  if (!parties.length) return [];
  return (
    await q.query<TreatyRow>(
      `select * from treaty where proposer = any($1::text[]) or receiver = any($1::text[]) order by (status = 'proposed') desc, id desc limit $2`,
      [parties, limit],
    )
  ).map(norm);
}

/** 过期的提议 */
export async function expireTreaties(q: Queryable, now: number): Promise<TreatyRow[]> {
  return (
    await q.query<TreatyRow>(`update treaty set status = 'expired', decided_at = $1 where status = 'proposed' and expires_at is not null and expires_at <= $1 returning *`, [now])
  ).map(norm);
}

/** 某方的全部未决提议改为取消（招安并入、瓦解） */
export async function cancelOpenTreatiesOf(q: Queryable, party: string, exceptId: number, at: number): Promise<void> {
  await q.query(`update treaty set status = 'cancelled', decided_at = $3 where status = 'proposed' and id <> $2 and (proposer = $1 or receiver = $1)`, [party, exceptId, at]);
}

// ———————————————— 招安并入（8.5 细则） ————————————————

/**
 * 封地并入：faction_key 为玩家势力的封地改为 NPC 势力（原分封关系保留）；势力直辖（没有封地行或没人持有）的星球
 * 成为主体军团的星球封地。返回持有者有变化的封地（发 fiefChanged 用）。
 */
export async function mergeFiefs(
  q: Queryable,
  pf: string,
  npc: string,
  mainCorpId: number,
  planetIds: number[],
  at: number,
): Promise<{ id: number; kind: string; target_id: number; from: { type: string; id: number } | null }[]> {
  await q.query(`update fief set faction_key = $2, updated_at = $3 where faction_key = $1`, [pf, npc, at]);
  const changed: { id: number; kind: string; target_id: number; from: { type: string; id: number } | null }[] = [];
  for (const pid of planetIds) {
    const [old] = await q.query<{ id: number; holder_type: string | null; holder_id: number | null }>(
      `select id, holder_type, holder_id from fief where kind = 'planet' and target_id = $1 for update`,
      [pid],
    );
    if (old && old.holder_type != null) {
      // 已分封：保留持有者，只改所属势力
      await q.query(`update fief set faction_key = $2, updated_at = $3 where id = $1`, [old.id, npc, at]);
      continue;
    }
    const [r] = await q.query<{ id: number }>(
      `insert into fief (kind, target_id, faction_key, holder_type, holder_id, acquired_at, created_at, updated_at)
       values ('planet', $1, $2, 'corp', $3, $4, $4, $4)
       on conflict (kind, target_id) do update set faction_key = excluded.faction_key, holder_type = 'corp', holder_id = excluded.holder_id,
         acquired_at = excluded.acquired_at, overdue_weeks = 0, updated_at = excluded.updated_at
       returning id`,
      [pid, npc, mainCorpId, at],
    );
    changed.push({ id: Number(r.id), kind: 'planet', target_id: pid, from: null });
  }
  return changed;
}

/** 势力里的军团改效忠 NPC 势力 */
export async function setCorpsFaction(q: Queryable, from: string, to: string): Promise<number[]> {
  return (await q.query<{ id: number }>(`update corp set faction_key = $2 where faction_key = $1 returning id`, [from, to])).map((r) => Number(r.id));
}

/** 成员改效忠 NPC 势力；返回改动的角色 */
export async function setLoyaltyAll(q: Queryable, from: string, to: string, at: number): Promise<number[]> {
  return (
    await q.query<{ id: number }>(`update character set loyalty = $2, loyalty_changed_at = $3, updated_at = $3 where loyalty = $1 returning id`, [from, to, at])
  ).map((r) => Number(r.id));
}

/** 角色在某势力（键）的累计贡献 */
export async function cumulativeOf(q: Queryable, charId: number, faction: string): Promise<number> {
  const [r] = await q.query<{ cumulative: number }>(
    `select cumulative from contribution_account where owner_type = 'character' and owner_id = $1 and faction_key = $2`,
    [charId, faction],
  );
  return Number(r?.cumulative ?? 0);
}
