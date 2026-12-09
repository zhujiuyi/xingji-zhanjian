import type { SecurityBand } from '../world/starMap';
import type { SecurityConfig, SecurityOffense, SecurityStatusView } from '../security/types';

export function activeMark(until: number | null, now: number): boolean {
  return until != null && until > now;
}

export function legalPilotTarget(
  config: SecurityConfig,
  target: Pick<SecurityStatusView, 'status' | 'criminalUntil' | 'suspectUntil'>,
  atWar: boolean,
  now: number,
): boolean {
  return atWar || target.status <= config.wantedStatus || activeMark(target.criminalUntil, now) || activeMark(target.suspectUntil, now);
}

/** 只在有执法的区域计入违法攻击及击毁。 */
export function offensePenalty(config: SecurityConfig, band: SecurityBand, offense: SecurityOffense, rookie: boolean): number {
  if (band === 'null') return 0;
  const amount = offense === 'pod' ? config.penalty.pod : config.penalty[band][offense];
  return amount * (band === 'high' && rookie ? config.rookiePenaltyMultiplier : 1);
}

export function enforcementDelayMs(config: SecurityConfig, band: SecurityBand, security: number, rookie: boolean): number | null {
  if (band !== 'high') return null;
  if (rookie) return 0;
  return (security >= 1 ? config.response.capitalS : config.response.coreS) * 1000;
}

export function changeSecurityStatus(config: SecurityConfig, status: number, change: number): number {
  const rounded = Math.round((status + change) * 100) / 100;
  return Math.max(config.minStatus, Math.min(config.maxStatus, rounded));
}

export function recoverSecurityStatus(config: SecurityConfig, status: number, days: number): number {
  if (status >= 0 || days <= 0) return status;
  return Math.min(0, changeSecurityStatus(config, status, config.dailyRecovery * days));
}
