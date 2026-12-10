import type { NpcBehavior } from '../config/types';
import type { Vec3 } from '../math/vec3';

/** ThreatQuery（560）：当前配置中的威胁单位。 */
export interface ThreatQueryResult {
  units: { key: string; name: string; faction: string; role?: NpcBehavior; bounty?: number; boss?: boolean }[];
  spoils?: ThreatDropView[];
}

export interface ThreatDropView {
  id: number;
  typeKey: string;
  quantity: number;
  runs?: number;
  entityId: number | null;
  distanceM: number | null;
}

export const THREAT_LOOT_RANGE_M = 2500;

/** AnomalyFleet（572）：派遣已租赁舰队到当前公开异常，或召回已部署舰队。 */
export type AnomalyFleetRequest = { kind: 'deploy'; siteId: number; fleetId: number } | { kind: 'recall'; fleetId: number };

export interface PveLeasedFleet {
  id: number;
  name: string;
  ships: number;
}

export interface AnomalyFleetView {
  eligible: PveLeasedFleet[];
  deployed: { id: number; name: string; siteId: number; recalling: boolean }[];
}

/** AnomalyQuery（570）：当前星系未清理的公共实例。停靠期间可能尚未加载信标。 */
export interface AnomalyQueryResult {
  sites: { id: number; systemId: number; name: string; tier: number; beaconId?: number; pos?: Vec3 }[];
  fleets?: AnomalyFleetView;
}

import type { WorldEventDetail, WorldEventPrizeView } from './worldEventView';

/** WorldEventQuery（580）：已经开始且未完成的世界事件。stageEndsAt 为 UTC 毫秒。 */
export interface WorldEventQueryResult {
  events: ({ id: number; kind: string; stage: string; systemIds: number[]; stageEndsAt: number } & Partial<Omit<WorldEventDetail, 'kind' | 'stage'>>)[];
  prizes?: WorldEventPrizeView[];
}

export type { RaidQueryResult } from './raidTypes';
