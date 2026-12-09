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

/** AnomalyQuery（570）：当前星系未清理的公共实例。停靠期间可能尚未加载信标。 */
export interface AnomalyQueryResult {
  sites: { id: number; systemId: number; name: string; tier: number; beaconId?: number; pos?: Vec3 }[];
}

import type { WorldEventDetail, WorldEventPrizeView } from './worldEventView';

/** WorldEventQuery（580）：已经开始且未完成的世界事件。stageEndsAt 为 UTC 毫秒。 */
export interface WorldEventQueryResult {
  events: ({ id: number; kind: string; stage: string; systemIds: number[]; stageEndsAt: number } & Partial<WorldEventDetail>)[];
  prizes?: WorldEventPrizeView[];
}

/** RaidQuery（590）：当前角色已参加的团队空间实例。 */
export interface RaidQueryResult {
  instances: { id: number; templateKey: string; systemId: number; stage: number; status: string }[];
}
