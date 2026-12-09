import type { Vec3 } from '../math/vec3';

export type JumpBeaconRef = { kind: 'ship' | 'tower' | 'scout'; id: number };
export type JumpAccess = 'corp' | 'organization' | 'authorized' | 'friendly';

export interface JumpBeaconView {
  ref: JumpBeaconRef;
  name: string;
  systemId: number;
  position: Vec3;
  expiresAt: number | null;
  canJump: boolean;
  distanceLy: number | null;
  fuel: number | null;
}

export interface JumpStructureView {
  id: number;
  kind: 'beaconTower' | 'jumpBridge';
  name: string;
  systemId: number;
  ownerCorpId: number;
  canManage: boolean;
  access: JumpAccess;
  authorizedCorps: number[];
  authorizedCharacters: number[];
  fuel: number;
  toll: number;
  online: boolean;
}

export interface JumpBridgeLink {
  from: JumpStructureView;
  to: JumpStructureView;
  distanceLy: number;
  canCross: boolean;
}

export interface JumpQueryResult {
  beacons: JumpBeaconView[];
  links: JumpBridgeLink[];
  structures: JumpStructureView[];
  cooldownUntil: number;
  hasBeacon: boolean;
  hasDrive: boolean;
}

export interface JumpStructureSettingsRequest {
  structureId: number;
  access: JumpAccess;
  toll?: number;
  authorizedCorps?: number[];
  authorizedCharacters?: number[];
}

export interface CapitalMarchLeg {
  from: number;
  to: number;
  kind: 'gate' | 'bridge' | 'jump';
  departAt: number;
  arriveAt: number;
}

export interface CapitalMarchView {
  gates: CapitalMarchLeg[];
  capitals: CapitalMarchLeg[];
  eta: number;
}
