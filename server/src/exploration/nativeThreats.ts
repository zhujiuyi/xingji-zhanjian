import { securityBandOf } from '@xj/shared/formulas/control';
import type { ExplorationSiteTemplate, NpcGroup } from '@xj/shared/config/types';
import type { SignalBand } from '@xj/shared/exploration/types';
import { resourceTemplateAllowed } from '@xj/shared/resource/templates';
import type { GameServer } from '../game';
import { controlOf } from '../territory/control';

/** 重复项表示权重。新手和核心区用无旗者，封地区逐步出现其余两族。 */
export function nativeThreatsIn(game: GameServer, systemId: number, tier: number): readonly NpcGroup[] {
  const sys = game.map.systems[systemId];
  if (!sys || sys.isNewbie || tier <= 1 || securityBandOf(controlOf(game).securityOf(systemId)) === 'high') return ['unflagged'];
  const region = game.map.regions[sys.regionId];
  if (region.zone === 'deepWild') return ['unflagged', 'keeper', 'keeper', 'swarm', 'swarm', region.quadrant === 'oseria' || region.quadrant === 'nomos' ? 'swarm' : 'keeper'];
  if (region.zone === 'nearWild') return ['unflagged', 'keeper', 'swarm', region.quadrant === 'oseria' || region.quadrant === 'nomos' ? 'swarm' : 'keeper'];
  return ['unflagged', 'unflagged', 'unflagged', 'keeper', 'swarm'];
}

/** 先选站点类别，避免新增同类模板改变各频段在公开信号中的占比。 */
export function pickExplorationSite(game: GameServer, systemId: number, tier: number, rng: () => number, band?: SignalBand): ExplorationSiteTemplate | undefined {
  const catalog = game.pack.resourceCatalog;
  const region = securityBandOf(controlOf(game).securityOf(systemId));
  const pool = Object.values(game.pack.explorationSites).filter((site) => !site.riftOnly && site.tier === tier && (band == null || site.band === band)
    && (!catalog || resourceTemplateAllowed(catalog, site, region)));
  const kinds = [...new Set(pool.map((site) => site.kind))];
  if (kinds.length === 0) return undefined;
  const kind = kinds[Math.floor(rng() * kinds.length)];
  const sameKind = pool.filter((site) => site.kind === kind);
  if (kind === 'combat') {
    const groupOf = (site: ExplorationSiteTemplate) => site.boss ? game.pack.npcs[site.boss.npc]?.group : undefined;
    const groups = nativeThreatsIn(game, systemId, tier).filter((group) => sameKind.some((site) => groupOf(site) === group));
    const group = groups[Math.floor(rng() * groups.length)];
    const matches = sameKind.filter((site) => groupOf(site) === group);
    if (matches.length > 0) return matches[Math.floor(rng() * matches.length)];
  }
  return sameKind[Math.floor(rng() * sameKind.length)];
}
