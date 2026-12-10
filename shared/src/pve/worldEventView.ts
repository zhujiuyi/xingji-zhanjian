import type { InvasionKind, InvasionStage, OpportunityKind, RiftDepth, RiftEnvironment } from './worldEventConfig';

export interface WorldEventTargetView {
  id: number;
  name: string;
  systemId: number;
  remaining: number;
  entityId?: number;
}
export interface WorldEventFrontView {
  systemId: number;
  stage: InvasionStage;
  dueAt: number;
  planetId?: number;
}
export interface WorldEventDetail {
  kind: InvasionKind;
  stage: InvasionStage;
  startsAt: number;
  targets: WorldEventTargetView[];
  fronts: WorldEventFrontView[];
  score: number;
}
export interface WorldEventPrizeView {
  eventId: number;
  kind: InvasionKind | OpportunityKind;
  rank: number;
  title: string | null;
}
export interface RiftPortalView {
  id: number;
  signalId: number;
  depth: RiftDepth;
  environment: RiftEnvironment;
  stability: number;
  expiresAt: number;
  form: 'entrance' | 'deeper' | 'drift' | 'return';
  distanceM?: number;
  entityId?: number;
}
export interface RiftQueryResult {
  space: { depth: RiftDepth; environment: RiftEnvironment; expiresAt: number } | null;
  portals: RiftPortalView[];
}
export interface RiftTraverseRequest {
  portalId: number;
}
