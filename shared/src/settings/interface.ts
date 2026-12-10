export type DockEdge = 'left' | 'right' | 'bottom';
export interface FrameSettings {
  x: number;
  y: number;
  w: number;
  h: number;
  right: boolean;
  bottom: boolean;
  dock: DockEdge | null;
  weight: number;
  stack: string | null;
  order: number;
  locked: boolean;
  collapsed: boolean;
  alpha: number;
}
export interface Layout {
  open: Record<string, boolean | string | null>;
  frames: Record<string, FrameSettings>;
  selected: Record<string, string>;
}
export interface LayoutPreset {
  id: string;
  name: string;
  layout: Layout;
}
export type Scene = 'space' | 'station' | 'command' | 'map';
export type OverviewColumn = 'icon' | 'name' | 'type' | 'distance' | 'speed' | 'angular' | 'owner' | 'status';
export type OverviewMode = 'general' | 'combat' | 'mining' | 'navigation' | 'friendly' | 'custom';
export interface OverviewFilter {
  id: string;
  name: string;
  mode: OverviewMode;
  kinds: string[];
  standings: string[];
  classes: string[];
  maxKm?: number;
}
export interface OverviewOptions {
  tabs: OverviewFilter[];
  columns: { id: OverviewColumn; visible: boolean; width: number }[];
  primary: OverviewColumn;
  descending: boolean;
  secondary: OverviewColumn;
  secondaryDescending: boolean;
}
export interface InterfacePrefs {
  racks?: Record<string, RackLayout>;
  beginner?: boolean;
  hints?: boolean;
  seenHints?: string[];
  timeZone?: string;
  reducedMotion?: boolean;
  shake?: boolean;
  current: Layout | null;
  active: string;
  presets: LayoutPreset[];
  auto: Partial<Record<Scene, string>>;
  scale: number;
  fade: boolean;
  overview: OverviewOptions;
  colors?: Record<string, string>;
  shapes?: boolean;
}
export interface RackLayout {
  order: number[];
  split: string[];
  single: number[];
}
export interface OverviewDetail {
  id: number;
  pilot?: string;
  owner: string;
  relation: string;
  targeting: boolean;
  locked: boolean;
  ewar: boolean;
}
export const RELATION_COLORS: Record<string, string> = {
  self: '#30A46C',
  own: '#30A46C',
  attacking: '#FF3E44',
  illegal: '#EAC149',
  war: '#E5484D',
  hostile: '#EA873B',
  group: '#B591FF',
  corp: '#4EBF76',
  allied: '#598DF0',
  friendly: '#81C5F5',
  neutral: '#9BA1AB',
  player: '#70B8FF',
};

export const COLUMN_NAMES: Record<OverviewColumn, string> = {
  icon: '图标',
  name: '名称',
  type: '类型',
  distance: '距离',
  speed: '速度',
  angular: '角速度',
  owner: '所属',
  status: '状态',
};
const MODES: Record<OverviewMode, string> = {
  general: '综合',
  combat: '战斗',
  navigation: '航行',
  mining: '采矿',
  friendly: '友军',
  custom: '自定义',
};
export const defaultOverview = (): OverviewOptions => ({
  tabs: (['general', 'combat', 'navigation', 'mining', 'friendly'] as const).map((mode) => ({
    id: mode,
    mode,
    name: MODES[mode],
    kinds: [],
    standings: [],
    classes: [],
  })),
  columns: (['icon', 'distance', 'name', 'type', 'owner', 'status', 'speed', 'angular'] as const).map((id) => ({
    id,
    visible: id !== 'angular' && id !== 'speed',
    width: id === 'icon' ? 38 : id === 'name' ? 105 : 72,
  })),
  primary: 'distance',
  descending: false,
  secondary: 'name',
  secondaryDescending: false,
});
export const blankLayout = (open: Layout['open'] = {}): Layout => ({ open, frames: {}, selected: {} });
export const defaultInterface = (): InterfacePrefs => ({
  current: null,
  active: 'regular',
  scale: 1,
  fade: false,
  auto: {},
  beginner: true,
  hints: true,
  seenHints: [],
  presets: [
    { id: 'regular', name: '常规', layout: blankLayout() },
    { id: 'combat', name: '战斗', layout: blankLayout({ group: true }) },
    { id: 'trade', name: '交易', layout: blankLayout({ market: true, wallet: true, inventory: true }) },
  ],
  overview: defaultOverview(),
});
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const between = (v: unknown, a: number, b: number): v is number => typeof v === 'number' && Number.isFinite(v) && v >= a && v <= b;
export const validName = (s: unknown): s is string => typeof s === 'string' && s.trim().length > 0 && s.length <= 40;
const key = (v: unknown): v is string =>
  typeof v === 'string' && /^[\w:-]{1,96}$/.test(v) && !['__proto__', 'prototype', 'constructor'].includes(v);
export function validLayout(v: unknown): v is Layout {
  if (!object(v) || !object(v.open) || !object(v.frames) || !object(v.selected) || JSON.stringify(v).length > 64000) return false;
  return (
    Object.entries(v.open).every(
      ([k, s]) => key(k) && (typeof s === 'boolean' || (k === 'map' && [null, 'nav', 'strategic'].includes(s as null | string))),
    ) &&
    Object.entries(v.selected).every(([k, s]) => key(k) && key(s)) &&
    Object.entries(v.frames).every(
      ([k, f]) =>
        key(k) &&
        object(f) &&
        between(f.x, -50000, 50000) &&
        between(f.y, -50000, 50000) &&
        between(f.w, 80, 20000) &&
        between(f.h, 28, 20000) &&
        ['right', 'bottom', 'locked', 'collapsed'].every((p) => typeof f[p] === 'boolean') &&
        (f.dock === null || ['left', 'right', 'bottom'].includes(String(f.dock))) &&
        (f.stack === null || key(f.stack)) &&
        between(f.weight, 0.05, 100) &&
        between(f.order, 0, 1e13) &&
        between(f.alpha, 0.2, 1),
    )
  );
}
export function validOverview(v: unknown): v is OverviewOptions {
  if (!object(v) || !Array.isArray(v.tabs) || !Array.isArray(v.columns) || v.tabs.length < 1 || v.tabs.length > 8) return false;
  const col = (id: unknown) => typeof id === 'string' && Object.hasOwn(COLUMN_NAMES, id);
  const strings = (x: unknown) => Array.isArray(x) && x.length <= 64 && x.every(key);
  return (
    v.tabs.every(
      (t) =>
        object(t) &&
        key(t.id) &&
        validName(t.name) &&
        Object.hasOwn(MODES, String(t.mode)) &&
        strings(t.kinds) &&
        strings(t.standings) &&
        strings(t.classes) &&
        (t.maxKm == null || between(t.maxKm, 1, 1e12)),
    ) &&
    new Set(v.tabs.map((t) => t.id)).size === v.tabs.length &&
    v.columns.length === Object.keys(COLUMN_NAMES).length &&
    v.columns.every((c) => object(c) && col(c.id) && typeof c.visible === 'boolean' && between(c.width, 24, 500)) &&
    v.columns.some((c) => c.visible) &&
    new Set(v.columns.map((c) => c.id)).size === v.columns.length &&
    col(v.primary) &&
    col(v.secondary) &&
    typeof v.descending === 'boolean' &&
    typeof v.secondaryDescending === 'boolean'
  );
}
