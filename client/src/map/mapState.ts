import { create } from 'zustand';
import type { MapLevel } from './levels';
import type { DataLayer, RoutePreference } from './mapLogic';

/** 路线草稿：服务器的 RouteState 只回目的地和星系序列，航点、避开列表、偏好由客户端保存（按角色存本地）。 */
export interface RouteDraft {
  waypoints: number[];
  avoid: number[];
  preference: RoutePreference;
}

export interface MapContextMenu {
  x: number;
  y: number;
  systemId: number;
  stationId: number | null;
  /** 右键的星球（星系内部层，M5 任务 18：“查看领地”） */
  planetId?: number | null;
}

export interface MapUiState {
  level: MapLevel;
  /** 当前星域（星域层和星系内部层） */
  regionId: number | null;
  /** 正在看内部的星系（星系内部层） */
  interiorId: number | null;
  /** 信息面板显示的星系 */
  selected: number | null;
  layer: DataLayer;
  flat: boolean;
  fullscreen: boolean;
  showNames: boolean;
  showGates: boolean;
  showBookmarks: boolean;
  showGroup: boolean;
  ctx: MapContextMenu | null;
  /** 我的资产：星系 → 件数 */
  assets: Map<number, number>;
  assetsVersion: number;
  /** 数值数据层（在线玩家、击毁、资源、物价、战争前线）：星系 → 数值；layerVersion 变化时场景重写外圈颜色 */
  layerValues: Map<number, number>;
  layerMax: number;
  layerVersion: number;
  /** 叠加显示：我方 NPC 舰队位置（导航模式） */
  showOwnFleets: boolean;
  /** M9b：外圈未开拓区探索迷雾开关 */
  showFog: boolean;
  draft: RouteDraft;
  draftOwner: number | null;
  set: (p: Partial<MapUiState>) => void;
}

const DEFAULT_DRAFT: RouteDraft = { waypoints: [], avoid: [], preference: 'shortest' };

export const useMapUi = create<MapUiState>((set) => ({
  level: 'universe',
  regionId: null,
  interiorId: null,
  selected: null,
  layer: 'security',
  flat: false,
  fullscreen: true,
  showNames: true,
  showGates: true,
  showBookmarks: true,
  showGroup: true,
  ctx: null,
  assets: new Map(),
  assetsVersion: 0,
  layerValues: new Map(),
  layerMax: 0,
  layerVersion: 0,
  showOwnFleets: false,
  showFog: false,
  draft: DEFAULT_DRAFT,
  draftOwner: null,
  set: (p) => set(p),
}));

const draftKey = (charId: number) => `map:route:${charId}`;

/** 读回某角色的路线草稿。 */
export function loadDraft(charId: number): void {
  let d = DEFAULT_DRAFT;
  try {
    const s = localStorage.getItem(draftKey(charId));
    if (s) d = { ...DEFAULT_DRAFT, ...(JSON.parse(s) as Partial<RouteDraft>) };
  } catch {
    // 忽略损坏的存储
  }
  useMapUi.getState().set({ draft: d, draftOwner: charId });
}

export function saveDraft(draft: RouteDraft): void {
  const s = useMapUi.getState();
  s.set({ draft });
  if (s.draftOwner == null) return;
  try {
    localStorage.setItem(draftKey(s.draftOwner), JSON.stringify(draft));
  } catch {
    // 存储不可用时只保留在内存
  }
}
