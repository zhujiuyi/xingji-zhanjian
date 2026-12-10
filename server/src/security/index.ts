import { MsgType } from '@xj/shared/protocol/messages';
import { SAFETY_MODES, type SafetyMode } from '@xj/shared/security/types';
import { battlesOf } from '../battle/index';
import { jumpOf, jumpReply } from '../capital';
import { explorationOf } from '../exploration/index';
import { npcFleetFaction, settleFactionCombat, type FactionCombatImpact } from '../faction/standingCombat';
import type { GameServer } from '../game';
import { activate, moduleAt, needsTarget } from '../space/modules';
import { threatOf } from '../threat/index';
import { authorizePilotModule } from './authorization';
import { SecurityRuntime } from './runtime';

export function registerSecurity(game: GameServer, offlineLoss: (systemId: number, shipId: number) => Promise<void>): SecurityRuntime {
  const runtime = new SecurityRuntime(game, game.pack.security, offlineLoss);
  game.universe.moveRestriction = (sys, ship, cmd, target) => runtime.moveRestriction(sys, ship, cmd, target);
  game.onBoot('securityRecovery', ({ now }) => runtime.daily(now));
  game.events.on('daily', () => runtime.daily(game.now()));
  game.registerHandler(MsgType.SecurityQuery, async (s) => ({ err: null, payload: await runtime.status(s.characterId) }), { readOnly: true });
  game.registerHandler(MsgType.SecuritySafetySet, async (s, p) => {
    const mode = p.mode as SafetyMode;
    if (!SAFETY_MODES.includes(mode)) return { err: { code: 'INVALID_INPUT', params: { field: 'mode' } } };
    await game.db.tx((q) => runtime.service.setSafetyMode(q, s.characterId, mode));
    return { err: null, payload: await runtime.status(s.characterId) };
  });
  game.registerHandler(MsgType.ModuleActivate, async (s, p) => {
    const place = s.dockedStationId == null && s.shipId != null ? game.universe.locate(s.shipId) : null;
    if (!place) return { err: { code: 'MUST_BE_IN_SPACE' } };
    const { sys, ship } = place;
    const slot = p.slot as number;
    const module = moduleAt(ship, slot);
    const targetId = (p.target as number | undefined) ?? ship.activeTarget;
    const deposit = module?.type.family === 'miner' ? sys.asteroid(targetId)?.deposit : undefined;
    if (deposit && !await explorationOf(game).resourceRights.allowed(game.db, sys.layout.systemId, deposit.signalId, s.characterId)) {
      return { err: { code: 'NO_PERMISSION', params: { reason: 'resourceReserved' } } };
    }
    if (module?.type.family === 'jumpBeacon') {
      const jumps = jumpOf(game);
      if (jumps) return jumpReply(await jumps.deployBeacon(s.characterId, slot));
    }
    if (module?.type.family === 'jumpDrive' && jumpOf(game)) {
      return { err: { code: 'INVALID_INPUT', params: { reason: 'chooseJumpBeacon' } } };
    }
    const target = sys.ship(targetId);
    if (target && module && !module.active && needsTarget(module.type) && ship.owner != null && target.owner != null
      && module.type.family !== 'miner' && module.type.family !== 'salvager' && module.type.family !== 'tractorBeam') {
      const err = activate(sys, ship.id, slot, targetId, !!p.once, { authorizedPvp: true, preview: true });
      if (err) return { err };
      const outcome = await authorizePilotModule(game, runtime.service, runtime.config, sys, ship, target, module.type, p.confirmed === true);
      if (outcome === 'safetyLock' || outcome === 'safetyConfirm') {
        return { err: { code: 'NO_PERMISSION', params: { reason: outcome, target: targetId } } };
      }
      await runtime.refreshPilot(s.characterId);
    }
    return { err: activate(sys, ship.id, slot, targetId, !!p.once, { authorizedPvp: true }) };
  });
  threatOf(game).creditSecurity = (q, charId, tier, now) => runtime.service.creditPirate(q, charId, tier, now);
  battlesOf(game).hooks.settleSecurity = async (q, battle, now) => {
    const tiersByPilot = new Map<number, number[]>();
    const strikes: FactionCombatImpact[] = [];
    for (const kill of battle.saved.state.kills) {
      if (kill.byOwner == null || kill.byOwner <= 0) continue;
      const squad = battle.saved.state.sides[kill.side].squads.find((entry) => entry.id === kill.squadId);
      const faction = npcFleetFaction(squad?.ownerId);
      if (faction && !kill.realtime) strikes.push({ charId: kill.byOwner, faction, kills: 1 });
      if (kill.bounty <= 0) continue;
      const npc = game.pack.npcs[kill.wreck?.npcKey ?? squad?.npcKey ?? ''];
      if (!npc) continue;
      const tiers = tiersByPilot.get(kill.byOwner) ?? [];
      tiers.push(npc.minTier ?? 1);
      tiersByPilot.set(kill.byOwner, tiers);
    }
    for (const [charId, tiers] of [...tiersByPilot].sort(([a], [b]) => a - b)) {
      await runtime.service.creditPirates(q, charId, tiers, now);
    }
    await settleFactionCombat(game, q, battle.systemId, strikes, now);
  };
  return runtime;
}
