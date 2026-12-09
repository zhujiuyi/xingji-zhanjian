import type { AiPersonality, FactionKey } from '../config/types';

export type DevelopmentPolicy = 'frontier' | 'fiefs' | 'garrison';
export type ForeignPolicy = 'maintain' | 'declareWar' | 'peace' | 'amnesty';
export type CoupSide = 'support' | 'suppress';
export type SuccessionReason = 'natural' | 'coup' | 'defeat';
export type PoliticalRewardKind = 'paint' | 'module' | 'title';

export interface PoliticalGroupDef {
  key: string;
  name: string;
  representative: string;
  summary: string;
  personalities: [AiPersonality, AiPersonality];
  development: DevelopmentPolicy;
  rival?: FactionKey;
  paintVoucher: string;
}

export interface GovernanceConfig {
  councilSeats: number;
  groupSeatCap: number;
  policyMult: number;
  deadlineHourUtc: number;
  marketTaxBp: number;
  termDays: { min: number; max: number };
  initialTenureDays: number;
  allegianceCooldownDays: number;
  workPerDay: number;
  workPowerBp: number;
  workPowerDailyBp: number;
  economicPowerBp: number;
  warPowerBp: number;
  rulingShopDiscount: number;
  rewards: Record<PoliticalRewardKind, { reputation: number; contribution: number }>;
  coup: { thresholdBp: number; holdDays: number; durationHours: number; failedPowerBp: number };
  groups: Record<FactionKey, PoliticalGroupDef[]>;
}

export type CouncilOption = { key: string; name: string } & (
  | { kind: 'border'; target: FactionKey }
  | { kind: 'development'; direction: DevelopmentPolicy; regionId?: number }
  | { kind: 'foreign'; target: `pf:${number}`; direction: ForeignPolicy }
  | { kind: 'punitive'; target: `pf:${number}` }
  | { kind: 'market'; basisPoints: number }
  | { kind: 'succession'; group: string }
);

export interface CouncilTopic {
  key: string;
  title: string;
  options: CouncilOption[];
}

export interface CouncilTally {
  winner: string;
  votes: Record<string, number>;
}

export interface PoliticalGroupView {
  key: string;
  name: string;
  representative: string;
  summary: string;
  powerBp: number;
  seats: number;
  ruling: boolean;
}

export interface GovernanceView {
  faction: FactionKey | null;
  leader?: { name: string; group: string; personalities: AiPersonality[]; since: number; termEndsAt: number; reason: SuccessionReason | null };
  groups: PoliticalGroupView[];
  council?: {
    id: number;
    closesAt: number;
    topics: CouncilTopic[];
    totalSeats: number;
    playerSeats: number;
    canVote: boolean;
    ballot: Record<string, string>;
    result: Record<string, CouncilTally> | null;
  };
  policies: CouncilOption[];
  me?: { group: string | null; reputation: number; changeAt: number | null; atCapital: boolean; rank: number; workLeft: number };
  rewards?: { kind: PoliticalRewardKind; name: string; reputation: number; contribution: number; owned: boolean }[];
  shopDiscount?: number;
  coup?: { challenger: string; startsAt: number; endsAt: number; support: number; suppress: number; result: 'succeeded' | 'failed' | null };
}

export interface CouncilVoteRequest {
  councilId: number;
  topic: string;
  option: string;
}

export interface FactionJoinSideRequest {
  group: string;
}

export interface FactionPoliticalTaskRequest {
  side?: CoupSide;
}

export interface FactionPoliticalBuyRequest {
  reward: PoliticalRewardKind;
}
