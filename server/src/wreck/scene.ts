import type { WreckEntity } from '../space/entity';
import type { StarSystem } from '../space/starSystem';
import * as R from './repo';
import type { WreckService } from './wreckService';

interface WreckMarker {
  entityId: number;
  threatKillId: number | null;
}

export class WreckScene {
  private readonly markers = new WeakMap<StarSystem, Map<number, WreckMarker>>();
  private readonly threatMarkers = new WeakMap<StarSystem, Map<number, number>>();
  private readonly activated = new WeakSet<StarSystem>();

  constructor(private readonly service: WreckService) {}

  async ensure(sys: StarSystem): Promise<void> {
    if (!this.activated.has(sys)) await this.sync([sys]);
  }

  publish(row: R.WreckRow): void {
    const { game } = this.service;
    const sys = game.universe.systems.get(row.system_id);
    if (!sys || row.expires_at <= game.now()) return;
    let markers = this.markers.get(sys);
    if (!markers) this.markers.set(sys, (markers = new Map()));
    const existing = markers.get(row.id);
    const entity = sys.wreck(existing?.entityId);
    const salvageable = row.salvaged_at == null;
    const npcDevourFrom = sys.time + Math.max(0, (row.reserved_until - game.now()) / 1000);
    if (entity && entity.salvageable === salvageable) {
      entity.pos = R.wreckPosition(row);
      entity.npcDevourFrom = npcDevourFrom;
      return;
    }
    if (existing) this.remove(sys, row.id, existing);
    const radius = (game.pack.ships[row.ship_type_key]?.lengthM ?? 30) / 2;
    const next: WreckEntity = {
      id: sys.allocId(), kind: 'wreck', wreckId: row.id, salvageable, expiresAt: row.expires_at, size: row.hull.size,
      npcDevourFrom,
      typeKey: row.ship_type_key, name: this.service.nameOf(row), radius: salvageable ? radius : Math.min(radius, 25),
      visual: salvageable ? this.service.config.sizes[row.hull.size].model : '货柜',
      pos: R.wreckPosition(row), vel: { x: 0, y: 0, z: 0 },
    };
    sys.addEntity(next);
    markers.set(row.id, { entityId: next.id, threatKillId: row.threat_kill_id });
    if (row.threat_kill_id != null) {
      let ids = this.threatMarkers.get(sys);
      if (!ids) this.threatMarkers.set(sys, (ids = new Map()));
      ids.set(row.threat_kill_id, next.id);
    }
  }

  markerOfThreat(sys: StarSystem, killId: number): number | null {
    return this.threatMarkers.get(sys)?.get(killId) ?? null;
  }

  private remove(sys: StarSystem, wreckId: number, marker: WreckMarker): void {
    sys.removeEntity(marker.entityId);
    this.markers.get(sys)?.delete(wreckId);
    if (marker.threatKillId != null) this.threatMarkers.get(sys)?.delete(marker.threatKillId);
  }

  async sync(systems: readonly StarSystem[]): Promise<void> {
    if (!systems.length) return;
    const { game } = this.service;
    const old = new Map(systems.map((sys) => [sys, [...(this.markers.get(sys) ?? [])]]));
    const rows = await R.activeWrecks(game.db, systems.map((sys) => sys.layout.systemId), game.now());
    const active = new Set(rows.map((row) => row.id));
    for (const row of rows) this.publish(row);
    for (const sys of systems) {
      for (const [id, marker] of old.get(sys) ?? []) {
        if (!active.has(id) && this.markers.get(sys)?.get(id) === marker) this.remove(sys, id, marker);
      }
      this.activated.add(sys);
    }
  }
}
