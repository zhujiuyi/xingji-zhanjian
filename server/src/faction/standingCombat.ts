import type { FactionKey } from '@xj/shared/config/types';
import { decodeFleetOwner, NPC_FLEET_OWNER_BASE } from '@xj/shared/military/types';
import { isNpcFactionKey } from '@xj/shared/nation/types';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';
import type { StarSystem } from '../space/starSystem';
import { warOf } from '../war/index';
import { factionOf } from './index';

export interface FactionCombatImpact {
  charId: number;
  faction: FactionKey;
  kills: number;
}

export function npcFleetFaction(owner: number | null | undefined): FactionKey | null {
  if (owner == null || owner > -NPC_FLEET_OWNER_BASE) return null;
  const decoded = decodeFleetOwner('npcFaction', owner);
  return decoded?.type === 'npcFaction' ? decoded.faction : null;
}

export function noteFactionCombat(sys: StarSystem, actor: number | null | undefined, faction: string | null | undefined, kills = 0): void {
  if (actor == null || actor <= 0 || !isNpcFactionKey(faction)) return;
  const key = `${actor}:${faction}`;
  const existing = sys.factionCombat.get(key);
  if (existing) existing.kills += kills;
  else sys.factionCombat.set(key, { charId: actor, faction, kills });
}

/** 实时和数值战斗共用声望规则。对交战敌方按已击毁的舰船数结算。 */
export async function settleFactionCombat(game: GameServer, q: Queryable, systemId: number, impacts: readonly FactionCombatImpact[], now: number): Promise<void> {
  if (!impacts.length) return;
  const war = warOf(game);
  const rules = game.pack.faction.factionStanding;
  const factions = await war.partiesOfCharacters(q, [...new Set(impacts.map((h) => h.charId))], true);
  const campaigns = await q.query<{ polity: FactionKey; rival: string }>(`select polity,params->>'rival' as rival from task_board_entry
     where kind='borderCampaign' and system_id=$1 and status='open' and coalesce((params->>'startsAt')::bigint,created_at) <= $2 and expires_at > $2`, [systemId, now]);
  const hits = new Map<string, FactionCombatImpact>();
  for (const impact of impacts) {
    const key = `${impact.charId}:${impact.faction}`;
    const prior = hits.get(key);
    if (prior) prior.kills += impact.kills;
    else hits.set(key, { ...impact });
  }
  for (const { charId, faction, kills } of [...hits.values()].sort((a, b) => a.charId - b.charId || a.faction.localeCompare(b.faction))) {
    const ours = factions.get(charId) ?? [];
    const campaign = campaigns.some(({ polity, rival }) => (rival === faction && ours.includes(polity)) || (polity === faction && isNpcFactionKey(rival) && ours.includes(rival)));
    if (campaign || war.isHostileParties(ours, [faction])) {
      if (kills > 0) await factionOf(game).addFactionStanding(q, charId, faction, -(kills * rules.killPenalty));
      continue;
    }
    const coolingSince = now - game.pack.structure.aggressionWindowS * 1_000;
    const [fresh] = await q.query(`insert into faction_npc_aggression (character_id, faction_key, at) values ($1,$2,$3)
      on conflict (character_id,faction_key) do update set at=excluded.at where faction_npc_aggression.at <= $4 returning at`, [charId, faction, now, coolingSince]);
    if (fresh) await factionOf(game).addFactionStanding(q, charId, faction, -rules.aggressionPenalty);
  }
}
