import type { FactionKey } from '../config/types';
import type { OrganizationPeaceAction } from '../war/types';

export const ALLIANCE_CREATE_FEE = 2_000_000;
export const ALLIANCE_MIN_RANK = 3;
export const ALLIANCE_MAX_TAX_BASIS_POINTS = 1_000;
export const AGREEMENT_MAX_TARIFF_BASIS_POINTS = 500;

export type AlliancePermission = 'member' | 'councillor' | 'leader';
export type AllianceStatus = 'active' | 'founding' | 'dissolved';
export type CollectiveDecision = 'follow' | 'stay';

export interface AllianceSummary {
  id: number;
  name: string;
  ticker: string;
  faction: FactionKey;
  governingCorpId: number;
  governingCorpName: string;
  memberCount: number;
}

export interface AllianceMemberView {
  corpId: number;
  corpName: string;
  leaderId: number;
  leaderName: string;
  joinedAt: number;
  exitAt: number | null;
}

export interface AllianceApplicationView {
  allianceId: number;
  corpId: number;
  corpName: string;
  requestedAt: number;
}

export interface CollectiveView {
  factionId: number;
  factionName: string;
  endsAt: number;
  decisions: { corpId: number; corpName: string; decision: CollectiveDecision | null }[];
}

export interface AllianceView extends AllianceSummary {
  status: Exclude<AllianceStatus, 'dissolved'>;
  permission: AlliancePermission;
  members: AllianceMemberView[];
  applications: AllianceApplicationView[];
  treasury: number;
  taxBasisPoints: number;
  collectiveRequested: boolean;
  collective: CollectiveView | null;
}

export interface AllianceQueryResult {
  canForm: boolean;
  canApply: boolean;
  directory: AllianceSummary[];
  alliance: AllianceView | null;
  applications: AllianceApplicationView[];
}

export type AllianceActionRequest =
  | { action: 'create'; name: string; ticker: string }
  | { action: 'apply'; allianceId: number }
  | { action: 'withdrawApplication'; allianceId: number }
  | { action: 'decide'; corpId: number; accept: boolean }
  | { action: 'leave' }
  | { action: 'cancelExit' }
  | { action: 'dissolve' }
  | { action: 'requestCollective'; enabled: boolean }
  | { action: 'chooseCollective'; decision: CollectiveDecision }
  | { action: 'deposit'; amount: number }
  | { action: 'withdraw'; amount: number }
  | { action: 'setTax'; basisPoints: number };

export type TradeAgreementStatus = 'pending' | 'active' | 'declined' | 'withdrawn' | 'terminated' | 'expired';

export interface TradeAgreementView {
  id: number;
  proposerId: number;
  proposerName: string;
  counterpartId: number;
  counterpartName: string;
  tariffBasisPoints: number;
  transit: boolean;
  status: TradeAgreementStatus;
  suspended: boolean;
  proposedAt: number;
  expiresAt: number;
  approvedAt: number | null;
}

export interface TradeAgreementQueryResult {
  factionId: number | null;
  canPropose: boolean;
  isLeader: boolean;
  targets: { id: number; name: string }[];
  agreements: TradeAgreementView[];
}

export type TradeAgreementActionRequest =
  | { action: 'propose'; targetFactionId: number; tariffBasisPoints: number; transit: boolean }
  | { action: 'respond'; agreementId: number; accept: boolean }
  | { action: 'withdraw' | 'terminate'; agreementId: number };

export type AllianceWarActionRequest =
  | { action: 'declare'; targetType: 'corp' | 'alliance'; targetId: number }
  | { action: 'renew' | 'cancel'; warId: number }
  | OrganizationPeaceAction;
