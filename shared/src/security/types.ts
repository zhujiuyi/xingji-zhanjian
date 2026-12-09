import type { SecurityBand } from '../world/starMap';

export type RegulatedBand = Exclude<SecurityBand, 'null'>;
export type SecurityOffense = 'attack' | 'ship' | 'pod';
export const SAFETY_MODES = ['safe', 'cautious', 'open'] as const;
export type SafetyMode = typeof SAFETY_MODES[number];
export type SecurityOutcome = 'legal' | 'safetyLock' | 'safetyConfirm' | 'criminal';

export interface SecurityConfig {
  minStatus: number;
  maxStatus: number;
  wantedStatus: number;
  enforcementStatus: number;
  markS: number;
  rookieDays: number;
  rookiePenaltyMultiplier: number;
  penalty: Record<RegulatedBand, { attack: number; ship: number }> & { pod: number };
  pirateReward: { min: number; max: number; dailyCap: number };
  dailyRecovery: number;
  response: { capitalS: number; coreS: number; lingerS: number };
  sentry: { rangeM: number; damagePerSecond: number };
}

export interface SecurityStatusView {
  status: number;
  criminalUntil: number | null;
  suspectUntil: number | null;
  wanted: boolean;
  safetyMode: SafetyMode;
}

export type SecurityMark = Pick<SecurityStatusView, 'wanted' | 'criminalUntil' | 'suspectUntil'>;
