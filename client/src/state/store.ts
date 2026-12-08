import { create } from 'zustand';
import type { ShipStatePayload, SquadronInfo } from '@xj/shared/protocol/messages';
import type { DataKind } from '@xj/shared/asset/types';
import type { SecurityBand } from '@xj/shared/world/starMap';

export interface LocationState {
  systemId: number;
  systemName: string;
  regionName: string;
  band: SecurityBand;
  security: number;
  /** 停靠中的空间站（太空中为 null） */
  stationId: number | null;
}

export interface RouteStateUi {
  destination: number | null;
  /** 从当前星系起的星系序列 */
  systems: number[];
  autopilot: boolean;
  waypoints?: number[];
  avoid?: number[];
  preference?: 'shortest' | 'safest' | 'avoidLowsec';
}

export type MapMode = 'nav' | 'strategic';

/** Q/W/E/A/S/D 待命中的指令（《操作与界面设计》1.1）。 */
export type PendingCmd = 'approach' | 'orbit' | 'keepRange' | 'align' | 'warp' | 'dock' | null;
export type ViewMode = 'captain' | 'command';

export interface Toast {
  id: number;
  text: string;
  kind: 'error' | 'info';
  at: number;
}

export interface NotifyCard {
  id: number;
  level: 'urgent' | 'important' | 'normal';
  text: string;
  at: number;
}

export interface ContextMenuState {
  x: number;
  y: number;
  entityId: number | null;
}

export interface UiState {
  phase: 'login' | 'character' | 'connecting' | 'game' | 'disconnected';
  characterId: number | null;
  characterName: string;
  location: LocationState | null;
  /** 当前座舰（停靠或太空中） */
  shipId: number | null;
  wallet: number;
  route: RouteStateUi;
  /** 数据版本：收到 DataChanged 时对应项 +1，窗口据此重新拉取 */
  dataVersion: Record<DataKind, number>;
  windows: { inventory: boolean; assets: boolean; fitting: boolean; map: MapMode | null };
  /** 跳门过场中 */
  jumping: boolean;
  /** 抵达横幅（3 s） */
  banner: { name: string; band: SecurityBand; security: number; owner: string; at: number } | null;
  disconnectReason: string;
  shipState: ShipStatePayload | null;
  squadrons: SquadronInfo[];
  selectedId: number | null;
  pending: PendingCmd;
  view: ViewMode;
  /** 界面刷新节拍（4 Hz） */
  tick: number;
  toasts: Toast[];
  notifications: NotifyCard[];
  contextMenu: ContextMenuState | null;
  tactical: boolean;
  hideUi: boolean;
  devOpen: boolean;
  /** 指挥视角：选中的中队与编组（Alt + 数字） */
  cmdSelection: number[];
  groups: Record<number, number[]>;
  /** 距离预设的最近一次选择（1.1：选过一次后成为默认值） */
  orbitRange: number;
  keepRange: number;
  warpLanding: number;
  fps: number;
  /** 每帧主线程耗时（毫秒，1 秒平均） */
  frameMs: number;
  set: (p: Partial<UiState>) => void;
  toast: (text: string, kind?: Toast['kind']) => void;
  notify: (level: NotifyCard['level'], text: string) => void;
}

let toastId = 1;

export const useUi = create<UiState>((set, get) => ({
  phase: 'login',
  characterId: null,
  characterName: '',
  location: null,
  shipId: null,
  wallet: 0,
  route: { destination: null, systems: [], autopilot: false },
  dataVersion: { inventory: 0, ships: 0, wallet: 0, fittings: 0, route: 0 },
  windows: { inventory: false, assets: false, fitting: false, map: null },
  jumping: false,
  banner: null,
  disconnectReason: '',
  shipState: null,
  squadrons: [],
  selectedId: null,
  pending: null,
  view: 'captain',
  tick: 0,
  toasts: [],
  notifications: [],
  contextMenu: null,
  tactical: false,
  hideUi: false,
  devOpen: false,
  cmdSelection: [],
  groups: {},
  orbitRange: 5_000,
  keepRange: 10_000,
  warpLanding: 0,
  fps: 0,
  frameMs: 0,
  set: (p) => set(p),
  toast: (text, kind = 'error') => {
    const t: Toast = { id: toastId++, text, kind, at: Date.now() };
    set({ toasts: [...get().toasts.slice(-3), t] });
    setTimeout(() => set({ toasts: get().toasts.filter((x) => x.id !== t.id) }), 2_500);
  },
  notify: (level, text) => {
    const n: NotifyCard = { id: toastId++, level, text, at: Date.now() };
    set({ notifications: [...get().notifications.slice(-4), n] });
    setTimeout(() => set({ notifications: get().notifications.filter((x) => x.id !== n.id) }), 8_000);
  },
}));
