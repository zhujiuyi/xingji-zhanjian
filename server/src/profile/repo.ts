import type { PortraitKey } from '@xj/shared/appearance/types';
import type { FactionKey } from '@xj/shared/config/types';
import { DEFAULT_PROFILE_PRIVACY, type ProfileEvent, type ProfilePrivacy } from '@xj/shared/profile/types';
import type { Queryable } from '../db/db';

export interface ProfileRow {
  id: number;
  name: string;
  origin_faction: FactionKey;
  loyalty: FactionKey | null;
  loyalty_changed_at: number | null;
  background: string;
  portrait: PortraitKey;
  clone_base_station_id: number;
  rank: number;
  corp_id: number | null;
  corp: string | null;
  privacy: Partial<ProfilePrivacy> | null;
  title: string | null;
}

export interface ActivityRow {
  kind: ProfileEvent;
  value: number;
  details: Record<string, unknown>;
  at: number;
}

export const effectivePrivacy = (row: ProfileRow): ProfilePrivacy => ({ ...DEFAULT_PROFILE_PRIVACY, ...row.privacy });

export async function profileRow(q: Queryable, who: number | string): Promise<ProfileRow | undefined> {
  const [row] = await q.query<ProfileRow>(`select c.id,c.name,c.origin_faction,c.loyalty,c.loyalty_changed_at,c.background,c.portrait,
      c.clone_base_station_id,coalesce(r.rank,0) as rank,corp.id as corp_id,corp.name as corp,p.privacy,p.title
    from character c left join corp_member m on m.character_id=c.id left join corp on corp.id=m.corp_id and corp.disbanded_at is null
    left join rank_record r on r.character_id=c.id and r.faction_key=coalesce(c.loyalty,case when c.loyalty_changed_at is null then c.origin_faction end)
    left join profile_preferences p on p.character_id=c.id where c.${typeof who === 'string' ? 'name' : 'id'}=$1`, [who]);
  return row;
}

export async function recordActivity(q: Queryable, id: number, kind: ProfileEvent, source: string, at: number, value = 0, details = {}): Promise<void> {
  await q.query(`insert into profile_activity(character_id,kind,source,value,details,at) values ($1,$2,$3,$4,$5::jsonb,$6)
    on conflict do nothing`, [id, kind, source, value, JSON.stringify(details), at]);
}

export async function activityOf(q: Queryable, id: number, kinds: ProfileEvent[], limit = 100): Promise<ActivityRow[]> {
  return q.query<ActivityRow>(`select kind,value,details,at from profile_activity where character_id=$1 and kind=any($2::text[])
    order by at desc,source desc limit $3`, [id, kinds, limit]);
}

export async function eventsCount(q: Queryable, id: number, kinds: ProfileEvent[]): Promise<Partial<Record<ProfileEvent, number>>> {
  const results = await q.query<{ kind: ProfileEvent; count: number }>(`select kind,count(*)::int as count from profile_activity
    where character_id=$1 and kind=any($2::text[]) group by kind`, [id, kinds]);
  return Object.fromEntries(results.map(({ kind, count }) => [kind, count]));
}

export async function earnedAchievements(q: Queryable, id: number): Promise<Map<string, number>> {
  const rows = await q.query<{ key: string; earned_at: number }>(`select key,earned_at from profile_achievement where character_id=$1`, [id]);
  return new Map(rows.map((row) => [row.key, row.earned_at]));
}
