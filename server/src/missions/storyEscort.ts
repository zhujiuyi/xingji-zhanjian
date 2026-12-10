import type { LayerHp } from '@xj/shared/formulas/combat';
import { dist, type Vec3 } from '@xj/shared/math/vec3';
import { WARP_MIN_DISTANCE } from '@xj/shared/formulas/motion';
import type { MissionLocation, MissionTier } from '@xj/shared/missions/types';
import type { GameServer } from '../game';
import type { ShipEntity } from '../space/entity';
import type { StarSystem } from '../space/starSystem';
import type { TaskRow } from './repo';
import type { TemplateOutcome } from './templates/index';
import { chooseMissionEnemies, missionEnemyWaves } from './templates/nativeEncounter';

export function spawnStoryShip(sys: StarSystem, charId: number, name: string, tier: number, pos: Vec3, hp?: LayerHp): ShipEntity {
  const ship = sys.spawnShip({ name, fitting: tier >= 4 ? 'fit_tieduo_std' : 'fit_yedu_std', isPlayerShip: false, side: 'player', owner: null, privateTo: charId, pos });
  if (hp) ship.hp = { ...hp };
  ship.noWreck = true;
  return ship;
}

interface Convoy {
  sys: StarSystem;
  ids: number[];
  waves?: { siteId: number; beaconId: number };
  clear: boolean;
  joined: boolean;
  ambushes: number;
  lastAmbushSystem: number | null;
}

type EscortOutcome = (charId: number, missionId: number, outcome: TemplateOutcome) => Promise<unknown>;

export class StoryEscorts {
  private readonly convoys = new Map<number, Convoy>();

  constructor(private readonly game: GameServer, private readonly outcome: EscortOutcome) {}

  private remove(convoy: Convoy): void {
    for (const id of convoy.ids) convoy.sys.removeEntity(id);
    if (convoy.waves) convoy.sys.sites.removeMissionSite(convoy.sys, convoy.waves.siteId);
  }

  end(id: number): void {
    const convoy = this.convoys.get(id);
    if (!convoy) return;
    this.convoys.delete(id);
    this.remove(convoy);
  }

  ambushBeacon(missionId: number, pilotId: number): number | undefined {
    const convoy = this.convoys.get(missionId);
    if (!convoy?.waves || this.game.universe.systems.get(convoy.sys.layout.systemId) !== convoy.sys) return undefined;
    const beacon = convoy.sys.get(convoy.waves.beaconId);
    return beacon?.privateTo === pilotId ? beacon.id : undefined;
  }

  onSiteEvent(sys: StarSystem, siteId: number, kind: string): boolean {
    for (const [id, convoy] of this.convoys) {
      if (convoy.sys !== sys || convoy.waves?.siteId !== siteId) continue;
      if (kind === 'cleared') {
        convoy.clear = true;
        convoy.ambushes++;
        convoy.waves = undefined;
      }
      return true;
    }
    return false;
  }

  async tick(t: TaskRow, here: { ship: ShipEntity; sys: StarSystem } | null, docked: number | null): Promise<void> {
    const place = t.location as unknown as MissionLocation;
    const origin = place.originSystemId ?? place.systemId;
    const ordinary = t.params.ordinaryEscort === true;
    let live = this.convoys.get(t.id);
    let joined = live?.joined || t.progress.conveying === true;
    const site = t.progress.convoyLocation as { systemId: number; pos: Vec3 } | undefined;
    const finished = t.progress.convoyArrived === true;
    if (finished && docked === place.stationId) {
      await this.outcome(t.character_id, t.id, { result: 'complete' });
      return;
    }
    if (finished) return;

    if (here && live && live.sys !== here.sys) {
      const stillLoaded = this.game.universe.systems.get(live.sys.layout.systemId) === live.sys;
      if (!stillLoaded) {
        // 船队所在星系空闲卸载后又重新加载（停靠或掉线超过 60 秒）：丢掉旧对象，按已保存的位置和血量原地重建
        this.end(t.id);
        live = undefined;
      }
    }
    if (here && live && live.sys !== here.sys) {
      const surviving = live.ids.map((id) => live!.sys.ship(id)).filter((ship): ship is ShipEntity => !!ship);
      if (!surviving.length || (!ordinary && surviving.length !== live.ids.length)) {
        await this.outcome(t.character_id, t.id, { result: 'fail', reason: 'convoyLost' });
        return;
      }
      if (ordinary && live.waves) return;
      const old = live;
      this.end(t.id);
      live = undefined;
      if (!joined || !this.game.map.systems[old.sys.layout.systemId].gateIds.some((id) => this.game.map.gates[id].destSystemId === here.sys.layout.systemId)) {
        await this.outcome(t.character_id, t.id, { result: 'fail', reason: 'convoyLost' });
        return;
      }
      live = this.create(t, here.sys, here.ship.pos, true, old.clear, surviving.map((ship) => ship?.hp));
      live.ambushes = old.ambushes;
      live.lastAmbushSystem = old.lastAmbushSystem;
    }

    if (!live && here && (joined || here.sys.layout.systemId === origin)) {
      const position = site?.systemId === here.sys.layout.systemId ? site.pos : here.ship.pos;
      live = this.create(t, here.sys, position, joined, t.progress.convoyDefended === true, (t.progress.convoyHp as LayerHp[] | undefined) ?? []);
    }
    if (!live) return;
    const convoy = live;
    const ships = convoy.ids.map((id) => convoy.sys.ship(id)).filter((ship): ship is ShipEntity => !!ship);
    if (!ships.length || (!ordinary && ships.length !== convoy.ids.length)) {
      await this.outcome(t.character_id, t.id, { result: 'fail', reason: 'convoyLost' });
      return;
    }
    if (ordinary && ships.length !== convoy.ids.length) convoy.ids = ships.map((ship) => ship.id);
    const leader = ships[0]!;
    joined = joined || (!!here && dist(here.ship.pos, leader.pos) <= 30_000);
    convoy.joined = joined;
    const atDestination = convoy.sys.layout.systemId === place.systemId;
    const station = atDestination ? [...convoy.sys.entities.values()].find((entity) => entity.kind === 'celestial' && entity.staticId === place.stationId) : undefined;
    const systemId = convoy.sys.layout.systemId;
    const count = Number(t.params.ambushes ?? 1);
    const ordinaryAmbush = ordinary && convoy.ambushes < count && (atDestination || (systemId !== origin && convoy.lastAmbushSystem !== systemId));
    if (joined && !convoy.waves && (ordinaryAmbush || (!ordinary && station && !convoy.clear))) {
      const plan = chooseMissionEnemies(this.game, systemId, t.tier as MissionTier, 'clear', t.params, () => 0.25);
      const waves = missionEnemyWaves(this.game, t.tier as MissionTier, ordinary ? 1 : count, plan);
      convoy.lastAmbushSystem = systemId;
      if (waves.length) convoy.waves = convoy.sys.sites.spawnMissionSite(convoy.sys, leader.pos, { name: '护送船队遭遇伏击', waves, tier: t.tier, privateTo: t.character_id });
      else { convoy.clear = true; convoy.ambushes++; }
    }
    const defended = ordinary ? convoy.ambushes >= count && !convoy.waves : convoy.clear;
    for (const ship of ships) {
      if (!ship || !joined || ship.warp || ship.state === 'warpPrep') continue;
      const destination = station && defended ? station : undefined;
      const follow = here?.sys === convoy.sys ? here.ship : undefined;
      const target = destination ?? follow;
      if (!target) continue;
      const range = dist(ship.pos, target.pos) - target.radius;
      if (range >= WARP_MIN_DISTANCE) {
        convoy.sys.issueMove(ship.id, { kind: 'warp', target: target.id, landing: 0 });
      } else if (destination && range > 4_000) {
        if (ship.cmd.kind !== 'approach') convoy.sys.issueMove(ship.id, { kind: 'approach', target: target.id });
      } else if (!destination && range > 3_000 && ship.cmd.kind !== 'keepRange') {
        convoy.sys.issueMove(ship.id, { kind: 'keepRange', target: target.id, range: 1_500 });
      }
    }
    const arrived = !!station && defended && ships.every((ship) => dist(ship.pos, station.pos) <= station.radius + 4_000);
    const convoyHp = ships.map((ship) => ship!.hp);
    const convoyLocation = { systemId: convoy.sys.layout.systemId, pos: leader.pos };
    const healthChanged = JSON.stringify(convoyHp) !== JSON.stringify(t.progress.convoyHp);
    const systemChanged = site?.systemId !== convoyLocation.systemId;
    const ambushBeaconId = t.params.storyEscort === true ? convoy.waves?.beaconId ?? null : undefined;
    const waypointChanged = ambushBeaconId !== undefined && ambushBeaconId !== (t.progress.ambushBeaconId ?? null);
    if (arrived || systemChanged || healthChanged || joined !== t.progress.conveying || defended !== t.progress.convoyDefended
      || waypointChanged || (ordinary && convoy.ambushes !== t.progress.convoyAmbushes)) {
      await this.outcome(t.character_id, t.id, {
        result: 'progress', step: arrived ? 2 : joined ? 1 : 0,
        progress: { conveying: joined, convoyDefended: defended, convoyArrived: arrived, convoyHp, convoyLocation,
          convoyAmbushes: convoy.ambushes, convoyLastAmbushSystem: convoy.lastAmbushSystem,
          ...(ambushBeaconId !== undefined ? { ambushBeaconId } : {}) },
      });
    }
  }

  private create(t: TaskRow, sys: StarSystem, pos: Vec3, joined: boolean, clear: boolean, hp: (LayerHp | undefined)[]): Convoy {
    const count = t.params.ordinaryEscort && hp.length ? hp.length : Number(t.params.convoy);
    const ids = Array.from({ length: count }, (_, i) =>
      spawnStoryShip(sys, t.character_id, String(t.params.target) + ' ' + (i + 1), t.tier, { ...pos, x: pos.x + 2_000 * (i + 1) }, hp[i]).id,
    );
    const convoy = { sys, ids, joined, clear, ambushes: Number(t.progress.convoyAmbushes ?? 0), lastAmbushSystem: (t.progress.convoyLastAmbushSystem as number | null) ?? null };
    this.convoys.set(t.id, convoy);
    return convoy;
  }
}
