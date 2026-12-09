import type { NpcGang, NpcGroup, NpcType, SiteWaveEntry } from '@xj/shared/config/types';
import { ENEMY_GROUPS, type MissionTier } from '@xj/shared/missions/types';
import { nativeThreatsIn } from '../../exploration/nativeThreats';
import type { GameServer } from '../../game';

const groups = new Set<string>(ENEMY_GROUPS);
const gangs = ['redCrow', 'brokenAnchor', 'ashBrotherhood'] as const;
const groupNames: Record<NpcGroup, string> = { unflagged: '无旗者', keeper: '守墓者', swarm: '荒巢' };
const gangNames: Record<NpcGang, string> = { redCrow: '赤鸦', brokenAnchor: '断锚', ashBrotherhood: '灰烬兄弟会' };
const reserved = new Set(['npc_anchor_head', 'npc_keeper_foundry_overseer', 'npc_keeper_awakened_colossus', 'npc_keeper_awakening_beacon', 'npc_swarm_mother', 'npc_swarm_heart']);

interface EnemyPlan {
  enemy: NpcGroup;
  gang?: NpcGang;
  npc?: string;
  targetKind?: 'ship' | 'structure';
  escorts?: SiteWaveEntry[];
}

export type CombatMissionTemplate = 'clear' | 'eliminate' | 'defend' | 'pursue';

const pick = <T>(list: readonly T[], rng: () => number): T => list[Math.floor(rng() * list.length)];

function roster(game: GameServer, enemy: NpcGroup, gang: NpcGang | undefined, tier: MissionTier): NpcType[] {
  const group = Object.values(game.pack.npcs).filter((npc) => npc.group === enemy && !reserved.has(npc.key) && !npc.key.startsWith('npc_story_'));
  const tiered = group.filter((npc) => tier >= (npc.minTier ?? (npc.boss ? 4 : 1)) && tier <= (npc.maxTier ?? 5));
  const available = tiered.length > 0 ? tiered : group;
  if (!gang) return available;
  const matching = available.filter((npc) => npc.gang === gang);
  const reserve = available.filter((npc) => npc.gang == null);
  const gangRoster = [...matching, ...reserve];
  return gangRoster.some((npc) => npc.kind !== 'structure' && !npc.boss) ? gangRoster : available;
}

export function chooseMissionEnemies(
  game: GameServer,
  systemId: number,
  tier: MissionTier,
  template: CombatMissionTemplate,
  params: Readonly<Record<string, unknown>>,
  rng: () => number,
): EnemyPlan {
  const fixed = typeof params.npc === 'string' ? game.pack.npcs[params.npc] : undefined;
  const enemy = groups.has(String(params.enemy)) ? (params.enemy as NpcGroup) : fixed?.group ?? pick(nativeThreatsIn(game, systemId, tier), rng);
  const requestedGang = gangs.find((gang) => gang === params.gang);
  const gang = enemy === 'unflagged' ? requestedGang ?? fixed?.gang ?? pick(gangs.slice(0, tier >= 4 ? 3 : tier >= 2 ? 2 : 1), rng) : undefined;
  if (template === 'clear' || template === 'defend') return { enemy, gang };

  const available = roster(game, enemy, gang, tier);
  const structures = available.filter((npc) => npc.kind === 'structure');
  const ships = available.filter((npc) => npc.kind !== 'structure');
  const wantStructure = params.targetKind === 'structure' || (template === 'eliminate' && tier >= 3 && params.targetKind == null && !fixed && structures.length > 0 && rng() < 0.25);
  const candidates = wantStructure && structures.length > 0 ? structures : ships;
  const named = candidates.filter((npc) => npc.boss);
  const target = fixed?.group === enemy ? fixed : pick(named.length > 0 ? named : candidates, rng);
  const explicitEscorts = Array.isArray(params.escorts) ? params.escorts as SiteWaveEntry[] : null;
  const escorts = explicitEscorts?.filter((entry) => game.pack.npcs[entry?.npc]?.group === enemy) ?? [];
  if (!explicitEscorts) {
    const possible = ships.filter((npc) => npc.key !== target?.key && !npc.boss);
    if (possible.length > 0) escorts.push({ npc: pick(possible, rng).key, count: tier });
  }
  return { enemy, gang, npc: target?.key, targetKind: target?.kind === 'structure' ? 'structure' : 'ship', escorts };
}

export function missionEnemyName(game: GameServer, plan: EnemyPlan): string {
  if (plan.npc) return game.pack.names[plan.npc] ?? plan.npc;
  return plan.gang ? gangNames[plan.gang] : groupNames[plan.enemy];
}

export function missionEnemyWaves(game: GameServer, tier: MissionTier, count: number, plan: EnemyPlan): SiteWaveEntry[][] {
  if (plan.npc) return [[{ npc: plan.npc, count: 1 }, ...(plan.escorts ?? [])]];
  const available = roster(game, plan.enemy, plan.gang, tier);
  const ships = available.filter((npc) => npc.kind !== 'structure' && !npc.boss);
  const structures = available.filter((npc) => npc.kind === 'structure' && !npc.boss);
  return Array.from({ length: count }, (_, i) => {
    const primary = ships[i % ships.length];
    const support = tier >= 3 && i === count - 1 ? structures[0] : undefined;
    return support ? [{ npc: primary.key, count: tier }, { npc: support.key, count: 1 }] : [{ npc: primary.key, count: 1 + tier }];
  });
}
