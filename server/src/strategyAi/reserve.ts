import type { FactionKey } from '@xj/shared/config/types';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';

/** 按物资库相同的货值折算扣战争储备。结算发生时同步扣除储备提供的国力。 */
export async function spendNpcReserve(game: GameServer, q: Queryable, faction: FactionKey, value: number, at: number): Promise<void> {
  const used = Math.ceil(value / game.pack.npcEconomy.powerDivisor);
  if (used <= 0) return;
  await q.query(`update npc_faction_state set power=greatest(0,power-least(war_reserve,$2)),
    war_reserve=greatest(0,war_reserve-$2),updated_at=$3 where faction_key=$1`, [faction, used, at]);
}
