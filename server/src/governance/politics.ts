import type { AiPersonality, FactionKey, StrategyAiConfig } from '@xj/shared/config/types';
import type { CoupSide, GovernanceConfig, PoliticalGroupDef, SuccessionReason } from '@xj/shared/faction/governance';
import { DAY_MS } from '@xj/shared/formulas/faction';
import { seededRand } from '@xj/shared/formulas/strategyAi';

const TOTAL_POWER = 10_000;
const HOUR_MS = 3_600_000;

export interface Government {
  leader: { name: string; group: string; personalities: AiPersonality[]; since: number; termEndsAt: number; reason: SuccessionReason | null };
  powers: Record<string, number>;
  challenge: { group: string; since: number } | null;
  coup: { challenger: string; startsAt: number; endsAt: number; support: number; suppress: number; result: 'succeeded' | 'failed' | null } | null;
  economy: { day: number; depotValue: number } | null;
  losses: number;
}

export function apportion(total: number, weights: Record<string, number>): Record<string, number> {
  const keys = Object.keys(weights);
  const sum = keys.reduce((n, k) => n + weights[k], 0);
  const shares = keys.map((key) => ({ key, share: total * (sum > 0 ? weights[key] / sum : 1 / keys.length) }));
  const result = Object.fromEntries(shares.map(({ key, share }) => [key, Math.floor(share)]));
  const left = total - Object.values(result).reduce((a, b) => a + b, 0);
  shares.sort((a, b) => (b.share % 1) - (a.share % 1) || a.key.localeCompare(b.key));
  for (const { key } of shares.slice(0, left)) result[key]++;
  return result;
}

function termEnds(cfg: GovernanceConfig, faction: FactionKey, since: number): number {
  const days = cfg.termDays.max - cfg.termDays.min + 1;
  return since + (cfg.termDays.min + Math.floor(days * seededRand(faction, since, 'term'))) * DAY_MS;
}

export function initialGovernment(ai: StrategyAiConfig, faction: FactionKey, now: number): Government {
  const leader = ai.leaders[faction];
  const cfg = ai.governance;
  const since = now - Math.floor(seededRand(faction, 'initialTenure') * (cfg.initialTenureDays + 1)) * DAY_MS;
  return {
    leader: { name: leader.name, group: leader.faction, personalities: leader.personalities, since, termEndsAt: termEnds(cfg, faction, since), reason: null },
    powers: Object.fromEntries(cfg.groups[faction].map((group) => [group.key, group.key === leader.faction ? 4000 : 3000])),
    challenge: null, coup: null, economy: null, losses: 0,
  };
}

export function changePower(state: Government, key: string, next: number): void {
  if (!(key in state.powers)) return;
  const target = Math.max(0, Math.min(TOTAL_POWER, Math.round(next)));
  const others = Object.fromEntries(Object.entries(state.powers).filter(([k]) => k !== key));
  state.powers = { ...apportion(TOTAL_POWER - target, others), [key]: target };
}

export function strongest(state: Government, groups: PoliticalGroupDef[]): PoliticalGroupDef {
  return [...groups].sort((a, b) => state.powers[b.key] - state.powers[a.key] || a.key.localeCompare(b.key))[0];
}

export function replaceLeader(cfg: GovernanceConfig, faction: FactionKey, state: Government, successor: PoliticalGroupDef, reason: SuccessionReason, now: number): void {
  state.leader = { name: successor.representative, group: successor.key, personalities: successor.personalities, since: now, termEndsAt: termEnds(cfg, faction, now), reason };
  state.challenge = null;
  state.losses = 0;
}

export function trackChallenger(state: Government, cfg: GovernanceConfig, now: number): void {
  const challenger = Object.entries(state.powers).find(([k, power]) => k !== state.leader.group && power > cfg.coup.thresholdBp)?.[0];
  if (challenger !== state.challenge?.group) state.challenge = challenger ? { group: challenger, since: now } : null;
}

export function advanceCoup(state: Government, cfg: GovernanceConfig, faction: FactionKey, now: number): boolean {
  const coup = state.coup;
  if (coup?.result == null && coup) {
    if (coup.endsAt > now) return false;
    const challenger = cfg.groups[faction].find((g) => g.key === coup.challenger)!;
    coup.result = coup.support > coup.suppress ? 'succeeded' : 'failed';
    if (coup.result === 'succeeded') replaceLeader(cfg, faction, state, challenger, 'coup', now);
    else changePower(state, challenger.key, cfg.coup.failedPowerBp);
    trackChallenger(state, cfg, now);
    return true;
  }
  trackChallenger(state, cfg, now);
  const challenge = state.challenge;
  if (!challenge || challenge.since + cfg.coup.holdDays * DAY_MS > now) return false;
  state.coup = { challenger: challenge.group, startsAt: now, endsAt: now + cfg.coup.durationHours * HOUR_MS, support: 0, suppress: 0, result: null };
  return true;
}

export interface PoliticalWork {
  faction: FactionKey;
  group: string;
  coup?: { start: number; side: CoupSide };
}
