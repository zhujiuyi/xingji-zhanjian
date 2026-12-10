import type { Fitting, ModuleType } from '@xj/shared/config/types';
import { standardFittingOf } from '@xj/shared/formulas/military';
import { threatRewardMultiplier } from '@xj/shared/formulas/threat';
import { punitiveRewardMult } from '@xj/shared/formulas/war';
import { add } from '@xj/shared/math/vec3';
import { NPC_FLEET_OWNER_BASE } from '@xj/shared/military/types';
import { mulberry32 } from '@xj/shared/world/systemLayout';
import type { LiveBattle } from '../battle/battleService';
import { battleAnchor } from '../battle/handoff';
import type { Queryable } from '../db/db';
import { controlOf } from '../territory/control';
import { rollThreatLoot } from '../threat/rewards';
import { rollNpcFleetLoot, wreckHull, wreckOwnerOfFleet } from './loot';
import { punitiveWaves } from './repo';
import type { WreckCargo, WreckCreation, WreckService } from './wreckService';

export async function settleBattleWrecks(service: WreckService, q: Queryable, battle: LiveBattle, at: number): Promise<void> {
  const state = battle.saved.state;
  if (!state.kills.length) return;
  const game = service.game;
  const { pack } = game;
  const layout = game.universe.layoutFor(battle.systemId);
  const anchor = battleAnchor(layout);
  const rewardMult = threatRewardMultiplier(controlOf(game).securityInfo(battle.systemId).band);
  const waveByFleet = await punitiveWaves(q, state.sides.flatMap((side) => side.forces.flatMap((f) => f.fleetId == null ? [] : [f.fleetId])));
  const didSwitch = battle.saved.switches.some((s) => s.mode === 'realtime');
  const fittings = new Map<string, Fitting | null>();
  const fittingFor = (typeKey: string): Fitting | null => {
    if (!fittings.has(typeKey)) fittings.set(typeKey, pack.fittings[standardFittingOf(pack, typeKey) ?? ''] ?? null);
    return fittings.get(typeKey) ?? null;
  };

  const wrecks: WreckCreation[] = [];
  for (const [i, kill] of state.kills.entries()) {
    if (kill.realtime || (didSwitch && !kill.wreck)) continue;
    const ship = pack.ships[kill.typeKey];
    if (!ship) continue; // 行星护盾与炮台不是舰船。
    const squad = state.sides[kill.side].squads.find((s) => s.id === kill.squadId);
    const victimOwner = kill.wreck?.victimOwnerId ?? squad?.ownerId ?? null;
    const fleetId = kill.wreck?.fleetId ?? squad?.fleetId ?? null;
    const npcKey = kill.wreck?.npcKey ?? squad?.npcKey;
    const npc = npcKey ? pack.npcs[npcKey] : undefined;
    if (npc && npc.kind !== 'ship') continue;
    const fitting = npc ? pack.fittings[npc.fitting] : fittingFor(kill.typeKey);
    const fitted: ModuleType[] = (fitting?.modules ?? []).map((typeKey) => pack.modules[typeKey]).filter(Boolean);
    const ownerId = kill.wreck?.ownerId ?? kill.byOwner;
    const owner = wreckOwnerOfFleet(ownerId);
    const rng = mulberry32(battle.id * 1009 + i);
    const spread = service.config.numericBattleSpreadM;
    const position = add(anchor, { x: (rng() - 0.5) * spread, y: (rng() - 0.5) * spread / 4, z: (rng() - 0.5) * spread });
    let cargo: WreckCargo[];
    if (npc) {
      cargo = rollThreatLoot(npc, { tier: 1, multiplier: rewardMult, rng, recipients: [{ charId: ownerId ?? 0, weight: 1 }] });
    } else if (victimOwner != null && victimOwner <= -NPC_FLEET_OWNER_BASE) {
      const wave = fleetId == null ? undefined : waveByFleet.get(fleetId);
      const mult = rewardMult * (wave == null ? 1 : punitiveRewardMult(pack.war, wave));
      cargo = rollNpcFleetLoot(service.config, pack, wreckHull(ship, fitted).size, ship.class, fitted, mult, rng);
    } else {
      cargo = fitted.flatMap((m) => m.slotType !== 'rig' && rng() < service.config.intactDropChance ? [{ typeKey: m.key, quantity: 1 }] : []);
    }
    wrecks.push({
      origin: `battle:${battle.id}:${i}`, systemId: battle.systemId, position, shipTypeKey: kill.typeKey, owner, at, fitted, npcKey, loot: cargo,
      ...(fleetId == null ? {} : { fleetId, squadronId: kill.squadId }),
    });
  }
  for (const wreck of await service.createWrecks(q, wrecks)) {
    const index = Number(wreck.origin.split(':').at(-1));
    if (state.kills[index]) state.kills[index].wreckId = wreck.id;
  }
}
