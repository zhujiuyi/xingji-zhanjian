import { create } from 'zustand';
import type { ShipStatePayload, SquadronInfo, TacticSkillState } from '@xj/shared/protocol/messages';
import type { DataKind, ItemView } from '@xj/shared/asset/types';
import type { ConfigPack, FactionKey } from '@xj/shared/config/types';
import type { SecurityBand } from '@xj/shared/world/starMap';

export interface LocationState {
  systemId: number;
  systemName: string;
  regionName: string;
  band: SecurityBand;
  security: number;
  /** 停靠中的空间站（太空中为 null） */
  stationId: number | null;
  rift?: boolean;
  raid?: boolean;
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

/**
 * 可开关的窗口（星图单独按 MapMode 管理）。M2 加 市场、工业、合同、钱包；M3 加 NPC 军队、战报；M4 加 技能、势力、军团、任务、探索、通讯录；
 * M5 加 领地（侧边菜单 Alt+T）、建筑（建筑管理窗口，从建筑右键“管理”打开，不进侧边菜单）；
 * M6 加 通知中心（右下角铃铛 Alt+V，不进侧边菜单，《操作与界面设计》7.2）。
 */
export type WindowKey =
  | 'inventory'
  | 'assets'
  | 'fitting'
  | 'market'
  | 'industry'
  | 'contracts'
  | 'wallet'
  | 'military'
  | 'battleReports'
  | 'skills'
  | 'faction'
  | 'corp'
  | 'missions'
  | 'exploration'
  | 'pve'
  | 'contacts'
  | 'chat'
  | 'mail'
  | 'territory'
  | 'structure'
  | 'notifications';
export type WindowsState = Record<WindowKey, boolean> & { map: MapMode | null };

/** 打开窗口时带的意图（物品右键“在市场出售”“精炼”等），窗口读取后自行清除。 */
export interface WindowIntent {
  pve?: { tab: 'threat' | 'anomaly' | 'worldEvent' | 'raid' };
  mail?: { id?: number };
  battleReports?: { reportId: number };
  /** regionId：打开时切到这个星域（null/缺省 = 当前星域） */
  market?: { typeKey?: string; sellItemId?: number; regionId?: number | null };
  industry?: { tab: 'manufacture' | 'refine' | 'colony'; itemIds?: number[]; /** 殖民地页签：选中这颗星球（M5） */ planetId?: number };
  contracts?: { createWithItemIds?: number[] };
  /** 领地窗口（M5）：切到某个页签；planetId = 星球右键“查看领地”选中的星球 */
  territory?: { tab?: 'fiefs' | 'planetDev' | 'auction' | 'tribute' | 'conscription'; planetId?: number; lotId?: number };
  /** 建筑管理窗口（M5）：要管理的建筑 */
  structure?: { structureId: number };
  /** 势力窗口（M6）：切到某个页签（玩家势力、外交、势力战争等） */
  faction?: { tab?: FactionTab };
  /** 通知中心（M6）：打开时的筛选 */
  notifications?: { level?: 'urgent' | 'important' | 'normal'; type?: string };
}

/** 势力窗口的页签（M4 五个 + M6 玩家势力、外交、势力战争） */
export type FactionTab = 'rank' | 'shop' | 'donate' | 'standing' | 'loyalty' | 'nation' | 'diplomacy' | 'war';

/**
 * 侧边主菜单的窗口项（《操作与界面设计》3.8，顺序同该表）。M2 加 市场 Alt+R、工业 Alt+J、合同 Alt+K（钱包从顶部游戏币打开）；
 * M3 加 NPC 军队 Alt+U、战报 Alt+W；M4 加 技能 Alt+S、势力 Alt+L、军团 Alt+O、任务 Alt+Q、探索 Alt+X、通讯录 Alt+N；M5 加 领地 Alt+T。
 */
export const SIDE_MENU_WINDOWS: { key: WindowKey; label: string; hotkey: string | null; code: string | null }[] = [
  { key: 'inventory', label: '仓库', hotkey: 'Alt+H', code: 'KeyH' },
  { key: 'assets', label: '资产', hotkey: 'Alt+A', code: 'KeyA' },
  { key: 'fitting', label: '装配', hotkey: 'Alt+G', code: 'KeyG' },
  { key: 'market', label: '市场', hotkey: 'Alt+R', code: 'KeyR' },
  { key: 'industry', label: '工业', hotkey: 'Alt+J', code: 'KeyJ' },
  { key: 'skills', label: '技能', hotkey: 'Alt+S', code: 'KeyS' },
  { key: 'faction', label: '势力', hotkey: 'Alt+L', code: 'KeyL' },
  { key: 'territory', label: '领地', hotkey: 'Alt+T', code: 'KeyT' },
  { key: 'corp', label: '军团', hotkey: 'Alt+O', code: 'KeyO' },
  { key: 'military', label: 'NPC 军队', hotkey: 'Alt+U', code: 'KeyU' },
  { key: 'missions', label: '任务', hotkey: 'Alt+Q', code: 'KeyQ' },
  { key: 'exploration', label: '探索', hotkey: 'Alt+X', code: 'KeyX' },
  { key: 'pve', label: 'PvE 活动', hotkey: 'Alt+P', code: 'KeyP' },
  { key: 'contracts', label: '合同', hotkey: 'Alt+K', code: 'KeyK' },
  { key: 'contacts', label: '通讯录', hotkey: 'Alt+N', code: 'KeyN' },
  { key: 'chat', label: '聊天', hotkey: 'Alt+C', code: 'KeyC' },
  { key: 'mail', label: '邮件', hotkey: 'Alt+I', code: 'KeyI' },
  { key: 'battleReports', label: '战报', hotkey: 'Alt+W', code: 'KeyW' },
];

/** 不在侧边菜单里、但有 Alt 快捷键的窗口（M6：通知中心 Alt+V，入口是右下角铃铛）。 */
export const EXTRA_ALT_WINDOWS: { key: WindowKey; label: string; hotkey: string; code: string }[] = [{ key: 'notifications', label: '通知中心', hotkey: 'Alt+V', code: 'KeyV' }];

/** Alt + 按键 → 窗口（侧边主菜单快捷键 + EXTRA_ALT_WINDOWS）。 */
export function windowForAltKey(code: string): WindowKey | null {
  return SIDE_MENU_WINDOWS.find((w) => w.code === code)?.key ?? EXTRA_ALT_WINDOWS.find((w) => w.code === code)?.key ?? null;
}

/** 开关一个窗口（纯函数）。 */
export function toggleWindow(w: WindowsState, key: WindowKey): WindowsState {
  return { ...w, [key]: !w[key] };
}

/** 打开窗口并带上意图（纯函数；已打开时保持打开，意图覆盖同一窗口的旧意图）。 */
export function openWindowWith<K extends keyof WindowIntent>(
  s: Pick<UiState, 'windows' | 'windowIntent'>,
  key: K & WindowKey,
  intent?: WindowIntent[K],
): Pick<UiState, 'windows' | 'windowIntent'> {
  const windowIntent = { ...s.windowIntent };
  if (intent === undefined) delete windowIntent[key];
  else windowIntent[key] = intent;
  return { windows: { ...s.windows, [key]: true }, windowIntent };
}

/** 物品右键里打开经济窗口的项（M2）：disabled 为不可用原因。 */
export interface ItemWindowAction {
  label: '在市场出售' | '查看市场详情' | '创建合同' | '精炼';
  disabled: string | null;
  window: 'market' | 'industry' | 'contracts';
  intent: WindowIntent[keyof WindowIntent];
}

/**
 * 物品右键的 在市场出售 / 查看市场详情 / 创建合同 / 精炼（纯函数）。selectedIds：多选时一起带入（含被点的这堆）。
 * 只决定可用性和意图；真正的校验在服务器（M2 工程决定 17：绑定物品、未打包舰船、密封货箱不能交易）。
 */
export function itemWindowActions(item: ItemView, pack: Pick<ConfigPack, 'items' | 'ships'>, selectedIds: number[] = [item.id]): ItemWindowAction[] {
  const type = pack.items[item.typeKey];
  const inHangar = item.location.kind === 'hangar';
  const isShip = type?.category === 'ship' || !!pack.ships[item.typeKey];
  const notTradable = item.bound
    ? '绑定物品不能交易'
    : type?.tradable === false
      ? '这个物品不能交易'
      : isShip && !item.packaged
        ? '舰船要先打包'
        : null;
  const notHere = inHangar ? null : '先把物品移到空间站机库';
  const ids = selectedIds.includes(item.id) ? selectedIds : [item.id];
  return [
    { label: '在市场出售', disabled: notTradable ?? notHere, window: 'market', intent: { typeKey: item.typeKey, sellItemId: item.id } },
    { label: '查看市场详情', disabled: null, window: 'market', intent: { typeKey: item.typeKey } },
    { label: '创建合同', disabled: notTradable ?? notHere, window: 'contracts', intent: { createWithItemIds: ids } },
    {
      label: '精炼',
      disabled: type?.category === 'ore' ? notHere : '只有矿石可以精炼',
      window: 'industry',
      intent: { tab: 'refine', itemIds: ids },
    },
  ];
}

export interface UiState {
  phase: 'login' | 'character' | 'connecting' | 'game' | 'disconnected';
  characterId: number | null;
  characterName: string;
  originFaction: FactionKey | null;
  location: LocationState | null;
  /** 当前座舰（停靠或太空中） */
  shipId: number | null;
  wallet: number;
  /** 可用贡献（M4，侧边主菜单顶部显示；势力窗口拉取后写入，自由人或未加载为 null） */
  contribution: number | null;
  route: RouteStateUi;
  /** 数据版本：收到 DataChanged 时对应项 +1，窗口据此重新拉取 */
  dataVersion: Record<DataKind, number>;
  windows: WindowsState;
  /** 打开窗口时带的意图（M2） */
  windowIntent: WindowIntent;
  /** 跳门过场中 */
  jumping: boolean;
  /** 抵达横幅（3 s） */
  banner: { name: string; band: SecurityBand; security: number; owner: string; at: number } | null;
  disconnectReason: string;
  shipState: ShipStatePayload | null;
  squadrons: SquadronInfo[];
  /** 本人能用的舰队战术技能和冷却（M3），skillTime = 收到时的星系时间 */
  tacticSkills: TacticSkillState[];
  skillTime: number;
  /** 本人技能等级（M4 任务 15：技能 key → 等级，登录后和技能变化时刷新） */
  skillLevels: Record<string, number>;
  selectedId: number | null;
  pending: PendingCmd;
  view: ViewMode;
  /** 界面刷新节拍（4 Hz） */
  tick: number;
  toasts: Toast[];
  notifications: NotifyCard[];
  /** 通知中心未读数（M6：铃铛角标；NotificationUpdate 253 和通知中心拉取后写入，未加载为 0） */
  notifyUnread: number;
  /** M6 推送计数（NationUpdate 250、WarUpdate 251、SiegeUpdate 252、NotificationUpdate 253 各 +1；窗口据此重新拉取） */
  m6Version: { nation: number; war: number; siege: number; notify: number };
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
  originFaction: null,
  location: null,
  shipId: null,
  wallet: 0,
  contribution: null,
  route: { destination: null, systems: [], autopilot: false },
  dataVersion: {
    inventory: 0,
    ships: 0,
    wallet: 0,
    fittings: 0,
    route: 0,
    orders: 0,
    contracts: 0,
    industry: 0,
    military: 0,
    skills: 0,
    faction: 0,
    missions: 0,
    exploration: 0,
    pve: 0,
    corp: 0,
    contacts: 0,
    territory: 0,
    colony: 0,
    structure: 0,
  },
  windows: {
    inventory: false,
    assets: false,
    fitting: false,
    market: false,
    industry: false,
    contracts: false,
    wallet: false,
    military: false,
    battleReports: false,
    skills: false,
    faction: false,
    corp: false,
    missions: false,
    exploration: false,
    pve: false,
    contacts: false,
    chat: false,
    mail: false,
    territory: false,
    structure: false,
    notifications: false,
    map: null,
  },
  windowIntent: {},
  jumping: false,
  banner: null,
  disconnectReason: '',
  shipState: null,
  squadrons: [],
  tacticSkills: [],
  skillTime: 0,
  skillLevels: {},
  selectedId: null,
  pending: null,
  view: 'captain',
  tick: 0,
  toasts: [],
  notifications: [],
  notifyUnread: 0,
  m6Version: { nation: 0, war: 0, siege: 0, notify: 0 },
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

/** 开关窗口（侧边主菜单、Alt 快捷键）。 */
export function toggleWindowKey(key: WindowKey): void {
  const s = useUi.getState();
  s.set({ windows: toggleWindow(s.windows, key) });
}

/** 打开窗口并带上意图（物品右键“在市场出售”“精炼”“创建合同”等）。 */
export function openWindowIntent<K extends keyof WindowIntent>(key: K & WindowKey, intent?: WindowIntent[K]): void {
  const s = useUi.getState();
  s.set(openWindowWith(s, key, intent));
}

/** 执行物品右键的经济窗口项：写意图并打开窗口。 */
export function runItemWindowAction(a: ItemWindowAction): void {
  const s = useUi.getState();
  s.set({ windows: { ...s.windows, [a.window]: true }, windowIntent: { ...s.windowIntent, [a.window]: a.intent } });
}

/** 窗口取走自己的意图（取后清除，避免下次打开重复执行）。 */
export function takeWindowIntent<K extends keyof WindowIntent>(key: K): WindowIntent[K] | undefined {
  const s = useUi.getState();
  const v = s.windowIntent[key];
  if (v !== undefined) {
    const next = { ...s.windowIntent };
    delete next[key];
    s.set({ windowIntent: next });
  }
  return v;
}
