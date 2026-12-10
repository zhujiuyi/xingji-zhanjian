import type { StrategicFleetView } from '@xj/shared/military/types';
import type { Queryable } from '../db/db';

export async function loadLastSeen(q: Queryable, charId: number): Promise<StrategicFleetView[]> {
  const rows = await q.query<{ view: StrategicFleetView | string }>('select view from strategic_last_seen where character_id=$1', [charId]);
  return rows.map(({ view }) => typeof view === 'string' ? JSON.parse(view) as StrategicFleetView : view);
}

export async function saveLastSeen(q: Queryable, charId: number, records: StrategicFleetView[]): Promise<void> {
  if (!records.length) return;
  await q.query(
    `insert into strategic_last_seen (character_id, fleet_id, last_seen_at, view)
     select $1, fleet.id, intel."lastSeenAt", intel.view
     from jsonb_to_recordset($2::jsonb) as intel("fleetId" bigint, "lastSeenAt" bigint, view jsonb)
     join fleet on fleet.id=intel."fleetId"
     on conflict (character_id,fleet_id) do update set last_seen_at=excluded.last_seen_at, view=excluded.view
     where excluded.last_seen_at >= strategic_last_seen.last_seen_at`,
    [charId, JSON.stringify(records.map((view) => ({ fleetId: view.fleetId, lastSeenAt: view.lastSeenAt, view })))],
  );
}
