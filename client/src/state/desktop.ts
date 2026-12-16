import { create } from 'zustand';
import {
  blankLayout,
  defaultInterface,
  validLayout,
  type DockEdge,
  type FrameSettings,
  type InterfacePrefs,
  type Layout,
} from '@xj/shared/settings/interface';
import { focusWindow, useUi, type WindowKey, type WindowsState } from './store';

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}
type Mount = { title: string; base: FrameSettings };
export const useDesktop = create(() => ({
  ready: false,
  openedAt: null as number | null,
  accent: '#D4A64A',
  prefs: defaultInterface(),
  frames: {} as Layout['frames'],
  selected: {} as Layout['selected'],
  mounted: {} as Record<string, Mount>,
  layers: [] as string[],
  tray: [] as string[],
  dockHint: null as DockEdge | null,
  mergeHint: null as string | null,
  layoutMenu: false,
}));

export function viewport(): { w: number; h: number } {
  const scale = useDesktop.getState().prefs.scale;
  return typeof window === 'undefined' ? { w: 1280, h: 800 } : { w: window.innerWidth / scale, h: window.innerHeight / scale };
}
export function anchored(rect: Rect, width: number, height: number): Pick<FrameSettings, 'x' | 'y' | 'w' | 'h' | 'right' | 'bottom'> {
  const right = width - rect.x - rect.w < rect.x,
    bottom = height - rect.y - rect.h < rect.y;
  return {
    w: rect.w,
    h: rect.h,
    right,
    bottom,
    x: right ? width - rect.x - rect.w : rect.x,
    y: bottom ? height - rect.y - rect.h : rect.y,
  };
}
/** 桌面模式左侧固定 Neocom 侧栏避让宽度（窄屏不保留） */
export const desktopLeftSafe = (width: number) => (width >= 780 ? 58 : 0);

export function fitRect(rect: Rect, width: number, height: number, margin = 8, minX = 0): Rect {
  const maxW = Math.max(1, width - Math.max(margin, minX) - margin);
  const w = Math.min(Math.max(200, rect.w), maxW);
  const h = Math.min(Math.max(120, rect.h), Math.max(1, height - 2 * margin));
  const loX = Math.max(0, minX);
  const hiX = Math.max(loX, width - w - margin);
  return { w, h, x: Math.max(loX, Math.min(rect.x, hiX)), y: Math.max(0, Math.min(rect.y, height - h - margin)) };
}
export function fromAnchor(f: FrameSettings, w: number, h: number): Rect {
  return fitRect({ w: f.w, h: f.h, x: f.right ? w - f.w - f.x : f.x, y: f.bottom ? h - f.h - f.y : f.y }, w, h, 8, desktopLeftSafe(w));
}
export function defaultFrame(id: string, def: Rect): FrameSettings {
  let rect = { ...def };
  // 旧客户端的浮窗坐标可继续使用。
  try {
    const cached = JSON.parse(localStorage.getItem('win:' + id) ?? 'null');
    if (cached && ['x', 'y', 'w', 'h'].every((k) => Number.isFinite(cached[k]))) rect = cached;
  } catch {}
  const { w, h } = viewport();
  if (rect.x < 0) rect = { ...rect, x: w + rect.x - rect.w };
  return {
    ...anchored(fitRect(rect, w, h, 8, desktopLeftSafe(w)), w, h),
    dock: null,
    weight: 1,
    stack: null,
    order: 0,
    locked: false,
    collapsed: false,
    alpha: 0.94,
  };
}
export function mountFrame(id: string, title: string, base: FrameSettings): () => void {
  useDesktop.setState((s) => ({ mounted: { ...s.mounted, [id]: { title, base } }, layers: [...s.layers.filter((v) => v !== id), id] }));
  return () =>
    useDesktop.setState((s) => {
      const mounted = { ...s.mounted };
      delete mounted[id];
      return { mounted, layers: s.layers.filter((v) => v !== id), tray: s.tray.filter((v) => v !== id) };
    });
}
export function frameOf(id: string): FrameSettings | undefined {
  const s = useDesktop.getState();
  return s.frames[id] ?? s.mounted[id]?.base;
}
export function tabIds(id: string): string[] {
  const s = useDesktop.getState(),
    stack = frameOf(id)?.stack;
  return stack
    ? Object.keys(s.mounted)
        .filter((k) => frameOf(k)?.stack === stack && !s.tray.includes(k))
        .sort((a, b) => (frameOf(a)?.order ?? 0) - (frameOf(b)?.order ?? 0))
    : [id];
}
export function activeTab(id: string): string {
  const tabs = tabIds(id),
    stack = frameOf(id)?.stack;
  const wanted = stack && useDesktop.getState().selected[stack];
  return wanted && tabs.includes(wanted) ? wanted : (tabs[0] ?? id);
}
export function focusFrame(id: string): void {
  const s = useDesktop.getState(),
    stack = frameOf(id)?.stack;
  useDesktop.setState({ layers: [...s.layers.filter((k) => k !== id), id], selected: stack ? { ...s.selected, [stack]: id } : s.selected });
  const owner = windowOwner(id);
  if (owner) focusWindow(owner);
}
export function windowOwner(id: string): WindowKey | undefined {
  const alias: Record<string, string> = { notify: 'notifications', 'player-group': 'group', reports: 'battleReports' };
  const name = alias[id] ?? alias[id.split('-')[0]] ?? id.split('-')[0];
  return Object.hasOwn(useUi.getState().windows, name) && name !== 'map' ? (name as WindowKey) : undefined;
}
export function updateFrame(id: string, patch: Partial<FrameSettings>, stack = false): void {
  const s = useDesktop.getState(),
    frames = { ...s.frames };
  const ids = stack
    ? [...new Set([...Object.keys(s.frames), ...Object.keys(s.mounted)])].filter(
        (key) => key === id || (!!frameOf(id)?.stack && frameOf(key)?.stack === frameOf(id)?.stack),
      )
    : [id];
  for (const k of ids) {
    const frame = frameOf(k);
    if (frame) frames[k] = { ...frame, ...patch };
  }
  useDesktop.setState({ frames });
}
export function mergeTabs(source: string, target: string): void {
  if (source === target) return;
  const dest = frameOf(target),
    src = frameOf(source);
  if (!src || !dest || src.locked || dest.locked) return;
  const stack = dest.stack ?? 'tabs:' + target;
  const tabs = tabIds(target).filter((id) => id !== source);
  tabs.splice(Math.max(0, tabs.indexOf(target)), 0, source);
  const s = useDesktop.getState(),
    frames = { ...s.frames };
  tabs.forEach((k, order) => {
    frames[k] = { ...frameOf(k)!, ...fromSavedRect(dest), dock: dest.dock, weight: dest.weight, stack, order };
  });
  useDesktop.setState({ frames, selected: { ...s.selected, [stack]: source } });
  focusFrame(source);
}
const fromSavedRect = (f: FrameSettings) => ({ x: f.x, y: f.y, w: f.w, h: f.h, right: f.right, bottom: f.bottom });

export function dockRect(id: string, w: number, h: number): Rect | null {
  const s = useDesktop.getState(),
    dock = frameOf(id)?.dock;
  if (!dock) return null;
  const mounted = Object.keys(s.mounted).filter((k) => !s.tray.includes(k) && activeTab(k) === k);
  const peers = mounted
    .filter((k) => frameOf(k)?.dock === dock)
    .sort((a, b) => (frameOf(a)?.order ?? 0) - (frameOf(b)?.order ?? 0) || a.localeCompare(b));
  const index = peers.indexOf(activeTab(id));
  if (index < 0) return null;
  const bottom = mounted.some((k) => frameOf(k)?.dock === 'bottom') ? Math.min(310, h * 0.36) : 0;
  const width = Math.min(420, w * 0.36),
    horizontal = dock === 'bottom';
  const available = horizontal ? Math.max(1, w - 64) : Math.max(1, h - bottom);
  const total = peers.reduce((sum, k) => sum + (frameOf(k)?.weight ?? 1), 0);
  const start = (peers.slice(0, index).reduce((sum, k) => sum + (frameOf(k)?.weight ?? 1), 0) * available) / total;
  const extent = (available * (frameOf(id)?.weight ?? 1)) / total;
  return horizontal
    ? { x: 64 + start, y: h - bottom, w: extent, h: bottom }
    : { x: dock === 'right' ? w - width : 64, y: start, w: width, h: extent };
}
export function layoutSnapshot(): Layout {
  const s = useDesktop.getState(),
    open = { ...useUi.getState().windows };
  open.settings = false;
  return {
    open,
    frames: { ...Object.fromEntries(Object.entries(s.mounted).map(([id, m]) => [id, m.base])), ...s.frames },
    selected: { ...s.selected },
  };
}
export function applyLayout(layout: Layout, preserveScene = false): void {
  if (!validLayout(layout)) return;
  const ui = useUi.getState(),
    next = { ...ui.windows } as WindowsState;
  for (const k of Object.keys(next) as (keyof WindowsState)[]) {
    const value = layout.open[k];
    if (k === 'settings') continue;
    if (k === 'map') {
      if (!preserveScene) next.map = value === 'nav' || value === 'strategic' ? value : null;
    } else next[k] = value === true;
  }
  useDesktop.setState({ frames: { ...layout.frames }, selected: { ...layout.selected }, tray: [] });
  ui.set({ windows: next });
}
export function resetDesktop(): void {
  const initial = blankLayout();
  useDesktop.setState({
    ready: false,
    openedAt: null,
    accent: '#D4A64A',
    prefs: defaultInterface(),
    frames: initial.frames,
    selected: initial.selected,
    tray: [],
    layoutMenu: false,
  });
}
