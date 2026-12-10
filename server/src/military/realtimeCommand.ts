import type { FleetCommandMods } from '@xj/shared/formulas/military';
import { NpcAi, type Squadron } from '../ai/npcAi';
import type { GameServer } from '../game';
import type { PlayerSession } from '../net/session';
import type { ShipEntity } from '../space/entity';
import { refreshFitted } from '../space/modules';
import type { StarSystem } from '../space/starSystem';
import type { CommanderService } from './commanderService';
import type { FleetRow } from './fleetRepo';
import { activeStationCommand, canCommandStationSquad } from './stationCommand';

interface CommanderState {
  fleet: FleetRow;
  playerId: number | null;
  until: number;
  modifiers: FleetCommandMods;
}

export class RealtimeCommand {
  private readonly leaders = new Map<number, { characterId: number; system: StarSystem; station: PlayerSession['stationCommand'] }>();
  private readonly modifiers = new Map<number, CommanderState>();

  constructor(private readonly game: GameServer, private readonly commanders: CommanderService) {}

  commanded(characterId: number, squad: Squadron): void {
    const fleet = squad.fleet;
    const session = this.game.sessions.get(characterId);
    if (!fleet || !session?.helloDone) return;
    const station = activeStationCommand(this.game, session);
    if (station) {
      const system = this.game.universe.systems.get(session.systemId);
      if (system?.ai.squadrons.get(squad.id) === squad && canCommandStationSquad(system, characterId, squad)) {
        this.leaders.set(fleet.id, { characterId, system, station });
      }
      return;
    }
    if (session.dockedStationId != null || session.shipId == null) return;
    const place = this.game.universe.locate(session.shipId);
    if (place?.ship.owner === characterId && place.sys.ai.squadrons.get(squad.id) === squad && NpcAi.canCommand(characterId, squad.owner, fleet)) {
      this.leaders.set(fleet.id, { characterId, system: place.sys, station: null });
    }
  }

  private presentLeader(system: StarSystem, fleet: FleetRow): number | null {
    const leader = this.leaders.get(fleet.id);
    if (!leader || leader.system !== system) return null;
    const session = this.game.sessions.get(leader.characterId);
    if (session?.helloDone && session.systemId === system.layout.systemId && NpcAi.canCommand(leader.characterId, fleet.owner_id, fleet)) {
      if (leader.station && activeStationCommand(this.game, session) === leader.station) return leader.characterId;
      if (!leader.station && session.dockedStationId == null && session.shipId != null && system.ship(session.shipId)?.owner === leader.characterId) return leader.characterId;
    }
    this.leaders.delete(fleet.id);
    return null;
  }

  async beforeStep(): Promise<void> {
    const seen = new Set<number>();
    const now = this.game.now();
    for (const system of this.game.universe.systems.values()) {
      for (const squad of system.ai.squadrons.values()) {
        const fleet = squad.fleet;
        if (!fleet) continue;
        seen.add(fleet.id);
        const playerId = this.presentLeader(system, fleet);
        let cached = this.modifiers.get(fleet.id);
        const was = cached?.modifiers;
        if (!cached || cached.fleet !== fleet || cached.playerId !== playerId || playerId != null && cached.until <= now) {
          const next = await this.commanders.modsOf(this.game.db, fleet, { playerLed: playerId != null, playerId: playerId ?? undefined, present: playerId != null });
          const equal = was && Object.entries(next).every(([key, value]) => was[key as keyof FleetCommandMods] === value);
          cached = { fleet, playerId, until: now + 10_000, modifiers: equal ? was : next };
          this.modifiers.set(fleet.id, cached);
        }
        for (const id of squad.shipIds) {
          const ship = system.ship(id);
          if (ship && ship.fleetCommand !== cached.modifiers) this.apply(ship, cached.modifiers);
        }
      }
    }
    for (const id of this.modifiers.keys()) if (!seen.has(id)) this.modifiers.delete(id);
    for (const id of this.leaders.keys()) if (!seen.has(id)) this.leaders.delete(id);
  }

  private apply(ship: ShipEntity, modifiers: FleetCommandMods): void {
    const previous = ship.hpMax;
    ship.fleetCommand = modifiers;
    refreshFitted(ship);
    const attrs = ship.fitted.attrs;
    const max = { shield: attrs.shieldHp, armor: attrs.armorHp, structure: attrs.structureHp };
    for (const layer of ['shield', 'armor', 'structure'] as const) {
      ship.hp[layer] = Math.min(max[layer], ship.hp[layer] * max[layer] / Math.max(1, previous[layer]));
    }
    ship.hpMax = max;
  }
}
