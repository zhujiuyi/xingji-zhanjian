import type { ExplorationSiteTemplate } from '@xj/shared/config/types';
import { securityBandOf } from '@xj/shared/formulas/control';
import type { Vec3 } from '@xj/shared/math/vec3';
import { depositKind, iceVisualName } from '@xj/shared/resource/config';
import { buildDepositSeeds } from '@xj/shared/resource/deposits';
import { resourceTemplateKind } from '@xj/shared/resource/templates';
import type { GameServer } from '../game';
import { ASTEROID_MODELS } from '../space/asteroids';
import type { AsteroidEntity } from '../space/entity';
import type { StarSystem } from '../space/starSystem';
import { controlOf } from '../territory/control';
import { plantDeposits } from './deposits';

type ResourceSite = {
  expiresAt: number;
  nodes: Map<number, AsteroidEntity>;
  cleanup: () => void;
};

export class ResourceSites {
  private readonly live = new WeakMap<StarSystem, Map<number, ResourceSite>>();

  constructor(private readonly game: GameServer, private readonly onExpiry: (systemId: number, signalId: number) => void) {}

  async deposits(sys: StarSystem, signalId: number, template: ExplorationSiteTemplate, center: Vec3) {
    const catalog = this.game.pack.resourceCatalog;
    if (!catalog) return [];
    const region = sys.rift ? 'rift' : securityBandOf(controlOf(this.game).securityOf(sys.layout.systemId));
    const seeds = buildDepositSeeds(catalog, signalId, resourceTemplateKind(template.key), region, center, template.resources);
    return this.game.db.tx((q) => plantDeposits(q, signalId, seeds, this.game.now()));
  }

  show(sys: StarSystem, signalId: number, expiresAt: number, rows: Awaited<ReturnType<ResourceSites['deposits']>>,
    revealedTo: ReadonlySet<number>, cleanup: () => void, yieldMultiplier = 1): void {
    const catalog = this.game.pack.resourceCatalog;
    if (!catalog) return;
    const sites = this.live.get(sys) ?? new Map<number, ResourceSite>();
    this.live.set(sys, sites);
    if (sites.has(signalId)) return;
    const nodes = new Map<number, AsteroidEntity>();
    for (const node of rows) {
      if (node.remaining <= 0) continue;
      const kind = depositKind(catalog, node.type_key);
      const name = this.game.pack.names[node.type_key] ?? node.type_key;
      const visual = kind === 'ice' ? iceVisualName(name) : kind === 'gas' ? catalog.gas.types[node.type_key].texture : ASTEROID_MODELS[node.ordinal % ASTEROID_MODELS.length];
      const entity = sys.addAsteroid({
        id: sys.allocId(), kind: 'asteroid', name: kind === 'ice' ? `${name}冰山` : kind === 'gas' ? name : `${name}矿团`,
        typeKey: node.type_key, ore: node.type_key, beltId: 0, idx: node.ordinal,
        visual, radius: kind === 'gas' ? 3000 : kind === 'ice' ? 700 : 900,
        remaining: node.remaining, pos: { x: node.pos_x, y: node.pos_y, z: node.pos_z }, vel: { x: 0, y: 0, z: 0 },
        deposit: { signalId, expiresAt, ...(yieldMultiplier === 1 ? {} : { yieldMultiplier }) }, revealedTo,
      });
      nodes.set(node.ordinal, entity);
    }
    sites.set(signalId, { expiresAt, nodes, cleanup });
  }

  restore(systemId: number, signalId: number, ordinal: number, units: number): { id: number; remaining: number } | undefined {
    const sys = this.game.universe.systems.get(systemId);
    if (!sys) return;
    const site = this.live.get(sys)?.get(signalId);
    if (!site || site.expiresAt <= this.game.now()) return;
    const node = site.nodes.get(ordinal);
    if (!node) return;
    node.remaining += units;
    if (!sys.asteroid(node.id)) sys.addAsteroid(node);
    return { id: node.id, remaining: node.remaining };
  }

  remove(systemId: number, signalId: number): void {
    const sys = this.game.universe.systems.get(systemId);
    const sites = sys ? this.live.get(sys) : undefined;
    const site = sites?.get(signalId);
    if (sys && site) {
      sites!.delete(signalId);
      for (const node of site.nodes.values()) if (sys.asteroid(node.id)) sys.removeAsteroid(node.id);
      site.cleanup();
    }
    this.onExpiry(systemId, signalId);
  }

  expire(now = this.game.now()): void {
    for (const sys of this.game.universe.systems.values()) {
      for (const [signalId, site] of this.live.get(sys) ?? []) {
        if (site.expiresAt <= now) this.remove(sys.layout.systemId, signalId);
      }
    }
  }
}
