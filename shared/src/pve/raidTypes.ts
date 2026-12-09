import type { ShipClassKey } from '../config/types';

export type RaidStatus = 'forming' | 'active' | 'cleared' | 'escaped' | 'expired';

export interface RaidTemplateView {
  key: string;
  name: string;
  classes: ShipClassKey[];
  stages: { name: string; guidance: string }[];
  lockoutUntil: number | null;
}

export interface RaidRewardView {
  claimed: boolean;
  drops: { typeKey: string; quantity: number; runs?: number }[];
}

export interface RaidInstanceView {
  id: number;
  templateKey: string;
  systemId: number;
  stage: number;
  status: RaidStatus | string;
  name?: string;
  privateSystemId?: number;
  leaderId?: number;
  participants?: { id: number; name: string }[];
  invited?: boolean;
  inside?: boolean;
  expiresAt?: number;
  npcShips?: number;
  difficulty?: number;
  stageName?: string;
  guidance?: string;
  wave?: number;
  waves?: number;
  remaining?: number;
  objectiveUntil?: number;
  reward?: RaidRewardView;
}

export interface RaidOpenRequest { templateKey: string; invitees?: number[] }
export interface RaidJoinRequest { id: number }
export interface RaidTraverseRequest { id: number; fleetId?: number }
export interface RaidClaimRequest { id: number }

export interface RaidQueryResult {
  instances: RaidInstanceView[];
  templates?: RaidTemplateView[];
  fleets?: { id: number; name: string; ships: number }[];
  keyItem?: string;
  maxPlayers?: number;
  maxNpcShips?: number;
  lifetimeS?: number;
}
