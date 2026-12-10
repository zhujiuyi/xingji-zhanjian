import type { ConfigPack, FactionKey } from '@xj/shared/config/types';
import { alive, buildSquad, type BSquad } from '@xj/shared/formulas/battle';
import { encodeFleetOwner } from '@xj/shared/military/types';
import type { Queryable } from '../db/db';
import { deleteFleet, deleteSquadron, fleetById, squadronsOf, updateFleet, updateSquadron, type FleetRow } from '../military/fleetRepo';
import { recordNobleFleetLoss } from '../npcArmy/nobleFleet';

interface Reinforcement {
  fleet: FleetRow;
  squadronId: number;
  battle: BSquad;
}

/** 读取在该星系已驻守的机动舰队，并锁定同一轮数值结算用的舰队。 */
export async function loadReinforcements(q: Queryable, pack: ConfigPack, faction: FactionKey, systemId: number, firstBattleId: number): Promise<Reinforcement[]> {
  const owner = encodeFleetOwner({ type: 'npcFaction', faction }).ownerId;
  const candidates = await q.query<{ id: number }>(`select id from fleet where owner_id=$1 and system_id=$2 and status='garrison' and orders->0->>'kind'='garrison' order by id`, [owner, systemId]);
  const fleets = new Map<number, FleetRow>();
  for (const { id } of candidates) {
    const fleet = await fleetById(q, id, true);
    if (fleet?.owner_id === owner && fleet.system_id === systemId && fleet.status === 'garrison' && fleet.orders[0]?.kind === 'garrison') fleets.set(fleet.id, fleet);
  }
  return (await squadronsOf(q, [...fleets.keys()])).flatMap((row, i) => {
    const battle = buildSquad(pack, { id: firstBattleId + i, fleetId: null, ownerId: null, typeKey: row.type_key, count: row.count, pool: row.hp_pool });
    const fleet = fleets.get(row.fleet_id);
    return battle && fleet ? [{ fleet, squadronId: row.id, battle }] : [];
  });
}

/** 残存舰船的血量写回中队，实际被击毁的舰船从机动兵力中扣除。 */
export async function saveReinforcementLosses(q: Queryable, reinforcements: readonly Reinforcement[], at: number): Promise<number[]> {
  const fleets = new Map<number, FleetRow>();
  for (const { fleet, squadronId, battle } of reinforcements) {
    fleets.set(fleet.id, fleet);
    const count = alive(battle);
    await recordNobleFleetLoss(q, fleet, battle.typeKey, battle.startCount - count, at);
    if (!count) {
      await deleteSquadron(q, squadronId);
      continue;
    }
    const hpPool = { shield: 0, armor: 0, hull: 0 };
    for (const hp of battle.ships) {
      hpPool.shield += hp.s;
      hpPool.armor += hp.a;
      hpPool.hull += hp.h;
    }
    await updateSquadron(q, squadronId, { count, hpPool }, at);
  }
  const survivors = new Set((await squadronsOf(q, [...fleets.keys()])).map((row) => row.fleet_id));
  for (const [id, fleet] of fleets) {
    if (survivors.has(id)) continue;
    if (fleet.noble_private_id != null) await updateFleet(q, id, { orders: [] }, at);
    else await deleteFleet(q, id);
  }
  return [...fleets.keys()];
}
