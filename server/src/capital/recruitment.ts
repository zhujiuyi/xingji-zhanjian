import { capital, supercapital } from '@xj/shared/capital/travel';
import type { ShipType } from '@xj/shared/config/types';
import { structureIdOfStation } from '@xj/shared/formulas/structure';
import { bail } from '../asset/assetService';
import type { Queryable } from '../db/db';

export async function checkCapitalRecruitment(q: Queryable, factionId: number, stationId: number, ship: ShipType): Promise<void> {
  if (!capital(ship)) return;
  if (supercapital(ship) && ship.faction) bail('NO_PERMISSION', { reason: 'nationalSupercapital' });
  const [row] = await q.query<{ core_structure_id: number | null; super_shipyard_state: string | null }>(
    "select core_structure_id, super_shipyard_state from player_faction where id = $1 and status = 'active'",
    [factionId],
  );
  if (row?.super_shipyard_state !== 'online' || row.core_structure_id == null || row.core_structure_id !== structureIdOfStation(stationId)) {
    bail('NO_PERMISSION', { reason: 'needsSuperShipyard' });
  }
}
