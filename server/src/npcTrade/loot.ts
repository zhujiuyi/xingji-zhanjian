import { CONVOY_RAID_STANDING_LOSS } from '@xj/shared/npcEconomy/convoy';
import { hashSeed } from '@xj/shared/formulas/territory';
import { mulberry32 } from '@xj/shared/world/systemLayout';
import type { WreckOwner } from '@xj/shared/wreck/types';
import type { Queryable } from '../db/db';
import { factionOf } from '../faction';
import type { GameServer } from '../game';
import type { WreckCargo } from '../wreck/wreckService';
import type { NpcConvoyService } from './service';

interface TransportLossSource {
  origin: string;
  fleetId?: number;
  squadronId?: number;
  owner: WreckOwner | null;
  at: number;
}

/** 货单从在途库存结清后，每堆按与玩家货舱相同的概率完整掉落。 */
export function convoyWreckCargo(game: GameServer, convoys: NpcConvoyService, intactChance: number) {
  return async (q: Queryable, source: TransportLossSource): Promise<WreckCargo[]> => {
    if (source.fleetId == null || source.squadronId == null) return [];
    const loss = await convoys.claimWreckCargo(q, source.fleetId, source.squadronId, source.origin, source.at);
    if (!loss) return [];
    if (source.owner?.type === 'character') await factionOf(game).addFactionStanding(q, source.owner.id, loss.faction, -CONVOY_RAID_STANDING_LOSS);
    const rng = mulberry32(hashSeed(source.origin, loss.origin));
    const drops: WreckCargo[] = [];
    for (const { typeKey, quantity, packaged } of loss.cargo) {
      const stackable = game.pack.items[typeKey]?.stackable;
      const stacks = stackable ? 1 : quantity;
      for (let i = 0; i < stacks; i++) {
        if (rng() < intactChance) drops.push({ typeKey, quantity: stackable ? quantity : 1, packaged });
      }
    }
    return drops;
  };
}
