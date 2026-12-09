import type { FactionKey } from '@xj/shared/config/types';
import { systemGraph } from '@xj/shared/world/starMap';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';
import { ensurePlanetFief } from '../siege/repo';
import { siegeOf } from '../siege/index';
import { controlOf } from '../territory/control';
import { territoryOf } from '../territory/index';
import { fiefByTarget, noblesOfFaction } from '../territory/repo';
import type { FiefChange } from '../territory/fiefService';
import { insertLog, logsOf, stateOf } from './aiRepo';

const DAY_MS = 86_400_000;

/** 只开拓本势力边缘的无主空间。扩张倾向来自现任领袖或执政派系。 */
export async function frontierTargets(game: GameServer, q: Queryable, faction: FactionKey, at: number): Promise<{ planetId: number; systemId: number; value: number }[]> {
  const cfg = game.pack.strategyAi;
  const leader = cfg.leaders[faction];
  if (!leader.personalities.includes('expansive') && !((cfg.factions[leader.faction]?.expand ?? 1) > 1)) return [];
  if ((await logsOf(q, faction, { kind: 'expand', since: at - DAY_MS, limit: 1 })).length) return [];
  const ctl = controlOf(game);
  const graph = systemGraph(game.map);
  const mine = new Set(ctl.systemsOf(faction));
  const systems = new Set([...mine].flatMap((id) => [id, ...(graph.get(id) ?? [])]));
  const out: { planetId: number; systemId: number; value: number }[] = [];
  for (const systemId of systems) {
    const system = game.map.systems[systemId];
    const region = game.map.regions[system.regionId];
    const controller = ctl.systemController(systemId);
    if (system.faction != null || (controller != null && controller !== faction) || (region.zone !== 'nearWild' && region.zone !== 'deepWild')) continue;
    for (const planetId of system.planetIds) {
      if (ctl.planetController(planetId) != null || siegeOf(game).captures.has(planetId)) continue;
      const planet = game.map.planets[planetId];
      const potential = Object.values(planet.potentials).reduce((sum, score) => sum + score, 0);
      out.push({ planetId, systemId, value: 1 + potential / 24 + (system.capitalPlanetId === planetId ? 0.5 : 0) });
    }
  }
  return out.sort((a, b) => b.value - a.value || a.planetId - b.planetId);
}

/** 新拓星球按累积比例分给贵族或放进下一轮拍卖。与占领完成使用同一事务。 */
export async function allocateFrontierFief(game: GameServer, q: Queryable, planetId: number, faction: FactionKey, now: number): Promise<FiefChange | null> {
  const planet = game.map.planets[planetId];
  if (game.map.systems[planet.systemId].faction != null) return null;
  const [order] = await q.query(`select id from ai_log where faction_key=$1 and kind='expand' and data->>'planetId'=$2 limit 1`, [faction, String(planetId)]);
  if (!order) return null;
  const state = await stateOf(q, faction, true);
  const fiefs = territoryOf(game).fiefs;
  const id = await ensurePlanetFief(q, planetId, faction, now);
  const fief = await fiefByTarget(q, 'planet', planetId);
  if (!fief || fief.holder_type != null) return null;
  const [row] = await q.query<{ count: number; noble: number }>(`select count(*)::int as count,
    count(*) filter (where data->>'nobleId' is not null)::int as noble from ai_log where faction_key=$1 and kind='expandFief'`, [faction]);
  const preferNoble = row.noble < Math.floor((row.count + 1) * game.pack.strategyAi.expandNobleShare);
  let change: FiefChange | null = null;
  if (preferNoble) {
    const rule = game.pack.territory.fiefs.planet;
    const nobles = (await noblesOfFaction(q, faction)).sort((a, b) => a.rank - b.rank || a.id - b.id);
    for (const noble of nobles) {
      if (noble.rank < rule.minRank) continue;
      const holding = await fiefs.nobleHolding(q, noble.id);
      if (!holding || holding.held + rule.planetEquiv > holding.cap) continue;
      change = await fiefs.assignFief(q, id, { type: 'noble', id: noble.id }, 'enfeoff');
      break;
    }
  }
  if (!change) await fiefs.setPendingSource(q, id, 'initial');
  await insertLog(q, { faction, round: state?.last_round ?? 0, kind: 'expandFief', text: `开拓 ${planet.name}${change ? '，封给贵族' : '，进入拍卖'}`,
    data: { planetId, nobleId: change?.to?.id ?? null }, at: now });
  return change;
}
