import { shipById } from '../db/repos/shipRepo';
import type { Queryable } from '../db/db';
import type { ItemRow } from '../db/rows';
import type { GameServer } from '../game';
import type { ModuleRuntime, ShipEntity } from '../space/entity';
import type { StarSystem } from '../space/starSystem';

export interface CapBoosterCycle {
  ship: ShipEntity;
  module: ModuleRuntime;
  energy: number;
}

export async function spendShipSupply(
  game: GameServer, sys: StarSystem, ship: ShipEntity, typeKey: string, activity: string, apply?: (q: Queryable) => Promise<void>,
): Promise<boolean> {
  const characterId = ship.owner;
  if (characterId == null || ship.destroyed || sys.ship(ship.id) !== ship) return false;
  const consumed = await game.db.tx(async (q) => {
    const row = await shipById(q, ship.id, true);
    if (!row || row.pilot_character_id !== characterId || row.station_id != null || row.system_id !== sys.layout.systemId) return false;
    const [stack] = await q.query<ItemRow>(
      `select * from item where owner_type='character' and owner_id=$1 and location_type='cargo' and location_id=$2
       and type_key=$3 order by id limit 1 for update`, [characterId, ship.id, typeKey],
    );
    if (!stack) return false;
    await game.assets.takeFrom(q, stack, 1, 'DESTROY', null, { type: activity, id: ship.id });
    if (apply) await apply(q);
    return true;
  });
  if (consumed) {
    ship.holdUsed.cargo = Math.max(0, ship.holdUsed.cargo - game.assets.unitVolume(typeKey));
    game.push(characterId, ['inventory']);
  }
  return consumed;
}

/** 电池入流水后才补能。货舱为空时结束循环并提示舰主。 */
export async function settleCapBoosters(game: GameServer, sys: StarSystem, cycles: readonly CapBoosterCycle[]): Promise<void> {
  for (const { ship, module, energy } of cycles) {
    const characterId = ship.owner;
    if (characterId == null || ship.destroyed || sys.ship(ship.id) !== ship) continue;
    const consumed = await spendShipSupply(game, sys, ship, 'energy_cell', 'capBooster');
    if (consumed) {
      ship.energy = Math.min(ship.fitted.attrs.energyMax, ship.energy + energy);
    } else {
      module.active = false;
      module.stopping = false;
      game.notify(characterId, 'normal', '货舱没有能量电池，能量注入器已停止');
    }
  }
}
