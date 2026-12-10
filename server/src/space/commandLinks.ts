import { commandEffect, strongestLinks } from '@xj/shared/formulas/commandLinks';
import { dist } from '@xj/shared/math/vec3';
import type { ShipEntity } from './entity';
import { refreshFitted } from './modules';
import type { StarSystem } from './starSystem';

function sameForce(sys: StarSystem, a: ShipEntity, b: ShipEntity): boolean {
  if (a === b) return true;
  if (a.isPlayerShip && b.isPlayerShip && a.owner != null && b.owner != null) {
    const group = sys.playerGroupOf(a.owner);
    return group != null && group === sys.playerGroupOf(b.owner);
  }
  if (a.isPlayerShip || b.isPlayerShip) return false;
  if (a.wreckFleetId != null || b.wreckFleetId != null) return a.wreckFleetId != null && a.wreckFleetId === b.wreckFleetId;
  return a.squadronId != null && a.squadronId === b.squadronId;
}

/** 同舰队同交战区（500 km）；成员离开、断能或来源被毁后，下步重新选择最强来源。 */
export function updateCommandLinks(sys: StarSystem): void {
  const ships = sys.ships();
  const sources = ships.flatMap((ship) =>
    ship.warp || ship.destroyed
      ? []
      : ship.modules
          .filter((m) => m.type.family === 'commandLink' && m.active && m.nextCycleAt > sys.time)
          .map((m) => ({ ship, module: m.type, multiplier: commandEffect(ship.shipType, ship.skillLevel, ship.skillMods) })),
  );
  for (const ship of ships) {
    if (!sources.length && !ship.groupLinkMods?.length) continue;
    const mods = ship.warp
      ? []
      : strongestLinks(sources.filter((s) => sameForce(sys, s.ship, ship) && dist(s.ship.pos, ship.pos) <= 500_000));
    const previous = ship.groupLinkMods ?? [];
    if (previous.length === mods.length && mods.every((m, i) => m.attr === previous[i].attr && m.value === previous[i].value)) continue;
    const was = ship.fitted.attrs;
    ship.groupLinkMods = mods;
    refreshFitted(ship);
    for (const layer of ['shield', 'armor'] as const) {
      const attr = layer === 'shield' ? 'shieldHp' : 'armorHp';
      const factor = ship.fitted.attrs[attr] / Math.max(1, was[attr]);
      ship.hpMax[layer] *= factor;
      ship.hp[layer] = Math.min(ship.hpMax[layer], ship.hp[layer] * factor);
    }
  }
}
