import type { FactionKey, NpcGroup } from '../config/types';
import type { WreckSize } from './config';

export type WreckOwner =
  | { type: 'character' | 'corp' | 'playerFaction'; id: number }
  | { type: 'npc'; key: FactionKey | NpcGroup };

export interface WreckEntityInfo {
  size: WreckSize;
  salvageable: boolean;
  expiresAt: number;
}

export interface WreckLootEntry {
  source: 'item' | 'threat';
  id: number;
  typeKey: string;
  quantity: number;
  runs?: number;
  /** 确认拿取这堆物品会获得嫌疑标记的时刻。 */
  reservedUntil: number | null;
}

export interface WreckView {
  entityId: number;
  typeKey: string;
  name: string;
  size: WreckSize;
  owner: WreckOwner | null;
  expiresAt: number;
  salvageable: boolean;
  distanceM: number;
  loot: WreckLootEntry[];
  suspectUntil: number | null;
}

export interface WreckQueryRequest {
  entityId: number;
}

export interface WreckTakeRequest extends WreckQueryRequest {
  source: WreckLootEntry['source'];
  id: number;
  /** 归属期内取走他人战利品前，客户端须让玩家确认。 */
  acceptSuspect?: boolean;
}

export interface WreckTakeResult {
  suspectUntil: number | null;
}
