import { MsgType } from '@xj/shared/protocol/messages';
import type { Db } from '../db/db';
import type { GameServer } from '../game';
import { setOverload } from '../space/heat';
import { moduleAt } from '../space/modules';
import type { StarSystem } from '../space/starSystem';
import { spendShipSupply } from './consumables';

const PASTE = 'repair_paste';
const REPAIR_SECONDS = 30;

export function registerModuleMaintenance(game: GameServer): void {
  game.registerHandler(MsgType.ModuleOverload, async (session, payload) => {
    const place = session.dockedStationId == null && session.shipId != null ? game.universe.locate(session.shipId) : null;
    if (!place || place.ship.owner !== session.characterId) return { err: { code: 'MUST_BE_IN_SPACE' } };
    const { slot, enabled } = payload;
    const module = typeof slot === 'number' && Number.isSafeInteger(slot) ? moduleAt(place.ship, slot) : undefined;
    if (!module || typeof enabled !== 'boolean' || place.ship.warp || place.ship.transit) return { err: { code: 'INVALID_INPUT' } };
    return { err: setOverload(place.ship, module, enabled) };
  });
  game.registerHandler(MsgType.ModuleHeatRepair, async (session, payload) => {
    const place = session.dockedStationId == null && session.shipId != null ? game.universe.locate(session.shipId) : null;
    if (!place || place.ship.owner !== session.characterId) return { err: { code: 'MUST_BE_IN_SPACE' } };
    const { ship, sys } = place;
    const slot = payload.slot;
    const module = typeof slot === 'number' && Number.isSafeInteger(slot) ? moduleAt(ship, slot) : undefined;
    if (!module?.mount || (module.heatDamage ?? 0) <= 0 || ship.warp || ship.transit) return { err: { code: 'INVALID_INPUT' } };
    if (module.active || module.heatRepairAt != null) return { err: { code: 'ON_COOLDOWN', params: { reason: 'moduleRepairing' } } };
    const [stock] = await game.db.query<{ present: boolean }>(
      `select exists (select 1 from item where owner_type='character' and owner_id=$1 and location_type='cargo'
       and location_id=$2 and type_key=$3) as present`, [session.characterId, ship.id, PASTE],
    );
    if (!stock?.present) return { err: { code: 'INVALID_INPUT', params: { reason: 'noRepairPaste' } } };
    if (module.active || module.heatRepairAt != null || ship.warp || ship.transit || sys.ship(ship.id) !== ship) {
      return { err: { code: 'ON_COOLDOWN', params: { reason: 'moduleRepairing' } } };
    }
    module.overloadRequested = false;
    module.heatRepairAt = sys.time + REPAIR_SECONDS;
    return { err: null };
  });
}

/** 热损只属于当前装上的这件物品，按装配记录保存。换星系时沿用装配缓存的同一对象。 */
export async function saveModuleHeatDamage(db: Db, sys: StarSystem): Promise<void> {
  const dirty = sys.ships().filter((ship) => ship.isPlayerShip).flatMap((ship) => ship.modules.flatMap(({ mount }) =>
    mount && (mount.heatDamageDirty || mount.superCooldownDirty)
      ? [{ shipId: ship.id, mount, damage: mount.heatDamage, cooldown: mount.superReadyWallAt }] : []));
  if (!dirty.length) return;
  await db.tx(async (q) => {
    for (const { shipId, mount, damage, cooldown } of dirty) {
      await q.query('update ship_fitting set heat_damage=$3, super_ready_wall_at=$4 where ship_id=$1 and item_id=$2', [shipId, mount.itemId, damage, cooldown]);
    }
  });
  for (const { mount, damage, cooldown } of dirty) {
    if (mount.heatDamage === damage) mount.heatDamageDirty = false;
    if (mount.superReadyWallAt === cooldown) mount.superCooldownDirty = false;
  }
}

export async function completeHeatRepairs(game: GameServer, sys: StarSystem): Promise<void> {
  for (const ship of sys.ships()) {
    if (!ship.isPlayerShip || ship.owner == null || ship.warp || ship.transit) continue;
    for (const module of ship.modules) {
      if (module.heatRepairAt == null || module.heatRepairAt > sys.time || !module.mount) continue;
      const mount = module.mount;
      const consumed = await spendShipSupply(game, sys, ship, PASTE, 'moduleHeatRepair', async (q) => {
        await q.query('update ship_fitting set heat_damage=0 where ship_id=$1 and item_id=$2', [ship.id, mount.itemId]);
      });
      module.heatRepairAt = undefined;
      if (consumed) {
        module.heatDamage = mount.heatDamage = 0;
        mount.heatDamageDirty = false;
      } else game.notify(ship.owner, 'normal', '货舱没有维修膏，模块修复已停止');
    }
  }
}
