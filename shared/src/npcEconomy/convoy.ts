import type { FactionKey } from '../config/types';
import { STRATEGIC_TICK_MS } from '../formulas/strategic';

/** 每次抵达中途星门后给护航和拦截留下两个战略步（暂定）。 */
export const CONVOY_GATE_DWELL_MS = 2 * STRATEGIC_TICK_MS;
/** 击毁运输舰的战利品归属角色损失的势力声望（暂定）。 */
export const CONVOY_RAID_STANDING_LOSS = 0.05;

export type ConvoyStatus = 'inTransit' | 'delivered' | 'lost';

/** 物资库按大类计量，运输与残骸按实际物品计量。 */
export interface ConvoyCargo {
  typeKey: string;
  quantity: number;
  depotUnits: number;
  packaged: boolean;
}

export interface ConvoyView {
  fleetId: number;
  faction: FactionKey;
  sourceRegionId: number;
  destinationRegionId: number;
  route: number[];
  departedAt: number;
  status: ConvoyStatus;
}
