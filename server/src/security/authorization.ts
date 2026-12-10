import type { ModuleType } from '@xj/shared/config/types';
import type { SecurityConfig, SecurityOutcome } from '@xj/shared/security/types';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';
import type { ShipEntity } from '../space/entity';
import type { StarSystem } from '../space/starSystem';
import { controlOf } from '../territory/control';
import { warOf } from '../war/index';
import { suspectUntil } from '../wreck/repo';
import type { SecurityService } from './service';

const DAY_MS = 86_400_000;
const offensive = new Set<ModuleType['family']>([
  'turret', 'missile', 'superweapon', 'energyNeutralizer', 'energyVampire', 'ecm', 'sensorDampener', 'trackingDisruptor', 'targetPainter', 'intrusionLink',
  'warpScrambler', 'warpDisruptor', 'webifier',
]);
const repairs = new Set<ModuleType['family']>(['remoteShield', 'remoteArmor', 'remoteHull']);

/** 由已通过目标、锁定、射程和能源校验的玩家指令调用。 */
export async function authorizePilotModule(
  game: GameServer, service: SecurityService, config: SecurityConfig,
  sys: StarSystem, ship: ShipEntity, target: ShipEntity, module: ModuleType, confirmed: boolean,
): Promise<SecurityOutcome> {
  const attacker = ship.owner;
  const victim = target.owner;
  if (attacker == null || victim == null || attacker === victim || sys.rift || sys.raid) return 'legal';
  const attack = offensive.has(module.family) || (module.family === 'drone' && !!module.damage);
  const repair = repairs.has(module.family) || (module.family === 'drone' && !module.damage && (module.params?.repair ?? 0) > 0);
  if (!attack && !repair) return 'legal';
  const { band, security } = controlOf(game).securityInfo(sys.layout.systemId);
  if (band === 'null') return 'legal';
  const now = game.now();
  return game.db.tx(async (q) => {
    const wreckSuspectUntil = await suspectUntil(q, victim, now);
    if (repair) {
      const recipient = await service.status(q, victim, now, wreckSuspectUntil);
      if (recipient) await service.assistMarked(q, attacker, recipient, now);
      return 'legal';
    }
    const war = warOf(game);
    const parties = await war.partiesOfCharacters(q, [attacker, victim], true);
    const atWar = war.isHostileParties(parties.get(attacker) ?? [], parties.get(victim) ?? [], now);
    if (atWar) return 'legal';
    const rookie = band === 'high' && await protectedPilot(q, victim, now, config.rookieDays);
    return service.attack(q, {
      attacker, victim, shipId: ship.id, systemId: sys.layout.systemId, band, security, rookie, atWar,
      wreckSuspectUntil, confirmed, now,
    });
  });
}

export async function protectedPilot(q: Queryable, charId: number, now: number, days: number): Promise<boolean> {
  const [row] = await q.query<{ created_at: number }>('select created_at from character where id=$1', [charId]);
  return row != null && now - row.created_at < days * DAY_MS;
}
