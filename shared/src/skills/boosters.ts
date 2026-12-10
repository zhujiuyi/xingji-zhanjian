export type BoosterKind = 'shield' | 'warp' | 'hacking';
export type BoosterEffect = 'shieldRegen' | 'warpResistance' | 'hackingTime';
export interface BoosterConfig {
  durationS: number;
  maxActive: number;
  sideChance: number;
  penaltyPct: number;
  types: Record<BoosterKind, { name: string; effect: BoosterEffect; percent: number }>;
}
export interface ActiveBooster {
  kind: BoosterKind;
  expiresAt: number;
  penalty: BoosterKind | null;
}
export function boosterMultiplier(config: BoosterConfig, active: readonly ActiveBooster[], effect: BoosterEffect, now: number): number {
  let pct = 0;
  for (const row of active) {
    if (row.expiresAt <= now) continue;
    if (config.types[row.kind].effect === effect) pct += config.types[row.kind].percent;
    if (row.penalty && config.types[row.penalty].effect === effect) pct -= config.penaltyPct;
  }
  return 1 + pct / 100;
}
