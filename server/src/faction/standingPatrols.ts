import { FACTION_NAME, type FactionKey } from '@xj/shared/config/types';
import { isNpcFactionKey } from '@xj/shared/nation/types';
import { add } from '@xj/shared/math/vec3';
import type { GameServer } from '../game';
import { canSeeEntity } from '../space/entity';
import type { StarSystem } from '../space/starSystem';
import { controlOf } from '../territory/control';
import { factionOf } from './index';

interface Patrol { faction: FactionKey; groupIds: number[]; nextArrival: number }

/** 势力领土内遇到声望敌对的座舰时，派一支现有编制的巡逻中队。 */
export class StandingPatrols {
  private readonly patrols = new WeakMap<StarSystem, Patrol>();

  constructor(private readonly game: GameServer) {}

  refresh(now: number): void {
    const standing = factionOf(this.game).service;
    const control = controlOf(this.game);
    for (const sys of this.game.universe.systems.values()) {
      if (sys.rift || sys.raid || control.isLocked(sys.layout.systemId)) continue;
      const faction = control.systemController(sys.layout.systemId);
      const patrol = this.patrols.get(sys);
      const target = isNpcFactionKey(faction) ? sys.ships().find((ship) => ship.isPlayerShip && ship.owner != null && !ship.warp && !ship.transit
        && !ship.destroyed && canSeeEntity(ship, null) && standing.isHostileStanding(ship.owner, faction)) : undefined;
      if (!target || !isNpcFactionKey(faction)) {
        if (patrol?.groupIds.length) this.recall(sys, patrol);
        continue;
      }
      if (patrol && patrol.faction !== faction) this.recall(sys, patrol);
      const active = patrol?.faction === faction ? patrol.groupIds.flatMap((id) => {
        const group = sys.ai.squadrons.get(id);
        return group && group.shipIds.some((shipId) => sys.ship(shipId)) ? [group] : [];
      }) : [];
      if (active.length) {
        for (const group of active) group.order = { kind: 'attack', targetId: target.id };
        continue;
      }
      if (patrol && patrol.nextArrival > now) continue;
      const groupIds: number[] = [];
      const config = this.game.pack.npcArmy;
      const formation = config.outpost.garrison;
      const pos = add(target.pos, { x: 30_000, y: 1_000, z: 0 });
      for (const unit of config.formations[faction][formation]) {
        const fitting = Object.values(sys.pack.fittings).find((fit) => fit.shipType === unit.typeKey);
        if (!fitting) continue;
        const group = sys.ai.createSquadron(sys, { name: `${FACTION_NAME[faction]}巡逻队`, owner: null, side: 'player', fitting: fitting.key,
          count: unit.count, crewGrade: config.crewGrade[formation], pos, order: { kind: 'attack', targetId: target.id } });
        groupIds.push(group.id);
        for (const id of group.shipIds) {
          const ship = sys.ship(id);
          if (ship) ship.npcFaction = faction;
        }
      }
      this.patrols.set(sys, { faction, groupIds, nextArrival: now + this.game.pack.structure.aggressionWindowS * 1_000 });
    }
  }

  private recall(sys: StarSystem, patrol: Patrol): void {
    for (const id of patrol.groupIds) for (const ship of sys.ai.squadrons.get(id)?.shipIds ?? []) sys.removeEntity(ship);
    patrol.groupIds = [];
  }
}
