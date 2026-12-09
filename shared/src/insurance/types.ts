export const INSURANCE_TIERS = ['standard', 'advanced'] as const;
export type InsuranceTier = (typeof INSURANCE_TIERS)[number];

export interface InsuranceConfig {
  termS: number;
  tiers: Record<InsuranceTier, { premiumRate: number; payoutRate: number }>;
}

export interface InsuranceQuote {
  tier: InsuranceTier;
  premium: number;
  payout: number;
}

export interface InsurancePolicyView extends InsuranceQuote {
  id: number;
  shipId: number;
  startsAt: number;
  expiresAt: number;
}

export interface InsuranceShipView {
  shipId: number;
  typeKey: string;
  name: string | null;
  basePrice: number;
  quotes: InsuranceQuote[];
  policy: InsurancePolicyView | null;
}

export interface InsuranceView {
  stationId: number;
  termS: number;
  ships: InsuranceShipView[];
}

export interface InsuranceBuyRequest {
  shipId: number;
  tier: InsuranceTier;
}

export type InsuredShipLossCause = 'combat' | 'enforcement' | 'selfDestruct';
