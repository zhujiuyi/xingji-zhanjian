import type { Vec3 } from '../math/vec3';
import type { EntityKind } from '../protocol/messages';

export const BOOKMARK_NAME_MAX = 60;

export interface BookmarkView {
  id: number;
  systemId: number;
  name: string;
  pos: Vec3;
  radius: number;
  mission?: true;
  /** 未定位的任务只标出星系。 */
  systemOnly?: true;
  stationId?: number;
}

export type BookmarkSavePayload = { action: 'create'; target?: number } | { action: 'rename'; id: number; name: string };
export type BookmarkNavigatePayload = { id: number; action: 'align' } | { id: number; action: 'warp'; landing: number };

/** 航行地标可以保存为书签，舰船和残骸等活动目标不在此列。 */
export const isBookmarkSource = (kind: EntityKind): boolean => kind === 'celestial' || kind === 'beacon' || kind === 'structure';
