import type { ModuleType } from '@xj/shared/config/types';
import type { Vec3 } from '@xj/shared/math/vec3';
import type { WreckOwner } from '@xj/shared/wreck/types';
import type { ShipEntity } from '../space/entity';
import type { StarSystem } from '../space/starSystem';
import { wreckOwnerOfDamage, wreckOwnerOfFleet } from './loot';

export interface WreckDeath {
  shipTypeKey: string;
  position: Vec3;
  owner: WreckOwner | null;
  fitted: readonly ModuleType[];
  player: boolean;
  npcKey?: string;
  victimOwnerId: number | null;
  fleetId?: number;
  squadronId?: number;
  /** 任务用船：不生成残骸。 */
  noWreck?: boolean;
}

/** 僚舰计入指挥者的残骸归属，独立于玩家悬赏统计。 */
export function noteWreckDamage(ship: ShipEntity, ownerId: number | null | undefined, damage: number, now: number, window: number): void {
  if (!ownerId || damage <= 0) return;
  const byOwner = (ship.wreckDamage ??= new Map());
  for (const [id, hit] of byOwner) if (hit.at + window < now) byOwner.delete(id);
  byOwner.set(ownerId, { damage: (byOwner.get(ownerId)?.damage ?? 0) + damage, at: now });
}

export function wreckDeath(sys: StarSystem, ship: ShipEntity, killer: ShipEntity | null, window: number): WreckDeath {
  const contributions = [...(ship.wreckDamage ?? new Map<number, { at: number; damage: number }>())]
    .filter(([, hit]) => hit.at + window >= sys.time)
    .map(([charId, hit]) => ({ charId, damage: hit.damage }));
  const npcDamage = contributions.filter((p) => p.charId < 0).sort((a, b) => b.damage - a.damage || a.charId - b.charId)[0];
  const group = killer?.npcKey ? sys.pack.npcs[killer.npcKey]?.group : undefined;
  const fallback = wreckOwnerOfFleet(npcDamage?.charId ?? killer?.owner ?? null) ?? (group ? { type: 'npc' as const, key: group } : null);
  return {
    shipTypeKey: ship.typeKey,
    position: { ...ship.pos },
    owner: wreckOwnerOfDamage(contributions, fallback),
    fitted: ship.modulesFitted,
    player: ship.isPlayerShip,
    ...(ship.npcKey ? { npcKey: ship.npcKey } : {}),
    victimOwnerId: ship.owner,
    ...(ship.wreckFleetId != null ? { fleetId: ship.wreckFleetId } : {}),
    ...(ship.wreckSquadronId != null ? { squadronId: ship.wreckSquadronId } : {}),
    ...(ship.noWreck ? { noWreck: true } : {}),
  };
}
