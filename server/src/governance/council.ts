import { FACTION_NAME, FACTIONS, type FactionKey } from '@xj/shared/config/types';
import type { CouncilOption, CouncilTally, CouncilTopic, DevelopmentPolicy, GovernanceConfig, PoliticalGroupDef } from '@xj/shared/faction/governance';
import { isNpcFactionKey, isPlayerFactionKey } from '@xj/shared/nation/types';
import { systemGraph } from '@xj/shared/world/starMap';
import type { GameServer } from '../game';
import { controlOf } from '../territory/control';
import { warOf } from '../war/index';
import { apportion, type Government } from './politics';
import type { CouncilRow, DukeRow } from './repo';

const DEVELOPMENT: Record<DevelopmentPolicy, string> = { frontier: '开拓无主星球', fiefs: '开放封地', garrison: '加强驻防与补员' };

export function playerSeats(candidates: DukeRow[], cfg: GovernanceConfig): Set<number> {
  const seats = new Set<number>();
  const corps = new Map<number, number>();
  const alliances = new Map<number, number>();
  for (const { character_id: id, corp_id: corp, alliance_id: alliance } of candidates) {
    if (seats.size >= cfg.councilSeats) break;
    const corpSeats = corp == null ? 0 : corps.get(corp) ?? 0;
    const allianceSeats = alliance == null ? 0 : alliances.get(alliance) ?? 0;
    if (corpSeats >= cfg.groupSeatCap || allianceSeats >= cfg.groupSeatCap) continue;
    seats.add(id);
    if (corp != null) corps.set(corp, corpSeats + 1);
    if (alliance != null) alliances.set(alliance, allianceSeats + 1);
  }
  return seats;
}

export function topicsOf(game: GameServer, faction: FactionKey, state: Government, closesAt: number, termHorizon: number): CouncilTopic[] {
  const ctl = controlOf(game);
  const graph = systemGraph(game.map);
  const owned = ctl.systemsOf(faction);
  const neighbors = owned.flatMap((id) => graph.get(id) ?? []);
  const originalFront = Object.values(game.map.systems).filter((system) => system.faction === faction).flatMap((system) => graph.get(system.id) ?? []);
  const rivals = [...new Set(originalFront.map((id) => game.map.systems[id].faction).filter((p): p is FactionKey => isNpcFactionKey(p) && p !== faction))].sort();
  if (rivals.length < 2) for (const id of FACTIONS) if (id !== faction && !rivals.includes(id) && rivals.length < 2) rivals.push(id);
  const border: CouncilTopic = { key: 'border', title: '边境战役主攻方向', options: rivals.map((target) => ({ key: target, name: FACTION_NAME[target], kind: 'border', target })) };
  const available = Object.values(game.map.regions).filter((region) => region.zone === 'fief' && ctl.regionController(region.id) === faction)
    .sort((a, b) => a.id - b.id);
  const region = available.length ? available[Math.floor(closesAt / 604_800_000) % available.length] : undefined;
  const development: CouncilTopic = { key: 'development', title: '下一周的领地政策', options: (['frontier', 'fiefs', 'garrison'] as const).map((direction) => ({
    key: direction, name: direction === 'fiefs' && region ? `开放${region.name}的封地` : DEVELOPMENT[direction], kind: 'development', direction,
    ...(direction === 'fiefs' && region ? { regionId: region.id } : {}),
  })) };
  const tax = game.pack.strategyAi.governance.marketTaxBp;
  const market: CouncilTopic = { key: 'market', title: 'NPC 空间站交易税', options: [-tax, 0, tax].map((basisPoints) => ({
    key: String(basisPoints), kind: 'market', basisPoints, name: basisPoints === 0 ? '维持基础税率'
      : `${basisPoints > 0 ? '提高' : '降低'} ${(Math.abs(basisPoints) / 100).toFixed(1)} 个百分点`,
  })) };
  const term = faction === 'yaoguang' && state.leader.termEndsAt <= termHorizon;
  if (term) {
    const options: CouncilOption[] = game.pack.strategyAi.governance.groups[faction].map((g) => ({ kind: 'succession', key: g.key, group: g.key, name: g.representative }));
    return [border, market, { key: 'succession', title: '选举下一任首席执政官', options }];
  }
  const enemies = warOf(game).enemiesOf(faction).filter((p): p is `pf:${number}` => isPlayerFactionKey(p)).sort();
  const bordering = [...new Set(neighbors.map((id) => ctl.systemController(id)).filter((p): p is `pf:${number}` => isPlayerFactionKey(p)))].sort();
  const target = enemies[0] ?? bordering[0];
  const rotating: CouncilTopic[] = [development];
  if (target) {
    const options: CouncilOption[] = [{ kind: 'foreign', key: 'maintain', name: '维持现状', target, direction: 'maintain' }];
    if (enemies.includes(target)) {
      options.push({ kind: 'foreign', key: 'peace', name: '厌战条件满足时提议和谈', target, direction: 'peace' },
        { kind: 'foreign', key: 'amnesty', name: '优先招安', target, direction: 'amnesty' });
    } else options.push({ kind: 'foreign', key: 'declareWar', name: '达到威胁条件时宣战', target, direction: 'declareWar' });
    rotating.push({ key: 'foreign', title: `对玩家势力 #${target.slice(3)} 的外交政策`, options });
  }
  if (enemies.length > 1) rotating.push({ key: 'punitive', title: '下周优先讨伐对象', options: enemies.slice(0, 4).map((enemy) => ({
    kind: 'punitive', key: enemy, name: `玩家势力 #${enemy.slice(3)}`, target: enemy,
  })) });
  return [border, market, rotating[Math.floor(closesAt / 604_800_000) % rotating.length]];
}

function groupPreference(group: PoliticalGroupDef, options: CouncilOption[], development = group.development): CouncilOption {
  const stance = group.personalities.includes('warlike') ? 'declareWar' : group.personalities.includes('open') ? 'amnesty' : 'maintain';
  const preferred = options.find((option) => {
    switch (option.kind) {
      case 'border': return option.target === group.rival;
      case 'development': return option.direction === development;
      case 'foreign': return option.direction === stance;
      case 'market': return Math.sign(option.basisPoints) === (group.personalities.includes('mercantile') ? -1 : group.personalities.includes('warlike') ? 1 : 0);
      case 'succession': return option.group === group.key;
      case 'punitive': return option.key === options[group.development === 'frontier' ? options.length - 1 : 0].key;
    }
  });
  if (preferred) return preferred;
  const peaceful = group.personalities.some((p) => p === 'open' || p === 'conservative');
  return options.find((o) => o.kind === 'foreign' && o.direction === (peaceful ? 'peace' : 'maintain')) ?? options[0];
}

export function tallyCouncil(row: CouncilRow, seats: Set<number>, government: Government, cfg: GovernanceConfig): Record<string, CouncilTally> {
  const groups = cfg.groups[row.faction_key];
  const npcSeats = apportion(cfg.councilSeats - seats.size, government.powers);
  const leader = groups.find((group) => group.key === government.leader.group)!;
  const traits = government.leader.personalities;
  const tieDevelopment = traits.includes('expansive') ? 'frontier' : traits.includes('conservative') ? 'garrison' : traits.includes('mercantile') ? 'fiefs' : leader.development;
  const result: Record<string, CouncilTally> = {};
  for (const topic of row.topics) {
    const votes = Object.fromEntries(topic.options.map(({ key }) => [key, 0]));
    for (const group of groups) votes[groupPreference(group, topic.options).key] += npcSeats[group.key] ?? 0;
    for (const id of seats) {
      const voted = row.ballots[id]?.[topic.key];
      if (voted != null && Object.hasOwn(votes, voted)) votes[voted]++;
    }
    const max = Math.max(...Object.values(votes));
    const tied = topic.options.filter((option) => votes[option.key] === max);
    const winner = groupPreference({ ...leader, personalities: [traits[0], traits[1]] }, tied, tieDevelopment);
    result[topic.key] = { winner: winner.key, votes };
  }
  return result;
}

export function electedOptions(row: CouncilRow | null): CouncilOption[] {
  if (!row?.result) return [];
  return row.topics.flatMap((topic) => {
    const winner = topic.options.find(({ key }) => key === row.result?.[topic.key]?.winner);
    return winner ? [winner] : [];
  });
}
