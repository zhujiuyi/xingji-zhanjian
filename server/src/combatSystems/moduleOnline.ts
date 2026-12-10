import { emptySlots, SLOT_KINDS, validateFitting, withFittedRange, type SlotRef } from '@xj/shared/formulas/fitting';
import { mountedReplicaEquipment } from '@xj/shared/formulas/fusion';
import { MsgType } from '@xj/shared/protocol/messages';
import { fittingOf, shipById } from '../db/repos/shipRepo';
import type { GameServer } from '../game';
import { deactivate, refreshFitted } from '../space/modules';
import type { InstalledModule, ShipEntity } from '../space/entity';
import type { StarSystem } from '../space/starSystem';
import { saveShipState } from '../universe/shipPersistence';

function applyOnline(sys: StarSystem, ship: ShipEntity, mount: InstalledModule, online: boolean): void {
  if (mount.online === online) return;
  mount.online = online;
  const module = ship.modules.find((entry) => entry.mount === mount);
  if (!online && module) {
    if (module.active) deactivate(sys, ship.id, module.slot);
    module.active = false;
    module.stopping = false;
    module.overloaded = false;
    module.overloadRequested = false;
    module.pendingRemoteRepair = undefined;
    module.targetId = null;
  }
  ship.modulesFitted = (ship.installedModules ?? []).filter((item) => item.online).map((item) =>
    mountedReplicaEquipment(sys.pack.fusion, ship.shipType.key, sys.pack.modules[item.key]));
  refreshFitted(ship);
  for (const entry of ship.modules) {
    const type = sys.pack.modules[entry.type.key];
    if (type) entry.type = withFittedRange(mountedReplicaEquipment(sys.pack.fusion, ship.shipType.key, type), ship.fitted.weaponRangeMult);
  }
  const attrs = ship.fitted.attrs;
  const nextMax = { shield: attrs.shieldHp, armor: attrs.armorHp, structure: attrs.structureHp };
  for (const layer of ['shield', 'armor', 'structure'] as const) {
    const missing = ship.hpMax[layer] - ship.hp[layer];
    ship.hp[layer] = Math.max(layer === 'structure' ? 1 : 0, nextMax[layer] - missing);
  }
  ship.hpMax = nextMax;
  ship.energy = Math.min(attrs.energyMax, ship.energy);
}

export function registerModuleOnline(game: GameServer): void {
  game.registerHandler(MsgType.ModuleOnline, async (session, payload) => {
    const place = session.dockedStationId == null && session.shipId != null ? game.universe.locate(session.shipId) : null;
    if (!place || place.ship.owner !== session.characterId) return { err: { code: 'MUST_BE_IN_SPACE' } };
    const slot = payload.slot as SlotRef | undefined;
    const online = payload.online;
    if (!slot || !SLOT_KINDS.includes(slot.kind) || slot.kind === 'rig' || !Number.isSafeInteger(slot.index)
      || typeof online !== 'boolean' || place.ship.warp || place.ship.transit) return { err: { code: 'INVALID_INPUT' } };
    const mount = place.ship.installedModules?.find((item) => item.slotType === slot.kind && item.index === slot.index);
    if (!mount) return { err: { code: 'INVALID_INPUT', params: { field: 'slot' } } };
    if (online && mount.heatDamage >= 100) return { err: { code: 'INVALID_INPUT', params: { reason: 'moduleBurned' } } };
    const err = await game.db.tx(async (q) => {
      const ship = await shipById(q, place.ship.id, true);
      if (!ship || ship.station_id != null || ship.pilot_character_id !== session.characterId || ship.system_id !== place.sys.layout.systemId) {
        return { code: 'MUST_BE_IN_SPACE' } as const;
      }
      const fitted = await fittingOf(q, ship.id);
      if (!fitted.some((item) => item.item_id === mount.itemId)) return { code: 'INVALID_INPUT' } as const;
      const slots = emptySlots(place.ship.shipType);
      const disabled = new Set<string>();
      for (const item of fitted) {
        slots[item.slot_type][item.slot_index] = item.type_key;
        if (!(item.item_id === mount.itemId ? online : item.online)) disabled.add(`${item.slot_type}:${item.slot_index}`);
      }
      const check = validateFitting(place.ship.shipType, slots, game.pack, { bonusLevel: place.ship.skillLevel, mods: place.ship.skillMods },
        (current) => !disabled.has(`${current.kind}:${current.index}`));
      // An online toggle does not change the number of physical mounts on a legacy fitting.
      const error = check.errors.find(e => e.reason !== 'turretHardpoint' && e.reason !== 'missileHardpoint');
      if (error) return { code: error.code, params: { reason: error.reason } };
      await q.query('update ship_fitting set online=$3 where ship_id=$1 and item_id=$2', [ship.id, mount.itemId, online]);
      return null;
    });
    if (err) return { err };
    const live = game.universe.locate(place.ship.id);
    if (live?.ship.installedModules?.includes(mount)) {
      applyOnline(live.sys, live.ship, mount, online);
      await saveShipState(game.db, live.sys.layout.systemId, live.ship);
    } else mount.online = online;
    game.push(session.characterId, ['fittings']);
    return { err: null };
  });
}
